import assert from "node:assert/strict"
import test from "node:test"
import { changeRepositoryPassphrase, createRepositoryKeys, openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { newestNumber, numberedKey } from "../../src/lib/object-store/numbered"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { MAX_CHUNK_BYTES } from "../../src/lib/object-store/chunker"
import { MAX_DELTAS, PACK_BYTES, SnapshotPathConflictError, SnapshotRepository, type SnapshotPut } from "../../src/lib/object-store/snapshot-repository"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

const ITERATIONS = 1_000 // Test-only cost; production defaults are covered by the KDF policy tests.
const text = (path: string, value: string): SnapshotPut => ({ path, size: value.length, mtime: 1, read: async () => new TextEncoder().encode(value) })

function storeFor(server: FakeS3, transport: HttpTransport = fetchTransport): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "repo", credentials: { accessKeyId: "test", secretAccessKey: "test" },
  }, transport, { sleep: async () => undefined })
}

async function readText(repository: SnapshotRepository, paths = [...repository.records.keys()]): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  await repository.readFiles(paths, (record, bytes) => { result[record.path] = new TextDecoder().decode(bytes) })
  return result
}

async function withServer(run: (server: FakeS3) => Promise<void>): Promise<void> {
  const server = await startFakeS3()
  try { await run(server) } finally { await server.close() }
}

test("two devices exchange encrypted notes and a no-op costs one request", () => withServer(async server => {
  const store = storeFor(server)
  const a = new SnapshotRepository(store, await createRepositoryKeys(store, "pass", ITERATIONS))
  await a.commit({ puts: [text("Notes/ความลับ.md", "secret-body"), text("empty.md", "")] })
  const stored = Buffer.concat([...server.objects.values()].map(object => object.bytes)).toString("latin1") + [...server.objects.keys()].join()
  for (const leak of ["secret-body", "Notes", Buffer.from("ความลับ").toString("latin1")]) assert.equal(stored.includes(leak), false)

  const peerStore = storeFor(server)
  const b = new SnapshotRepository(peerStore, await openRepositoryKeys(peerStore, "pass"))
  assert.equal(await b.refresh(), true)
  assert.deepEqual(await readText(b), { "Notes/ความลับ.md": "secret-body", "empty.md": "" })

  const before = peerStore.metrics.requests
  assert.equal(await b.refresh(), false)
  assert.equal(peerStore.metrics.requests - before, 1)

  const writes = store.metrics.writes
  await a.commit({ puts: [text("Notes/ความลับ.md", "v2")], deletes: ["empty.md"] })
  assert.equal(store.metrics.writes - writes, 3) // pack + delta + head
  await b.refresh()
  assert.deepEqual(await readText(b), { "Notes/ความลับ.md": "v2" })
}))

test("concurrent commits: independent paths both survive, same path conflicts without data loss", () => withServer(async server => {
  const store = storeFor(server)
  const keys = await createRepositoryKeys(store, "pass", ITERATIONS)
  const a = new SnapshotRepository(store, keys)
  await a.commit({ puts: [text("shared.md", "base")] })
  const b = new SnapshotRepository(storeFor(server), keys)
  await b.refresh()

  await Promise.all([a.commit({ puts: [text("a.md", "A")] }), b.commit({ puts: [text("b.md", "B")] })])
  await Promise.all([a.refresh(), b.refresh()])
  assert.deepEqual(await readText(a), { "shared.md": "base", "a.md": "A", "b.md": "B" })
  assert.deepEqual([...a.records].sort(), [...b.records].sort())

  const results = await Promise.allSettled([a.commit({ puts: [text("shared.md", "from-a")] }), b.commit({ puts: [text("shared.md", "from-b")] })])
  const rejected = results.filter(result => result.status === "rejected")
  assert.equal(rejected.length, 1)
  assert.ok(rejected[0]!.reason instanceof SnapshotPathConflictError)
  assert.deepEqual(rejected[0]!.reason.paths, ["shared.md"])
  await a.refresh()
  assert.equal((await readText(a, ["shared.md"]))["shared.md"], results[0].status === "fulfilled" ? "from-a" : "from-b")

  // Edit versus delete must conflict too.
  await b.refresh()
  await a.commit({ deletes: ["shared.md"] })
  await assert.rejects(b.commit({ puts: [text("shared.md", "edit")] }), SnapshotPathConflictError)
}))

