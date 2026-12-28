/**
 * Provider-neutral boundary. The only atomic primitive is create-if-absent: some S3-compatible
 * services (Supabase Storage) ignore If-Match on uploads, so nothing here overwrites an object.
 */
export interface ObjectStore {
  get(key: string, options?: ObjectGetOptions): Promise<ObjectGetResult>
  /** Unconditional write. Only safe for unique random keys. */
  put(key: string, bytes: Uint8Array): Promise<void>
  /** Atomic create-if-absent. Never retried internally after an unknown outcome. */
  create(key: string, bytes: Uint8Array): Promise<"created" | "exists">
  /** Keys in ascending order; `limit` returns only the first ones. */
  list(prefix: string, limit?: number): Promise<ObjectListEntry[]>
  delete(key: string): Promise<void>
}

export interface ObjectGetOptions {
  range?: { offset: number; length: number }
}

export type ObjectGetResult =
  | { status: "found"; bytes: Uint8Array }
  | { status: "missing" }

export interface ObjectListEntry {
  key: string
  size: number
  lastModified: number
}

/** The request may or may not have been applied; the caller must read back before deciding. */
export class ObjectStoreOutcomeUnknownError extends Error {
  constructor(operation: string) {
    super(`Object store ${operation} outcome is unknown.`)
    this.name = "ObjectStoreOutcomeUnknownError"
  }
}

/** There was no usable answer. The same request can succeed later. */
export class ObjectStoreUnreachableError extends Error {
  constructor(message = "Object storage could not be reached.") {
    super(message)
    this.name = "ObjectStoreUnreachableError"
  }
}

export class ObjectStoreHttpError extends Error {
  constructor(readonly operation: string, readonly status: number, readonly code: string) {
    super(`Object store ${operation} failed: HTTP ${status}${code ? ` ${code}` : ""}.`)
    this.name = "ObjectStoreHttpError"
  }
}
