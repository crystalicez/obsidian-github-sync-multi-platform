import assert from "node:assert/strict"
import test from "node:test"
import { deriveChunkTable, MAX_CHUNK_BYTES, MIN_CHUNK_BYTES, splitChunks } from "../../src/lib/object-store/chunker"
import { createRepositoryKeys, type RepositoryKeys } from "../../src/lib/object-store/envelope"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { SnapshotHeadChangedError, SnapshotRepository, type SnapshotPut } from "../../src/lib/object-store/snapshot-repository"
import type { V4ContentSource } from "../../src/lib/v4/content-source"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"
import { withServer } from "./runtime-device"

const MIB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

/** Repeatable incompressible content. */
function noise(size: number, seed: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(size / 4))
  let state = seed * 2_654_435_761 >>> 0 || 1
  for (let index = 0; index < words.length; index++) {
    state ^= state << 13
    state ^= state >>> 17
    state = (state ^ state << 5) >>> 0
    words[index] = state
  }
  return new Uint8Array(words.buffer, 0, size).slice()
}
const join = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts))
const source = (bytes: Uint8Array, pieces = MIB): V4ContentSource => ({
  size: bytes.byteLength,
  async *chunks() { for (let offset = 0; offset < bytes.byteLength; offset += pieces) yield bytes.subarray(offset, offset + pieces) },
})
const put = (path: string, bytes: Uint8Array): SnapshotPut => ({ path, size: bytes.byteLength, mtime: 1, read: async () => bytes })
const same = (a: Uint8Array | undefined, b: Uint8Array): void => assert.ok(a && Buffer.from(a).equals(Buffer.from(b)), "content differs")

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
  const result: Uint8Array[] = []
  for await (const chunk of chunks) result.push(chunk)
  return result
}

interface World {
  server: FakeS3
  clock: { time: number }
  keys: RepositoryKeys
  open(transport?: HttpTransport): { store: S3ObjectStore; repository: SnapshotRepository }
}
async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const clock = { time: Date.UTC(2026, 0, 1) }
  const server = await startFakeS3({ now: () => clock.time })
  try {
    const open = (transport: HttpTransport = fetchTransport): S3ObjectStore => new S3ObjectStore({
      endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "repo", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    }, transport, { sleep: async () => undefined, now: () => clock.time })
    const keys = await createRepositoryKeys(open(), "pass", 1_000)
    await run({ server, clock, keys, open: transport => {
      const store = open(transport)
      return { store, repository: new SnapshotRepository(store, keys, { now: () => clock.time }) }
    } })
  } finally { await server.close() }
}
const read = async (repository: SnapshotRepository, path: string, local?: Uint8Array): Promise<Uint8Array> =>
  join(...await collect(repository.readContent(repository.records.get(path)!, local && source(local))))

test("chunks depend only on content, stay in bounds and survive insertions", async () => {
  const table = await deriveChunkTable(noise(32, 1))
  const file = noise(24 * MIB, 2)
  const expected = await collect(splitChunks(source(file), table))
  same(join(...expected), file)
  for (const chunk of expected.slice(0, -1)) assert.ok(chunk.byteLength > MIN_CHUNK_BYTES && chunk.byteLength <= MAX_CHUNK_BYTES)
  assert.ok(expected.length >= 10 && expected.length <= 50, `${expected.length} chunks`)
  for (const pieces of [77_777, 9 * MIB]) {
    assert.deepEqual((await collect(splitChunks(source(file, pieces), table))).map(chunk => chunk.byteLength), expected.map(chunk => chunk.byteLength))
  }
  const known = new Set(expected.map(chunk => Buffer.from(chunk).toString("latin1")))
  const edited = join(file.subarray(0, 10 * MIB), noise(100, 3), file.subarray(10 * MIB))
  const fresh = (await collect(splitChunks(source(edited), table))).filter(chunk => !known.has(Buffer.from(chunk).toString("latin1")))
  assert.ok(fresh.length >= 1 && fresh.length <= 3, `${fresh.length} new chunks`)
  // Another repository cuts the same file elsewhere, so sizes do not identify it.
  const other = await collect(splitChunks(source(file), await deriveChunkTable(noise(32, 9))))
  assert.notDeepEqual(other.map(chunk => chunk.byteLength), expected.map(chunk => chunk.byteLength))

  assert.deepEqual(await collect(splitChunks(source(new Uint8Array()), table)), [])
  same(join(...await collect(splitChunks(source(new Uint8Array(9 * MIB)), table))), new Uint8Array(9 * MIB))
  for (const size of [file.byteLength - 1, file.byteLength + 1]) {
    await assert.rejects(collect(splitChunks({ ...source(file), size }, table)), /while it was being read/u)
  }
})