test("eight devices committing together lose nothing", () => withServer(async server => {
  const keys = await createRepositoryKeys(storeFor(server), "pass", ITERATIONS)
  const devices = Array.from({ length: 8 }, () => new SnapshotRepository(storeFor(server), keys))
  await Promise.all(devices.map(async (device, index) => {
    for (;;) {
      // The bounded publisher reports overload instead of spinning; a scheduler would retry later.
      try { return await device.commit({ puts: [text(`${index}.md`, `${index}`)] }) } catch (error) {
        if (!(error instanceof Error) || !/too quickly/u.test(error.message)) throw error
      }
    }
  }))
  const reader = new SnapshotRepository(storeFor(server), keys)
  await reader.refresh()
  assert.equal(reader.generation, 8)
  assert.deepEqual([...reader.records.keys()].sort(), devices.map((_, index) => `${index}.md`))
}))

test("lost head response is reconciled whether or not the write was applied", () => withServer(async server => {
  const keys = await createRepositoryKeys(storeFor(server), "pass", ITERATIONS)
  for (const applied of [true, false]) {
    let armed = true
    const device = new SnapshotRepository(storeFor(server, async request => {
      if (armed && request.method === "PUT" && request.url.includes("/heads/")) {
        armed = false
        if (applied) await fetchTransport(request)
        throw new Error("connection reset")
      }
      return fetchTransport(request)
    }), keys)
    await device.refresh()
    const generation = device.generation
    await device.commit({ puts: [text(`${applied}.md`, "x")] })
    assert.equal(armed, false)
    assert.equal(device.generation, generation + 1)
  }
}))

test("failed upload publishes nothing and leaves the snapshot usable", () => withServer(async server => {
  const keys = await createRepositoryKeys(storeFor(server), "pass", ITERATIONS)
  let broken = true
  const device = new SnapshotRepository(storeFor(server, async request => {
    if (broken && request.method === "PUT" && request.url.includes("/objects/")) throw new Error("offline")
    return fetchTransport(request)
  }), keys)
  await assert.rejects(device.commit({ puts: [text("a.md", "A")] }), /offline/u)
  assert.equal([...server.objects.keys()].some(key => key.includes("/heads/")), false)
  broken = false
  await device.commit({ puts: [text("a.md", "A")] })
  assert.deepEqual(await readText(device), { "a.md": "A" })
}))

test("compaction bounds the delta chain for new, caught-up and stale readers", () => withServer(async server => {
  const keys = await createRepositoryKeys(storeFor(server), "pass", ITERATIONS)
  const writer = new SnapshotRepository(storeFor(server), keys)
  await writer.commit({ puts: [text("keep.md", "keep"), text("gone.md", "gone")] })
  const stale = new SnapshotRepository(storeFor(server), keys)
  await stale.refresh()
  await writer.commit({ deletes: ["gone.md"] })
  for (let index = 0; index < MAX_DELTAS + 3; index++) await writer.commit({ puts: [text("edit.md", `${index}`)] })
  await stale.refresh()
  const coldStore = storeFor(server)
  const cold = new SnapshotRepository(coldStore, keys)
  await cold.refresh()
  assert.ok(coldStore.metrics.requests <= MAX_DELTAS + 3)
  const expected = { "keep.md": "keep", "edit.md": `${MAX_DELTAS + 2}` }
  for (const reader of [writer, stale, cold]) assert.deepEqual(await readText(reader), expected)
}))

