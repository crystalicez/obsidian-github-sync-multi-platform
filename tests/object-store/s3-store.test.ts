import assert from "node:assert/strict"
import test from "node:test"
import { newestNumber, numberedKey } from "../../src/lib/object-store/numbered"
import { assertAtomicCreate } from "../../src/lib/object-store/probe"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { signS3Request } from "../../src/lib/object-store/sigv4"
import {
  ObjectStoreClockError, ObjectStoreHttpError, ObjectStoreOutcomeUnknownError, ObjectStoreTimeoutError, ObjectStoreUnexpectedAnswerError,
} from "../../src/lib/object-store/types"
import { V4CancelledError } from "../../src/lib/v4/cancellation"
import { fetchTransport, startFakeS3, type FakeS3Fault } from "./fake-s3"

const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }
const accepted = { [credentials.accessKeyId]: credentials.secretAccessKey }
const bytes = (value: string): Uint8Array => new TextEncoder().encode(value)

function open(endpoint: string, transport: HttpTransport = fetchTransport, sleeps: number[] = []) {
  return new S3ObjectStore({ endpoint, bucket: "vault", region: "auto", prefix: "run/a", credentials }, transport, {
    sleep: async milliseconds => { sleeps.push(milliseconds) },
  })
}

// Published in "Signature Calculations for the Authorization Header" (AWS S3 API reference).
test("SigV4 matches the AWS published S3 examples", async () => {
  const sign = (url: string, headers: Record<string, string> = {}) => signS3Request({
    method: "GET", url: new URL(url), headers, body: new Uint8Array(), region: "us-east-1", credentials, now: new Date("2013-05-24T00:00:00Z"),
  })
  const object = await sign("https://examplebucket.s3.amazonaws.com/test.txt", { Range: "bytes=0-9" })
  assert.match(object["authorization"] ?? "", /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/u)
  const list = await sign("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J")
  assert.match(list["authorization"] ?? "", /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/u)
  const lifecycle = await sign("https://examplebucket.s3.amazonaws.com/?lifecycle")
  assert.match(lifecycle["authorization"] ?? "", /Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543$/u)
  assert.equal("host" in object, false)
})

for (const basePath of ["", "/storage/v1/s3"]) {
  test(`S3 store covers get, range, create, list and confined delete at "${basePath || "/"}"`, async () => {
    const server = await startFakeS3({ credentials: accepted, pageSize: 2, basePath })
    try {
      const store = open(server.endpoint)
      assert.deepEqual(await store.get("missing"), { status: "missing" })
      for (const key of ["objects/1", "objects/2", "objects/3", "objects/4", "objects/5"]) await store.put(key, bytes("0123456789"))
      server.objects.set("run/ab/other", { bytes: Buffer.from("x") })
      const range = await store.get("objects/1", { range: { offset: 2, length: 3 } })
      assert.equal(range.status === "found" && new TextDecoder().decode(range.bytes), "234")
      await assert.rejects(store.get("objects/1", { range: { offset: 8, length: 9 } }), /truncated/u)
      assert.equal(await store.create("new", bytes("a")), "created")
      assert.equal(await store.create("new", bytes("b")), "exists")
      await store.delete("new")
      assert.deepEqual((await store.list("")).map(entry => entry.key), ["objects/1", "objects/2", "objects/3", "objects/4", "objects/5"])
      assert.deepEqual((await store.list("objects/", 1)).map(entry => entry.key), ["objects/1"])
      await store.delete("objects/1")
      assert.equal((await store.list("objects/")).length, 4)
      assert.ok(server.objects.has("run/ab/other"))
      for (const key of ["../escape", "a/../b", "", "/a", "a?b"]) await assert.rejects(store.get(key), /Invalid object store key/u)
    } finally { await server.close() }
  })
}

