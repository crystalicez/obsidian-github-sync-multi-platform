import assert from "node:assert/strict"
import test from "node:test"
import { createRepositoryKeys, type RepositoryKeys } from "../../src/lib/object-store/envelope"
import { numberedKey } from "../../src/lib/object-store/numbered"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { SnapshotRepository, type SnapshotPut, type SnapshotRecord } from "../../src/lib/object-store/snapshot-repository"
import { boundedMap } from "../../src/lib/v4/bounded-map"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const put = (path: string, value: string): SnapshotPut => ({ path, size: value.length, mtime: 1, read: async () => new TextEncoder().encode(value) })

interface World {
  server: FakeS3
  keys: RepositoryKeys
  clock: { time: number }
  store(transport?: HttpTransport): S3ObjectStore
  device(transport?: HttpTransport): SnapshotRepository
}

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const clock = { time: Date.UTC(2026, 0, 1) }
  const server = await startFakeS3({ now: () => clock.time })
  try {
    const store = (transport: HttpTransport = fetchTransport): S3ObjectStore => new S3ObjectStore({
      endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "repo", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    }, transport, { sleep: async () => undefined, now: () => clock.time })
    const keys = await createRepositoryKeys(store(), "pass", 1_000)
    await run({ server, keys, clock, store, device: transport => new SnapshotRepository(store(transport), keys, { now: () => clock.time }) })
  } finally { await server.close() }
}

async function readAll(repository: SnapshotRepository, files?: ReadonlyMap<string, SnapshotRecord>): Promise<Record<string, string>> {
  const source = files ?? repository.records
  const result: Record<string, string> = {}
  await repository.readFiles([...source.keys()], (record, bytes) => { result[record.path] = new TextDecoder().decode(bytes) }, source)
  return Object.fromEntries(Object.entries(result).sort())
}

const objectKeys = (server: FakeS3): string[] => [...server.objects.keys()].filter(key => key.includes("/objects/")).sort()

test("previewing changes nothing; applying removes only expired history", () => withWorld(async ({ server, clock, store, device }) => {
  const a = device()
  await a.commit({ puts: [put("a.md", "day0"), put("keep.md", "keep")] })
  clock.time += 10 * DAY
  await a.commit({ puts: [put("a.md", "day10")] })
  clock.time += 10 * DAY
  await a.commit({ puts: [put("a.md", "day20")] })
  clock.time += 5 * DAY

  const before = [...server.objects.keys()].sort()
  const plan = await planCleanup(store(), a, { historyDays: 7 })
  assert.deepEqual([...server.objects.keys()].sort(), before)
  // Generation 2 was replaced 5 days ago, so it was still current within the last 7 days.
  assert.equal(plan.oldestRetainedGeneration, 2)
  assert.deepEqual(plan.expiredGenerations, [1])
  assert.deepEqual(plan.objectKeys, []) // Generation 1's pack still holds keep.md.
  assert.ok(plan.fragmentedBytes > 0)

  await applyCleanup(store(), plan)
  assert.deepEqual(await readAll(a, await a.loadSnapshot(2)), { "a.md": "day10", "keep.md": "keep" })
  await assert.rejects(a.loadSnapshot(1), /disappeared/u)

  clock.time += 3 * DAY
  const next = await planCleanup(store(), a, { historyDays: 7 })
  assert.deepEqual(next.expiredGenerations, [2])
  assert.equal(next.objectKeys.length, 1) // The pack that only held day10.
  await applyCleanup(store(), next)
  const fresh = device()
  await fresh.refresh()
  assert.deepEqual(await readAll(fresh), { "a.md": "day20", "keep.md": "keep" })
}))

test("every retained snapshot stays exact across compactions and repeated cleanups", () => withWorld(async ({ server, clock, store, device }) => {
  let seed = Number(process.env["SYNC_TEST_SEED"] ?? 20261227)
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
    return Math.floor(seed / 0x7fffffff * limit) % limit
  }
  const writer = device()
  const model = new Map<string, string>()
  const history = new Map<number, Record<string, string>>()
  for (let step = 1; step <= 75; step++) {
    const path = `${random(12)}.md`
    if (model.has(path) && random(4) === 0) {
      model.delete(path)
      await writer.commit({ deletes: [path] })
    } else {
      model.set(path, `${path}@${step}`)
      await writer.commit({ puts: [put(path, `${path}@${step}`)] })
    }
    history.set(writer.generation, Object.fromEntries([...model].sort()))
    clock.time += random(20) * HOUR
    if (step % 25 !== 0) continue

    const historyDays = 1 + random(20)
    const plan = await planCleanup(store(), writer, { historyDays })
    await applyCleanup(store(), plan)
    const retained = [...history].filter(([generation]) => generation >= plan.oldestRetainedGeneration)
    assert.ok(retained.length > 0)
    await boundedMap(retained, 8, async ([generation, expected]) => {
      assert.deepEqual(await readAll(writer, await writer.loadSnapshot(generation)), expected)
    })
    // Nothing removable is left behind either.
    const again = await planCleanup(store(), writer, { historyDays })
    assert.deepEqual([again.expiredGenerations, again.objectKeys], [[], []])
  }
  assert.ok(objectKeys(server).length < 150)
}))

