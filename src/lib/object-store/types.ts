/** Provider-neutral boundary. A provider qualifies only if `putIf` is atomic. */
export interface ObjectStore {
  get(key: string, options?: ObjectGetOptions): Promise<ObjectGetResult>
  /** Unconditional write. Only safe for unique, never-reused keys. */
  put(key: string, bytes: Uint8Array): Promise<void>
  /** Atomic conditional write. Never retried internally after an unknown outcome. */
  putIf(key: string, bytes: Uint8Array, condition: ObjectWriteCondition): Promise<ConditionalPutResult>
  list(prefix: string): Promise<ObjectListEntry[]>
  delete(key: string): Promise<void>
}

export interface ObjectGetOptions {
  range?: { offset: number; length: number }
  ifNoneMatch?: string
}

export type ObjectGetResult =
  | { status: "found"; bytes: Uint8Array; etag: string }
  | { status: "not-modified" }
  | { status: "missing" }

export type ObjectWriteCondition = { type: "absent" } | { type: "match"; etag: string }

export type ConditionalPutResult = { status: "written"; etag: string } | { status: "precondition-failed" }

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

export class ObjectStoreHttpError extends Error {
  constructor(readonly operation: string, readonly status: number, readonly code: string) {
    super(`Object store ${operation} failed: HTTP ${status}${code ? ` ${code}` : ""}.`)
    this.name = "ObjectStoreHttpError"
  }
}
