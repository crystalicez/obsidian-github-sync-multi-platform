import assert from "node:assert/strict"
import test from "node:test"
import { assertConditionalWrites } from "../../src/lib/object-store/probe"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { signS3Request } from "../../src/lib/object-store/sigv4"
import { ObjectStoreHttpError, ObjectStoreOutcomeUnknownError } from "../../src/lib/object-store/types"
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

test("S3 store covers get, range, conditional get, paged list and confined delete", async () => {
  const server = await startFakeS3({ pageSize: 2 })
  try {
    const store = open(server.endpoint)
    assert.deepEqual(await store.get("missing"), { status: "missing" })
    for (const key of ["objects/1", "objects/2", "objects/3", "objects/4", "objects/5"]) await store.put(key, bytes("0123456789"))
    server.objects.set("run/ab/other", { bytes: Buffer.from("x"), etag: "\"x\"" })
    const range = await store.get("objects/1", { range: { offset: 2, length: 3 } })
    assert.equal(range.status === "found" && new TextDecoder().decode(range.bytes), "234")
    const full = await store.get("objects/1")
    assert.ok(full.status === "found")
    assert.deepEqual(await store.get("objects/1", { ifNoneMatch: full.etag }), { status: "not-modified" })
    await assert.rejects(store.get("objects/1", { range: { offset: 8, length: 9 } }), /truncated/u)
    assert.deepEqual((await store.list("")).map(entry => entry.key), ["objects/1", "objects/2", "objects/3", "objects/4", "objects/5"])
    await store.delete("objects/1")
    assert.equal((await store.list("objects/")).length, 4)
    for (const key of ["../escape", "a/../b", "", "/a", "a?b"]) await assert.rejects(store.get(key), /Invalid object store key/u)
  } finally { await server.close() }
})

test("provider probe accepts atomic conditions and rejects a provider that ignores them", async () => {
  const good = await startFakeS3()
  const bad = await startFakeS3({ ignoreWriteConditions: true })
  try {
    await assertConditionalWrites(open(good.endpoint))
    await assert.rejects(assertConditionalWrites(open(bad.endpoint)), /does not enforce conditional writes/u)
    assert.equal(good.objects.size, 0)
    assert.equal(bad.objects.size, 0)
  } finally { await good.close(); await bad.close() }
})

test("idempotent requests retry; a conditional write with a lost response does not", async () => {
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
    await assert.rejects(lost.putIf("head", bytes("1"), { type: "absent" }), ObjectStoreOutcomeUnknownError)
    assert.equal(calls, 1)
  } finally { await server.close() }
})

test("same-key throttling waits at least one second and then succeeds", async () => {
  const server = await startFakeS3({ sameKeyWriteIntervalMs: 60_000 })
  try {
    const sleeps: number[] = []
    const store = new S3ObjectStore({ endpoint: server.endpoint, bucket: "vault", region: "auto", prefix: "run/a", credentials }, fetchTransport, {
      sleep: async milliseconds => { sleeps.push(milliseconds); server.options.sameKeyWriteIntervalMs = 0 },
    })
    const first = await store.putIf("head", bytes("1"), { type: "absent" })
    assert.ok(first.status === "written")
    assert.equal((await store.putIf("head", bytes("2"), { type: "match", etag: first.etag })).status, "written")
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
})