test("files larger than a pack round-trip in bounded objects", () => withServer(async server => {
  const store = storeFor(server)
  const repository = new SnapshotRepository(store, await createRepositoryKeys(store, "pass", ITERATIONS))
  const large = new Uint8Array(MAX_CHUNK_BYTES * 5 + 123)
  for (let offset = 0; offset < large.length; offset += 65_536) crypto.getRandomValues(large.subarray(offset, offset + 65_536))
  await repository.commit({ puts: [{ path: "large.bin", size: large.length, mtime: 1, read: async () => large }, text("small.md", "small")] })
  assert.ok([...server.objects.values()].every(object => object.bytes.length <= PACK_BYTES))
  let received: Uint8Array | undefined
  await repository.readFiles(["large.bin"], (_record, bytes) => { received = bytes })
  assert.deepEqual(Buffer.from(received!), Buffer.from(large))
  assert.deepEqual(await readText(repository, ["small.md"]), { "small.md": "small" })
}))

test("tampering, object swapping and forked history are rejected", () => withServer(async server => {
  const store = storeFor(server)
  const keys = await createRepositoryKeys(store, "pass", ITERATIONS)
  const repository = new SnapshotRepository(store, keys)
  await repository.commit({ puts: [text("a.md", "A")] })
  const [chunk] = repository.records.get("a.md")!.chunks
  await repository.commit({ puts: [text("b.md", "B")] })
  const [other] = repository.records.get("b.md")!.chunks
  const original = server.objects.get(`repo/objects/${chunk!.object}`)!
  server.objects.set(`repo/objects/${chunk!.object}`, server.objects.get(`repo/objects/${other!.object}`)!)
  await assert.rejects(readText(repository, ["a.md"]))
  server.objects.set(`repo/objects/${chunk!.object}`, original)
  assert.deepEqual(await readText(repository, ["a.md"]), { "a.md": "A" })

  // An old head replayed at a newer generation fails authentication.
  const head = (generation: number): string => `repo/${numberedKey("heads", generation)}`
  server.objects.set(head(3), server.objects.get(head(1))!)
  await assert.rejects(repository.refresh())
  server.objects.delete(head(3))

  // Deleting a published head lets another device fork; a device that saw the original must notice.
  const saved = server.objects.get(head(2))!
  server.objects.delete(head(2))
  const fork = new SnapshotRepository(storeFor(server), keys)
  await fork.refresh()
  await fork.commit({ puts: [text("fork.md", "1")] })
  await fork.commit({ puts: [text("fork.md", "2")] })
  await assert.rejects(repository.refresh(), /diverged/u)
  server.objects.set(head(2), saved)
}))

test("a device many generations behind catches up without walking every head", () => withServer(async server => {
  const keys = await createRepositoryKeys(storeFor(server), "pass", ITERATIONS)
  const writer = new SnapshotRepository(storeFor(server), keys)
  await writer.commit({ puts: [text("a.md", "0")] })
  const store = storeFor(server)
  const behind = new SnapshotRepository(store, keys)
  await behind.refresh()
  for (let index = 1; index <= 20; index++) await writer.commit({ puts: [text("a.md", `${index}`)] })
  const before = store.metrics.requests
  assert.equal(await behind.refresh(), true)
  assert.equal(store.metrics.requests - before, 3 + 20) // next head + listing + newest head + unseen deltas
  assert.deepEqual(await readText(behind), { "a.md": "20" })
}))

test("passphrase change writes one config, removes the old one and keeps existing data readable", () => withServer(async server => {
  const store = storeFor(server)
  const repository = new SnapshotRepository(store, await createRepositoryKeys(store, "old", ITERATIONS))
  await repository.commit({ puts: [text("a.md", "A")] })
  const writes = store.metrics.writes
  await changeRepositoryPassphrase(store, "old", "new", ITERATIONS)
  assert.equal(store.metrics.writes - writes, 2) // create new + delete old
  assert.equal((await store.list("config/")).length, 1)
  assert.equal(await newestNumber(store, "config"), 2)
  await assert.rejects(openRepositoryKeys(store, "old"), /incorrect/u)
  const reopened = new SnapshotRepository(store, await openRepositoryKeys(store, "new"))
  await reopened.refresh()
  assert.deepEqual(await readText(reopened), { "a.md": "A" })
  await assert.rejects(createRepositoryKeys(store, "x", ITERATIONS), /already exists/u)
}))
