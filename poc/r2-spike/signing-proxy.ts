import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { fetchTransport } from "../../tests/object-store/fake-s3"
import { toHex, randomBytes } from "../../src/lib/bytes"
import { S3ObjectStore, type S3StoreConfig } from "../../src/lib/object-store/s3-store"
import { signS3Request } from "../../src/lib/object-store/sigv4"
import { boundedMap } from "../../src/lib/v4/bounded-map"

const BASE = "/storage/v1/s3/vault"

/**
 * Lets a test instance of Obsidian use the owner's bucket without ever holding the owner's keys: it
 * signs with synthetic keys for this local address, and the request is signed again here. Only one
 * random test folder can be reached, and `close` empties it.
 */
export async function startSigningProxy(target: Omit<S3StoreConfig, "prefix">) {
  const prefix = `obsidian-sync-spike/${toHex(randomBytes(16))}`
  const log: Array<{ method: string; status: number }> = []
  const traffic = { requests: 0, sent: 0, received: 0 }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => void (async () => {
      const incoming = new URL(request.url ?? "/", "http://local")
      const list = incoming.pathname === BASE && incoming.searchParams.get("prefix")?.startsWith(`${prefix}/`)
      if (!list && !incoming.pathname.startsWith(`${BASE}/${prefix}/`)) { response.writeHead(403).end(); return }
      const url = new URL(target.endpoint)
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/${target.bucket}${incoming.pathname.slice(BASE.length)}`
      url.search = incoming.search
      const body = new Uint8Array(Buffer.concat(chunks))
      const method = request.method ?? "GET"
      const forwarded = Object.fromEntries(["range", "if-none-match", "content-type"].flatMap(name => {
        const value = request.headers[name]
        return typeof value === "string" ? [[name, value]] : []
      }))
      const headers = await signS3Request({ method, url, headers: forwarded, body, region: target.region, credentials: target.credentials, now: new Date() })
      const result = await fetchTransport({ url: url.toString(), method, headers, ...(method === "PUT" ? { body: body.buffer as ArrayBuffer } : {}) })
      traffic.requests++
      traffic.sent += body.byteLength
      traffic.received += result.body.byteLength
      log.push({ method, status: result.status })
      const retryAfter = result.headers["retry-after"]
      response.writeHead(result.status, retryAfter ? { "retry-after": retryAfter } : {}).end(Buffer.from(result.body))
    })().catch(() => { log.push({ method: request.method ?? "", status: 502 }); response.writeHead(502).end() }))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/storage/v1/s3`, prefix, log, traffic,
    async close(): Promise<void> {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
      const store = new S3ObjectStore({ ...target, prefix }, fetchTransport)
      await boundedMap(await store.list(""), 6, entry => store.delete(entry.key))
      if ((await store.list("")).length > 0) throw new Error(`Could not empty the test folder ${prefix}.`)
    },
  }
}

export function targetFromEnv(): Omit<S3StoreConfig, "prefix"> {
  process.loadEnvFile(".env.r2-spike")
  const env = (name: string): string => {
    const value = process.env[name]
    if (!value) throw new Error(`Missing ${name} in .env.r2-spike`)
    return value
  }
  return {
    endpoint: env("R2_SPIKE_ENDPOINT"), bucket: env("R2_SPIKE_BUCKET"), region: process.env["R2_SPIKE_REGION"] || "auto",
    credentials: { accessKeyId: env("R2_SPIKE_ACCESS_KEY_ID"), secretAccessKey: env("R2_SPIKE_SECRET_ACCESS_KEY") },
  }
}
