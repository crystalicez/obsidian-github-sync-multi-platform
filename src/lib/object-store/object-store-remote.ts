import { randomBytes, toHex } from "../bytes"
import type { GitHubCommitSummary, GitHubRepositoryIdentity, GitHubTree } from "../github-api"
import type { GitHubCreateTreeEntry, GitHubGitCommit, GitHubGitRef } from "../github-git-types"
import { boundedMap } from "../v4/bounded-map"
import { throwIfV4Aborted } from "../v4/cancellation"
import type { V4ContentSource } from "../v4/content-source"
import { V4_ROOT } from "../v4/protocol-types"
import type { V4RemoteClient, V4StorageDamage } from "../v4/remote-client"
import type { V4TransportMetrics, V4TransportMetricsSnapshot } from "../v4/transport-metrics"
import { applyCleanup, planCleanup, type CleanupPlan } from "./retention"
import { createRepositoryKeys, ObjectRepositoryMissingError, openRepositoryKeys, type RepositoryKeys } from "./envelope"
import { assertAtomicCreate } from "./probe"
import {
  SnapshotDamagedError, SnapshotGenerationMissingError, SnapshotHeadChangedError, SnapshotRepository, SnapshotStorageChangedError, type SnapshotContent, type SnapshotHead, type SnapshotRecord, type SnapshotWriter,
} from "./snapshot-repository"
import type { ObjectStore } from "./types"

const REF_NAME = "refs/heads/object-store"
const MAX_SNAPSHOTS = 3
const MAX_HEADS = 256
/** Metadata and small notes are read together and kept; anything larger is fetched on demand. */
const SMALL_BYTES = 256 * 1024
const CACHE_BYTES = 16 * 1024 * 1024
const NEIGHBOR_SPAN_BYTES = 1024 * 1024
const NEIGHBOR_GAP_BYTES = 64 * 1024
/** Within one sync run, a remote state seen this recently is not asked for again; publishing checks it anyway. */
const FRESH_MS = 30_000
/** Commits that only move data around have no journal and do not belong in the visible history. */
const REPACK_MESSAGE = "obsidian-sync-storage:repack"
/** One entry per file of the vault; everything else is metadata. */
const DATA_FOLDER = `${V4_ROOT}/data/`
const isMetadata = (path: string): boolean => !path.startsWith(DATA_FOLDER)
/** Publishing after this much keeps each step far below the 6 hours that uploads stay usable, also on slow connections. */
const PUBLISH_BYTES = 1024 ** 3
const PUBLISH_AGE_MS = 60 * 60 * 1000

type Files = ReadonlyMap<string, SnapshotRecord>

interface Connection {
  repository: SnapshotRepository
  keys: RepositoryKeys
  /** Marks this repository's commit IDs, so state from another repository is never mistaken for a base. */
  tag: string
}

interface PendingCommit {
  parent: string | null
  puts: Array<{ path: string; content: SnapshotContent }>
  deletes: string[]
  message: string
  writer: SnapshotWriter
  /** When the upload of its oldest content may have begun. */
  startedAt: number
}

export interface StoredVault {
  files: number
  /** By the clock of the device that synced. */
  lastSyncAt?: number
}

const damageOf = (records: readonly SnapshotRecord[]): V4StorageDamage => {
  const paths = records.map(record => record.path)
  return { damagedFiles: paths.filter(path => !isMetadata(path)), metadataDamaged: paths.some(isMetadata) }
}

export interface ObjectStoreRemoteOptions {
  passphrase: string
  metrics: V4TransportMetrics
  concurrency?: number
  now?: () => number
  kdfIterations?: number
}

/** Identical content has one ID, shaped like a Git blob ID. */
const blobShaOf = (content: SnapshotContent): string => content.sha256.slice(0, 40)

/**
 * Presents a SnapshotRepository through the Git contract the V4 sync session already uses.
 *
 * Blobs are only buffered into packs, trees and commits exist only in memory, and moving the ref
 * publishes everything as one new generation. A commit ID contains the repository tag and its
 * generation, so any commit is found with one request and tree IDs can equal commit IDs.
 */
