import { randomBytes, sha256Hex, toHex, utf8ToBytes } from "../bytes"
import { boundedMap } from "../v4/bounded-map"
import { createV4WholeBufferContentSource, type V4ContentSource } from "../v4/content-source"
import { v4CancellationError } from "../v4/cancellation"
import { decryptV4Payload, encryptV4Payload, V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES, type V4PayloadContext } from "../v4/crypto"
import { normalizeV4VaultPath } from "../v4/paths"
import { createV4IncrementalSha256 } from "../v4/incremental-hash"
import { deriveChunkTable, MIN_CHUNK_BYTES, splitChunks } from "./chunker"
import { NewerStorageFormatError, readRepositoryId, type RepositoryKeys } from "./envelope"
import { compress, decompress } from "./gzip"
import { entryTag, HEAD_FOLDER, newestEntries, numberedKey, parseNumberedKey } from "./numbered"
import { ObjectStoreOutcomeUnknownError, type ObjectListEntry, type ObjectStore } from "./types"

const FORMAT_VERSION = 2
export const PACK_BYTES = 8 * 1024 * 1024
export const MAX_DELTAS = 32
const MAX_RECENT_COMMITS = 64
const MAX_PUBLISH_ATTEMPTS = 6
/** WebCrypto work is asynchronous per call, so small files are sealed side by side. */
const CRYPTO_CONCURRENCY = 16
const MAX_BATCH_FILES = 64
/** Reading an unneeded gap of this size is cheaper than another request. */
const MAX_GAP_BYTES = 256 * 1024
const MAX_REMEMBERED_UPLOADS = 100_000
/** Ranges fetched ahead while a large file is written to disk. */
const READ_AHEAD = 4
const ID = /^[0-9a-f]{32}$/u
const SHA256 = /^[0-9a-f]{64}$/u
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
/** After this long the next generation may have been published and cleaned up, so the heads must be listed. */
const MAX_UNCONFIRMED_MS = 6 * HOUR
const MAX_HEAD_BYTES = 64 * 1024
/** Stands for commits whose ID was lost with their head. */
const UNKNOWN_COMMIT = "0".repeat(32)

/**
 * A byte range of one immutable pack holding one encrypted chunk. The encryption is bound to the chunk's
 * hash and not to a file or position, so any number of files and versions can share it.
 */
export interface ChunkRef {
  /** SHA-256 of the plaintext. */
  hash: string
  object: string
  offset: number
  length: number
}

/** Encrypted content that is not bound to a path. */
export interface SnapshotContent {
  sha256: string
  size: number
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
  /**
   * Set once a repair had to leave something out. A device that was last synced with an older generation
   * may still have it, and must compare its files without that base instead of deleting them.
   */
  origin?: number
  /** The newest generation that replaced lost content. Devices then forget where they uploaded something earlier. */
  repaired?: number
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
  /** The commit replaces lost content; see `SnapshotHead.repaired`. */
  repaired?: boolean
  /** The commit leaves out lost content; see `SnapshotHead.origin`. */
  incomplete?: boolean
}

export interface StoredCommit {
  commitId: string
  parent: string | null
  puts: ReadonlyArray<{ path: string; content: SnapshotContent }>
  deletes: readonly string[]
  message: string
  /** The commit replaces lost content; see `SnapshotHead.repaired`. */
  repaired?: boolean
  /** The commit leaves out lost content; see `SnapshotHead.origin`. */
  incomplete?: boolean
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

/** The storage folder no longer continues what this device saw: it was emptied, replaced or restored. */
export class SnapshotStorageChangedError extends Error {
  constructor(message = "Remote snapshot history diverged from this device.") {
    super(message)
    this.name = "SnapshotStorageChangedError"
  }
}

export class SnapshotDamagedError extends Error {
  constructor() {
    super("Some data in storage is missing or damaged. Files on this device are safe. Use Force Push on the device with the newest files to repair storage.")
    this.name = "SnapshotDamagedError"
  }
}

const newId = (): string => toHex(randomBytes(16))
export const OBJECT_FOLDER = "objects"
/**
 * A small entry here names an object that some device could not read. Only reading reveals content that was
 * altered but kept its size, and the device that notices is often not the one that can replace it.
 */
const REPORT_FOLDER = "reports"
const objectKey = (id: string): string => `${OBJECT_FOLDER}/${id}`

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function assertRecord(record: SnapshotRecord): void {
  const valid = !!record && typeof record.path === "string" && normalizeV4VaultPath(record.path) === record.path
    && typeof record.sha256 === "string" && SHA256.test(record.sha256) && isNonNegativeInteger(record.size)
    && Number.isFinite(record.mtime) && Array.isArray(record.chunks)
    && record.chunks.every(chunk => !!chunk && typeof chunk.hash === "string" && SHA256.test(chunk.hash) && typeof chunk.object === "string" && ID.test(chunk.object)
      && isNonNegativeInteger(chunk.offset) && isNonNegativeInteger(chunk.length)
      && chunk.length > V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES && chunk.offset + chunk.length <= PACK_BYTES)
    && record.chunks.reduce((sum, chunk) => sum + chunk.length - V4_ENCRYPTED_PAYLOAD_OVERHEAD_BYTES, 0) === record.size
  if (!valid) throw new SnapshotDamagedError()
}

const needing = (files: ReadonlyMap<string, SnapshotRecord>, locations: ReadonlySet<string>): SnapshotRecord[] =>
  [...files.values()].filter(record => record.chunks.some(chunk => locations.has(locationOf(chunk))))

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
  private table: Promise<Uint32Array> | undefined
  private readonly chunkIndexes = new WeakMap<ReadonlyMap<string, SnapshotRecord>, Map<string, ChunkRef>>()
  /** Chunks this device uploaded a short time ago, so an interrupted or repeated run continues where it was. */
  private readonly uploaded = new Map<string, { ref: ChunkRef; at: number }>()
  /** Packs whose upload was not confirmed, by object. They may still have been stored. */
  private readonly unconfirmed = new Map<string, { refs: readonly ChunkRef[]; at: number }>()
  private lastWriter: SnapshotWriter | undefined
  /** When this device last knew its head to be the newest one. */
  private confirmedAt: number | undefined
  /** `entryTag` of the config and head objects that were last read or written. */
  private configTag: string | undefined
  private headTag: string | undefined
  /** Generations up to this one are not continued: the next commit describes every file itself. */
  private skipped: number
  private skippedCommits: readonly string[] = []
  /** Stored files that may be used again although no snapshot is loaded. */
  private reusable: ReadonlyMap<string, SnapshotRecord> | undefined
  /** Locations that `inspect` found to be lost. */
  private lost: ReadonlySet<string> = new Set()
  /** Objects that are missing, or that this or another device could not read. New content never refers to them. */
  private readonly suspects = new Set<string>()
  private readonly concurrency: number
  private readonly now: () => number