test("provider probe rejects services that ignore the condition or do not enforce it atomically", async () => {
  const good = await startFakeS3({ credentials: accepted })
  const ignoring = await startFakeS3({ credentials: accepted, ignoreWriteConditions: true })
  const racy = await startFakeS3({ credentials: accepted, racyWriteConditions: true, latencyMs: 50 })
  try {
    await assertAtomicCreate(open(good.endpoint))
    await assert.rejects(assertAtomicCreate(open(ignoring.endpoint)), /overwrite was accepted/u)
    await assert.rejects(assertAtomicCreate(open(racy.endpoint)), /concurrent create/u)
    for (const server of [good, ignoring, racy]) assert.equal(server.objects.size, 0)
  } finally { await Promise.all([good.close(), ignoring.close(), racy.close()]) }
})

test("numbered keys list newest first and reject foreign keys", async () => {
  const server = await startFakeS3({ credentials: accepted })
  try {
    const store = open(server.endpoint)
    assert.equal(await newestNumber(store, "heads"), 0)
    for (const number of [1, 2, 9, 10, 11]) await store.put(numberedKey("heads", number), bytes("x"))
    assert.equal(await newestNumber(store, "heads"), 11)
    await store.put("heads/0-foreign", bytes("x"))
    await assert.rejects(newestNumber(store, "heads"), /invalid sequence key/u)
    for (const number of [0, -1, 1.5, 10 ** 12]) assert.throws(() => numberedKey("heads", number), RangeError)
  } finally { await server.close() }
})

test("idempotent requests retry; a create with a lost response does not", async () => {
  const server = await startFakeS3({ credentials: accepted })
  try {
    let failures = 2
    const sleeps: number[] = []
    const flaky = open(server.endpoint, async request => {
      if (failures-- > 0) throw new Error("network")
      return fetchTransport(request)
    }, sleeps)
    await flaky.put("objects/1", bytes("ok"))
    assert.equal(sleeps.length, 2)

    let calls = 0
    const lost = open(server.endpoint, async request => {
      calls++
      await fetchTransport(request)
      throw new Error("response lost")
    })
    await assert.rejects(lost.create("head", bytes("1")), ObjectStoreOutcomeUnknownError)
    assert.equal(calls, 1)
  } finally { await server.close() }
})

test("a throttled create waits at least one second and then succeeds", async () => {
  const server = await startFakeS3({ credentials: accepted, throttledWrites: 1 })
  try {
    const sleeps: number[] = []
    assert.equal(await open(server.endpoint, fetchTransport, sleeps).create("head", bytes("1")), "created")
    assert.equal(sleeps.length, 1)
    assert.ok((sleeps[0] ?? 0) >= 1_000)
  } finally { await server.close() }
})

test("errors never contain credentials or response text", async () => {
  const store = open("http://127.0.0.1:1", async () => ({
    status: 403, headers: {}, body: bytes(`<Error><Code>AccessDenied</Code><Message>${credentials.secretAccessKey}</Message></Error>`).slice().buffer as ArrayBuffer,
  }))
  await assert.rejects(store.get("head"), (error: unknown) => {
    assert.ok(error instanceof ObjectStoreHttpError)
    assert.equal(error.message, "Object store GET failed: HTTP 403 AccessDenied.")
    return true
  })
  assert.throws(() => open("http://example.com"), /HTTPS/u)
  assert.throws(() => open("https://user:pass@example.com"), /credentials/u)
})

test("folders with spaces and other special characters work on a server that takes + literally", async () => {
  const server = await startFakeS3({ credentials: accepted })
  try {
    for (const prefix of ["My Vault", "a+b (x)'!*~", "100%/é", "คลังโน้ต"]) {
      const store = new S3ObjectStore({ endpoint: server.endpoint, bucket: "vault", region: "auto", prefix, credentials }, fetchTransport)
      assert.equal(await store.create("heads/1", bytes("x")), "created")
      assert.deepEqual((await store.list("heads/")).map(entry => entry.key), ["heads/1"])
      assert.equal((await store.get("heads/1")).status, "found")
      assert.ok(server.objects.has(`${prefix}/heads/1`))
    }
    const wrong = new S3ObjectStore({ endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "x", credentials: { ...credentials, secretAccessKey: "wrong" } }, fetchTransport)
    await assert.rejects(wrong.list(""), /SignatureDoesNotMatch/u)
  } finally { await server.close() }
})

