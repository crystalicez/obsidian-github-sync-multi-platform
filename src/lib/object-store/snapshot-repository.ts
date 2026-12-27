import { randomBytes, sha256Hex, toHex, utf8ToBytes } from "../bytes"
import { boundedMap } from "../v4/bounded-map"
import { decryptV4Payload, encryptV4Payload, V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES } from "../v4/crypto"
import { normalizeV4VaultPath } from "../v4/paths"
import type { RepositoryKeys } from "./envelope"
import { newestNumber, numberedKey } from "./numbered"
import { ObjectStoreOutcomeUnknownError, type ObjectStore } from "./types"

const FORMAT_VERSION = 1
export const HEAD_FOLDER = "heads"
export const CHUNK_BYTES = 4 * 1024 * 1024
export const PACK_BYTES = 8 * 1024 * 1024
export const MAX_DELTAS = 32
const MAX_RECENT_COMMITS = 64
const MAX_PUBLISH_ATTEMPTS = 6
/** WebCrypto work is asynchronous per call, so small files are sealed side by side. */
const CRYPTO_CONCURRENCY = 16
const MAX_BATCH_FILES = 64
const ID = /^[0-9a-f]{32}$/u
/** Commit IDs may be chosen by the caller, for example as Git-sized identifiers. */
const COMMIT_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{40})$/u
const MAX_MESSAGE_CHARS = 512
const HOUR = 60 * 60 * 1000
/**
 * Cleanup never removes an object or a superseded head younger than this. The two limits below are
 * far shorter, which is what makes cleanup safe without locking out other devices.
 */
export const CLEANUP_GRACE_MS = 24 * HOUR
/** Uploaded content must be published within this time, or it could already have been cleaned up. */
const MAX_PREPARED_AGE_MS = 6 * HOUR
/** After this long a missing "next head" may have been cleaned up, so the heads must be listed. */
const MAX_UNCONFIRMED_MS = 6 * HOUR

/** A byte range of one immutable pack holding one independently encrypted chunk. */
export interface ChunkRef {
  object: string
  offset: number
  length: number
}

/** Encrypted content that is not bound to a path. */
export interface SnapshotContent {
  sha256: string
  size: number
  version: string
  chunks: ChunkRef[]
}

export interface SnapshotRecord extends SnapshotContent {
  path: string
  mtime: number
}

export interface SnapshotPut {
  path: string
  /** Expected size, used only to bound how many files are resident at once. */
  size: number
  mtime: number
  read(): Promise<Uint8Array>
}

export interface SnapshotChanges {
  puts?: readonly SnapshotPut[]
  deletes?: readonly string[]
}

export interface SnapshotSegment {
  version: typeof FORMAT_VERSION
  puts: SnapshotRecord[]
  deletes: string[]
}

export interface SnapshotHead {
  version: typeof FORMAT_VERSION
  generation: number
  commitId: string
  base: string | null
  deltas: string[]
  /** Newest first; `recent[n]` is the commit n generations back. */
  recent: string[]
  message?: string
  /** Device clock, for display only. */
  createdAt?: number
}

export interface PreparedCommit {
  commitId: string
  segment: SnapshotSegment
  baseVersions: ReadonlyMap<string, string | undefined>
  uploads: Promise<void>
  startedAt: number
  /** When set, the commit must directly follow this one; nothing is rebased. */
  parent?: string | null
  message?: string
}

export interface StoredCommit {
  commitId: string
  parent: string | null
  puts: ReadonlyArray<{ path: string; content: SnapshotContent }>
  deletes: readonly string[]
  message: string
}

export interface SnapshotRepositoryOptions {
  concurrency?: number
  now?: () => number
}

/** Another device changed the same paths. The caller's planner must resolve them. */
export class SnapshotPathConflictError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`${paths.length} path(s) changed on another device.`)
    this.name = "SnapshotPathConflictError"
  }
}

