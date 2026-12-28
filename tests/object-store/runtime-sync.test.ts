import assert from "node:assert/strict"
import test from "node:test"
import { changeRepositoryPassphrase, openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import { SnapshotRepository } from "../../src/lib/object-store/snapshot-repository"
import { fetchTransport } from "./fake-s3"
import { onPublish, withServer } from "./runtime-device"

const DAY = 24 * 60 * 60 * 1000

test("two devices exchange creates, edits, renames, deletes and large files", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  for (let index = 0; index < 80; index++) a.write(`notes/secret-name-${index}.md`, `secret-body ${index}`)
  const large = new Uint8Array(20 * 1024 * 1024).map((_, index) => (index * 31 + (index >> 12)) & 255)
  a.vault.set("media/film.bin", large)
  a.write("empty.md", "")
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(b.text, a.text)
  assert.ok(Buffer.from(b.vault.bytes.get("media/film.bin")!).equals(Buffer.from(large)))

  b.write("notes/secret-name-1.md", "edited")
  b.rename("notes/secret-name-2.md", "moved/ไทย 2.md")
  b.remove("notes/secret-name-3.md")
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, b.text)
  assert.equal(a.text["moved/ไทย 2.md"], "secret-body 2")
  assert.equal(a.text["notes/secret-name-3.md"], undefined)
  for (const [key, { bytes }] of server.objects) assert.doesNotMatch(`${key}${bytes.toString("latin1")}`, /secret/u)
}))

test("edits to the same note on two devices keep both versions", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "base")
  await a.mustSync()
  await b.mustSync()
  a.write("note.md", "from a")
  b.write("note.md", "from b")
  await a.mustSync()
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, b.text)
  assert.deepEqual(Object.values(a.text).sort(), ["from a", "from b"])
}))

test("text merge uses the shared base, and falls back to a copy once that base has expired", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (_server, device) => {
    const a = device("a", { conflictPolicy: "merge" })
    const b = device("b", { conflictPolicy: "merge" })
    a.write("note.md", "1\n2\n3\n4\n5")
    await a.mustSync()
    await b.mustSync()
    a.write("note.md", "A\n2\n3\n4\n5")
    b.write("note.md", "1\n2\n3\n4\nB")
    await a.mustSync()
    b.restart() // The base must come from storage, not from memory.
    await b.mustSync()
    assert.deepEqual(b.text, { "note.md": "A\n2\n3\n4\nB" })
    await a.mustSync()

    a.write("note.md", "A1\n2\n3\n4\nB")
    b.write("note.md", "A\n2\n3\n4\nB1")
    await a.mustSync()
    time += 40 * DAY
    a.write("other.md", "later")
    await a.mustSync()
    time += 2 * DAY
    const keys = await openRepositoryKeys(a.store(), "correct horse")
    const cleaner = new SnapshotRepository(a.store(), keys, { now: () => time })
    const plan = await planCleanup(a.store(), cleaner, { historyDays: 1 })
    assert.ok(plan.expiredGenerations.length >= 3)
    await applyCleanup(a.store(), plan)
    b.restart()
    await b.mustSync()
    await a.mustSync()
    assert.deepEqual(a.text, b.text)
    assert.deepEqual(Object.values(b.text).sort(), ["A1\n2\n3\n4\nB", "A\n2\n3\n4\nB1", "later"].sort())
  }, () => time)
})

test("a file that changes while it is being uploaded is never published half-read", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "old text")
  const { readBinary } = a.vault
  let reads = 0
  // The size and time stay the same, so only the content can reveal the change.
  a.vault.readBinary = async file => reads++ === 1 ? new TextEncoder().encode("new text").buffer as ArrayBuffer : readBinary.call(a.vault, file)
  await a.sync()
  assert.ok(reads > 1)
  a.vault.readBinary = readBinary
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(b.text, { "note.md": "old text" })
}))

test("devices syncing at the same moment lose nothing", () => withServer(async (_server, device) => {
  const devices = ["a", "b", "c"].map(name => device(name))
  devices[0]!.write("shared.md", "base")
  await devices[0]!.mustSync()
  await Promise.all(devices.slice(1).map(item => item.mustSync()))
  for (let round = 0; round < 4; round++) {
    for (const item of devices) item.write(`${item.name}-${round}.md`, `${item.name} ${round}`)
    // The runtime itself retries three times; more contention than that is reported, never lost.
    const status = await Promise.all(devices.map(item => item.sync()))
    for (const [index, item] of devices.entries()) if (status[index] !== "completed") await item.mustSync()
  }
  for (const item of devices) await item.mustSync()
  for (const item of devices) assert.deepEqual(item.text, devices[0]!.text)
  assert.equal(Object.keys(devices[0]!.text).length, 13)
}))

