import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Notice } from "obsidian"
import { V4CancelledError } from "../../src/lib/v4/cancellation"
import { decryptV4Payload } from "../../src/lib/v4/crypto"
import { openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { ObjectStoreRemote } from "../../src/lib/object-store/object-store-remote"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import { SnapshotRepository } from "../../src/lib/object-store/snapshot-repository"
import { V4TransportMetrics } from "../../src/lib/v4/transport-metrics"
import { fetchTransport, type FakeS3 } from "./fake-s3"
import { enc, onPublish, withServer, type Device } from "./runtime-device"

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

/** Like closing Obsidian while the second received file is written. */
function interruptAfterOneFile(device: Device): void {
  const create = device.vault.createBinary.bind(device.vault)
  let files = 0
  device.vault.createBinary = async (path, value) => {
    if (++files === 2) {
      device.vault.createBinary = create
      throw new Error("closed")
    }
    return create(path, value)
  }
}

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
      // Altered content shows only when it is read; the device that notices tells the others through storage.
      if (kind === "overwritten") await device(`witness ${index}`).sync()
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
  const received = a.connection.metrics.bytesReceived
  assert.ok(await sentBy(() => a.mustSync("forcePush")) < 100_000)
  assert.ok(a.connection.metrics.bytesReceived - received < 100_000) // 12 MiB are stored.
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

test("the full check finds altered content, names the files, and the next force push repairs it", () => withServer(async (server, device) => {
  const a = device("a")
  a.write("note.md", "n")
  await a.mustSync()
  const before = new Set(server.objects.keys())
  a.vault.set("film.bin", noise(10 * MIB, 41))
  a.runtime.enqueueModify("film.bin", a.vault.mtime)
  await a.mustSync()
  const progress: number[][] = []
  assert.deepEqual(await a.runtime.checkStorage({ onProgress: (done, total) => { progress.push([done, total]) } }),
    { ok: true, message: "All stored content was read and is intact: 2 files." })
  assert.ok(progress.length > 1 && progress.every(([done, total], index) => done! <= total! && done! > (progress[index - 1]?.[0] ?? 0)))
  assert.equal(progress.at(-1)![0], progress.at(-1)![1])

  const packs = [...server.objects].filter(([key]) => !before.has(key)).sort((x, y) => y[1].bytes.length - x[1].bytes.length)
  damage(server, packs[0]![0], "overwritten")
  Notice.messages.length = 0
  await a.mustSync("forcePush")
  assert.match(Notice.messages.join("\n"), /checked for missing and shortened data\. Only the full storage check also finds altered data/u)

  const controller = new AbortController()
  await assert.rejects(a.runtime.checkStorage({ signal: controller.signal, onProgress: () => controller.abort() }), V4CancelledError)
  const found = await a.runtime.checkStorage()
  assert.equal(found.ok, false)
  assert.match(found.message, /1 file \(film\.bin\).*Use Force Push/u)
  a.restart() // Only storage remembers it now.
  assert.equal(keysIn(server, "reports").length, 1)
  server.objects.set("repo/reports/" + packs[1]![0].split("/").at(-1)!, server.objects.get(keysIn(server, "reports")[0]!)!)
  await a.mustSync("forcePush")
  assert.equal((await a.runtime.checkStorage()).ok, true)
  assert.deepEqual(keysIn(server, "reports"), [])
  // A report about content that turns out to be good ends without uploading anything.
  const good = [...server.objects].filter(([key]) => key.includes("/objects/")).sort((x, y) => y[1].bytes.length - x[1].bytes.length)[0]!
  server.objects.set(good[0].replace("/objects/", "/reports/"), good[1])
  a.restart()
  await a.mustSync("forcePush")
  assert.ok(a.connection.metrics.bytesSent < 100_000)
  assert.deepEqual(keysIn(server, "reports"), [])
  const b = device("b")
  await b.mustSync()
  assert.ok(Buffer.from(a.vault.bytes.get("film.bin")!).equals(b.vault.bytes.get("film.bin")!))
}))

test("content that arrived in a failed or stopped sync is not sent again", () => withServer(async (server, device) => {
  for (const event of ["answers are lost", "one upload fails while others run"] as const) {
    let packs = 0
    let isFailing = true
    const a = device(event, {
      transport: async request => {
        if (!isFailing || request.method !== "PUT" || !request.url.includes("/objects/") || (request.body?.byteLength ?? 0) < MIB) return fetchTransport(request)
        if (event === "answers are lost") {
          await fetchTransport(request)
          throw new Error("network")
        }
        if (++packs === 1 || request.url === failing) {
          failing = request.url
          throw new Error("network")
        }
        await new Promise(resolve => setTimeout(resolve, 500))
        return fetchTransport(request)
      },
    })
    let failing = ""
    a.write("note.md", event)
    await a.mustSync()
    a.vault.set("film.bin", noise(20 * MIB, event.length))
    a.runtime.enqueueModify("film.bin", a.vault.mtime)
    assert.equal(await a.sync(), "failed")
    isFailing = false
    const before = a.connection.metrics.bytesSent
    await a.mustSync()
    const sent = a.connection.metrics.bytesSent - before
    assert.ok(sent < 14 * MIB, `${event}: ${sent}`) // One full pack arrived. The rest is 12 to 13 MiB.
    server.objects.clear()
  }
}))

test("an interrupted force push leaves a report about missing content", () => withServer(async (server, device) => {
  let isOffline = false
  const a = device("a", { transport: onPublish(send => isOffline ? Promise.reject(new Error("network")) : send()) })
  a.write("note.md", "n")
  await a.mustSync()
  const before = new Set(server.objects.keys())
  a.vault.set("film.bin", noise(9 * MIB, 71))
  a.runtime.enqueueModify("film.bin", a.vault.mtime)
  await a.mustSync()
  server.objects.delete([...server.objects].filter(([key]) => !before.has(key)).sort((x, y) => y[1].bytes.length - x[1].bytes.length)[0]![0])
  isOffline = true
  assert.equal(await a.sync("forcePush"), "failed")
  isOffline = false
  assert.equal(keysIn(server, "reports").length, 1)
  a.restart()
  Notice.messages.length = 0
  await a.mustSync()
  assert.match(Notice.messages.join("\n"), /missing or damaged, so new devices.*film\.bin/u)
  await a.mustSync("forcePush")
  assert.deepEqual(keysIn(server, "reports"), [])
}))

test("known damage is told once, and force push names the files that it has to leave out", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "n")
  await a.mustSync()
  await b.mustSync()
  for (let index = 0; index < 5; index++) {
    b.vault.set(`film ${index}.bin`, noise(100_000, 50 + index))
    b.runtime.enqueueModify(`film ${index}.bin`, b.vault.mtime)
  }
  const before = new Set(server.objects.keys())
  await b.mustSync()
  const pack = [...server.objects].filter(([key]) => !before.has(key)).sort((x, y) => y[1].bytes.length - x[1].bytes.length)[0]![0]
  // The files come first; the file list after them stays intact.
  const stored = server.objects.get(pack)!
  server.objects.set(pack, { ...stored, bytes: Buffer.concat([noise(500_000, 60), stored.bytes.subarray(500_000)]) })
  assert.equal(await device("c").sync(), "failed")

  const damageNotices = (): string[] => Notice.messages.filter(message => message.includes("missing or damaged, so new devices"))
  Notice.messages.length = 0
  b.restart()
  for (const value of ["n3", "n4"]) {
    b.write("note.md", value)
    await b.mustSync()
  }
  assert.equal(damageNotices().length, 1)
  assert.match(damageNotices()[0]!, /up to 5 files \(film 0\.bin, film 1\.bin, film 2\.bin and 2 more\)/u)

  await a.mustSync("forcePush")
  assert.match(Notice.messages.join("\n"), /5 files left out.*: film 0\.bin, film 1\.bin, film 2\.bin and 2 more\./u)
  await b.mustSync()
  const d = device("d")
  await d.mustSync()
  assert.deepEqual([...d.vault.bytes.keys()].filter(name => name.startsWith("film")).sort(), [0, 1, 2, 3, 4].map(index => `film ${index}.bin`))
  assert.deepEqual(d.vault.bytes, b.vault.bytes);
}))

