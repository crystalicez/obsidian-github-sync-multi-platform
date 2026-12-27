import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { decryptV4Payload } from "../../src/lib/v4/crypto"
import { openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { ObjectStoreRemote } from "../../src/lib/object-store/object-store-remote"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import { SnapshotRepository } from "../../src/lib/object-store/snapshot-repository"
import { V4TransportMetrics } from "../../src/lib/v4/transport-metrics"
import { fetchTransport, type FakeS3 } from "./fake-s3"
import { enc, withServer, type Device } from "./runtime-device"

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const MIB = 1024 * 1024
const keysIn = (server: FakeS3, folder: string): string[] => [...server.objects.keys()].filter(key => key.startsWith(`repo/${folder}/`)).sort()

/** Repeatable incompressible content. */
function noise(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size)
  let state = seed
  for (let index = 0; index < size; index++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[index] = state
  }
  return bytes
}

function restore(server: FakeS3, backup: FakeS3["objects"]): void {
  server.objects.clear()
  for (const [key, value] of backup) server.objects.set(key, value)
}

for (const next of ["nothing", "an edit", "force push"] as const) {
  test(`storage emptied while Obsidian is open is rebuilt by ${next}`, () => withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    a.write("one.md", "1")
    a.write("two.md", "2")
    await a.mustSync()
    a.write("one.md", "1b")
    await a.mustSync()
    await b.mustSync()
    server.objects.clear()
    if (next === "an edit") a.write("three.md", "3")
    await a.mustSync(next === "force push" ? "forcePush" : "manualSync")
    const c = device("c")
    for (const item of [c, b, a]) await item.mustSync()
    assert.deepEqual([b.text, c.text], [a.text, a.text])
    assert.deepEqual(a.text, { "one.md": "1b", "two.md": "2", ...(next === "an edit" ? { "three.md": "3" } : {}) })
  }))
}

test("storage recreated by another device is joined, whatever its number of syncs", async () => {
  for (const syncs of [1, 2, 3]) await withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    a.write("one.md", "1")
    await a.mustSync()
    a.write("two.md", "2")
    await a.mustSync()
    server.objects.clear()
    for (let index = 0; index < syncs; index++) {
      b.write(`b${index}.md`, "b")
      await b.mustSync()
    }
    const config = server.objects.get(keysIn(server, "config")[0]!)
    a.write("three.md", "3")
    await a.mustSync()
    await b.mustSync()
    const c = device("c")
    await c.mustSync()
    assert.equal(server.objects.get(keysIn(server, "config")[0]!), config)
    assert.deepEqual([b.text, c.text], [a.text, a.text])
    assert.equal(Object.keys(a.text).length, 3 + syncs)
  })
})

test("storage restored from a backup is noticed while Obsidian is open, also when it has as many syncs again", async () => {
  for (const syncs of [0, 1, 2]) await withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    a.write("one.md", "1")
    await a.mustSync()
    const backup = new Map(server.objects)
    a.write("two.md", "2")
    await a.mustSync()
    restore(server, backup)
    for (let index = 0; index < syncs; index++) {
      b.write("b.md", `${index}`)
      await b.mustSync()
    }
    a.write("three.md", "3")
    const heads = keysIn(server, "heads")
    assert.equal(await a.sync(), "failed")
    assert.match(a.error, /restored from a backup/u)
    assert.deepEqual(keysIn(server, "heads"), heads)
    await a.mustSync("forcePush")
    const c = device("c")
    await c.mustSync()
    assert.deepEqual(c.text, { "one.md": "1", "two.md": "2", "three.md": "3" })
  })
})

test("storage emptied during a long upload never gets a snapshot without its key", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    let armed = false
    const a = device("a", {
      transport: async request => {
        const response = await fetchTransport(request)
        if (armed && request.method === "PUT" && request.url.includes("/objects/")) {
          armed = false
          time += 10 * 60_000
          server.objects.clear()
        }
        return response
      },
    })
    a.write("one.md", "1")
    await a.mustSync()
    armed = true
    a.write("two.md", "2")
    if (await a.sync() !== "completed") await a.mustSync()
    assert.equal(armed, false)
    assert.equal(keysIn(server, "config").length, 1)
    const b = device("b")
    await b.mustSync()
    assert.deepEqual(b.text, { "one.md": "1", "two.md": "2" })
  }, () => time)
})