/** The commit's required parent is no longer the newest snapshot. Nothing was published. */
export class SnapshotHeadChangedError extends Error {
  constructor() {
    super("Another device published first.")
    this.name = "SnapshotHeadChangedError"
  }
}

/** The generation never existed or its history has expired. */
export class SnapshotGenerationMissingError extends Error {
  constructor() {
    super("Remote snapshot head disappeared.")
    this.name = "SnapshotGenerationMissingError"
  }
}

const newId = (): string => toHex(randomBytes(16))
export const OBJECT_FOLDER = "objects"
const objectKey = (id: string): string => `${OBJECT_FOLDER}/${id}`

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function assertRecord(record: SnapshotRecord): void {
  const valid = !!record && typeof record.path === "string" && normalizeV4VaultPath(record.path) === record.path
    && typeof record.sha256 === "string" && /^[0-9a-f]{64}$/u.test(record.sha256) && isNonNegativeInteger(record.size)
    && Number.isFinite(record.mtime) && typeof record.version === "string" && ID.test(record.version) && Array.isArray(record.chunks)
    && record.chunks.every(chunk => !!chunk && typeof chunk.object === "string" && ID.test(chunk.object)
      && isNonNegativeInteger(chunk.offset) && isNonNegativeInteger(chunk.length)
      && chunk.length > V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES && chunk.offset + chunk.length <= PACK_BYTES)
    && record.chunks.reduce((sum, chunk) => sum + chunk.length - V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES, 0) === record.size
  if (!valid) throw new Error("Invalid snapshot record.")
}

/**
 * Snapshot store in which no object is ever overwritten.
 *
 * Every pack and index segment has a unique random key and is uploaded before the head that refers
 * to it, so a reader sees either the old or the new snapshot, never a mix. Generation N lives at a key
 * derived from N; atomic create-if-absent lets exactly one device publish each generation. A head
 * lists one base segment and a short run of deltas, so a small edit costs three writes.
 */
export class SnapshotRepository {
  private head: SnapshotHead | null = null
  private files = new Map<string, SnapshotRecord>()

  /** When this device last knew its head to be the newest one. */
  private confirmedAt: number | undefined
  private readonly concurrency: number
  private readonly now: () => number

  constructor(private readonly store: ObjectStore, private readonly keys: RepositoryKeys, options: SnapshotRepositoryOptions = {}) {
    this.concurrency = options.concurrency ?? 6
    this.now = options.now ?? (() => Date.now())
  }

  get records(): ReadonlyMap<string, SnapshotRecord> { return this.files }
  get generation(): number { return this.head?.generation ?? 0 }
  get commitId(): string | null { return this.head?.commitId ?? null }

  /** Returns false when nothing newer exists; that costs a single request. */
  async refresh(): Promise<boolean> {
    const known = this.head
    const startedAt = this.now()
    const probed = known && this.within(this.confirmedAt, MAX_UNCONFIRMED_MS)
      ? await this.store.get(numberedKey(HEAD_FOLDER, this.generation + 1))
      : undefined
    if (probed?.status === "missing") {
      this.confirmedAt = startedAt
      return false
    }
    const listed = await newestNumber(this.store, HEAD_FOLDER)
    if (listed < this.generation) throw new Error("Remote snapshot head disappeared.")
    // A stale listing after a successful probe is harmless: that head is used and the next call continues.
    const generation = probed ? Math.max(listed, this.generation + 1) : listed
    if (generation === this.generation) {
      this.confirmedAt = startedAt
      return false
    }
    const next = await (probed?.status === "found" && generation === this.generation + 1
      ? this.decodeHead(probed.bytes, generation)
      : this.loadHead(generation))
    const distance = known ? next.generation - known.generation : 0
    if (known && distance < next.recent.length && next.recent[distance] !== known.commitId) {
      throw new Error("Remote snapshot history diverged from this device.")
    }
    const incremental = known !== null && next.base === known.base
      && known.deltas.every((id, index) => next.deltas[index] === id)
    const missing = incremental ? next.deltas.slice(known.deltas.length) : [...(next.base ? [next.base] : []), ...next.deltas]
    const segments = await this.loadSegments(missing)
    // Build aside so a failed read never leaves a half-applied snapshot.
    const files = incremental ? new Map(this.files) : new Map<string, SnapshotRecord>()
    for (const segment of segments) applySegment(files, segment)
    this.files = files
    this.head = next
    this.confirmedAt = startedAt
    return true
  }