test("two devices creating the same empty storage end up in one repository", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("a.md", "a")
  b.write("b.md", "b")
  const status = await Promise.all([a.sync(), b.sync()])
  for (const [index, item] of [a, b].entries()) if (status[index] !== "completed") await item.mustSync()
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual([a.text, b.text], [{ "a.md": "a", "b.md": "b" }, { "a.md": "a", "b.md": "b" }])
}))

for (const applied of [true, false]) {
  test(`publishing with a lost response (${applied ? "applied" : "not applied"}) is resolved, also after a restart`, () => withServer(async (_server, device) => {
    let mode: "ok" | "lost-once" | "offline" = "ok"
    const a = device("a", {
      transport: async request => {
        const publishing = request.method === "PUT" && request.url.includes("/heads/")
        if (mode === "lost-once" && publishing) {
          mode = "ok"
          if (applied) await fetchTransport(request)
          throw new Error("lost")
        }
        if (mode === "offline" && publishing) {
          if (applied) await fetchTransport(request)
          mode = "ok"
          dead = true
        }
        if (dead) throw new Error("offline")
        return fetchTransport(request)
      },
    })
    let dead = false
    const b = device("b")
    a.write("note.md", "1")
    await a.mustSync()
    mode = "lost-once"
    a.write("note.md", "2")
    await a.mustSync()

    b.write("from-b.md", "b")
    await b.mustSync()
    mode = "offline"
    a.write("note.md", "3")
    assert.equal(await a.sync(), "failed") // Pulls from-b.md and pushes; the connection dies at the publish.
    dead = false
    a.restart()
    await a.mustSync()
    await b.mustSync()
    assert.deepEqual([a.text, b.text], [{ "from-b.md": "b", "note.md": "3" }, { "from-b.md": "b", "note.md": "3" }])
  }))
}

test("emptied or recreated storage never deletes local notes", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  a.write("two.md", "2")
  await a.mustSync()
  // Everything gone.
  server.objects.clear()
  a.restart()
  await a.mustSync()
  assert.deepEqual(a.text, { "one.md": "1", "two.md": "2" })
  // Only the published history gone, the key file kept.
  for (const key of [...server.objects.keys()]) if (!key.includes("/config/")) server.objects.delete(key)
  a.restart()
  await a.mustSync()
  assert.deepEqual(a.text, { "one.md": "1", "two.md": "2" })
  // Recreated by another device with other content.
  server.objects.clear()
  const b = device("b")
  b.write("three.md", "3")
  await b.mustSync()
  a.restart()
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual([a.text, b.text], [{ "one.md": "1", "three.md": "3", "two.md": "2" }, { "one.md": "1", "three.md": "3", "two.md": "2" }])
}))

test("storage restored from an old backup stops sync until the user decides", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  await a.mustSync()
  const backup = new Map(server.objects)
  a.write("two.md", "2")
  await a.mustSync()
  server.objects.clear()
  for (const [key, value] of backup) server.objects.set(key, value)
  a.restart()
  assert.equal(await a.sync(), "failed")
  assert.match(a.error, /restored from a backup/u)
  assert.deepEqual(a.text, { "one.md": "1", "two.md": "2" })
  // The same number of generations, but another history.
  const b = device("b")
  b.write("b.md", "b")
  await b.mustSync()
  a.restart()
  assert.equal(await a.sync(), "failed")
  assert.deepEqual(a.text, { "one.md": "1", "two.md": "2" })
  await a.mustSync("forcePush")
  await b.mustSync()
  assert.deepEqual(b.text, { "one.md": "1", "two.md": "2" })
}))

test("force push and force pull make both sides equal", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("one.md", "1")
  await a.mustSync()
  b.write("two.md", "2")
  await b.mustSync("forcePull")
  assert.deepEqual(b.text, { "one.md": "1" })
  b.remove("one.md")
  b.write("three.md", "3")
  await b.mustSync("forcePush")
  await a.mustSync("forcePull")
  assert.deepEqual(a.text, { "three.md": "3" })
}))

test("a wrong passphrase changes nothing; a changed passphrase keeps the data", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("note.md", "1")
  await a.mustSync()
  const before = [...server.objects.keys()]
  const b = device("b", { passphrase: "wrong" })
  b.write("b.md", "b")
  assert.equal(await b.sync(), "failed")
  assert.match(b.error, /passphrase is incorrect/u)
  assert.deepEqual([...server.objects.keys()], before)

  await changeRepositoryPassphrase(a.store(), "correct horse", "new passphrase", 1_000)
  a.restart("new passphrase")
  b.restart("new passphrase")
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(b.text, { "b.md": "b", "note.md": "1" })
}))