test("editing a large file transfers only the changed part in both directions", () => withWorld(async ({ open }) => {
  const a = open()
  const b = open()
  const original = noise(40 * MIB, 4)
  await a.repository.commit({ puts: [put("book.pdf", original)] })
  await b.repository.refresh()
  same(await read(b.repository, "book.pdf"), original)

  const edited = join(original.subarray(0, 20 * MIB), noise(500, 5), original.subarray(20 * MIB), noise(5_000, 6))
  let before = a.store.metrics.bytesSent
  await a.repository.commit({ puts: [put("book.pdf", edited)] })
  assert.ok(a.store.metrics.bytesSent - before < 12 * MIB, `${a.store.metrics.bytesSent - before} bytes sent`)
  await b.repository.refresh()
  before = b.store.metrics.bytesReceived
  same(await read(b.repository, "book.pdf", original), edited)
  assert.ok(b.store.metrics.bytesReceived - before < 12 * MIB, `${b.store.metrics.bytesReceived - before} bytes received`)

  // A copy or a move costs no content at all.
  before = a.store.metrics.bytesSent
  await a.repository.commit({ puts: [put("copy.pdf", edited)], deletes: ["book.pdf"] })
  assert.ok(a.store.metrics.bytesSent - before < 100_000)
  await b.repository.refresh()
  same(await read(b.repository, "copy.pdf"), edited)
}))

test("a local copy that is wrong, unreadable or changing never affects the result", () => withWorld(async ({ open }) => {
  const { repository } = open()
  const file = noise(20 * MIB, 7)
  await repository.commit({ puts: [put("f", file)] })
  const record = repository.records.get("f")!
  const swapped = join(file.subarray(10 * MIB), file.subarray(0, 10 * MIB))
  let reads = 0
  const changing: V4ContentSource = { ...source(file), chunks: () => source(reads++ === 0 ? file : noise(20 * MIB, 8)).chunks(MIB) }
  const broken: V4ContentSource = { size: 5, chunks: () => { throw new Error("locked") } }
  let passes = 0
  const failing: V4ContentSource = {
    size: file.byteLength,
    async *chunks() {
      const second = passes++ > 0
      for (let offset = 0; offset < file.byteLength; offset += MIB) {
        if (second && offset > 8 * MIB) throw new Error("removed")
        yield file.subarray(offset, offset + MIB)
      }
    },
  }
  for (const local of [source(noise(MIB, 1)), source(swapped), changing, broken, failing]) {
    same(join(...await collect(repository.readContent(record, local))), file)
  }
  assert.ok(reads === 2 && passes === 2)
  // Stopping early must not leave an unhandled rejection or a hanging download.
  for await (const chunk of repository.readContent(record)) { assert.ok(chunk.byteLength > 0); break }
}))