  async loadHead(generation: number): Promise<SnapshotHead> {
    const result = await this.store.get(numberedKey(HEAD_FOLDER, generation))
    if (result.status !== "found") throw new SnapshotGenerationMissingError()
    return this.decodeHead(result.bytes, generation)
  }

  async loadSegments(ids: readonly string[]): Promise<SnapshotSegment[]> {
    return boundedMap(ids, this.concurrency, id => this.readSegment(id))
  }

  /** The complete file list of any generation that cleanup has retained. */
  async loadSnapshot(generation: number): Promise<Map<string, SnapshotRecord>> {
    const head = await this.loadHead(generation)
    const files = new Map<string, SnapshotRecord>()
    for (const segment of await this.loadSegments([...(head.base ? [head.base] : []), ...head.deltas])) applySegment(files, segment)
    return files
  }

  async commit(changes: SnapshotChanges): Promise<void> {
    await this.publish(await this.prepare(changes))
  }

  /** Encrypts and starts uploading content. Nothing becomes visible until `publish`. */
  async prepare(changes: SnapshotChanges): Promise<PreparedCommit> {
    const puts = changes.puts ?? []
    const deletes = (changes.deletes ?? []).map(normalizeV4VaultPath)
    const paths = [...puts.map(put => normalizeV4VaultPath(put.path)), ...deletes]
    if (new Set(paths).size !== paths.length) throw new Error("A path may appear only once in a commit.")
    const baseVersions = new Map(paths.map(path => [path, this.files.get(path)?.version]))
    const writer = this.openWriter()
    const records: SnapshotRecord[] = []
    try {
      for (const batch of batches(puts)) {
        records.push(...await boundedMap(batch, CRYPTO_CONCURRENCY, async put => ({
          path: normalizeV4VaultPath(put.path), mtime: put.mtime, ...await writer.add(await put.read()),
        })))
      }
    } catch (error) {
      await writer.finish().catch(() => undefined)
      throw error
    }
    return { commitId: newId(), segment: { version: FORMAT_VERSION, puts: records, deletes }, baseVersions, uploads: started(writer.finish()), startedAt: writer.startedAt }
  }

  /** Accepts content before its path is known. Uploads start as soon as a pack is full. */
  openWriter(): SnapshotWriter {
    return new SnapshotWriter(this.store, this.concurrency, this.now(), (bytes, version, index) =>
      encryptV4Payload(this.keys.contentKey, bytes, this.chunkContext(version, index)))
  }

  /**
   * A commit that must directly follow `parent`. Content must come from `writer` or from the parent
   * snapshot itself; anything older could already have been cleaned up.
   */
  prepareStored(commit: StoredCommit, writer: SnapshotWriter): PreparedCommit {
    const puts = commit.puts.map(({ path, content }): SnapshotRecord => ({
      path: normalizeV4VaultPath(path), mtime: 0, sha256: content.sha256, size: content.size, version: content.version, chunks: content.chunks,
    }))
    const deletes = commit.deletes.map(normalizeV4VaultPath)
    const paths = [...puts.map(put => put.path), ...deletes]
    if (new Set(paths).size !== paths.length) throw new Error("A path may appear only once in a commit.")
    if (!COMMIT_ID.test(commit.commitId) || commit.message.length > MAX_MESSAGE_CHARS) throw new Error("Invalid snapshot commit.")
    return {
      commitId: commit.commitId, segment: { version: FORMAT_VERSION, puts, deletes }, baseVersions: new Map(),
      uploads: started(writer.finish()), startedAt: writer.startedAt, parent: commit.parent, message: commit.message,
    }
  }