test("a web page or a missing bucket is never taken for empty storage", async () => {
  const server = await startFakeS3({ credentials: accepted })
  try {
    const store = open(server.endpoint)
    server.options.fault = () => "webpage"
    for (const run of [() => store.list(""), () => store.get("a"), () => store.put("a", bytes("1")), () => store.delete("a")]) {
      await assert.rejects(run(), ObjectStoreUnexpectedAnswerError)
    }
    // The page may have replaced the answer of a server that did execute the request.
    await assert.rejects(store.create("a", bytes("1")), ObjectStoreOutcomeUnknownError)
    server.options.fault = () => "no-bucket"
    await assert.rejects(store.get("a"), /bucket does not exist/u)
    await assert.rejects(store.list(""), /bucket does not exist/u)
  } finally { await server.close() }
  const plain = open("http://127.0.0.1:1", async () => ({ status: 200, headers: {}, body: bytes("ok").slice().buffer as ArrayBuffer }))
  await assert.rejects(plain.list(""), ObjectStoreUnexpectedAnswerError)
})

test("a create that meets a conflict or a server error has an unknown outcome; a refusal does not", async () => {
  const server = await startFakeS3({ credentials: accepted })
  try {
    const store = open(server.endpoint)
    for (const fault of ["conflict", "error", "unavailable"] as FakeS3Fault[]) {
      server.options.fault = () => fault
      await assert.rejects(store.create("a", bytes("1")), ObjectStoreOutcomeUnknownError, fault)
    }
    server.options.fault = () => "full"
    await assert.rejects(store.create("a", bytes("1")), /Storage is full/u)
    let left = 2
    server.options.fault = () => left-- > 0 ? "unavailable" : undefined
    await store.put("a", bytes("1"))
    assert.ok([...server.objects.keys()].some(key => key.endsWith("/a")))
  } finally { await server.close() }
})

test("a wrong device clock is named instead of the access key", async () => {
  const DAY = 24 * 60 * 60 * 1000
  const server = await startFakeS3({ credentials: accepted, checkClock: true })
  try {
    const at = (now: () => number, transport: HttpTransport = fetchTransport) =>
      new S3ObjectStore({ endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "p", credentials }, transport, { now })
    await assert.rejects(at(() => Date.now() + DAY).list(""), ObjectStoreClockError)
    const refuse = (code: string): HttpTransport => async () => ({
      status: 403, headers: { Date: new Date().toUTCString() }, body: bytes(`<Error><Code>${code}</Code></Error>`).slice().buffer as ArrayBuffer,
    })
    // Some services only answer that access is denied.
    await assert.rejects(at(() => Date.now() - DAY, refuse("AccessDenied")).list(""), ObjectStoreClockError)
    await assert.rejects(at(() => Date.now(), refuse("AccessDenied")).list(""), ObjectStoreHttpError)
    await assert.rejects(at(() => Date.now() - DAY, refuse("InvalidAccessKeyId")).list(""), ObjectStoreHttpError)
  } finally { await server.close() }
})

/** A store whose clock-independent time limit is short enough for a test. */
const impatient = (transport: HttpTransport, timeoutMs = 60) => new S3ObjectStore(
  { endpoint: "http://127.0.0.1:1", bucket: "vault", region: "auto", prefix: "p", credentials }, transport, { timeoutMs, sleep: async () => undefined })
const never: HttpTransport = () => new Promise(() => undefined)

test("a request that is never answered ends with an error; a create then has an unknown outcome", async () => {
  let calls = 0
  const store = impatient(request => { calls++; return never(request) })
  await assert.rejects(store.get("a", { maxBytes: 1 }), ObjectStoreTimeoutError)
  assert.equal(calls, 2) // Tried once more, on a new connection.
  await assert.rejects(store.create("a", bytes("1")), ObjectStoreOutcomeUnknownError)
  assert.equal(calls, 3)
  let first = true
  const recovering = impatient(async request => {
    if (first) { first = false; return never(request) }
    return { status: 200, headers: {}, body: bytes("ok").slice().buffer as ArrayBuffer }
  })
  assert.equal((await recovering.get("a", { maxBytes: 1 })).status, "found")
})

