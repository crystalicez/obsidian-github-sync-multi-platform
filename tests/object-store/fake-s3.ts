import { createHash, createHmac } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"

export type FakeS3Fault = "conflict" | "error" | "unavailable" | "full" | "webpage" | "no-bucket"

const FAULTS: Record<FakeS3Fault, { status: number; headers?: Record<string, string>; body: string }> = {
  // S3 answers this while another conditional write to the same key is running.
  conflict: { status: 409, body: "<Error><Code>ConditionalRequestConflict</Code></Error>" },
  error: { status: 500, body: "<Error><Code>InternalError</Code></Error>" },
  unavailable: { status: 503, headers: { "content-type": "text/html" }, body: "<html>Service unavailable</html>" },
  full: { status: 403, body: "<Error><Code>QuotaExceeded</Code></Error>" },
  webpage: { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<!DOCTYPE html><html>Sign in to the network</html>" },
  "no-bucket": { status: 404, body: "<Error><Code>NoSuchBucket</Code></Error>" },
}

export interface FakeS3Options {
  /** Secret by access key ID. Signatures are checked as strictly as the strictest known services do. */
  credentials?: Record<string, string>
  /** Refuses requests whose signed time is more than 15 minutes away from the server's clock. */
  checkClock?: boolean
  /** Answers this request without executing it. */
  fault?: (request: { method: string; key: string; list: boolean }) => FakeS3Fault | undefined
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
  /** Models a provider that reports no ETag. */
  hideEtags?: boolean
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

const sha256 = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex")
const encode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
/** Lower case hexadecimal MD5, as for objects written in one request. */
const etagOf = (bytes: Buffer): string => createHash("md5").update(bytes).digest("hex")

/** SigV4 from the raw request line. "+" is not a space here, as on servers that follow RFC 3986. */
function signatureError(request: IncomingMessage, body: Buffer, credentials: Record<string, string>): string | undefined {
  const header = (name: string): string => String(request.headers[name] ?? "")
  const match = /^AWS4-HMAC-SHA256 Credential=([^/,]+)\/(\d{8}\/[^/,]+\/s3\/aws4_request), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/u.exec(header("authorization"))
  if (!match) return "AccessDenied"
  const [, id, scope, signedHeaders, signature] = match as unknown as [string, string, string, string, string]
  const secret = credentials[id]
  if (secret === undefined) return "InvalidAccessKeyId"
  const signed = signedHeaders.split(";")
  if (header("x-amz-content-sha256") !== sha256(body)) return "XAmzContentSHA256Mismatch"
  // Everything that changes the meaning of the request must be signed.
  const relevant = Object.keys(request.headers).filter(name => name === "host" || name === "range" || name.startsWith("if-") || name.startsWith("x-amz-"))
  if (relevant.some(name => !signed.includes(name))) return "AccessDenied"
  const [path = "", query = ""] = (request.url ?? "").split("?")
  const canonicalQuery = query.split("&").filter(Boolean).map(pair => {
    const [name = "", value = ""] = pair.split("=")
    return `${encode(decodeURIComponent(name))}=${encode(decodeURIComponent(value))}`
  }).sort().join("&")
  const canonicalRequest = [
    request.method, path.split("/").map(part => encode(decodeURIComponent(part))).join("/"), canonicalQuery,
    ...signed.map(name => `${name}:${header(name).trim()}`), "", signedHeaders, sha256(body),
  ].join("\n")
  let key: Buffer | string = `AWS4${secret}`
  for (const part of scope.split("/")) key = createHmac("sha256", key).update(part).digest()
  const text = ["AWS4-HMAC-SHA256", header("x-amz-date"), scope, sha256(canonicalRequest)].join("\n")
  return createHmac("sha256", key).update(text).digest("hex") === signature ? undefined : "SignatureDoesNotMatch"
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
    const fault = options.fault?.({ method: request.method ?? "", key, list: url.searchParams.has("list-type") })
    if (fault) return FAULTS[fault]
    const refused = signatureError(request, body, options.credentials ?? { test: "test" })
    if (refused) return { status: 403, body: `<Error><Code>${refused}</Code></Error>` }
    if (options.checkClock) {
      const signedAt = Date.parse((header("x-amz-date") ?? "").replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, "$1-$2-$3T$4:$5:$6Z"))
      if (!(Math.abs(signedAt - (options.now?.() ?? Date.now())) <= 15 * 60_000)) return { status: 403, body: "<Error><Code>RequestTimeTooSkewed</Code></Error>" }
    }
    const current = objects.get(key)
    if (request.method === "GET" && url.searchParams.has("list-type")) {
      const prefix = url.searchParams.get("prefix") ?? ""
      const after = url.searchParams.get("continuation-token") ?? ""
      const keys = [...objects.keys()].filter(item => item.startsWith(prefix) && item > after).sort()
      const page = keys.slice(0, Math.min(options.pageSize ?? 1_000, Number(url.searchParams.get("max-keys") ?? 1_000)))
      const truncated = page.length < keys.length
      return { status: 200, body: `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${
        page.map(item => `<Contents><Key>${item.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</Key><LastModified>${new Date(objects.get(item)!.modified ?? 0).toISOString()}</LastModified>${options.hideEtags ? "" : `<ETag>&quot;${etagOf(objects.get(item)!.bytes)}&quot;</ETag>`}<Size>${objects.get(item)!.bytes.length}</Size></Contents>`).join("")
      }${truncated ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}</ListBucketResult>` }
    }
    if (request.method === "GET") {
      if (!current) return { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" }
      const range = /^bytes=(\d+)-(\d+)$/u.exec(header("range") ?? "")
      if (range && Number(range[1]) >= current.bytes.length) return { status: 416, body: "<Error><Code>InvalidRange</Code></Error>" }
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
      return { status: 200, ...(options.hideEtags ? {} : { headers: { etag: `"${etagOf(body)}"` } }) }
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