test("a sync without changes costs one request, also right after an edit", async () => {
  for (const hideEtags of [false, true]) await withServer(async (server, device) => {
    server.options.hideEtags = hideEtags
    const a = device("a")
    a.write("one.md", "1")
    await a.mustSync()
    a.write("one.md", "2")
    await a.mustSync()
    // Without ETags the published head is read once to recognise it later.
    const counts: number[] = []
    for (let index = 0; index < 3; index++) {
      const before = server.log.length
      await a.mustSync()
      counts.push(server.log.length - before)
    }
    assert.deepEqual(counts, hideEtags ? [2, 1, 1] : [1, 1, 1])
  })
})

test("a lost key file is replaced; other devices then combine instead of deleting", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    a.write("one.md", "1")
    a.write("two.md", "2")
    await a.mustSync()
    await b.mustSync()
    b.write("b.md", "not synced yet")
    a.remove("two.md")
    server.objects.delete(keysIn(server, "config")[0]!)
    await a.mustSync("forcePush")
    const c = device("c")
    await c.mustSync()
    assert.deepEqual(c.text, { "one.md": "1" })
    await b.mustSync()
    await a.mustSync()
    assert.deepEqual([a.text, b.text], [{ "b.md": "not synced yet", "one.md": "1", "two.md": "2" }, { "b.md": "not synced yet", "one.md": "1", "two.md": "2" }])

    // The unreadable remains go once they are older than the kept history.
    await assert.rejects(a.remote.planCleanup(1), /missing or damaged/u)
    time += 3 * DAY
    a.write("later.md", "x")
    await a.mustSync()
    time += 2 * DAY
    const plan = await a.remote.planCleanup(1)
    assert.ok(plan.expiredGenerations.includes(1))
    await a.remote.applyCleanup(plan)
    const d = device("d")
    await d.mustSync()
    assert.deepEqual(d.text, a.text)
  }, () => time)
})

type Damage = "deleted" | "truncated" | "overwritten"
const DAMAGE: Record<Damage, (bytes: Buffer) => Buffer | undefined> = {
  deleted: () => undefined,
  truncated: bytes => bytes.subarray(0, bytes.length - 20),
  overwritten: bytes => { const copy = Buffer.from(bytes); copy.fill(7, bytes.length >> 1, (bytes.length >> 1) + 20); return copy },
}
function damage(server: FakeS3, key: string, kind: Damage): void {
  const object = server.objects.get(key)!
  const bytes = DAMAGE[kind](object.bytes)
  if (bytes) server.objects.set(key, { ...object, bytes })
  else server.objects.delete(key)
}

for (const kind of ["deleted", "truncated", "overwritten"] as const) {
  test(`force push repairs every single ${kind} object, and new devices can read the result`, () => withServer(async (server, device) => {
    const a = device("a")
    for (let index = 0; index < 6; index++) a.write(`${index}.md`, `note ${index}`)
    a.vault.set("film.bin", noise(9 * MIB, 5))
    await a.mustSync()
    a.write("0.md", "edited")
    a.vault.set("other.bin", noise(2 * MIB, 6))
    a.runtime.enqueueModify("other.bin", a.vault.mtime)
    await a.mustSync()
    a.write("1.md", "edited")
    await a.mustSync()
    const intact = new Map(server.objects)
    const victims = [...intact.keys()].filter(key => !key.includes("/config/"))
    assert.ok(victims.length >= 9, `${victims.length} objects`)
    for (const [index, key] of victims.entries()) {
      restore(server, intact)
      damage(server, key, kind)
      // Alternately with and without what the running plugin still remembers.
      const item = index % 2 ? device(`copy ${index}`) : a
      if (index % 2) for (const [path, bytes] of a.vault.bytes) item.vault.set(path, bytes)
      else if (index % 4) item.restart()
      const status = await item.sync("forcePush")
      assert.equal(status, "completed", `${key}: ${item.error}`)
      const reader = device(`reader ${index}`)
      await reader.mustSync()
      assert.deepEqual([...reader.vault.bytes.keys()].sort(), [...a.vault.bytes.keys()].sort(), key)
      for (const [path, bytes] of a.vault.bytes) assert.ok(Buffer.from(bytes).equals(reader.vault.bytes.get(path)!), `${key}: ${path}`)
    }
  }))
}

