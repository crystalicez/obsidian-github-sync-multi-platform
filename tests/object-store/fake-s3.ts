import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"

export interface FakeS3Options {
  /** Added to every request, to model a round trip. */
  latencyMs?: number
  /** Answers this many PUTs with 429 before accepting them. */
  throttledWrites?: number
  pageSize?: number
  /** Models a provider that accepts but ignores If-None-Match on PUT. */
  ignoreWriteConditions?: boolean
  /** Models a provider that checks the condition without making the write atomic. */
  racyWriteConditions?: boolean
  /** Supabase serves S3 below /storage/v1/s3. */
  basePath?: string
  /** Server clock used for LastModified. */
  now?: () => number
}

export interface FakeS3 {
  endpoint: string
  objects: Map<string, { bytes: Buffer; modified?: number }>
  log: Array<{ method: string; key: string; status: number }>
  options: FakeS3Options
  close(): Promise<void>
}

export async function startFakeS3(options: FakeS3Options = {}): Promise<FakeS3> {
  const objects: FakeS3["objects"] = new Map()
  const basePath = options.basePath ?? ""
  const log: FakeS3["log"] = []

  const handle = (request: IncomingMessage, body: Buffer, existedOnArrival: boolean): { status: number; headers?: Record<string, string>; body?: Buffer | string } => {
    const url = new URL(request.url ?? "/", "http://fake")
    const key = keyOf(request)
    if (key === undefined) return { status: 404, body: "<Error><Code>NoSuchBucket</Code></Error>" }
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
      const page = keys.slice(0, Math.min(options.pageSize ?? 1_000, Number(url.searchParams.get("max-keys") ?? 1_000)))
      const truncated = page.length < keys.length
      return { status: 200, body: `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${
        page.map(item => `<Contents><Key>${item}</Key><LastModified>${new Date(objects.get(item)!.modified ?? 0).toISOString()}</LastModified><Size>${objects.get(item)!.bytes.length}</Size></Contents>`).join("")
      }${truncated ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}</ListBucketResult>` }
    }
    if (request.method === "GET") {
      if (!current) return { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" }
      const range = /^bytes=(\d+)-(\d+)$/u.exec(header("range") ?? "")
      if (range) return { status: 206, body: current.bytes.subarray(Number(range[1]), Number(range[2]) + 1) }
      return { status: 200, body: current.bytes }
    }
    if (request.method === "PUT") {
      if (options.throttledWrites) {
        options.throttledWrites--
        return { status: 429, body: "<Error><Code>TooManyRequests</Code></Error>" }
      }
      const exists = options.racyWriteConditions ? existedOnArrival : current !== undefined
      if (!options.ignoreWriteConditions && header("if-none-match") === "*" && exists) {
        return { status: 412, body: "<Error><Code>PreconditionFailed</Code></Error>" }
      }
      objects.set(key, { bytes: body, modified: options.now?.() ?? Date.now() })
      return { status: 200 }
    }
    if (request.method === "DELETE") {
      objects.delete(key)
      return { status: 204 }
    }
    return { status: 405 }
  }

  const keyOf = (request: IncomingMessage): string | undefined => {
    const pathname = new URL(request.url ?? "/", "http://fake").pathname
    if (!pathname.startsWith(`${basePath}/`)) return undefined
    return decodeURIComponent(pathname.slice(basePath.length + 1).split("/").slice(1).join("/"))
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    const existedOnArrival = objects.has(keyOf(request) ?? "")
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      setTimeout(() => {
        const result = handle(request, Buffer.concat(chunks), existedOnArrival)
        log.push({ method: request.method ?? "", key: decodeURIComponent((request.url ?? "").split("?")[0]!), status: result.status })
        response.writeHead(result.status, result.headers)
        response.end(result.body)
      }, options.latencyMs ?? 0)
    })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}${basePath}`,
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