  constructor(private readonly store: ObjectStore, private readonly keys: RepositoryKeys, options: SnapshotRepositoryOptions = {}) {
    this.concurrency = options.concurrency ?? 6
    this.now = options.now ?? (() => Date.now())
    this.configTag = keys.configTag
    this.skipped = keys.foreignHeads
  }

  get records(): ReadonlyMap<string, SnapshotRecord> { return this.files }
  get generation(): number { return this.head?.generation ?? this.skipped }
  get commitId(): string | null { return this.head?.commitId ?? null }
  get newestHead(): SnapshotHead | null { return this.head }

  /**
   * Returns false when nothing newer exists; that costs a single request. Throws SnapshotStorageChangedError
   * when storage does not continue from what this device saw.
   */
  async refresh(): Promise<boolean> {
    const known = this.head
    const startedAt = this.now()
    const newest = await newestEntries(this.store)
    await this.assertSameRepository(newest.config)
    const listed = newest.head ? parseNumberedKey(HEAD_FOLDER, newest.head.key) : 0
    if (known && (listed < known.generation || (listed === known.generation && entryTag(newest.head!) !== this.headTag))) {
      // Published by this device, listed late, or replaced by another history.
      const current = await this.loadHead(known.generation).catch((error: unknown) => {
        if (error instanceof SnapshotGenerationMissingError) return undefined
        throw error
      })
      if (current?.commitId !== known.commitId) throw new SnapshotStorageChangedError()
      if (listed < known.generation) return false
      this.headTag = entryTag(newest.head!)
    }
    if (listed <= this.generation) {
      this.confirmedAt = startedAt
      return false
    }
    const next = await this.loadHead(listed)
    const distance = known ? next.generation - known.generation : 0
    if (known && distance < next.recent.length && next.recent[distance] !== known.commitId) throw new SnapshotStorageChangedError()
    const incremental = known !== null && next.base === known.base
      && known.deltas.every((id, index) => next.deltas[index] === id)
    const missing = incremental ? next.deltas.slice(known.deltas.length) : [...(next.base ? [next.base] : []), ...next.deltas]
    const segments = await this.loadSegments(missing)
    // Build aside so a failed read never leaves a half-applied snapshot.
    const files = incremental ? new Map(this.files) : new Map<string, SnapshotRecord>()
    for (const segment of segments) applySegment(files, segment)
    if (!known) await this.loadReports()
    else if (next.repaired !== known.repaired) {
      this.uploaded.clear()
      this.suspects.clear()
    }
    this.files = files
    this.head = next
    this.headTag = entryTag(newest.head!)
    this.confirmedAt = startedAt
    return true
  }

  /**
   * For Force Push: reads the newest snapshot again and looks for content that is missing, so that it is uploaded
   * again instead of being referred to. The sizes of all objects show what was removed or shortened. Read are
   * only the files that `mustRead` names and what could not be read before. When the index itself cannot be
   * read, the repository then looks empty and the next commit does not build on it.
   */
  async inspect(mustRead: (path: string) => boolean): Promise<void> {
    this.reset()
    const { config, head } = await newestEntries(this.store)
    await this.assertSameRepository(config)
    try {
      await this.refresh()
    } catch (error) {
      if (!(error instanceof SnapshotDamagedError)) throw error
      const generation = parseNumberedKey(HEAD_FOLDER, head!.key)
      this.startOver(generation, (await this.loadHead(generation).catch(() => null))?.recent ?? [])
      await this.loadReports()
    }
    // Also what an interrupted run uploaded, because the next commit may refer to it.
    const uploaded = [...this.uploaded.values()].filter(({ at }) => this.within(at, MAX_PREPARED_AGE_MS)).map(({ ref }) => ref)
    const read = new Set([...this.files.values()].filter(record => mustRead(record.path)).flatMap(record => record.chunks.map(locationOf)))
    this.lost = await this.findLost(uploaded, chunk => read.has(locationOf(chunk)) || this.suspects.has(chunk.object))
    for (const [hash, { ref }] of this.uploaded) if (this.lost.has(locationOf(ref))) this.uploaded.delete(hash)
  }

