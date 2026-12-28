/**
 * Provider-neutral boundary. The only atomic primitive is create-if-absent: some S3-compatible
 * services (Supabase Storage) ignore If-Match on uploads, so nothing here overwrites an object.
 */
export interface ObjectStore {
  get(key: string, options?: ObjectGetOptions): Promise<ObjectGetResult>
  /** Unconditional write. Only safe for unique random keys. */
  put(key: string, bytes: Uint8Array): Promise<void>
  /** Atomic create-if-absent. Never retried internally after an unknown outcome. */
  create(key: string, bytes: Uint8Array, onCreated?: (etag: string | undefined) => void): Promise<"created" | "exists">
  /** Keys in ascending order; `limit` returns only the first ones. */
  list(prefix: string, limit?: number): Promise<ObjectListEntry[]>
  delete(key: string): Promise<void>
  /** Until it is replaced, aborting this signal ends every wait for the server. */
  setAbortSignal?(signal: AbortSignal | undefined): void
}

export interface ObjectGetOptions {
  range?: { offset: number; length: number }
  /** The most a complete object can hold; allows a shorter time limit. */
  maxBytes?: number
}

export type ObjectGetResult =
  | { status: "found"; bytes: Uint8Array }
  | { status: "missing" }

export interface ObjectListEntry {
  key: string
  size: number
  lastModified: number
  /** Changes whenever the object is written again. Not every service reports it. */
  etag?: string
}

/** The request may or may not have been applied; the caller must read back before deciding. */
export class ObjectStoreOutcomeUnknownError extends Error {
  constructor(operation: string) {
    super(`Object store ${operation} outcome is unknown.`)
    this.name = "ObjectStoreOutcomeUnknownError"
  }
}

export class ObjectStoreHttpError extends Error {
  constructor(readonly operation: string, readonly status: number, readonly code: string) {
    const failed = `Object store ${operation} failed: HTTP ${status}${code ? ` ${code}` : ""}.`
    super(code === "NoSuchBucket" ? `The storage bucket does not exist. Check the endpoint and bucket name. ${failed}`
      : status === 507 || /quota/iu.test(code) ? `Storage is full. Use Review cleanup in the plugin settings or get more space, then sync again. ${failed}`
        : failed)
    this.name = "ObjectStoreHttpError"
  }
}

export class ObjectStoreTimeoutError extends Error {
  /** `unreachable`: small requests got no answer either, so trying again at once is pointless. */
  constructor(readonly unreachable = false) {
    super("Object storage did not answer in time. Check the connection, then sync again.")
    this.name = "ObjectStoreTimeoutError"
  }
}

/** Something between this device and the storage answered, for example the sign-in page of a network. */
export class ObjectStoreUnexpectedAnswerError extends Error {
  constructor() {
    super("Something other than object storage answered, such as a sign-in page. Check the network and the endpoint, then sync again.")
    this.name = "ObjectStoreUnexpectedAnswerError"
  }
}

export class ObjectStoreClockError extends Error {
  constructor() {
    super("Storage refused the request because this device's clock is wrong. Turn on automatic date and time, then sync again.")
    this.name = "ObjectStoreClockError"
  }
}