test("damaged or exchanged chunks are never returned", () => withWorld(async ({ server, open }) => {
  const { repository } = open()
  await repository.commit({ puts: [put("a", noise(5 * MIB, 11)), put("b", noise(5 * MIB, 12))] })
  const [a, b] = ["a", "b"].map(path => repository.records.get(path)!)
  const exchanged = { ...a!, chunks: [{ ...b!.chunks[0]!, hash: a!.chunks[0]!.hash }, ...a!.chunks.slice(1)] }
  await assert.rejects(collect(repository.readContent(exchanged)))
  const object = server.objects.get(`repo/objects/${a!.chunks[1]!.object}`)!
  object.bytes[a!.chunks[1]!.offset + 100]! ^= 1
  await assert.rejects(collect(repository.readContent(a!)))
  await assert.rejects(repository.readFiles(["a"], () => undefined))
}))

test("an interrupted upload continues without sending finished parts again", () => withWorld(async ({ clock, open }) => {
  let allowed = 3
  const { store, repository } = open(async request => {
    if (request.method === "PUT" && request.url.includes("/objects/") && allowed-- <= 0) throw new Error("offline")
    return fetchTransport(request)
  })
  const file = noise(64 * MIB, 13)
  await assert.rejects(repository.commit({ puts: [put("big", file)] }), /offline/u)
  allowed = Number.POSITIVE_INFINITY
  const before = store.metrics.bytesSent
  await repository.commit({ puts: [put("big", file)] })
  assert.ok(store.metrics.bytesSent - before < 48 * MIB)
  same(await read(repository, "big"), file)

  // Once those parts could have been cleaned up, they are sent again.
  await repository.commit({ deletes: ["big"] })
  clock.time += 7 * 60 * 60 * 1000
  const late = store.metrics.bytesSent
  await repository.commit({ puts: [put("big", file)] })
  assert.ok(store.metrics.bytesSent - late > 60 * MIB)
}))

test("a device that was offline does not refer to parts that expired meanwhile", () => withWorld(async ({ clock, open }) => {
  const a = open()
  const offline = open()
  const file = noise(3 * MIB, 14)
  await a.repository.commit({ puts: [put("old", file)] })
  await offline.repository.refresh()
  await a.repository.commit({ deletes: ["old"], puts: [put("new", noise(10, 1))] })
  clock.time += 40 * DAY
  const plan = await planCleanup(a.store, a.repository, { historyDays: 1 })
  assert.ok(plan.objectKeys.length > 0)
  await applyCleanup(a.store, plan)
  await offline.repository.commit({ puts: [put("again", file)] })
  await a.repository.refresh()
  same(await read(a.repository, "again"), file)
}))

test("repacking makes the space of mostly dead packs removable and keeps every kept snapshot exact", () => withWorld(async ({ clock, open }) => {
  let id = 0
  const repack = async (device: ReturnType<typeof open>, objects: readonly string[]): Promise<number> =>
    device.repository.repack(new Set(objects), (++id).toString(16).padStart(32, "0"), "repack")
  const a = open()
  const model = new Map<string, Uint8Array>()
  for (let index = 0; index < 60; index++) model.set(`n${index}`, noise(100_000, 100 + index))
  await a.repository.commit({ puts: [...model].map(([path, bytes]) => put(path, bytes)) })
  for (let index = 0; index < 60; index++) if (index % 6 !== 0) model.delete(`n${index}`)
  await a.repository.commit({ deletes: Array.from({ length: 60 }, (_, index) => `n${index}`).filter(path => !model.has(path)) })
  const beforeRepack = a.repository.generation

  // While old history needs a pack, nothing in it is dead.
  assert.deepEqual((await planCleanup(a.store, a.repository, { historyDays: 7 })).repackObjects, [])
  clock.time += 10 * DAY
  const plan = await planCleanup(a.store, a.repository, { historyDays: 7 })
  assert.ok(plan.repackObjects.length === 1 && plan.repackReclaimableBytes > 4_000_000 && plan.repackBytes < 1_100_000, JSON.stringify(plan))
  await applyCleanup(a.store, plan)
  const b = open()
  await b.repository.refresh()
  const pending = await b.repository.prepare({ puts: [put("b", noise(10, 3))] })
  assert.equal(await repack(a, plan.repackObjects), plan.repackBytes)
  assert.equal(a.repository.generation, beforeRepack + 1)
  await b.repository.publish(pending)
  model.set("b", noise(10, 3))
  await a.repository.refresh()

  for (const [path, bytes] of model) same(await read(a.repository, path), bytes)
  const old = await a.repository.loadSnapshot(beforeRepack)
  await a.repository.readFiles([...old.keys()], (record, bytes) => same(bytes, model.get(record.path)!), old)
  // Nothing more to gain, so a second run would not rewrite again.
  assert.deepEqual((await planCleanup(a.store, a.repository, { historyDays: 7 })).repackObjects, [])
  clock.time += 8 * DAY
  const last = await planCleanup(a.store, a.repository, { historyDays: 7 })
  assert.ok(last.deletableBytes > 5_900_000)
  await applyCleanup(a.store, last)
  const fresh = open()
  await fresh.repository.refresh()
  for (const [path, bytes] of model) same(await read(fresh.repository, path), bytes)
  assert.ok((await a.store.list("objects/")).reduce((sum, entry) => sum + entry.size, 0) < 1_200_000)
}))