export class ObjectStoreRemote implements V4RemoteClient {
  readonly branchName = ""
  private connection: Promise<Connection | null> | undefined
  private connectedRepository: SnapshotRepository | undefined
  private signal: AbortSignal | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private writer: SnapshotWriter | undefined
  private readonly staged = new Map<string, { content: SnapshotContent; startedAt: number }>()
  private readonly pending = new Map<string, PendingCommit>()
  private readonly heads = new Map<string, SnapshotHead>()
  private readonly snapshots = new Map<string, Files>()
  private readonly objects = new WeakMap<Files, Map<string, SnapshotRecord[]>>()
  private readonly cache = new Map<string, Uint8Array>()
  private cachedBytes = 0
  private checkedAt: number | undefined
  /** A Force Push is running and `prepareForcePush` has checked storage. */
  private repairing = false
  /** That check could not read the file list or the metadata. */
  private rebuilding = false
  /** What that check found missing or damaged, by path. */
  private lost: ReadonlyMap<string, SnapshotRecord> = new Map()
  private readonly planned = new WeakMap<CleanupPlan, Connection>()

  constructor(private readonly store: ObjectStore, private readonly options: ObjectStoreRemoteOptions) {}

  get transportMetricsSnapshot(): V4TransportMetricsSnapshot { return this.options.metrics.snapshot }

  /** Called around every sync run; unpublished uploads never carry over to the next run. */
  setV4AbortSignal(signal?: AbortSignal): void {
    this.signal = signal
    this.store.setAbortSignal?.(signal)
    this.checkedAt = undefined
    this.dropUploads()
    if (this.repairing) void this.exclusive(async () => (await this.connection)?.repository.endRepair()).catch(() => undefined)
    this.repairing = false
    this.rebuilding = false
    this.lost = new Map()
  }

  async getRepositoryIdentity(): Promise<GitHubRepositoryIdentity> {
    throw new Error("This operation is available only for GitHub repositories.")
  }

  async v4Passphrase(): Promise<string> { return toHex((await this.connectOrCreate()).keys.syncKey) }

  /** False also for a commit after which a repair had to leave something out; see `SnapshotHead.origin`. */
  async ownsCommit(sha: string): Promise<boolean> {
    const connection = await this.current()
    const head = connection?.repository.newestHead
    const generation = head ? this.generationOf(connection!, sha) : null
    return !!head && generation !== null && generation >= (head.origin ?? 1)
  }

  /**
   * Force Push must also work when storage lost data that this device still has. Content that is gone is
   * uploaded again, and storage whose index or metadata cannot be read is presented as empty, so that everything
   * is described again. Good content is not sent twice. Altered content is known only once something read it.
   */
  async prepareForcePush(): Promise<void> {
    this.repairing = true
    const startedAt = this.now()
    await this.followingStorage(async ({ repository }) => {
      await repository.inspect(isMetadata)
      this.lost = new Map(repository.lostFiles.map(record => [record.path, record]))
      if ([...this.lost.keys()].some(isMetadata)) {
        repository.startOver()
        this.lost = new Map()
      }
      this.rebuilding = !repository.commitId && repository.generation > 0
      this.checkedAt = startedAt
    })
  }

  /** During a Force Push: the stored content of this file is missing or damaged and must be uploaded again. */
  isContentLost(path: string): boolean { return this.lost.has(path) }

  /** During a Force Push: storage is described anew, because its file list could not be read. */
  get isRebuilding(): boolean { return this.rebuilding }

  /** What needs an object that this or another device could not read. Costs no request. */
  knownDamage(): V4StorageDamage { return damageOf(this.connectedRepository?.suspectFiles ?? []) }

  /**
   * Downloads and checks all stored content, which finds data that was altered as well. The next Force Push on
   * any device replaces what this reports. Syncing may go on meanwhile.
   */
  async verifyAll(options: { signal?: AbortSignal; onProgress?: (checkedBytes: number, totalBytes: number) => void } = {}): Promise<V4StorageDamage & { files: number }> {
    const connection = await this.current()
    if (!connection?.repository.commitId) throw new Error("There is nothing in this storage yet.")
    const { repository } = connection
    const files = [...repository.records.keys()].filter(path => !isMetadata(path)).length
    return { files, ...damageOf(await repository.verifyAll(options.onProgress, options.signal)) }
  }