  /**
   * Publishes the next generation atomically. Independent changes from other devices are rebased without uploading
   * content again; overlapping changes throw SnapshotPathConflictError with nothing published.
   */
  async publish(commit: PreparedCommit): Promise<void> {
    if (commit.baseVersions.size === 0 && commit.parent === undefined) return
    let delta: string | undefined
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt++) {
      // Without a recent confirmation the next generation may have existed and been cleaned up;
      // creating it again would fork the history.
      if (!this.within(this.confirmedAt, MAX_UNCONFIRMED_MS)) await this.refresh()
      const conflicts = [...commit.baseVersions].filter(([path, version]) => this.files.get(path)?.version !== version).map(([path]) => path)
      if (conflicts.length > 0) {
        await commit.uploads
        throw new SnapshotPathConflictError(conflicts)
      }
      if (commit.parent !== undefined && commit.parent !== this.commitId) {
        await commit.uploads
        throw new SnapshotHeadChangedError()
      }
      const files = new Map(this.files)
      applySegment(files, commit.segment)
      const compact = (this.head?.deltas.length ?? 0) >= MAX_DELTAS
      let segment: string
      if (compact) {
        const [id] = await Promise.all([this.writeSegment({ version: FORMAT_VERSION, puts: [...files.values()], deletes: [] }), commit.uploads])
        segment = id
      } else {
        const [id] = await Promise.all([delta ?? this.writeSegment(commit.segment), commit.uploads])
        segment = delta = id
      }
      const next: SnapshotHead = {
        version: FORMAT_VERSION,
        generation: this.generation + 1,
        commitId: commit.commitId,
        base: compact ? segment : this.head?.base ?? null,
        deltas: compact ? [] : [...(this.head?.deltas ?? []), segment],
        recent: [commit.commitId, ...(this.head?.recent ?? [])].slice(0, MAX_RECENT_COMMITS),
        ...(commit.message === undefined ? {} : { message: commit.message, createdAt: this.now() }),
      }
      const bytes = await encryptV4Payload(this.keys.indexKey, utf8ToBytes(JSON.stringify(next)), this.headContext(next.generation))
      if (!this.within(commit.startedAt, MAX_PREPARED_AGE_MS)) throw new Error("Prepared changes are too old to publish; prepare them again.")
      if (!this.within(this.confirmedAt, MAX_UNCONFIRMED_MS)) continue
      const startedAt = this.now()
      try {
        if (await this.store.create(numberedKey(HEAD_FOLDER, next.generation), bytes) === "created") {
          this.files = files
          this.head = next
          this.confirmedAt = startedAt
          return
        }
      } catch (error) {
        if (!(error instanceof ObjectStoreOutcomeUnknownError)) throw error
      }
      // Lost the race, or the response was lost. The authenticated head tells which. Repeating is safe:
      // a delayed first write and the retry target the same absent key, so only one can apply.
      await this.refresh()
      if (this.head?.recent.includes(commit.commitId)) return
    }
    throw new Error("Remote snapshot is changing too quickly; try again later.")
  }

  /** Reads verified contents, fetching one bounded range per pack. */
  async readFiles(
    paths: readonly string[],
    onFile: (record: SnapshotRecord, bytes: Uint8Array) => Promise<void> | void,
    files: ReadonlyMap<string, SnapshotRecord> = this.files,
  ): Promise<void> {
    interface Pending { record: SnapshotRecord; parts: Uint8Array[]; remaining: number }
    const byObject = new Map<string, Array<{ file: Pending; index: number; chunk: ChunkRef }>>()
    const finish = async (file: Pending): Promise<void> => {
      const bytes = concat(file.parts, file.record.size)
      if (await sha256Hex(bytes) !== file.record.sha256) throw new Error("Snapshot content hash mismatch.")
      await onFile(file.record, bytes)
    }
    for (const path of new Set(paths)) {
      const record = files.get(path)
      if (!record) throw new Error("Snapshot path does not exist.")
      const file: Pending = { record, parts: [], remaining: record.chunks.length }
      if (record.chunks.length === 0) await finish(file)
      record.chunks.forEach((chunk, index) => {
        const wanted = byObject.get(chunk.object) ?? []
        wanted.push({ file, index, chunk })
        byObject.set(chunk.object, wanted)
      })
    }
    await boundedMap([...byObject], this.concurrency, async ([object, wanted]) => {
      const start = Math.min(...wanted.map(item => item.chunk.offset))
      const end = Math.max(...wanted.map(item => item.chunk.offset + item.chunk.length))
      const result = await this.store.get(objectKey(object), { range: { offset: start, length: end - start } })
      if (result.status !== "found") throw new Error("Snapshot content object is missing.")
      await boundedMap(wanted, CRYPTO_CONCURRENCY, async ({ file, index, chunk }) => {
        const sealed = result.bytes.subarray(chunk.offset - start, chunk.offset - start + chunk.length)
        file.parts[index] = await decryptV4Payload(this.keys.contentKey, sealed, this.chunkContext(file.record.version, index))
        if (--file.remaining === 0) await finish(file)
      })
    })
  }

  /** A clock that moved backwards counts as expired. */
  private within(since: number | undefined, limit: number): boolean {
    const elapsed = since === undefined ? -1 : this.now() - since
    return elapsed >= 0 && elapsed < limit
  }

  private chunkContext(version: string, index: number) {
    return { kind: "part" as const, aad: `object-store:${this.keys.repoId}:${version}:${index}` }
  }

  private headContext(generation: number) {
    return { kind: "head" as const, aad: `object-store:${this.keys.repoId}:${generation}` }
  }

  private segmentContext(id: string) {
    return { kind: "index" as const, aad: `object-store:${this.keys.repoId}:${id}` }
  }

  private async writeSegment(segment: SnapshotSegment): Promise<string> {
    const id = newId()
    await this.store.put(objectKey(id), await encryptV4Payload(this.keys.indexKey, utf8ToBytes(JSON.stringify(segment)), this.segmentContext(id)))
    return id
  }

  private async readSegment(id: string): Promise<SnapshotSegment> {
    const result = await this.store.get(objectKey(id))
    if (result.status !== "found") throw new Error("Snapshot index segment is missing.")
    const plaintext = await decryptV4Payload(this.keys.indexKey, result.bytes, this.segmentContext(id))
    const segment = JSON.parse(new TextDecoder().decode(plaintext)) as SnapshotSegment
    if (segment?.version !== FORMAT_VERSION || !Array.isArray(segment.puts) || !Array.isArray(segment.deletes)
      || !segment.deletes.every(path => typeof path === "string")) throw new Error("Invalid snapshot index segment.")
    segment.puts.forEach(assertRecord)
    return segment
  }

  private async decodeHead(bytes: Uint8Array, generation: number): Promise<SnapshotHead> {
    const plaintext = await decryptV4Payload(this.keys.indexKey, bytes, this.headContext(generation))
    const head = JSON.parse(new TextDecoder().decode(plaintext)) as SnapshotHead
    const ids = (value: unknown, maximum: number, pattern = ID): boolean => Array.isArray(value) && value.length <= maximum
      && value.every(id => typeof id === "string" && pattern.test(id))
    if (head?.version !== FORMAT_VERSION || head.generation !== generation || !ids([head.commitId], 1, COMMIT_ID)
      || !(head.base === null || ids([head.base], 1)) || !ids(head.deltas, MAX_DELTAS) || !ids(head.recent, MAX_RECENT_COMMITS, COMMIT_ID)
      || head.recent[0] !== head.commitId || head.recent.length !== Math.min(generation, MAX_RECENT_COMMITS)
      || !(head.message === undefined || (typeof head.message === "string" && head.message.length <= MAX_MESSAGE_CHARS))
      || !(head.createdAt === undefined || Number.isFinite(head.createdAt))) {
      throw new Error("Invalid snapshot head.")
    }
    return head
  }
}

