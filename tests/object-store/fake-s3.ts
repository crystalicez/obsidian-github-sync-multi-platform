import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"

export interface FakeS3Options {
  /** Added to every request, to model a round trip. */
  latencyMs?: number
  /** Models R2's documented limit for concurrent writes to one key. */
  sameKeyWriteIntervalMs?: number
  pageSize?: number
  /** Models a provider that accepts but ignores If-Match / If-None-Match on PUT. */
  ignoreWriteConditions?: boolean
}

export interface FakeS3 {
  endpoint: string
  objects: Map<string, { bytes: Buffer; etag: string }>
  log: Array<{ method: string; key: string; status: number }>
  options: FakeS3Options
  close(): Promise<void>
}

export async function startFakeS3(options: FakeS3Options = {}): Promise<FakeS3> {
  const objects: FakeS3["objects"] = new Map()
  const lastWrite = new Map<string, number>()
  const log: FakeS3["log"] = []

  const handle = (request: IncomingMessage, body: Buffer): { status: number; headers?: Record<string, string>; body?: Buffer | string } => {
    const url = new URL(request.url ?? "/", "http://fake")
    const [, , ...rest] = url.pathname.split("/")
    const key = decodeURIComponent(rest.join("/"))
    const header = (name: string): string | undefined => request.headers[name] as string | undefined
    if (!/^AWS4-HMAC-SHA256 Credential=.+, SignedHeaders=.+, Signature=[0-9a-f]{64}$/u.test(header("authorization") ?? "")
      || header("x-amz-content-sha256") !== createHash("sha256").update(body).digest("hex")) {
      return { status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code></Error>" }
    }
    const current = objects.get(key)
    if (request.method === "GET" && url.searchParams.has("list-type")) {
      const prefix = url.searchParams.get("prefix") ?? ""
      const after = url.searchParams.get("continuation-token") ?? ""
      const keys = [...objects.keys()].filter(item => item.startsWith(prefix) && item > after).sort()
      const page = keys.slice(0, options.pageSize ?? 1_000)
      const truncated = page.length < keys.length
      return { status: 200, body: `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${
        page.map(item => `<Contents><Key>${item}</Key><LastModified>2026-12-27T00:00:00.000Z</LastModified><Size>${objects.get(item)!.bytes.length}</Size></Contents>`).join("")
      }${truncated ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}</ListBucketResult>` }
    }
    if (request.method === "GET") {
      if (!current) return { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" }
      if (header("if-none-match") === current.etag) return { status: 304, headers: { etag: current.etag } }
      const range = /^bytes=(\d+)-(\d+)$/u.exec(header("range") ?? "")
      if (range) return { status: 206, headers: { etag: current.etag }, body: current.bytes.subarray(Number(range[1]), Number(range[2]) + 1) }
      return { status: 200, headers: { etag: current.etag }, body: current.bytes }
    }
    if (request.method === "PUT") {
      const interval = options.sameKeyWriteIntervalMs ?? 0
      if (interval && Date.now() - (lastWrite.get(key) ?? 0) < interval) return { status: 429, body: "<Error><Code>TooManyRequests</Code></Error>" }
      if (!options.ignoreWriteConditions
        && ((header("if-none-match") === "*" && current) || (header("if-match") !== undefined && header("if-match") !== current?.etag))) {
        return { status: 412, body: "<Error><Code>PreconditionFailed</Code></Error>" }
      }
      const etag = `"${createHash("md5").update(body).digest("hex")}"`
      objects.set(key, { bytes: body, etag })
      lastWrite.set(key, Date.now())
      return { status: 200, headers: { etag } }
    }
    if (request.method === "DELETE") {
      objects.delete(key)
      return { status: 204 }
    }
    return { status: 405 }
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      setTimeout(() => {
        const result = handle(request, Buffer.concat(chunks))
        log.push({ method: request.method ?? "", key: decodeURIComponent((request.url ?? "").split("?")[0]!), status: result.status })
        response.writeHead(result.status, result.headers)
        response.end(result.body)
      }, options.latencyMs ?? 0)
    })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects, log, options,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

export const fetchTransport: HttpTransport = async request => {
  const response = await fetch(request.url, {
    method: request.method, headers: request.headers, redirect: "error", ...(request.body ? { body: request.body } : {}),
  })
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.arrayBuffer() }
}