  /** What the storage folder holds, before this device joins it. Null when it holds no vault. */
  async describeVault(): Promise<StoredVault | null> {
    const connection = await this.current()
    if (!connection) return null
    const { records, newestHead } = connection.repository
    return {
      files: [...records.keys()].filter(path => !isMetadata(path)).length,
      ...(newestHead?.createdAt === undefined ? {} : { lastSyncAt: newestHead.createdAt }),
    }
  }

  async getGitRefOrNull(): Promise<GitHubGitRef | null> {
    const sha = (await this.current())?.repository.commitId
    return sha ? { ref: REF_NAME, sha, type: "commit" } : null
  }

  /** The connection after looking for a newer snapshot. */
  private current(): Promise<Connection | null> {
    return this.followingStorage(async ({ repository }) => {
      const age = this.signal && this.checkedAt !== undefined ? this.now() - this.checkedAt : -1
      if (age >= 0 && age < FRESH_MS) return
      const previous = repository.commitId
      const files = repository.records
      const startedAt = this.now()
      // The replaced snapshot is usually the merge base of the sync that follows.
      if (await repository.refresh() && previous) this.remember(this.snapshots, previous, files, MAX_SNAPSHOTS)
      this.checkedAt = startedAt
    })
  }

  /**
   * Storage that was emptied, replaced or restored meanwhile is opened again from the start. Callers then see
   * another commit or none, exactly as after restarting, and `ownsCommit` or `verifyAuthenticatedAdvance`
   * keep the earlier sync from being taken for a base.
   */
  private async followingStorage(task: (connection: Connection) => Promise<void>): Promise<Connection | null> {
    for (let attempt = 1; ; attempt++) {
      const connection = await this.connect()
      if (!connection) return null
      try {
        await this.exclusive(() => task(connection))
        return connection
      } catch (error) {
        if (!(error instanceof SnapshotStorageChangedError) || attempt === 2) throw error
        this.connection = undefined
        this.connectedRepository = undefined
        this.checkedAt = undefined
        this.dropUploads()
        this.heads.clear()
        this.snapshots.clear()
      }
    }
  }

  /** Whether enough is uploaded that it should be published before more follows; see `createGitTree`. */
  get publishDue(): boolean {
    return !!this.writer && (this.writer.sentBytes >= PUBLISH_BYTES || this.now() - this.writer.startedAt >= PUBLISH_AGE_MS)
  }

  private dropUploads(): void {
    this.writer = undefined
    this.staged.clear()
    this.pending.clear()
  }

  async getFileBytes(path: string, ref?: string): Promise<{ bytes: Uint8Array; sha: string } | null> {
    throwIfV4Aborted(this.signal)
    const connection = await this.connect()
    const files = connection && await this.filesAt(connection, ref ?? connection.repository.commitId ?? "")
    const record = files?.get(path)
    return connection && files && record ? { bytes: await this.read(connection, files, record), sha: blobShaOf(record) } : null
  }

  async prefetchFiles(paths: readonly string[], commitSha: string): Promise<void> {
    throwIfV4Aborted(this.signal)
    const connection = await this.connect()
    const files = connection && await this.filesAt(connection, commitSha)
    if (!connection || !files) return
    let budget = CACHE_BYTES / 2
    const wanted = paths.filter(path => {
      const record = files.get(path)
      if (!record || record.size > SMALL_BYTES || this.cache.has(record.sha256) || record.size > budget) return false
      budget -= record.size
      return true
    })
    await connection.repository.readFiles(wanted, (record, bytes) => this.cacheBytes(record.sha256, bytes), files).catch(error => {
      // Whoever needs a damaged file reads it again and fails then.
      if (!(error instanceof SnapshotDamagedError)) throw error
    })
  }