test("repacking loses to a commit made at the same time and refuses damaged data", () => withWorld(async ({ server, clock, open }) => {
  const b = open()
  let meanwhile: (() => Promise<void>) | undefined
  const a = open(async request => {
    if (request.method === "PUT" && request.url.includes("/heads/")) { const run = meanwhile; meanwhile = undefined; await run?.() }
    return fetchTransport(request)
  })
  await a.repository.commit({ puts: [put("keep", noise(1_000, 1)), put("gone", noise(50_000, 2))] })
  await a.repository.commit({ deletes: ["gone"] })
  clock.time += 5 * DAY
  await b.repository.refresh()
  const { repackObjects } = await planCleanup(a.store, a.repository, { historyDays: 1 })
  assert.equal(repackObjects.length, 1)
  meanwhile = () => b.repository.commit({ puts: [put("keep", noise(1_000, 9))] })
  await assert.rejects(a.repository.repack(new Set(repackObjects), "a".repeat(32), "repack"), SnapshotHeadChangedError)
  await a.repository.refresh()
  same(await read(a.repository, "keep"), noise(1_000, 9))

  const chunk = a.repository.records.get("keep")!.chunks[0]!
  server.objects.get(`repo/objects/${chunk.object}`)!.bytes[chunk.offset + 50]! ^= 1
  const generation = a.repository.generation
  await assert.rejects(a.repository.repack(new Set([chunk.object]), "b".repeat(32), "repack"))
  assert.equal(a.repository.generation, generation)
}))