  /** Reads everything that the current snapshot needs. Returns the files that are missing or damaged. */
  async verifyAll(onProgress?: (checkedBytes: number, totalBytes: number) => void, signal?: AbortSignal): Promise<SnapshotRecord[]> {
    const { files } = this // A sync may continue with a newer snapshot meanwhile.
    return needing(files, await this.findLost([], () => true, onProgress, signal))
  }

  private async findLost(
    extra: readonly ChunkRef[], mustRead: (chunk: ChunkRef) => boolean, onProgress?: (checkedBytes: number, totalBytes: number) => void, signal?: AbortSignal,
  ): Promise<ReadonlySet<string>> {
    const wanted = new Map<string, ChunkRef>()
    for (const chunk of [...extra, ...[...this.files.values()].flatMap(record => record.chunks)]) wanted.set(locationOf(chunk), chunk)
    const sizes = new Map((await this.store.list(`${OBJECT_FOLDER}/`)).map(entry => [entry.key.slice(OBJECT_FOLDER.length + 1), entry.size]))
    const lost = new Set<string>()
    const missing = new Set<string>()
    const unread: ChunkRef[] = []
    for (const [location, chunk] of wanted) {
      if ((sizes.get(chunk.object) ?? 0) < chunk.offset + chunk.length) {
        lost.add(location)
        missing.add(chunk.object)
      } else if (mustRead(chunk)) unread.push(chunk)
    }
    // One report is enough to warn after a restart, because every Force Push lists the objects again.
    const [first] = missing
    if (first && ![...missing].some(id => this.suspects.has(id))) await this.report(first)
    this.noteMissing(missing)
    const totalBytes = unread.reduce((sum, chunk) => sum + chunk.length, 0)
    let checkedBytes = 0
    const unlessDamaged = (chunks: readonly ChunkRef[]) => (error: unknown): undefined => {
      if (!(error instanceof SnapshotDamagedError)) throw error
      for (const chunk of chunks) lost.add(locationOf(chunk))
    }
    await boundedMap(groupRanges(unread), this.concurrency, async group => {
      if (signal?.aborted) throw v4CancellationError(signal)
      const sealed = await this.readGroup(group).catch(unlessDamaged(group.chunks))
      if (sealed) await boundedMap(group.chunks, CRYPTO_CONCURRENCY, (chunk, index) => this.openChunk(chunk, sealed[index]!).catch(unlessDamaged([chunk])))
      onProgress?.(checkedBytes += group.chunks.reduce((sum, chunk) => sum + chunk.length, 0), totalBytes)
    })
    if (signal?.aborted) throw v4CancellationError(signal)
    // Everything needed from these was read now, so an earlier read failed for another reason.
    const damaged = new Set([...lost].map(location => wanted.get(location)!.object))
    await this.clearReports([...new Set(unread.map(chunk => chunk.object))].filter(id => this.suspects.has(id) && !damaged.has(id)))
    return lost
  }

  /** Files of the newest snapshot that `inspect` found missing or damaged. */
  get lostFiles(): SnapshotRecord[] { return needing(this.files, this.lost) }

  /** Files of the newest snapshot that need an object which some device could not read. */
  get suspectFiles(): SnapshotRecord[] { return [...this.files.values()].filter(record => record.chunks.some(chunk => this.suspects.has(chunk.object))) }

  get hasSuspects(): boolean { return this.suspects.size > 0 }

  /** For what a listing made for another purpose shows. */
  noteMissing(objects: Iterable<string>): void { for (const id of objects) this.suspects.add(id) }

  private async loadReports(): Promise<void> {
    for (const { key } of await this.store.list(`${REPORT_FOLDER}/`)) {
      const id = key.slice(REPORT_FOLDER.length + 1)
      if (ID.test(id)) this.suspects.add(id)
    }
  }

  private async damagedIn(object: string): Promise<SnapshotDamagedError> {
    if (!this.suspects.has(object)) await this.report(object)
    return new SnapshotDamagedError()
  }

  /** Damage remains known to this device in any case, so failing to report it stops nothing. */
  private async report(object: string): Promise<void> {
    this.suspects.add(object)
    await this.store.put(`${REPORT_FOLDER}/${object}`, new Uint8Array([1])).catch(() => undefined)
  }

  /** After a repair was published. A report that remains only causes another look. */
  async clearReports(ids: readonly string[] = [...this.suspects]): Promise<void> {
    for (const id of ids) this.suspects.delete(id)
    await boundedMap(ids, this.concurrency, id => this.store.delete(`${REPORT_FOLDER}/${id}`).catch(() => undefined))
  }