  /** Stores one file, sending only the parts that storage does not have yet. */
  async putContent(source: V4ContentSource): Promise<{ sha: string; sha256: string; size: number }> {
    throwIfV4Aborted(this.signal)
    const { repository } = await this.connectOrCreate()
    const writer = this.writer ??= repository.openWriter()
    const content = await writer.add(source, this.signal)
    const sha = blobShaOf(content)
    this.staged.set(sha, { content, startedAt: writer.startedAt })
    return { sha, sha256: content.sha256, size: content.size }
  }

  /** `local` is an older copy of the same file; parts that it still contains are not downloaded. */
  async readContent(path: string, commitSha: string, local?: V4ContentSource): Promise<AsyncIterable<Uint8Array> | null> {
    throwIfV4Aborted(this.signal)
    const connection = await this.connect()
    const files = connection && await this.filesAt(connection, commitSha)
    const record = files?.get(path)
    if (!connection || !files || !record) return null
    if (record.chunks.length > 1) return connection.repository.readContent(record, local, this.signal)
    const bytes = await this.read(connection, files, record)
    return (async function* () { if (bytes.byteLength > 0) yield bytes })()
  }

  async getBlob(sha: string): Promise<Uint8Array> {
    const connection = await this.connect()
    if (connection) for (const files of [connection.repository.records, ...this.snapshots.values()]) {
      for (const record of files.values()) if (blobShaOf(record) === sha) return this.read(connection, files, record)
    }
    throw new Error("Object store content is not available.")
  }

  async getTreeAt(treeSha: string): Promise<GitHubTree> {
    const connection = await this.connect()
    const files = connection && await this.filesAt(connection, treeSha)
    if (!files) throw this.missing()
    return {
      sha: treeSha, url: "", truncated: false,
      tree: [...files.values()].map(record => ({ path: record.path, mode: "100644", type: "blob", sha: blobShaOf(record), size: record.size, url: "" })),
    }
  }

  async getGitCommit(sha: string): Promise<GitHubGitCommit> {
    const pending = this.pending.get(sha)
    if (pending) return { sha, treeSha: sha, parentShas: pending.parent ? [pending.parent] : [], message: pending.message }
    const connection = await this.connect()
    const head = connection && await this.headOf(connection, sha)
    if (!head) throw this.missing()
    return { sha, treeSha: sha, parentShas: head.recent.slice(1, 2), message: head.message ?? "" }
  }

  async listCommits(options: { page?: number; perPage?: number } = {}): Promise<GitHubCommitSummary[]> {
    const perPage = options.perPage ?? 50
    const connection = await this.current()
    if (!connection?.repository.commitId) return []
    const skip = ((options.page ?? 1) - 1) * perPage
    const visible: SnapshotHead[] = []
    for (let newest = connection.repository.generation; newest > 0 && visible.length < skip + perPage; newest -= perPage) {
      const generations = Array.from({ length: Math.min(perPage, newest) }, (_, index) => newest - index)
      const heads = await boundedMap(generations, this.options.concurrency ?? 6, generation => this.headAt(connection, generation).catch((error: unknown) => {
        if (error instanceof SnapshotDamagedError) return null
        throw error
      }))
      // Everything below the first gap has been cleaned up, is about to be, or cannot be read.
      const end = heads.indexOf(null)
      visible.push(...(end < 0 ? heads : heads.slice(0, end)).filter((head): head is SnapshotHead => head!.message !== REPACK_MESSAGE))
      if (end >= 0) break
    }
    return visible.slice(skip, skip + perPage).map(head => ({
      sha: head.commitId, message: head.message ?? "", authorName: "", parentShas: head.recent.slice(1, 2),
      authoredAt: head.createdAt === undefined ? "" : new Date(head.createdAt).toISOString(),
    }))
  }

