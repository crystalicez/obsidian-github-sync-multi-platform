import assert from "node:assert/strict"
import test from "node:test"
import { newestNumber, numberedKey } from "../../src/lib/object-store/numbered"
import { assertAtomicCreate } from "../../src/lib/object-store/probe"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { signS3Request } from "../../src/lib/object-store/sigv4"
import { ObjectStoreHttpError, ObjectStoreOutcomeUnknownError, ObjectStoreUnreachableError } from "../../src/lib/object-store/types"
import { fetchTransport, startFakeS3 } from "./fake-s3"

const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }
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
    const server = await startFakeS3({ pageSize: 2, basePath })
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
  const good = await startFakeS3()
  const ignoring = await startFakeS3({ ignoreWriteConditions: true })
  const racy = await startFakeS3({ racyWriteConditions: true, latencyMs: 50 })
  try {
    await assertAtomicCreate(open(good.endpoint))
    await assert.rejects(assertAtomicCreate(open(ignoring.endpoint)), /overwrite was accepted/u)
    await assert.rejects(assertAtomicCreate(open(racy.endpoint)), /concurrent create/u)
    for (const server of [good, ignoring, racy]) assert.equal(server.objects.size, 0)
  } finally { await Promise.all([good.close(), ignoring.close(), racy.close()]) }
})

test("numbered keys list newest first and reject foreign keys", async () => {
  const server = await startFakeS3()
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
  const server = await startFakeS3()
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
  const server = await startFakeS3({ throttledWrites: 1 })
  try {
    const sleeps: number[] = []
    assert.equal(await open(server.endpoint, fetchTransport, sleeps).create("head", bytes("1")), "created")
    assert.equal(sleeps.length, 1)
    assert.ok((sleeps[0] ?? 0) >= 1_000)
  } finally { await server.close() }
})

test("a wrong clock, a proxy and an incomplete answer count as a connection problem and name the cause", async () => {
  const answer = (status: number, body: string, headers: Record<string, string> = {}): HttpTransport =>
    async () => ({ status, headers, body: bytes(body).buffer as ArrayBuffer })
  const failures: Array<[HttpTransport, RegExp]> = [
    [answer(403, "<Error><Code>RequestTimeTooSkewed</Code></Error>"), /clock of this device is wrong\. Check its date and time/u],
    [answer(407, "<html>"), /network proxy refused/u],
    [answer(200, "short", { "Content-Length": "9" }), /incomplete answer/u],
  ]
  for (const [transport, message] of failures) {
    await assert.rejects(open("https://s3.example.com", transport).get("objects/1"), (error: unknown) => {
      assert.ok(error instanceof ObjectStoreUnreachableError)
      assert.match(error.message, message)
      return true
    })
  }
  const range = { offset: 0, length: 9 }
  await assert.rejects(open("https://s3.example.com", answer(206, "short", { "content-length": "5" })).get("objects/1", { range }),
    (error: unknown) => !(error instanceof ObjectStoreUnreachableError), "the stored object itself is too short")
  assert.equal((await open("https://s3.example.com", answer(200, "small", { "content-length": "25", "content-encoding": "gzip" })).get("objects/1")).status, "found")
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