for (const event of ["emptied", "recreated by another device"] as const) for (const pushes of [false, true]) for (const operation of ["manualSync", "forcePush", "forcePull"] as const) {
  test(`${operation} works after ${pushes ? "sending and " : ""}receiving was interrupted and storage was ${event}`, () => withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    a.write("own.md", "a")
    await a.mustSync()
    await b.mustSync()
    b.write("own.md", "a, changed by b")
    for (let index = 0; index < 3; index++) b.write(`n${index}.md`, `b${index}`)
    await b.mustSync()
    if (pushes) a.write("mine.md", "m")
    interruptAfterOneFile(a)
    assert.equal(await a.sync(), "failed")
    a.restart()
    const ours = { ...a.text }
    server.objects.clear()
    if (event !== "emptied") {
      b.write("b2.md", "x")
      await b.mustSync()
    }
    // There is nothing to pull from empty storage, but this must not block anything either.
    const status = await a.sync(operation)
    if (operation === "forcePull" && event === "emptied") assert.match(a.error, /Force Push is required/u)
    else assert.equal(status, "completed", a.error)
    if (operation !== "forcePull") for (const value of Object.values(ours)) assert.ok(Object.values(a.text).includes(value), `${value} in ${JSON.stringify(a.text)}`)
    for (const item of [a, b, a, device("c")]) await item.mustSync()
    assert.deepEqual(b.text, a.text)
  }))
}