test("history lists commits and previews old and deleted versions", () => withServer(async (_server, device) => {
  const a = device("a")
  a.write("note.md", "first")
  await a.mustSync()
  a.write("note.md", "second")
  await a.mustSync()
  a.remove("note.md")
  a.write("keep.md", "keep")
  await a.mustSync()
  a.restart()
  const history = await a.runtime.createHistoryService()
  const { items, hasMore } = await history.listCommits()
  assert.deepEqual([items.length, hasMore, items.every(item => item.source === "plugin" && item.authoredAt !== "")], [3, false, true])
  const preview = async (index: number): Promise<string> => {
    const change = (await history.getCommitChanges(items[index]!)).find(item => item.path === "note.md")!
    return new TextDecoder().decode((await history.previewChange(items[index]!, change)).bytes)
  }
  assert.deepEqual([await preview(2), await preview(1), await preview(0)], ["first", "second", "second"])
}))

test("a note added while another device wins the publish is replanned, not overwritten", () => withServer(async (_server, device) => {
  const b = device("b")
  let intervene: (() => Promise<void>) | undefined
  const a = device("a", { transport: onPublish(async send => { const run = intervene; intervene = undefined; await run?.(); return send() }) })
  a.write("note.md", "base")
  await a.mustSync()
  await b.mustSync()
  a.write("note.md", "from a")
  intervene = async () => { b.write("note.md", "from b"); await b.mustSync() }
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(a.text, b.text)
  assert.deepEqual(Object.values(a.text).sort(), ["from a", "from b"])
}))

test("a vault that was synced with GitHub moves to object storage without losing files", () => withServer(async (_server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  a.write("two.md", "2")
  await a.mustSync()
  // The index now belongs to another repository, exactly as after switching providers.
  const index = [...a.vault.data.keys()].filter(key => typeof a.vault.data.get(key) === "string")
  for (const key of index) a.vault.data.set(key, (a.vault.data.get(key) as string).replaceAll("s3:vault/repo", "owner/notes#main"))
  a.restart()
  await a.mustSync()
  assert.deepEqual(a.text, { "one.md": "1", "two.md": "2" })
  const b = device("b")
  await b.mustSync()
  assert.deepEqual(b.text, a.text)
}))

test("a phone knows the time of the files it received", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  // Otherwise the times of both devices could be equal by accident.
  b.vault.mtime = 1_000
  a.write("one.md", "1")
  a.write("gone.md", "1")
  await a.mustSync()
  await b.mustSync()
  b.vault.reads.length = 0
  b.restart()
  await b.mustSync()
  assert.deepEqual(b.vault.reads, [])

  // Before, the deletion met an unexpected time and the plan had to be made again.
  a.remove("gone.md")
  await a.mustSync()
  b.write("one.md", "b")
  let attempts = 0
  const stop = b.runtime.subscribeProgress(({ attempt }) => { attempts = Math.max(attempts, attempt) })
  await b.mustSync()
  stop()
  assert.equal(attempts, 1)
  assert.deepEqual(b.text, { "one.md": "b" })
}))

for (const restart of [false, true]) for (const next of ["forcePush", "manualSync", "forcePull"] as const) {
  test(`${next} after a Force Pull that met a locked file${restart ? " and a restart" : ""} loses no edit`, () => withServer(async (_server, device) => {
    const a = device("a")
    const b = device("b")
    for (const name of ["1", "2", "3"]) a.write(`${name}.md`, `base ${name}`)
    await a.mustSync()
    await b.mustSync()
    a.write("1.md", "from a 1")
    a.write("2.md", "from a 2")
    await a.mustSync()
    b.write("3.md", "only on b 3")
    b.write("new.md", "only on b")
    const { modifyBinary } = b.vault
    b.vault.modifyBinary = async (file, value) => {
      if (file.path === "2.md") throw new Error("The file is locked")
      return modifyBinary.call(b.vault, file, value)
    }
    assert.equal(await b.sync("forcePull"), "failed")
    assert.match(b.error, /locked.*Force Pull is not finished/u)
    b.vault.modifyBinary = modifyBinary
    if (restart) b.restart()

    await b.mustSync(next)
    await a.mustSync()
    assert.deepEqual(b.text, next === "forcePull"
      ? { "1.md": "from a 1", "2.md": "from a 2", "3.md": "base 3" }
      : { "1.md": "from a 1", "2.md": next === "forcePush" ? "base 2" : "from a 2", "3.md": "only on b 3", "new.md": "only on b" })
    assert.deepEqual(a.text, b.text)
  }))
}