export function applySegment(files: Map<string, SnapshotRecord>, segment: SnapshotSegment): void {
  for (const path of segment.deletes) files.delete(path)
  for (const record of segment.puts) files.set(record.path, record)
}

/** Groups files so that one batch holds about one pack of plaintext (or a single larger file). */
function* batches(puts: readonly SnapshotPut[]): Generator<SnapshotPut[]> {
  let batch: SnapshotPut[] = []
  let size = 0
  for (const put of puts) {
    if (batch.length > 0 && (batch.length >= MAX_BATCH_FILES || size + put.size > PACK_BYTES)) {
      yield batch
      batch = []
      size = 0
    }
    batch.push(put)
    size += put.size
  }
  if (batch.length > 0) yield batch
}

function newPack(): { id: string; parts: Uint8Array[]; size: number } {
  return { id: newId(), parts: [], size: 0 }
}

function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
  const result = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  if (offset !== size) throw new Error("Snapshot content length mismatch.")
  return result
}

/** Marks the rejection as handled here; `publish` reports it. */
function started(uploads: Promise<void>): Promise<void> {
  uploads.catch(() => undefined)
  return uploads
}

/** Packs encrypted chunks together so that many small files cost few requests. */
export class SnapshotWriter {
  private pack = newPack()
  private readonly uploads: UploadPool