test("a damaged key file or a wrong passphrase stops force push before anything is written", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  await a.mustSync()
  const before = new Map(server.objects)
  const b = device("b", { passphrase: "wrong" })
  b.write("b.md", "b")
  assert.equal(await b.sync("forcePush"), "failed")
  assert.deepEqual(new Map(server.objects), before)
  damage(server, keysIn(server, "config")[0]!, "truncated")
  const damaged = new Map(server.objects)
  a.restart()
  assert.equal(await a.sync("forcePush"), "failed")
  assert.deepEqual(new Map(server.objects), damaged)
}))

test("force push sends only what is really lost", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("note.md", "n")
  await a.mustSync()
  for (const [index, name] of ["one.bin", "two.bin"].entries()) {
    a.vault.set(name, noise(6 * MIB, index + 11))
    a.runtime.enqueueModify(name, a.vault.mtime)
    await a.mustSync()
  }
  const sentBy = async (run: () => Promise<void>): Promise<number> => {
    const before = a.connection.metrics.bytesSent
    await run()
    return a.connection.metrics.bytesSent - before
  }
  assert.ok(await sentBy(() => a.mustSync("forcePush")) < 100_000)
  const largest = [...server.objects].sort((x, y) => y[1].bytes.length - x[1].bytes.length)[0]!
  server.objects.delete(largest[0])
  const sent = await sentBy(() => a.mustSync("forcePush"))
  assert.ok(sent > 5 * MIB && sent < 9 * MIB, `${sent} bytes`)
}))

test("repairing never makes another device delete a file that only it still has", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "n")
  await a.mustSync()
  await b.mustSync()
  const before = new Set(server.objects.keys())
  b.vault.set("private.bin", noise(3 * MIB, 21))
  b.runtime.enqueueModify("private.bin", b.vault.mtime)
  await b.mustSync()
  const pack = [...server.objects].filter(([key]) => !before.has(key)).sort((x, y) => y[1].bytes.length - x[1].bytes.length)[0]![0]
  // The metadata of that sync is in the same pack; replace it so that only the content is lost.
  b.write("note.md", "n2")
  await b.mustSync()
  server.objects.delete(pack)
  await a.mustSync("forcePush") // Device a never received private.bin.
  await b.mustSync()
  assert.ok(b.vault.bytes.has("private.bin"))
  const c = device("c")
  await c.mustSync()
  assert.ok(c.vault.bytes.has("private.bin"))
}))

test("normal sync says that storage is damaged and changes nothing", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  await a.mustSync()
  for (const key of keysIn(server, "objects")) damage(server, key, "overwritten")
  const b = device("b")
  b.write("b.md", "b")
  assert.equal(await b.sync(), "failed")
  assert.match(b.error, /missing or damaged.*Files on this device are safe.*Force Push/u)
  assert.deepEqual(b.text, { "b.md": "b" })
}))

test("a cleanup preview is not applied to storage that was replaced meanwhile", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    const a = device("a")
    for (let index = 0; index < 4; index++) {
      a.write("one.md", `${index}`)
      await a.mustSync()
      time += 5 * DAY
    }
    const plan = await a.remote.planCleanup(1)
    assert.ok(plan.expiredGenerations.includes(1))
    server.objects.clear()
    const b = device("b")
    b.write("b.md", "b")
    await b.mustSync()
    const objects = [...server.objects.keys()].sort()
    await assert.rejects(a.remote.applyCleanup(plan), /nothing was removed/u)
    assert.deepEqual([...server.objects.keys()].sort(), objects)
  }, () => time)
})