const answered = (method: string): Awaited<ReturnType<HttpTransport>> => ({ status: 200, headers: {}, body: method === "PUT" ? new ArrayBuffer(0) : new ArrayBuffer(24 * 1_024) })
const isSmall = (request: Parameters<HttpTransport>[0]): boolean => request.url.includes("max-keys=1")

test("a large transfer over a slow connection is not cut off", async () => {
  let transfers = 0
  // 500 ms is far beyond the limit for small requests; 24 KiB may take one second more.
  const store = impatient(async request => {
    if (!isSmall(request)) {
      transfers++
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return answered(request.method)
  })
  await store.put("a", new Uint8Array(24 * 1_024))
  assert.equal(await store.create("b", new Uint8Array(24 * 1_024)), "created")
  assert.equal((await store.get("a", { maxBytes: 24 * 1_024 })).status, "found")
  assert.equal(transfers, 3)
  await assert.rejects(store.put("a", new Uint8Array(1)), ObjectStoreTimeoutError)
  // What is transferred at the same time shares the connection, so each one may take longer.
  await Promise.all([store.put("a", new Uint8Array(6 * 1_024)), store.put("b", new Uint8Array(6 * 1_024))])
  assert.equal(transfers, 7)
})

test("a transfer that stopped ends soon when storage cannot be reached, and is repeated when it can", async () => {
  const MIB = 1_024 * 1_024
  let calls = 0
  const offline = impatient(request => { calls++; return never(request) })
  let startedAt = performance.now()
  await assert.rejects(offline.put("a", new Uint8Array(8 * MIB)), ObjectStoreTimeoutError)
  assert.ok(performance.now() - startedAt < 3_000) // 8 MiB alone could take almost six minutes.
  assert.equal(calls, 3) // Two small requests asked whether it is worth waiting.
  // Also what waits for its turn, and what comes while the stopped requests still use their connections.
  startedAt = performance.now()
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => offline.put(`${index}`, new Uint8Array(8 * MIB))))
  assert.ok(results.every(result => result.status === "rejected" && result.reason instanceof ObjectStoreTimeoutError))
  assert.ok(performance.now() - startedAt < 5_000)

  let stopped = false
  let transfers = 0
  const online = impatient(async request => {
    if (!isSmall(request)) transfers++
    return stopped && !isSmall(request) && transfers === 2 ? never(request) : answered(request.method)
  })
  await online.put("a", new Uint8Array(24 * 1_024))
  stopped = true
  startedAt = performance.now()
  await online.put("a", new Uint8Array(24 * 1_024))
  assert.equal(transfers, 3)
  assert.ok(performance.now() - startedAt < 10_000)
})

test("slow uploads that use every connection are not taken for dead", async () => {
  const waiting: Array<() => void> = []
  let active = 0
  const sent: string[] = []
  // Like Chromium: 6 connections to a server, and everything else waits.
  const store = impatient(async request => {
    if (active === 6) await new Promise<void>(resolve => waiting.push(resolve))
    active++
    if (!isSmall(request)) sent.push(request.url)
    await new Promise(resolve => setTimeout(resolve, isSmall(request) ? 1 : 1_000))
    active--
    waiting.shift()?.()
    return answered(request.method)
  })
  await Promise.all(Array.from({ length: 12 }, (_, index) => store.put(`${index}`, new Uint8Array(100 * 1_024))))
  assert.equal(sent.length, 12)
})

test("an abort ends the wait for an answer and for the next attempt", async () => {
  for (const [transport, sleep] of [[never, async () => undefined], [async () => { throw new Error("network") }, () => new Promise<void>(() => undefined)]] as const) {
    const store = new S3ObjectStore({ endpoint: "http://127.0.0.1:1", bucket: "vault", region: "auto", prefix: "p", credentials }, transport, { sleep })
    const controller = new AbortController()
    store.setAbortSignal(controller.signal)
    const waiting = store.get("a")
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(waiting, V4CancelledError)
    await assert.rejects(store.get("a"), V4CancelledError)
  }
})
