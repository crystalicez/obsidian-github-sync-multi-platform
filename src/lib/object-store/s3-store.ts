import { encodeS3Component, signS3Request, type S3Credentials } from "./sigv4"
import { V4CancelledError, v4CancellationError } from "../v4/cancellation"
import {
  ObjectStoreClockError,
  ObjectStoreHttpError,
  ObjectStoreOutcomeUnknownError,
  ObjectStoreTimeoutError,
  ObjectStoreUnexpectedAnswerError,
  type ObjectGetOptions,
  type ObjectGetResult,
  type ObjectListEntry,
  type ObjectStore,
} from "./types"

export interface HttpRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: ArrayBuffer
}

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body: ArrayBuffer
}

/** Injected so desktop/mobile use Obsidian `requestUrl` (no CORS) and tests use fetch. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>

export interface S3StoreConfig {
  /**
   * https://<account>.r2.cloudflarestorage.com or
   * https://<project>.storage.supabase.co/storage/v1/s3
   */
  endpoint: string
  bucket: string
  region: string
  /** Every key is confined below this prefix. */
  prefix: string
  credentials: S3Credentials
}

export interface S3StoreMetrics {
  requests: number
  writes: number
  retries: number
  bytesSent: number
  bytesReceived: number
}

export interface S3StoreOptions {
  maxAttempts?: number
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
  /** Time that a request without content may take; content gets more. */
  timeoutMs?: number
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
const RETRYABLE = new Set([429, 500, 502, 503, 504])
const TIMEOUT_MS = 60_000
/** Slower than this per request means stuck. Six uploads at once still work at 200 kbit/s in total. */
const MIN_BYTES_PER_SECOND = 4 * 1024
/** For answers of unknown size: also enough for 16 MiB at 256 kbit/s. */
const UNKNOWN_BYTES = 2 * 1024 * 1024
const LIST_ENTRY_BYTES = 1024
/** S3 refuses requests signed with a time further off than this. */
const MAX_CLOCK_DIFFERENCE_MS = 15 * 60_000

function parseEndpoint(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new Error("Object store endpoint is not a valid URL.") }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error("Object store endpoint must use HTTPS.")
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("Object store endpoint must not contain a query, fragment or credentials.")
  }
  url.pathname = url.pathname.replace(/\/+$/u, "")
  return url
}

/** Throws a message that names the wrong field and never repeats its value. */
export function assertS3Location(config: Pick<S3StoreConfig, "endpoint" | "bucket" | "prefix">): { endpoint: URL; prefix: string } {
  const endpoint = parseEndpoint(config.endpoint)
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(config.bucket)) throw new Error("Invalid object store bucket name.")
  const prefix = config.prefix.replace(/^\/+|\/+$/gu, "")
  if (!prefix || prefix.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid object store prefix.")
  return { endpoint, prefix }
}