test("cleanup works while storage is full, without trusting the device clock", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    const a = device("a")
    for (let index = 0; index < 4; index++) {
      a.write("one.md", `${index}`)
      await a.mustSync()
      time += 5 * DAY
    }
    server.options.fault = ({ method }) => method === "PUT" ? "full" : undefined
    a.write("one.md", "last")
    assert.equal(await a.sync(), "failed")
    assert.match(a.error, /Storage is full/u)
    const plan = await a.remote.planCleanup(1)
    // The newest object is 5 days old, but nothing says so: only what is certain is removed.
    assert.deepEqual(plan.expiredGenerations, [1, 2])
    assert.ok(plan.objectKeys.length > 0)
    assert.deepEqual(plan.repackObjects, [])
    await a.remote.applyCleanup(plan)
    delete server.options.fault
    await a.mustSync()
    const b = device("b")
    await b.mustSync()
    assert.deepEqual(b.text, { "one.md": "last" })
  }, () => time)
})

test("a run can publish in several steps, so an upload longer than six hours completes", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (_server, device) => {
    const remote = new ObjectStoreRemote(device("a").store(async request => {
      if (request.method === "PUT" && request.body!.byteLength > 4 * MIB) time += HOUR
      return fetchTransport(request)
    }), { passphrase: "correct horse", metrics: new V4TransportMetrics(), kdfIterations: 1_000, now: () => time })
    remote.setV4AbortSignal(new AbortController().signal)
    let head: string | undefined
    let entries: Array<{ path: string; mode: "100644"; type: "blob"; sha: string }> = []
    let steps = 0
    const publish = async (): Promise<void> => {
      const tree = await remote.createGitTree(entries, head)
      const commit = await remote.createGitCommit(`step ${++steps}`, tree, head ? [head] : [])
      await (head ? remote.updateGitRef(commit, head) : remote.createGitRef(commit))
      head = commit
      entries = []
      // Each step is what a new device would see.
      const reader = new SnapshotRepository(device("r").store(), await openRepositoryKeys(device("r").store(), "correct horse"), { now: () => time })
      await reader.refresh()
      let files = 0
      await reader.readFiles([...reader.records.keys()], () => { files++ })
      assert.equal(files, uploaded)
    }
    let uploaded = 0
    const startedAt = time
    for (let index = 0; index < 24; index++) {
      const bytes = noise(3 * MIB, index + 31)
      const { sha } = await remote.putContent({ size: bytes.byteLength, async *chunks() { yield bytes } })
      entries.push({ path: `film${index}.bin`, mode: "100644", type: "blob", sha })
      uploaded++
      if (remote.publishDue) await publish()
    }
    if (entries.length > 0) await publish()
    assert.ok(time - startedAt > 7 * HOUR && steps > 2, `${(time - startedAt) / HOUR} hours, ${steps} steps`)
  }, () => time)
})

test("content staged long before the commit that uses it is refused", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (_server, device) => {
    const { remote } = device("a")
    const [early, late] = [await remote.createGitBlob(enc("early")), await remote.createGitBlob(enc("late"))]
    const file = (path: string, sha: string) => ({ path, mode: "100644" as const, type: "blob" as const, sha })
    const first = await remote.createGitTree([file("early", early)])
    await remote.createGitRef(first)
    time += 5 * HOUR
    const second = await remote.createGitTree([file("new", await remote.createGitBlob(enc("new")))], first)
    await remote.updateGitRef(second, first)
    time += 2 * HOUR
    const third = await remote.createGitTree([file("late", late)], second)
    await assert.rejects(remote.updateGitRef(third, second), /too old to publish/u)
  }, () => time)
})

/** Storage written by the plugin before the index was compressed; see the comment inside the file. */
async function loadFormat1(server: FakeS3): Promise<void> {
  const { objects } = JSON.parse(await readFile(path.join(process.cwd(), "tests/object-store/fixtures/format-1.json"), "utf8")) as { objects: Record<string, string> }
  for (const [key, value] of Object.entries(objects)) server.objects.set(key, { bytes: Buffer.from(value, "base64"), modified: Date.UTC(2026, 0, 1) })
}