test("force push works when the metadata was lost after an interrupted sync", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("own.md", "a")
  await a.mustSync()
  await b.mustSync()
  for (let index = 0; index < 3; index++) b.write(`n${index}.md`, `b${index}`)
  await b.mustSync()
  interruptAfterOneFile(a)
  assert.equal(await a.sync(), "failed")
  a.restart()
  for (const key of keysIn(server, "objects")) server.objects.delete(key)
  Notice.messages.length = 0
  await a.mustSync("forcePush")
  assert.match(Notice.messages.join("\n"), /storage now holds exactly the files of this device/u)
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, { "own.md": "a", "n0.md": "b0", "n1.md": "b1", "n2.md": "b2" })
  assert.deepEqual(b.text, a.text)
}))

test("a wrong passphrase or an unreachable server never ends an unfinished sync", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("own.md", "a")
  await a.mustSync()
  await b.mustSync()
  for (let index = 0; index < 3; index++) b.write(`n${index}.md`, `b${index}`)
  await b.mustSync()
  interruptAfterOneFile(a)
  assert.equal(await a.sync(), "failed")
  const receipts = JSON.stringify([...a.vault.data].filter(([path]) => path.includes("recovery")))
  a.restart("wrong")
  assert.equal(await a.sync(), "failed")
  a.restart()
  for (const fault of ["webpage", "no-bucket", "full", "error"] as const) {
    server.options.fault = () => fault
    assert.equal(await a.sync(), "failed")
  }
  delete server.options.fault
  assert.equal(JSON.stringify([...a.vault.data].filter(([path]) => path.includes("recovery"))), receipts)
  await a.mustSync()
  assert.deepEqual(a.text, b.text)
}))

test("storage replaced at any moment of the upload is noticed before publishing", async () => {
  for (const event of ["emptied", "recreated"] as const) for (let at = 1, reached = true; reached; at++) await withServer(async (server, device) => {
    let writes = -1
    const b = device("b")
    const a = device("a", {
      transport: async request => {
        if (writes >= 0 && request.method === "PUT" && request.url.includes("/objects/") && ++writes === at) {
          writes = -1
          server.objects.clear()
          if (event === "recreated") await b.mustSync()
        }
        return fetchTransport(request)
      },
    })
    a.write("1.md", "1")
    await a.mustSync()
    await b.mustSync()
    a.write("1.md", "1a")
    a.write("2.md", "2")
    writes = 0
    const status = await a.sync()
    reached = writes < 0
    writes = -1
    if (status !== "completed") await a.mustSync()
    for (const item of [b, a, b]) await item.mustSync()
    const c = device("c")
    await c.mustSync()
    assert.deepEqual([b.text, c.text], [a.text, a.text])
    assert.ok(Object.values(a.text).includes("1a") && Object.values(a.text).includes("2"))
  })
})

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