  constructor(
    store: ObjectStore, slots: number, readonly startedAt: number,
    private readonly seal: (bytes: Uint8Array, version: string, index: number) => Promise<Uint8Array>,
  ) { this.uploads = new UploadPool(store, slots) }

  /** Safe to call concurrently. Resolves once the content is encrypted and placed, not yet uploaded. */
  async add(bytes: Uint8Array): Promise<SnapshotContent> {
    const content: SnapshotContent = { sha256: await sha256Hex(bytes), size: bytes.byteLength, version: newId(), chunks: [] }
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
      const chunk = await this.seal(bytes.subarray(offset, offset + CHUNK_BYTES), content.version, offset / CHUNK_BYTES)
      while (this.pack.size + chunk.byteLength > PACK_BYTES) await this.flush()
      content.chunks.push({ object: this.pack.id, offset: this.pack.size, length: chunk.byteLength })
      this.pack.parts.push(chunk)
      this.pack.size += chunk.byteLength
    }
    return content
  }

  /** Call once, after every `add` has settled. */
  async finish(): Promise<void> {
    await this.flush().catch(() => undefined) // The same failure is reported by done().
    await this.uploads.done()
  }

  private async flush(): Promise<void> {
    if (this.pack.size === 0) return
    const full = this.pack
    this.pack = newPack()
    await this.uploads.add(objectKey(full.id), concat(full.parts, full.size))
  }
}

/** Bounds resident packs: `add` waits while every slot is uploading. */
class UploadPool {
  private readonly active = new Set<Promise<void>>()
  private failure: { error: unknown } | undefined

  constructor(private readonly store: ObjectStore, private readonly slots: number) {}

  async add(key: string, bytes: Uint8Array): Promise<void> {
    while (this.active.size >= this.slots) await Promise.race(this.active)
    if (this.failure) throw this.failure.error
    const task: Promise<void> = this.store.put(key, bytes)
      .catch(error => { this.failure ??= { error } })
      .finally(() => { this.active.delete(task) })
    this.active.add(task)
  }

  async done(): Promise<void> {
    await Promise.all(this.active)
    if (this.failure) throw this.failure.error
  }
}