  /** Makes the repository look empty, as after an unreadable index. Content that is still good is not uploaded again. */
  startOver(generation = this.generation, commits: readonly string[] = this.head?.recent ?? []): void {
    this.reusable = this.files
    this.skipped = generation
    this.skippedCommits = commits
    this.head = null
    this.files = new Map()
  }

  /** Ends what `inspect` began. Unless a commit followed, the next refresh reads the snapshot as it is. */
  endRepair(): void {
    if (!this.head) this.reset()
  }

  private reset(): void {
    this.head = null
    this.headTag = undefined
    this.files = new Map()
    this.skipped = this.keys.foreignHeads
    this.skippedCommits = []
    this.reusable = undefined
    this.lost = new Set()
    // Otherwise a commit could be placed below generations that this device no longer remembers.
    this.confirmedAt = undefined
  }

  private async assertSameRepository(config: ObjectListEntry | undefined): Promise<void> {
    if (config && entryTag(config) === this.configTag) return
    if (!config || await readRepositoryId(this.store, config) !== this.keys.repoId) {
      throw new SnapshotStorageChangedError("The storage folder was emptied or holds another vault now.")
    }
    this.configTag = entryTag(config)
  }

  async loadHead(generation: number): Promise<SnapshotHead> {
    const result = await this.store.get(numberedKey(HEAD_FOLDER, generation), { maxBytes: MAX_HEAD_BYTES })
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
    const baseVersions = new Map(paths.map(path => [path, this.files.get(path)?.sha256]))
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
    // A snapshot that was the newest one within the last hours cannot expire before this writer does.
    const known = this.within(this.confirmedAt, MAX_UNCONFIRMED_MS) ? this.chunkIndex(this.reusable ?? this.files) : undefined
    const confirmed = this.confirmUploads(this.lastWriter)
    return this.lastWriter = new SnapshotWriter(this.store, this.concurrency, this.now(), {
      table: () => this.chunkTable(),
      find: async hash => {
        await confirmed
        const recent = this.uploaded.get(hash)
        if (recent && !this.suspects.has(recent.ref.object) && this.within(recent.at, MAX_PREPARED_AGE_MS)) return recent.ref
        this.uploaded.delete(hash)
        const ref = known?.get(hash)
        return ref && !this.suspects.has(ref.object) && !this.lost.has(locationOf(ref)) ? ref : undefined
      },
      seal: (bytes, hash) => encryptV4Payload(this.keys.contentKey, bytes, this.chunkContext(hash)),
      now: this.now,
      onUploading: (id, refs, at) => { this.unconfirmed.set(id, { refs, at }) },
      onUploaded: id => this.remember(id),
    })
  }

  private remember(id: string): void {
    const upload = this.unconfirmed.get(id)
    if (!upload) return
    const { refs, at } = upload
    this.unconfirmed.delete(id)
    for (const ref of refs) this.uploaded.set(ref.hash, { ref, at })
    for (const oldest of this.uploaded.keys()) {
      if (this.uploaded.size <= MAX_REMEMBERED_UPLOADS) break
      this.uploaded.delete(oldest)
    }
  }

  /** Looks for packs that arrived although an earlier run failed or was stopped, so that they are not sent again. */
  private async confirmUploads(previous: SnapshotWriter | undefined): Promise<void> {
    await previous?.settled()
    await boundedMap([...this.unconfirmed], this.concurrency, async ([id, { refs, at }]) => {
      if (!this.within(at, MAX_PREPARED_AGE_MS)) return void this.unconfirmed.delete(id)
      const last = refs.at(-1)!
      const [entry] = await this.store.list(objectKey(id), 1).catch(() => [])
      if (entry?.size === last.offset + last.length) this.remember(id)
    })
  }

  /**
   * Moves the newest snapshot's chunks out of the given packs and publishes that as a new generation with
   * the same files. The packs become removable once no kept snapshot needs them. Returns the bytes moved.
   */
  async repack(objects: ReadonlySet<string>, commitId: string, message: string, onProgress?: (bytes: number) => void): Promise<number> {
    const writer = this.openWriter()
    const wanted = new Map<string, ChunkRef>()
    const records = [...this.files.values()].filter(record => record.chunks.some(chunk => objects.has(chunk.object)))
    for (const record of records) for (const chunk of record.chunks) if (objects.has(chunk.object)) wanted.set(locationOf(chunk), chunk)
    const moved = new Map<string, ChunkRef>()
    let bytes = 0
    try {
      await boundedMap(groupRanges([...wanted.values()]), this.concurrency, async group => {
        const sealed = await this.readGroup(group)
        for (const [index, chunk] of group.chunks.entries()) {
          // Never copy a damaged chunk into the snapshot everyone will use.
          await this.openChunk(chunk, sealed[index]!)
          moved.set(locationOf(chunk), await writer.place(chunk.hash, sealed[index]!))
          bytes += chunk.length
          onProgress?.(bytes)
        }
      })
    } catch (error) {
      await writer.finish().catch(() => undefined)
      throw error
    }
    if (moved.size === 0) return 0
    await this.publish(this.prepareStored({
      commitId, parent: this.commitId, message, deletes: [],
      puts: records.map(record => ({ path: record.path, content: { ...record, chunks: record.chunks.map(chunk => moved.get(locationOf(chunk)) ?? chunk) } })),
    }, writer))
    return bytes
  }