test("storage of the first format stays readable, writable for older versions, repairable and cleanable", async () => {
  let time = Date.UTC(2026, 0, 2)
  await withServer(async (server, device) => {
    await loadFormat1(server)
    const config = server.objects.get(keysIn(server, "config")[0]!)!.bytes.toString()
    const a = device("a")
    await a.mustSync()
    assert.deepEqual(a.text, { "Notes/one.md": "second", "ไทย.md": "สอง" })
    const history = await a.runtime.createHistoryService()
    assert.equal((await history.listCommits()).items.length, 2)
    a.write("new.md", "x")
    await a.mustSync()
    await a.mustSync("forcePush")

    // An older version refuses or misreads anything that is not plain JSON.
    const keys = await openRepositoryKeys(a.store(), "correct horse")
    const head = server.objects.get(keysIn(server, "heads")[0]!)!.bytes
    const generation = keysIn(server, "heads").length
    const json = new TextDecoder().decode(await decryptV4Payload(keys.indexKey, head, { kind: "head", aad: `object-store:${keys.repoId}:${generation}` }))
    assert.equal((JSON.parse(json) as { version: number }).version, 2)
    assert.equal(server.objects.get(keysIn(server, "config")[0]!)!.bytes.toString(), config)

    server.objects.delete(keysIn(server, "objects")[0]!)
    await a.mustSync("forcePush")
    const b = device("b")
    await b.mustSync()
    assert.deepEqual(b.text, a.text)
    time += 40 * DAY
    a.write("new.md", "y")
    await a.mustSync()
    time += 2 * DAY
    const store = a.store()
    const cleaner = new SnapshotRepository(store, keys, { now: () => time })
    const plan = await planCleanup(store, cleaner, { historyDays: 1 })
    assert.ok(plan.expiredGenerations.includes(1) && plan.objectKeys.length > 0)
    await applyCleanup(store, plan)
    const c = device("c")
    await c.mustSync()
    assert.deepEqual(c.text, a.text)
  }, () => time)
})

test("storage of a newer format is refused with a clear message, also by force push", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("one.md", "1")
  await a.mustSync()
  const [key] = keysIn(server, "config")
  const object = server.objects.get(key!)!
  server.objects.set(key!, { ...object, bytes: Buffer.from(object.bytes.toString().replace('"version":2', '"version":3')) })
  const before = new Map(server.objects)
  for (const operation of ["manualSync", "forcePush"] as const) {
    const b = device("b")
    b.write("b.md", "b")
    assert.equal(await b.sync(operation), "failed")
    assert.match(b.error, /newer version of the plugin/u)
  }
  assert.deepEqual(new Map(server.objects), before)
  // Claiming the older format does not work either: the passphrase covers it.
  server.objects.set(key!, { ...object, bytes: Buffer.from(object.bytes.toString().replace(/"version":2,|"foreignHeads":0,/gu, found => found.startsWith('"v') ? '"version":1,' : "")) })
  const c: Device = device("c")
  assert.equal(await c.sync(), "failed")
  assert.match(c.error, /config was modified/u)
}))

test("the index is stored compressed", () => withServer(async (server, device) => {
  const a = device("a")
  for (let index = 0; index < 1_000; index++) a.write(`Area ${index % 20}/Project notes/some usual note title ${index}.md`, `note ${index}`)
  await a.mustSync()
  const { records } = await (async () => {
    const repository = new SnapshotRepository(a.store(), await openRepositoryKeys(a.store(), "correct horse"))
    await repository.refresh()
    return repository
  })()
  const plain = JSON.stringify([...records.values()]).length
  const packs = new Set([...records.values()].flatMap(record => record.chunks.map(chunk => `repo/objects/${chunk.object}`)))
  const index = keysIn(server, "objects").filter(key => !packs.has(key)).reduce((sum, key) => sum + server.objects.get(key)!.bytes.length, 0)
  assert.ok(index < plain / 2.5, `${index} of ${plain} bytes`)
}))