test("an upload in progress survives cleanup; one that is too old refuses to publish", () => withWorld(async ({ server, clock, store, device }) => {
  const a = device()
  await a.commit({ puts: [put("a.md", "A")] })
  const b = device()
  await b.refresh()
  const prepared = await b.prepare({ puts: [put("b.md", "B")] })
  await prepared.uploads
  clock.time += 5 * HOUR
  const plan = await planCleanup(store(), a, { historyDays: 1 })
  assert.deepEqual(plan.objectKeys, [])
  assert.ok(plan.waitingBytes > 0)
  await applyCleanup(store(), plan)
  await b.publish(prepared)
  assert.deepEqual(await readAll(b), { "a.md": "A", "b.md": "B" })

  const late = await b.prepare({ puts: [put("late.md", "late")] })
  await late.uploads
  const heads = [...server.objects.keys()].filter(key => key.includes("/heads/")).length
  clock.time += 25 * HOUR
  await applyCleanup(store(), await planCleanup(store(), a, { historyDays: 1 }))
  await assert.rejects(b.publish(late), /too old to publish/u)
  assert.ok([...server.objects.keys()].filter(key => key.includes("/heads/")).length <= heads)
  await b.commit({ puts: [put("late.md", "late")] })
  assert.equal((await readAll(b))["late.md"], "late")
}))

test("a device that was offline past the retention period catches up instead of forking", () => withWorld(async ({ clock, store, device }) => {
  const writer = device()
  await writer.commit({ puts: [put("a.md", "0")] })
  const readerOffline = device()
  const writerOffline = device()
  const neverSynced = device()
  await Promise.all([readerOffline.refresh(), writerOffline.refresh(), neverSynced.refresh()])
  const empty = device()
  for (let index = 1; index <= 40; index++) {
    clock.time += DAY
    await writer.commit({ puts: [put("a.md", `${index}`)] })
  }
  const plan = await planCleanup(store(), writer, { historyDays: 2 })
  await applyCleanup(store(), plan)
  // The generations directly after the offline devices' own no longer exist.
  assert.ok(plan.expiredGenerations.includes(2))

  assert.equal(await readerOffline.refresh(), true)
  assert.deepEqual(await readAll(readerOffline), { "a.md": "40" })
  // Publishing without an explicit refresh must not recreate generation 2.
  await writerOffline.commit({ puts: [put("offline.md", "x")] })
  await empty.commit({ puts: [put("empty.md", "x")] })
  assert.deepEqual([writerOffline.generation, empty.generation], [42, 43])
  await writer.refresh()
  assert.deepEqual(await readAll(writer), { "a.md": "40", "empty.md": "x", "offline.md": "x" })
}))

test("an interrupted cleanup leaves a valid repository that the next one finishes", () => withWorld(async ({ server, clock, store, device }) => {
  const a = device()
  for (let index = 0; index < 12; index++) {
    await a.commit({ puts: [put("a.md", `${index}`)] })
    clock.time += DAY
  }
  const plan = await planCleanup(store(), a, { historyDays: 2 })
  assert.ok(plan.expiredGenerations.length > 3 && plan.objectKeys.length > 3)
  for (const allowed of [2, plan.expiredGenerations.length + 2]) {
    let left = allowed
    const failing = store(async request => {
      if (request.method === "DELETE" && left-- <= 0) throw new Error("offline")
      return fetchTransport(request)
    })
    await assert.rejects(applyCleanup(failing, plan), /offline/u)
    const reader = device()
    await reader.refresh()
    assert.deepEqual(await readAll(reader), { "a.md": "11" })
    // A longer policy must not try to resurrect partly removed history.
    const longer = await planCleanup(store(), reader, { historyDays: 365 })
    assert.ok(longer.oldestRetainedGeneration > 1)
  }
  const progress: number[] = []
  await applyCleanup(store(), plan, done => progress.push(done))
  assert.equal(progress.at(-1), plan.expiredGenerations.length + plan.objectKeys.length)
  assert.equal(plan.objectKeys.some(key => server.objects.has(`repo/${key}`)), false)
}))