  /**
   * A commit that must directly follow `parent`. Content must come from `writer` or from the parent
   * snapshot itself; anything older could already have been cleaned up. `startedAt` is when the first
   * upload of that content may have begun, if that was before the writer was opened.
   */
  prepareStored(commit: StoredCommit, writer: SnapshotWriter, startedAt = writer.startedAt): PreparedCommit {
    const puts = commit.puts.map(({ path, content }): SnapshotRecord => ({
      path: normalizeV4VaultPath(path), mtime: 0, sha256: content.sha256, size: content.size, chunks: content.chunks,
    }))
    const deletes = commit.deletes.map(normalizeV4VaultPath)
    const paths = [...puts.map(put => put.path), ...deletes]
    if (new Set(paths).size !== paths.length) throw new Error("A path may appear only once in a commit.")
    if (!COMMIT_ID.test(commit.commitId) || commit.message.length > MAX_MESSAGE_CHARS) throw new Error("Invalid snapshot commit.")
    if (puts.some(put => put.chunks.some(chunk => this.lost.has(locationOf(chunk))))) throw new SnapshotDamagedError()
    return {
      commitId: commit.commitId, segment: { version: FORMAT_VERSION, puts, deletes }, baseVersions: new Map(),
      uploads: started(writer.finish()), startedAt: Math.min(startedAt, writer.startedAt), parent: commit.parent, message: commit.message,
      ...(commit.repaired ? { repaired: true } : {}), ...(commit.incomplete ? { incomplete: true } : {}),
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
      // creating it again would fork the history. Storage may also have been replaced.
      if (!this.within(this.confirmedAt, MAX_UNCONFIRMED_MS)) await this.refresh()
      const conflicts = [...commit.baseVersions].filter(([path, version]) => this.files.get(path)?.sha256 !== version).map(([path]) => path)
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
      const startsOver = !this.head && this.skipped > 0
      const compact = startsOver || (this.head?.deltas.length ?? 0) >= MAX_DELTAS
      let segment: string
      if (compact) {
        const [id] = await Promise.all([this.writeSegment({ version: FORMAT_VERSION, puts: [...files.values()], deletes: [] }), commit.uploads])
        segment = id
      } else {
        const [id] = await Promise.all([delta ?? this.writeSegment(commit.segment), commit.uploads])
        segment = delta = id
      }
      // Storage can have been emptied, replaced or repaired during the upload. This leaves no more than the time of one request.
      if (await this.refreshToPublish(startsOver)) continue
      const generation = this.generation + 1
      const recent = [commit.commitId, ...(this.head?.recent ?? this.skippedCommits)]
      while (recent.length < generation && recent.length < MAX_RECENT_COMMITS) recent.push(UNKNOWN_COMMIT)
      const origin = startsOver || commit.incomplete ? generation : this.head?.origin
      const repaired = startsOver || commit.repaired ? generation : this.head?.repaired
      const next: SnapshotHead = {
        version: FORMAT_VERSION,
        generation,
        commitId: commit.commitId,
        base: compact ? segment : this.head?.base ?? null,
        deltas: compact ? [] : [...(this.head?.deltas ?? []), segment],
        recent: recent.slice(0, MAX_RECENT_COMMITS),
        ...(origin === undefined ? {} : { origin }), ...(repaired === undefined ? {} : { repaired }),
        ...(commit.message === undefined ? {} : { message: commit.message, createdAt: this.now() }),
      }
      const bytes = await this.sealIndex(next, this.headContext(next.generation))
      if (!this.within(commit.startedAt, MAX_PREPARED_AGE_MS)) throw new Error("Prepared changes are too old to publish; prepare them again.")
      const startedAt = this.now()
      try {
        let tag: string | undefined
        if (await this.store.create(numberedKey(HEAD_FOLDER, next.generation), bytes, etag => { tag = etag }) === "created") {
          this.files = files
          this.head = next
          this.headTag = tag
          this.reusable = undefined
          this.confirmedAt = startedAt
          return
        }
      } catch (error) {
        if (!(error instanceof ObjectStoreOutcomeUnknownError)) throw error
      }
      // Lost the race, or the response was lost. The authenticated head tells which. Repeating is safe:
      // a delayed first write and the retry target the same absent key, so only one can apply.
      await this.refreshToPublish(startsOver)
      if (this.head?.recent.includes(commit.commitId)) return
    }
    throw new Error("Remote snapshot is changing too quickly; try again later.")
  }

  /** Another device may have published on top of the unreadable index that this commit replaces. */
  private refreshToPublish(startsOver: boolean): Promise<boolean> {
    return this.refresh().catch((error: unknown) => {
      throw startsOver && error instanceof SnapshotDamagedError ? new SnapshotHeadChangedError() : error
    })
  }