function decodeXml(value: string): string {
  return value.replace(/&(?:lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-f]+));/giu, (entity, decimal?: string, hex?: string) => {
    if (decimal) return String.fromCodePoint(Number(decimal))
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16))
    return ({ "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'", "&amp;": "&" } as Record<string, string>)[entity.toLowerCase()] ?? entity
  })
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`, "u").exec(xml)
  return match?.[1] === undefined ? undefined : decodeXml(match[1])
}

const plainEtag = (value: string | undefined): string | undefined => value?.replace(/^W\/|"/gu, "") || undefined

/** Objects are binary and S3 answers in XML, so a web page never comes from the storage itself. */
function isWebPage(response: HttpResponse): boolean {
  return response.body.byteLength > 0 && (/^text\/html\b/iu.test(response.headers["content-type"] ?? "")
    || /^\s*<(?:!doctype html|html)\b/iu.test(new TextDecoder().decode(response.body.slice(0, 256))))
}

export class S3ObjectStore implements ObjectStore {
  readonly metrics: S3StoreMetrics = { requests: 0, writes: 0, retries: 0, bytesSent: 0, bytesReceived: 0 }
  private readonly endpoint: URL
  private readonly root: string
  private readonly maxAttempts: number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly now: () => number
  private readonly timeoutMs: number
  private signal: AbortSignal | undefined

  constructor(private readonly config: S3StoreConfig, private readonly transport: HttpTransport, options: S3StoreOptions = {}) {
    const { endpoint, prefix } = assertS3Location(config)
    this.endpoint = endpoint
    if (!config.region) throw new Error("Object store region is required.")
    if (!config.credentials.accessKeyId || !config.credentials.secretAccessKey) throw new Error("Object store credentials are required.")
    this.root = `${prefix}/`
    this.maxAttempts = options.maxAttempts ?? 4
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => globalThis.setTimeout(resolve, milliseconds)))
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  }

  setAbortSignal(signal: AbortSignal | undefined): void { this.signal = signal }

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectGetResult> {
    const headers: Record<string, string> = {}
    if (options.range) {
      const { offset, length } = options.range
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1) throw new RangeError("Invalid object range.")
      headers["range"] = `bytes=${offset}-${offset + length - 1}`
    }
    const response = await this.retrying("GET", this.objectUrl(key), headers, undefined, options.range?.length ?? options.maxBytes ?? UNKNOWN_BYTES)
    if (response.status === 404 && this.errorCode(response) !== "NoSuchBucket") return { status: "missing" }
    if (response.status !== (options.range ? 206 : 200)) throw this.httpError("GET", response)
    const bytes = new Uint8Array(response.body)
    if (options.range && bytes.byteLength !== options.range.length) throw new Error("Object storage returned a truncated file. Sync again; if this continues, use Force Push on the device with the newest files.")
    return { status: "found", bytes }
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const response = await this.retrying("PUT", this.objectUrl(key), {}, bytes)
    if (response.status !== 200) throw this.httpError("PUT", response)
  }

  async create(key: string, bytes: Uint8Array, onCreated?: (etag: string | undefined) => void): Promise<"created" | "exists"> {
    for (let attempt = 1; ; attempt++) {
      let response: HttpResponse
      try {
        response = await this.send("PUT", this.objectUrl(key), { "if-none-match": "*" }, bytes)
      } catch {
        throw new ObjectStoreOutcomeUnknownError("create")
      }
      if (response.status === 200) {
        onCreated?.(plainEtag(response.headers["etag"]))
        return "created"
      }
      if (response.status === 412) return "exists"
      // 429 is a definitive rejection, so repeating is safe.
      if (response.status === 429 && attempt < this.maxAttempts) {
        await this.backoff(attempt, response)
        continue
      }
      // S3 answers 409 when a competing conditional write is in progress.
      if (response.status === 409 || response.status >= 500) throw new ObjectStoreOutcomeUnknownError("create")
      throw this.httpError("create", response)
    }
  }

  async list(prefix: string, limit = Number.POSITIVE_INFINITY): Promise<ObjectListEntry[]> {
    const entries: ObjectListEntry[] = []
    let token: string | undefined
    do {
      const url = this.bucketUrl("")
      const query: Array<[string, string]> = [["list-type", "2"], ["prefix", `${this.root}${prefix}`]]
      if (limit < 1_000) query.push(["max-keys", String(limit)])
      if (token) query.push(["continuation-token", token])
      // URLSearchParams would send a space as "+", which not every server reads as a space.
      url.search = query.map(([name, value]) => `${name}=${encodeS3Component(value)}`).join("&")
      const response = await this.retrying("GET", url, {}, undefined, Math.min(limit, 1_000) * LIST_ENTRY_BYTES)
      if (response.status !== 200) throw this.httpError("LIST", response)
      const xml = new TextDecoder().decode(response.body)
      if (!xml.includes("<ListBucketResult")) throw new ObjectStoreUnexpectedAnswerError()
      for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)) {
        const block = match[1] ?? ""
        const key = xmlValue(block, "Key")
        const size = Number(xmlValue(block, "Size"))
        if (!key?.startsWith(this.root) || !Number.isSafeInteger(size)) throw new Error("Object store returned an invalid listing.")
        const etag = plainEtag(xmlValue(block, "ETag"))
        entries.push({ key: key.slice(this.root.length), size, lastModified: Date.parse(xmlValue(block, "LastModified") ?? ""), ...(etag ? { etag } : {}) })
      }
      const next = xmlValue(xml, "IsTruncated") === "true" ? xmlValue(xml, "NextContinuationToken") : undefined
      if (xmlValue(xml, "IsTruncated") === "true" && (!next || next === token)) throw new Error("Object store returned an invalid listing page.")
      token = next
    } while (token && entries.length < limit)
    return entries.slice(0, limit)
  }

  async delete(key: string): Promise<void> {
    const response = await this.retrying("DELETE", this.objectUrl(key), {})
    if (response.status !== 204 && response.status !== 200 && response.status !== 404) throw this.httpError("DELETE", response)
  }

  private objectUrl(key: string): URL {
    if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(key) || key.split("/").some(part => part === "." || part === "..")) {
      throw new Error("Invalid object store key.")
    }
    return this.bucketUrl(`/${`${this.root}${key}`.split("/").map(encodeS3Component).join("/")}`)
  }

  private bucketUrl(suffix: string): URL {
    const url = new URL(this.endpoint)
    url.pathname = `${this.endpoint.pathname.replace(/\/$/u, "")}/${this.config.bucket}${suffix}`
    return url
  }

  /** For idempotent requests only. */
  private async retrying(method: string, url: URL, headers: Record<string, string>, body?: Uint8Array, expectedBytes?: number): Promise<HttpResponse> {
    let timedOut = false
    for (let attempt = 1; ; attempt++) {
      let response: HttpResponse | undefined
      try {
        response = await this.send(method, url, headers, body, expectedBytes)
      } catch (error) {
        if (attempt >= this.maxAttempts || error instanceof V4CancelledError || error instanceof ObjectStoreUnexpectedAnswerError) throw error
        // One more try uses a new connection, for example after the computer slept. More would only wait longer.
        if (error instanceof ObjectStoreTimeoutError && timedOut) throw error
        timedOut ||= error instanceof ObjectStoreTimeoutError
      }
      if (response && (!RETRYABLE.has(response.status) || attempt >= this.maxAttempts)) return response
      await this.backoff(attempt, response)
    }
  }

  private async backoff(attempt: number, response?: HttpResponse): Promise<void> {
    this.metrics.retries++
    const advised = Number(response?.headers["retry-after"]) * 1_000
    const floor = response?.status === 429 ? 1_000 : 250
    const delay = Math.max(floor * 2 ** (attempt - 1), Number.isFinite(advised) ? advised : 0)
    await this.until(this.sleep(Math.min(30_000, delay) + Math.random() * 100))
  }

  /** Stops waiting on abort or after the limit. The task itself cannot be stopped; its late result is ignored. */
  private async until<T>(task: Promise<T>, limitMs?: number): Promise<T> {
    const { signal } = this
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    let onAbort = (): void => undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(v4CancellationError(signal))
      if (signal?.aborted) onAbort()
      signal?.addEventListener("abort", onAbort, { once: true })
      if (limitMs !== undefined) timer = globalThis.setTimeout(() => reject(new ObjectStoreTimeoutError()), limitMs)
    })
    try {
      return await Promise.race([task, stopped])
    } finally {
      globalThis.clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  private async send(method: string, url: URL, headers: Record<string, string>, body: Uint8Array = new Uint8Array(), expectedBytes = 0): Promise<HttpResponse> {
    const signed = await signS3Request({
      method, url, body, headers: method === "PUT" ? { ...headers, "content-type": "application/octet-stream" } : headers, region: this.config.region, credentials: this.config.credentials, now: new Date(this.now()),
    })
    if (this.signal?.aborted) throw v4CancellationError(this.signal)
    this.metrics.requests++
    if (method === "PUT" || method === "DELETE") this.metrics.writes++
    this.metrics.bytesSent += body.byteLength
    const request: HttpRequest = { url: url.toString(), method, headers: signed }
    if (method === "PUT") {
      // Avoid copying a whole pack when the view already owns its buffer.
      request.body = (body.byteLength === body.buffer.byteLength ? body.buffer : body.slice().buffer) as ArrayBuffer
    }
    const answer = await this.until(this.transport(request), this.timeoutMs + (body.byteLength + expectedBytes) / MIN_BYTES_PER_SECOND * 1_000)
    this.metrics.bytesReceived += answer.body.byteLength
    const response = { ...answer, headers: Object.fromEntries(Object.entries(answer.headers).map(([name, value]) => [name.toLowerCase(), value])) }
    // Overloaded services also send error pages; those are worth another attempt.
    if (response.status < 500 && response.status !== 429 && isWebPage(response)) throw new ObjectStoreUnexpectedAnswerError()
    return response
  }

  private httpError(operation: string, response: HttpResponse): Error {
    const code = this.errorCode(response)
    // Some services do not name the reason, and then a wrong clock looks like a wrong key.
    const difference = Math.abs(this.now() - Date.parse(response.headers["date"] ?? ""))
    if (code === "RequestTimeTooSkewed" || ((response.status === 401 || response.status === 403)
      && ["", "AccessDenied", "SignatureDoesNotMatch"].includes(code) && difference > MAX_CLOCK_DIFFERENCE_MS)) return new ObjectStoreClockError()
    return new ObjectStoreHttpError(operation, response.status, code)
  }

  /** Only the S3 error code is used; the body can echo request details. */
  private errorCode(response: HttpResponse): string {
    const code = xmlValue(new TextDecoder().decode(response.body.slice(0, 4_096)), "Code") ?? ""
    return /^[A-Za-z0-9]{1,64}$/u.test(code) ? code : ""
  }
}