  /**
   * Every head is encrypted and authenticated with the repository key and names its predecessors, so
   * only the position of the base has to be checked. A base that is older than the kept history is fine.
   */
  async verifyAuthenticatedAdvance(baseSha: string | undefined, tipSha: string): Promise<void> {
    if (!baseSha) return
    const connection = await this.connect()
    const base = connection && this.generationOf(connection, baseSha)
    const tip = connection && this.generationOf(connection, tipSha)
    if (!connection || !base || !tip) throw new Error("This device was last synced with a different storage repository.")
    const newest = connection.repository.newestHead
    // The newest head names its last predecessors; only an older base needs its own head.
    const known = newest?.commitId === tipSha ? newest.recent[tip - base] : undefined
    const actual = base < tip ? known ?? (await this.headAt(connection, base))?.commitId : undefined
    if (base >= tip || (actual !== undefined && actual !== baseSha)) {
      throw new Error("Remote storage does not continue from this device's last sync; it may have been restored from a backup. Review it, then use Force Pull or Force Push.")
    }
  }

  async createGitBlob(bytes: Uint8Array): Promise<string> {
    throwIfV4Aborted(this.signal)
    const { repository } = await this.connectOrCreate()
    const writer = this.writer ??= repository.openWriter()
    const content = await writer.add(bytes)
    if (bytes.byteLength <= SMALL_BYTES) this.cacheBytes(content.sha256, bytes.slice())
    const sha = blobShaOf(content)
    this.staged.set(sha, { content, startedAt: writer.startedAt })
    return sha
  }

  /**
   * A run may publish several commits, each a complete snapshot, by repeating upload, tree, commit and ref with the
   * last commit as base. Content that was staged for an earlier commit but not used in it stays available.
   */
  async createGitTree(entries: GitHubCreateTreeEntry[], baseTree?: string): Promise<string> {
    throwIfV4Aborted(this.signal)
    const connection = await this.connectOrCreate()
    const parent = baseTree ?? null
    const files: Files | null = parent ? await this.filesAt(connection, parent) : new Map()
    if (!files) throw this.missing()
    const existing = new Map([...files.values()].map(record => [blobShaOf(record), record]))
    const puts: PendingCommit["puts"] = []
    const deletes: string[] = []
    const writer = this.writer ?? connection.repository.openWriter()
    let { startedAt } = writer
    for (const entry of entries) {
      if (entry.sha === null) {
        if (files.has(entry.path)) deletes.push(entry.path)
        continue
      }
      const staged = entry.sha === undefined ? undefined : this.staged.get(entry.sha)
      const content = staged?.content ?? (entry.sha === undefined ? undefined : existing.get(entry.sha))
      if (staged) startedAt = Math.min(startedAt, staged.startedAt)
      if (entry.type !== "blob" || !content) throw new Error("Object store tree refers to unknown content.")
      puts.push({ path: entry.path, content })
    }
    const id = this.newCommitId(connection, (parent ? this.generationOf(connection, parent)! : connection.repository.generation) + 1)
    this.pending.set(id, { parent, puts, deletes, message: "", writer, startedAt })
    // Later blobs belong to another commit: this writer is finished when the commit is published.
    this.writer = undefined
    return id
  }

  async createGitCommit(message: string, tree: string, parents: string[]): Promise<string> {
    const pending = this.pending.get(tree)
    if (!pending || parents.length > 1 || (parents[0] ?? null) !== pending.parent) throw new Error("Object store commit does not match its tree.")
    pending.message = message
    return tree
  }

  async createGitRef(sha: string): Promise<void> { await this.publish(sha, null) }

  async updateGitRef(sha: string, expectedSha?: string): Promise<void> { await this.publish(sha, expectedSha) }

  /** Read-only preview of what cleaning up would remove; see `planCleanup`. */
  async planCleanup(historyDays: number): Promise<CleanupPlan> {
    const connection = await this.current()
    if (!connection?.repository.commitId) throw new Error("There is nothing in this storage yet.")
    const plan = await planCleanup(this.store, connection.repository, { historyDays })
    this.planned.set(plan, connection)
    return plan
  }