  /** Reads verified contents. Neighbouring chunks arrive in one request. */
  async readFiles(
    paths: readonly string[],
    onFile: (record: SnapshotRecord, bytes: Uint8Array) => Promise<void> | void,
    files: ReadonlyMap<string, SnapshotRecord> = this.files,
  ): Promise<void> {
    interface Pending { record: SnapshotRecord; parts: Uint8Array[]; remaining: number }
    const users = new Map<string, Array<{ file: Pending; index: number }>>()
    const wanted = new Map<string, ChunkRef>()
    const finish = async (file: Pending): Promise<void> => {
      const bytes = concat(file.parts, file.record.size)
      // A file of one chunk was already verified by that chunk's own hash.
      const verified = file.record.chunks.length === 1 && file.record.chunks[0]!.hash === file.record.sha256
      if (!verified && await sha256Hex(bytes) !== file.record.sha256) throw new Error("Snapshot content hash mismatch.")
      await onFile(file.record, bytes)
    }
    for (const path of new Set(paths)) {
      const record = files.get(path)
      if (!record) throw new Error("Snapshot path does not exist.")
      const file: Pending = { record, parts: [], remaining: record.chunks.length }
      if (record.chunks.length === 0) await finish(file)
      record.chunks.forEach((chunk, index) => {
        const location = locationOf(chunk)
        wanted.set(location, chunk)
        const list = users.get(location) ?? []
        list.push({ file, index })
        users.set(location, list)
      })
    }
    await boundedMap(groupRanges([...wanted.values()]), this.concurrency, async group => {
      const sealed = await this.readGroup(group)
      await boundedMap(group.chunks, CRYPTO_CONCURRENCY, async (chunk, index) => {
        const bytes = await this.openChunk(chunk, sealed[index]!)
        for (const { file, index: part } of users.get(locationOf(chunk))!) {
          file.parts[part] = bytes
          if (--file.remaining === 0) await finish(file)
        }
      })
    })
  }

  /**
   * One file's content in order, holding only a few ranges in memory. Chunks that `local`, an older copy of
   * the file, still contains are taken from there instead of being downloaded.
   */
  async *readContent(record: SnapshotRecord, local?: V4ContentSource, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const reader = local && record.chunks.length > 1 ? await LocalChunks.open(local, await this.chunkTable(), signal) : undefined
    const steps: Array<{ local: ChunkRef } | { remote: RangeGroup }> = []
    for (const chunk of record.chunks) {
      const last = steps.at(-1)
      if (reader?.reserve(chunk.hash)) steps.push({ local: chunk })
      else if (last && "remote" in last && extendsRange(last.remote, chunk)) appendRange(last.remote, chunk)
      else steps.push({ remote: rangeOf(chunk) })
    }
    const fetched = new Map<number, Promise<Uint8Array[]>>()
    let next = 0
    const fetchAhead = (): void => {
      for (; next < steps.length && fetched.size < READ_AHEAD; next++) {
        const step = steps[next]!
        if (!("remote" in step)) continue
        const parts = this.readGroup(step.remote).then(sealed => boundedMap(sealed, CRYPTO_CONCURRENCY, (bytes, index) => this.openChunk(step.remote.chunks[index]!, bytes)))
        parts.catch(() => undefined) // Reported when its turn comes.
        fetched.set(next, parts)
      }
    }
    try {
      for (const [index, step] of steps.entries()) {
        if (signal?.aborted) throw signal.reason ?? new Error("Aborted.")
        fetchAhead()
        if ("remote" in step) {
          const parts = await fetched.get(index)!
          fetched.delete(index)
          yield* parts
        } else {
          // The local file may have changed meanwhile; storage always has the chunk.
          yield await reader!.read(step.local.hash)
            ?? await this.openChunk(step.local, (await this.readGroup(rangeOf(step.local)))[0]!)
        }
      }
    } finally {
      await reader?.close()
    }
  }

  /** A clock that moved backwards counts as expired. */
  private within(since: number | undefined, limit: number): boolean {
    const elapsed = since === undefined ? -1 : this.now() - since
    return elapsed >= 0 && elapsed < limit
  }

  private chunkTable(): Promise<Uint32Array> { return this.table ??= deriveChunkTable(this.keys.contentKey) }

  private chunkIndex(files: ReadonlyMap<string, SnapshotRecord>): Map<string, ChunkRef> {
    let index = this.chunkIndexes.get(files)
    if (!index) {
      index = new Map()
      for (const record of files.values()) for (const chunk of record.chunks) index.set(chunk.hash, chunk)
      this.chunkIndexes.set(files, index)
    }
    return index
  }

  /** The still encrypted chunks of one range. */
  private async readGroup(group: RangeGroup): Promise<Uint8Array[]> {
    const result = await this.store.get(objectKey(group.object), { range: { offset: group.start, length: group.end - group.start } })
    if (result.status !== "found") throw await this.damagedIn(group.object)
    return group.chunks.map(chunk => result.bytes.subarray(chunk.offset - group.start, chunk.offset - group.start + chunk.length))
  }

  private async openChunk(chunk: ChunkRef, sealed: Uint8Array): Promise<Uint8Array> {
    const bytes = await decryptV4Payload(this.keys.contentKey, sealed, this.chunkContext(chunk.hash)).catch(() => undefined)
    if (!bytes || await sha256Hex(bytes) !== chunk.hash) throw await this.damagedIn(chunk.object)
    return bytes
  }

  private chunkContext(hash: string) {
    return { kind: "part" as const, aad: `object-store:${this.keys.repoId}:chunk:${hash}` }
  }

  private headContext(generation: number) {
    return { kind: "head" as const, aad: `object-store:${this.keys.repoId}:${generation}` }
  }