test("history below a gap left by a failed deletion is finished off, never resurrected", () => withWorld(async ({ clock, store, device }) => {
  const a = device()
  for (let index = 0; index < 10; index++) {
    await a.commit({ puts: [put("a.md", `${index}`)] })
    clock.time += DAY
  }
  const stuck = `/repo/${numberedKey("heads", 2)}`
  const partial = store(async request => {
    if (request.method === "DELETE" && request.url.endsWith(stuck)) throw new Error("offline")
    return fetchTransport(request)
  })
  const plan = await planCleanup(store(), a, { historyDays: 3 })
  // Requests already in flight finish after the first failure, which leaves generation 2 behind a gap.
  await assert.rejects(applyCleanup(partial, plan), /offline/u)
  const remaining = (await store().list("heads/")).map(entry => entry.key)
  assert.ok(remaining.includes(numberedKey("heads", 2)) && !remaining.includes(numberedKey("heads", 3)))

  const longer = await planCleanup(store(), a, { historyDays: 365 })
  assert.ok(longer.oldestRetainedGeneration > 3)
  assert.ok(longer.expiredGenerations.includes(2))
  await applyCleanup(store(), longer)
  assert.equal((await store().list("heads/")).length, 10 - longer.oldestRetainedGeneration + 1)
  assert.deepEqual(await readAll(a, await a.loadSnapshot(longer.oldestRetainedGeneration)), { "a.md": `${longer.oldestRetainedGeneration - 1}` })
}))

test("cleanup fails closed and does not trust the device clock", () => withWorld(async ({ server, clock, store, device, keys }) => {
  const a = device()
  await a.commit({ puts: [put("a.md", "0")] })
  await a.commit({ puts: [put("a.md", "1")] })
  const ahead = new SnapshotRepository(store(), keys, { now: () => clock.time + 3_650 * DAY })
  const plan = await planCleanup(store(), ahead, { historyDays: 1 })
  assert.deepEqual([plan.expiredGenerations, plan.objectKeys], [[], []])
  for (const historyDays of [0, 0.5, -1, Number.NaN]) await assert.rejects(planCleanup(store(), a, { historyDays }), RangeError)
  const everything = await planCleanup(store(), a, { historyDays: Number.POSITIVE_INFINITY })
  assert.equal(everything.oldestRetainedGeneration, 1)

  // Foreign objects are reported but never selected for deletion.
  server.objects.set("repo/objects/readme.txt", { bytes: Buffer.from("mine"), modified: 0 })
  clock.time += 30 * DAY
  assert.equal((await planCleanup(store(), a, { historyDays: 1 })).objectKeys.includes("objects/readme.txt"), false)

  const headKey = `repo/${numberedKey("heads", 2)}`
  const head = server.objects.get(headKey)!
  server.objects.set(headKey, { ...head, bytes: Buffer.from(head.bytes).fill(0, 20) })
  await assert.rejects(planCleanup(store(), a, { historyDays: 1 }))
  server.objects.set(headKey, head)
  const count = server.objects.size
  const { deltas } = await a.loadHead(2)
  server.objects.delete(`repo/objects/${deltas[1]}`)
  await assert.rejects(planCleanup(store(), a, { historyDays: 1 }), /missing/u)
  assert.equal(server.objects.size, count - 1)
}))

test("devices keep committing while cleanup runs", () => withWorld(async ({ clock, store, device }) => {
  const a = device()
  for (let index = 0; index < 40; index++) {
    await a.commit({ puts: [put(`${index % 5}.md`, `${index}`)] })
    clock.time += DAY / 2
  }
  const b = device()
  await b.refresh()
  const plan = await planCleanup(store(), a, { historyDays: 1 })
  // Whichever device wins first can keep winning; the other reports overload and tries again.
  const commitTen = async (item: SnapshotRepository, name: string): Promise<void> => {
    for (let index = 0; index < 10;) {
      try { await item.commit({ puts: [put(`${name}${index}.md`, name)] }); index++ } catch (error) {
        if (!(error instanceof Error) || !/too quickly/u.test(error.message)) throw error
      }
    }
  }
  await Promise.all([applyCleanup(store(), plan), commitTen(a, "a"), commitTen(b, "b")])
  const reader = device()
  await reader.refresh()
  const files = await readAll(reader)
  assert.equal(Object.keys(files).length, 25)
  assert.equal(files["4.md"], "39")
}))