  /** Deletes what the preview listed, then rewrites half-empty packs so their space becomes removable too. */
  async applyCleanup(plan: CleanupPlan, onProgress?: (done: number, total: number) => void): Promise<{ repacked: boolean }> {
    const connection = await this.current()
    // The plan names snapshots by number, which mean something else after storage was replaced.
    if (!connection || this.planned.get(plan) !== connection) throw new Error("Storage changed after this preview, so nothing was removed. Open the preview again.")
    await applyCleanup(this.store, plan, onProgress)
    // Superseded heads may be gone now.
    this.heads.clear()
    if (plan.repackObjects.length === 0) return { repacked: true }
    await this.getGitRefOrNull()
    const { repository } = connection
    try {
      await this.exclusive(() => repository.repack(new Set(plan.repackObjects), this.newCommitId(connection, repository.generation + 1), REPACK_MESSAGE))
      return { repacked: true }
    } catch (error) {
      if (error instanceof SnapshotHeadChangedError) return { repacked: false }
      throw error
    }
  }

  private async publish(sha: string, expected: string | null | undefined): Promise<void> {
    const pending = this.pending.get(sha)
    if (!pending || (expected !== undefined && expected !== pending.parent)) throw new Error("Object store commit is not ready to publish.")
    const { repository } = await this.connectOrCreate()
    this.pending.delete(sha)
    // Whatever still refers to lost content would stop every device that needs it.
    const written = new Set([...pending.deletes, ...pending.puts.map(put => put.path)])
    const contents = new Set(pending.puts.map(put => put.content.sha256))
    const deletes = [...pending.deletes, ...[...this.lost.keys()].filter(path => !written.has(path) && repository.records.has(path))]
    const incomplete = [...this.lost].some(([path, record]) => !isMetadata(path) && repository.records.has(path) && !contents.has(record.sha256))
    await this.exclusive(async () => {
      const previous = repository.commitId
      const files = repository.records
      const startedAt = this.now()
      this.checkedAt = undefined
      await repository.publish(repository.prepareStored({ commitId: sha, ...pending, deletes, repaired: this.repairing && repository.hasSuspects, incomplete }, pending.writer, pending.startedAt))
      this.checkedAt = startedAt
      if (previous) this.remember(this.snapshots, previous, files, MAX_SNAPSHOTS)
      if (this.repairing) await repository.clearReports()
    })
  }

  private connect(): Promise<Connection | null> {
    return this.connection ??= this.open().then(connection => {
      if (!connection) this.connection = undefined
      return connection
    }, (error: unknown) => {
      this.connection = undefined
      throw error
    })
  }

  private async open(): Promise<Connection | null> {
    try {
      return this.connected(await openRepositoryKeys(this.store, this.options.passphrase))
    } catch (error) {
      if (error instanceof ObjectRepositoryMissingError) return null
      throw error
    }
  }

  private async connectOrCreate(): Promise<Connection> {
    const existing = await this.connect()
    if (existing) return existing
    await assertAtomicCreate(this.store)
    try {
      const created = this.connected(await createRepositoryKeys(this.store, this.options.passphrase, this.options.kdfIterations))
      this.connection = Promise.resolve(created)
      return created
    } catch (error) {
      // Another device may have won, or our own response was lost.
      const winner = await this.connect()
      if (!winner) throw error
      return winner
    }
  }