  private segmentContext(id: string) {
    return { kind: "index" as const, aad: `object-store:${this.keys.repoId}:${id}` }
  }

  private async writeSegment(segment: SnapshotSegment): Promise<string> {
    const id = newId()
    await this.store.put(objectKey(id), await this.sealIndex(segment, this.segmentContext(id)))
    return id
  }

  private async sealIndex(value: SnapshotSegment | SnapshotHead, context: V4PayloadContext): Promise<Uint8Array> {
    const json = utf8ToBytes(JSON.stringify(value))
    return encryptV4Payload(this.keys.indexKey, this.keys.compressIndex ? await compress(json) : json, context)
  }

  /** Anything that this repository did not write itself fails here, before its content is used. */
  private async openIndex(sealed: Uint8Array, context: V4PayloadContext): Promise<{ version?: unknown } | null> {
    const plaintext = await decryptV4Payload(this.keys.indexKey, sealed, context).catch(() => { throw new SnapshotDamagedError() })
    const value = JSON.parse(new TextDecoder().decode(await decompress(plaintext))) as { version?: unknown } | null
    if (typeof value?.version === "number" && value.version > FORMAT_VERSION) throw new NewerStorageFormatError()
    return value
  }

  private async readSegment(id: string): Promise<SnapshotSegment> {
    const result = await this.store.get(objectKey(id))
    if (result.status !== "found") throw new SnapshotDamagedError()
    const segment = await this.openIndex(result.bytes, this.segmentContext(id)) as SnapshotSegment
    if (segment?.version !== FORMAT_VERSION || !Array.isArray(segment.puts) || !Array.isArray(segment.deletes)
      || !segment.deletes.every(path => typeof path === "string")) throw new SnapshotDamagedError()
    segment.puts.forEach(assertRecord)
    return segment
  }