test("random edits, copies, cleanups and repacks on several devices keep every kept snapshot readable", () => withWorld(async ({ clock, open }) => {
  let seed = Number(process.env["SYNC_TEST_SEED"] ?? 20261228)
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
    return Math.floor(seed / 0x80000000 * limit)
  }
  const devices = [open(), open(), open()]
  const history = new Map<number, Map<string, Uint8Array>>()
  let model = new Map<string, Uint8Array>()
  let repacks = 0
  for (let step = 1; step <= 120; step++) {
    const device = devices[random(3)]!
    await device.repository.refresh()
    const paths = [...model.keys()]
    const path = `${random(14)}`
    const action = random(10)
    if (step % 20 === 0) {
      const historyDays = 1 + random(4)
      const plan = await planCleanup(device.store, device.repository, { historyDays })
      if (random(4) > 0) clock.time += random(3) * DAY // The preview may stay open for days.
      await applyCleanup(device.store, plan)
      for (const generation of [...history.keys()]) if (generation < plan.oldestRetainedGeneration) history.delete(generation)
      await device.repository.refresh()
      if (await device.repository.repack(new Set(plan.repackObjects), step.toString(16).padStart(32, "0"), "repack") > 0) repacks++
      history.set(device.repository.generation, model)
      for (const [generation, expected] of [...history].filter(([generation], index) => index === 0 || index % 4 === 0 || generation === device.repository.generation)) {
        const files = await device.repository.loadSnapshot(generation)
        assert.deepEqual([...files.keys()].sort(), [...expected.keys()].sort())
        await device.repository.readFiles([...files.keys()], (record, bytes) => same(bytes, expected.get(record.path)!), files)
      }
    } else {
      const next = new Map(model)
      if (action < 2 && next.delete(path)) await device.repository.commit({ deletes: [path] })
      else {
        const other = next.get(paths[random(paths.length)] ?? "")
        const bytes = action < 5 && other ? other
          : action < 7 && other ? join(noise(random(50), step), other)
            : noise(random(8) === 0 ? 700_000 : 1 + random(60_000), step)
        next.set(path, bytes)
        // Notes synced together share a pack and are replaced at different times.
        for (let extra = random(5); extra > 0; extra--) next.set(`${random(14)}`, noise(1 + random(9_000), step * 100 + extra))
        await device.repository.commit({ puts: [...next].filter(([name, value]) => model.get(name) !== value).map(([name, value]) => put(name, value)) })
      }
      model = next
      history.set(device.repository.generation, model)
    }
    clock.time += random(12) * 60 * 60 * 1000
  }
  // The default seed is known to repack often enough; others may not.
  if (!process.env["SYNC_TEST_SEED"]) assert.ok(repacks >= 3, `${repacks} repacks`)
}))

test("the sync runtime streams a large edit, asks few questions and hides repacking from history", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    const large = noise(30 * MIB, 21)
    a.vault.set("book.pdf", large)
    for (let index = 0; index < 40; index++) a.write(`n${index}.md`, `${index}`.repeat(2_000))
    await a.mustSync()
    await b.mustSync()
    same(b.vault.bytes.get("book.pdf"), large)

    const cost = async (item: typeof a): Promise<{ requests: number; bytes: number }> => {
      const { metrics } = item.connection
      const before = { ...metrics }
      await item.mustSync()
      return { requests: metrics.requests - before.requests, bytes: metrics.bytesSent + metrics.bytesReceived - before.bytesSent - before.bytesReceived }
    }
    assert.equal((await cost(a)).requests, 1)
    a.write("n0.md", "edited")
    assert.equal((await cost(a)).requests, 5) // Looks once more right before publishing.
    assert.equal((await cost(b)).requests, 4)
    const edited = join(noise(50, 22), large, noise(50, 23))
    a.vault.set("book.pdf", edited)
    a.runtime.enqueueModify("book.pdf", a.vault.mtime)
    assert.ok((await cost(a)).bytes < 12 * MIB)
    assert.ok((await cost(b)).bytes < 12 * MIB)
    same(b.vault.bytes.get("book.pdf"), edited)

    for (let index = 1; index < 36; index++) a.remove(`n${index}.md`)
    await a.mustSync()
    time += 40 * DAY
    const plan = await a.remote.planCleanup(30)
    assert.ok(plan.repackObjects.length > 0 && plan.expiredGenerations.length > 0)
    const progress: number[] = []
    await a.remote.applyCleanup(plan, done => progress.push(done))
    assert.equal(progress.at(-1), plan.expiredGenerations.length + plan.objectKeys.length)
    // Both devices accept the rewritten storage as the same content.
    const objects = server.objects.size
    await a.mustSync()
    await b.mustSync()
    assert.equal(server.objects.size, objects)
    assert.deepEqual(b.text, a.text)
    const service = await a.runtime.createHistoryService()
    const { items } = await service.listCommits()
    assert.ok(items.length > 0 && items.every(item => item.source === "plugin"))
    const [latest] = items
    const change = (await service.getCommitChanges(latest!)).find(item => item.path === "n1.md")!
    assert.equal(change.kind, "delete")
    b.write("after.md", "still works")
    await b.mustSync()
    await a.mustSync()
    assert.deepEqual(b.text, a.text)
  }, () => time)
})