  private connected(keys: RepositoryKeys): Connection {
    const { concurrency, now } = this.options
    const repository = new SnapshotRepository(this.store, keys, { ...(concurrency === undefined ? {} : { concurrency }), ...(now === undefined ? {} : { now }) })
    this.connectedRepository = repository
    return { repository, keys, tag: keys.repoId.slice(0, 12) }
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  private newCommitId(connection: Connection, generation: number): string {
    return `${connection.tag}${generation.toString(16).padStart(12, "0")}${toHex(randomBytes(8))}`
  }

  /** Null when the ID was not issued by this repository. */
  private generationOf(connection: Connection, sha: string): number | null {
    const match = /^([0-9a-f]{12})([0-9a-f]{12})[0-9a-f]{16}$/u.exec(sha)
    const generation = match?.[1] === connection.tag ? Number.parseInt(match[2]!, 16) : 0
    return Number.isSafeInteger(generation) && generation > 0 ? generation : null
  }

  private async headOf(connection: Connection, sha: string): Promise<SnapshotHead | null> {
    const generation = this.generationOf(connection, sha)
    const newest = connection.repository.newestHead
    const head = newest?.commitId === sha ? newest : this.heads.get(sha) ?? (generation ? await this.headAt(connection, generation) : null)
    return head?.commitId === sha ? head : null
  }

  private async headAt(connection: Connection, generation: number): Promise<SnapshotHead | null> {
    for (const head of this.heads.values()) if (head.generation === generation) return head
    try {
      const head = await connection.repository.loadHead(generation)
      this.remember(this.heads, head.commitId, head, MAX_HEADS)
      return head
    } catch (error) {
      if (error instanceof SnapshotGenerationMissingError) return null
      throw error
    }
  }

  private async filesAt(connection: Connection, sha: string): Promise<Files | null> {
    const { repository } = connection
    if (sha && sha === repository.commitId) return repository.records
    const known = this.snapshots.get(sha)
    if (known) return known
    const head = await this.headOf(connection, sha)
    if (!head) return null
    const files = await repository.loadSnapshot(head.generation)
    this.remember(this.snapshots, sha, files, MAX_SNAPSHOTS)
    return files
  }

  private async read(connection: Connection, files: Files, record: SnapshotRecord): Promise<Uint8Array> {
    const cached = this.cache.get(record.sha256)
    if (cached) {
      this.cache.delete(record.sha256)
      this.cache.set(record.sha256, cached)
      return cached
    }
    let result: Uint8Array | undefined
    const load = (paths: string[]): Promise<void> => connection.repository.readFiles(paths, (found, bytes) => {
      if (found.path === record.path) result = bytes
      if (found.size <= SMALL_BYTES) this.cacheBytes(found.sha256, bytes)
    }, files)
    const paths = this.withNeighbors(files, record)
    // A damaged neighbor says nothing about the wanted file.
    await load(paths).catch(error => {
      if (!(error instanceof SnapshotDamagedError) || paths.length === 1) throw error
      return result ? undefined : load([record.path])
    })
    if (!result) throw new Error("Object store content is not available.")
    return result
  }

  /** Small files next to the wanted one arrive in the same request. */
  private withNeighbors(files: Files, record: SnapshotRecord): string[] {
    const chunk = record.chunks[0]
    if (!chunk || record.chunks.length > 1 || record.size > SMALL_BYTES) return [record.path]
    let index = this.objects.get(files)
    if (!index) {
      index = new Map()
      for (const item of files.values()) {
        const first = item.chunks[0]
        if (!first || item.chunks.length > 1 || item.size > SMALL_BYTES) continue
        const list = index.get(first.object) ?? []
        list.push(item)
        index.set(first.object, list)
      }
      for (const list of index.values()) list.sort((a, b) => a.chunks[0]!.offset - b.chunks[0]!.offset)
      this.objects.set(files, index)
    }
    const list = index.get(chunk.object)!
    const position = list.indexOf(record)
    let start = chunk.offset
    let end = chunk.offset + chunk.length
    const paths = [record.path]
    for (const step of [1, -1]) {
      for (let at = position + step; at >= 0 && at < list.length; at += step) {
        const next = list[at]!.chunks[0]!
        const from = Math.min(start, next.offset)
        const to = Math.max(end, next.offset + next.length)
        if (to - from > NEIGHBOR_SPAN_BYTES || to - from - (end - start) - next.length > NEIGHBOR_GAP_BYTES) break
        start = from
        end = to
        paths.push(list[at]!.path)
      }
    }
    return paths
  }

  private cacheBytes(sha256: string, bytes: Uint8Array): void {
    if (this.cache.has(sha256)) return
    this.cache.set(sha256, bytes)
    this.cachedBytes += bytes.byteLength
    for (const [oldest, value] of this.cache) {
      if (this.cachedBytes <= CACHE_BYTES) break
      this.cache.delete(oldest)
      this.cachedBytes -= value.byteLength
    }
  }

  private remember<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
    map.delete(key)
    map.set(key, value)
    for (const oldest of map.keys()) {
      if (map.size <= limit) break
      map.delete(oldest)
    }
  }

  /** Refreshing and publishing both move the repository's head, so they never overlap. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.catch(() => undefined)
    return result
  }

  private missing(): Error & { status?: number } {
    return Object.assign(new Error("Remote history is no longer available."), { status: 404 })
  }
}