  private async decodeHead(bytes: Uint8Array, generation: number): Promise<SnapshotHead> {
    const head = await this.openIndex(bytes, this.headContext(generation)) as SnapshotHead
    const ids = (value: unknown, maximum: number, pattern = ID): boolean => Array.isArray(value) && value.length <= maximum
      && value.every(id => typeof id === "string" && pattern.test(id))
    if (head?.version !== FORMAT_VERSION || head.generation !== generation || !ids([head.commitId], 1, COMMIT_ID)
      || !(head.base === null || ids([head.base], 1)) || !ids(head.deltas, MAX_DELTAS) || !ids(head.recent, MAX_RECENT_COMMITS, COMMIT_ID)
      || head.recent[0] !== head.commitId || head.recent.length !== Math.min(generation, MAX_RECENT_COMMITS)
      || !(head.message === undefined || (typeof head.message === "string" && head.message.length <= MAX_MESSAGE_CHARS))
      || !(head.createdAt === undefined || Number.isFinite(head.createdAt))
      || ![head.origin, head.repaired].every(value => value === undefined || (isNonNegativeInteger(value) && value <= generation))) {
      throw new SnapshotDamagedError()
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

function newPack(): { id: string; parts: Uint8Array[]; refs: ChunkRef[]; size: number } {
  return { id: newId(), parts: [], refs: [], size: 0 }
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

interface RangeGroup { object: string; start: number; end: number; chunks: ChunkRef[] }

const locationOf = (chunk: ChunkRef): string => `${chunk.object}:${chunk.offset}`
const rangeOf = (chunk: ChunkRef): RangeGroup => ({ object: chunk.object, start: chunk.offset, end: chunk.offset + chunk.length, chunks: [chunk] })
const extendsRange = (group: RangeGroup, chunk: ChunkRef): boolean =>
  chunk.object === group.object && chunk.offset >= group.end && chunk.offset - group.end <= MAX_GAP_BYTES

function appendRange(group: RangeGroup, chunk: ChunkRef): void {
  group.chunks.push(chunk)
  group.end = chunk.offset + chunk.length
}

/** Distinct chunks as few ranges, each within one pack. */
function groupRanges(chunks: readonly ChunkRef[]): RangeGroup[] {
  const groups: RangeGroup[] = []
  const last = new Map<string, RangeGroup>()
  for (const chunk of [...chunks].sort((a, b) => a.offset - b.offset)) {
    const group = last.get(chunk.object)
    if (group && extendsRange(group, chunk)) {
      appendRange(group, chunk)
      continue
    }
    const started = rangeOf(chunk)
    last.set(chunk.object, started)
    groups.push(started)
  }
  return groups
}

/** Finds chunks in a local file by reading it twice from start to end, so it is never held in memory. */
class LocalChunks {
  private position = 0
  private reserved = 0
  private readonly stream: AsyncGenerator<Uint8Array>

  private constructor(private readonly hashes: readonly string[], source: V4ContentSource, table: Uint32Array, signal?: AbortSignal) {
    this.stream = splitChunks(source, table, signal)
  }

  /** Any problem with the local file only means that nothing is reused. */
  static async open(source: V4ContentSource, table: Uint32Array, signal?: AbortSignal): Promise<LocalChunks | undefined> {
    try {
      const hashes: string[] = []
      for await (const chunk of splitChunks(source, table, signal)) hashes.push(await sha256Hex(chunk))
      return new LocalChunks(hashes, source, table, signal)
    } catch {
      return undefined
    }
  }

  /** Reservations must be read in the same order. */
  reserve(hash: string): boolean {
    const at = this.hashes.indexOf(hash, this.reserved)
    if (at < 0) return false
    this.reserved = at + 1
    return true
  }

  async read(hash: string): Promise<Uint8Array | undefined> {
    try {
      const at = this.hashes.indexOf(hash, this.position)
      if (at < 0) return undefined
      for (;;) {
        const next = await this.stream.next()
        if (next.done) return undefined
        if (this.position++ === at) return await sha256Hex(next.value) === hash ? next.value : undefined
      }
    } catch {
      return undefined
    }
  }

  async close(): Promise<void> { await this.stream.return(undefined).catch(() => undefined) }
}

interface ChunkStorage {
  table(): Promise<Uint32Array>
  /** A stored copy that a commit made by this writer may refer to. */
  find(hash: string): Promise<ChunkRef | undefined>
  seal(bytes: Uint8Array, hash: string): Promise<Uint8Array>
  now(): number
  onUploading(object: string, refs: readonly ChunkRef[], startedAt: number): void
  onUploaded(object: string): void
}

/** Packs encrypted chunks together so that many small files cost few requests. Stored chunks are not sent again. */
export class SnapshotWriter {
  private pack = newPack()
  private readonly placed = new Map<string, ChunkRef>()
  private readonly uploads: UploadPool
  /** Encrypted content that was or is being uploaded. */
  sentBytes = 0

  constructor(store: ObjectStore, slots: number, readonly startedAt: number, private readonly storage: ChunkStorage) {
    this.uploads = new UploadPool(store, slots)
  }

  /** Safe to call concurrently. Resolves once the content is encrypted and placed, not yet uploaded. */
  async add(input: Uint8Array | V4ContentSource, signal?: AbortSignal): Promise<SnapshotContent> {
    if (input instanceof Uint8Array) {
      const sha256 = await sha256Hex(input)
      const chunks = input.byteLength === 0 ? []
        : input.byteLength <= MIN_CHUNK_BYTES ? [await this.store(input, sha256)]
          : await this.split(createV4WholeBufferContentSource(input), signal)
      return { sha256, size: input.byteLength, chunks }
    }
    const hash = createV4IncrementalSha256()
    const chunks = await this.split(input, signal, chunk => hash.update(chunk))
    return { sha256: hash.digestHex(), size: input.size, chunks }
  }

  /** Puts an already encrypted chunk into a new pack, even when the repository has it elsewhere. */
  async place(hash: string, sealed: Uint8Array): Promise<ChunkRef> {
    const placed = this.placed.get(hash)
    if (placed) return placed
    while (this.pack.size + sealed.byteLength > PACK_BYTES) await this.flush()
    const ref: ChunkRef = { hash, object: this.pack.id, offset: this.pack.size, length: sealed.byteLength }
    this.pack.parts.push(sealed)
    this.pack.refs.push(ref)
    this.pack.size += sealed.byteLength
    this.placed.set(hash, ref)
    return ref
  }

  /** Call once, after every `add` has settled. */
  async finish(): Promise<void> {
    await this.flush().catch(() => undefined) // The same failure is reported by done().
    await this.uploads.done()
  }

  /** Resolves once no upload is running, whether or not they succeeded. */
  settled(): Promise<unknown> { return this.uploads.settled() }

  private async split(source: V4ContentSource, signal?: AbortSignal, onChunk?: (chunk: Uint8Array) => void): Promise<ChunkRef[]> {
    const refs: ChunkRef[] = []
    for await (const chunk of splitChunks(source, await this.storage.table(), signal)) {
      onChunk?.(chunk)
      refs.push(await this.store(chunk, await sha256Hex(chunk)))
    }
    return refs
  }

  private async store(chunk: Uint8Array, hash: string): Promise<ChunkRef> {
    return this.placed.get(hash) ?? await this.storage.find(hash) ?? this.place(hash, await this.storage.seal(chunk, hash))
  }

  private async flush(): Promise<void> {
    if (this.pack.size === 0) return
    const full = this.pack
    this.pack = newPack()
    this.sentBytes += full.size
    this.storage.onUploading(full.id, full.refs, this.storage.now())
    await this.uploads.add(objectKey(full.id), concat(full.parts, full.size), () => this.storage.onUploaded(full.id))
  }
}

/** Bounds resident packs: `add` waits while every slot is uploading. */
class UploadPool {
  private readonly active = new Set<Promise<void>>()
  private failure: { error: unknown } | undefined

  constructor(private readonly store: ObjectStore, private readonly slots: number) {}

  async add(key: string, bytes: Uint8Array, onStored: () => void): Promise<void> {
    while (this.active.size >= this.slots) await Promise.race(this.active)
    if (this.failure) throw this.failure.error
    const task: Promise<void> = this.store.put(key, bytes).then(onStored)
      .catch(error => { this.failure ??= { error } })
      .finally(() => { this.active.delete(task) })
    this.active.add(task)
  }

  settled(): Promise<unknown> { return Promise.all(this.active) }

  async done(): Promise<void> {
    await this.settled()
    if (this.failure) throw this.failure.error
  }
}
