import { randomBytes, sha256Hex, toBase64Url, utf8ToBytes } from "../bytes"
import type { GitHubTree } from "../github-api"
import type { GitHubGitCommit } from "../github-git-types"
import { evaluateV4ChangeGuard } from "./change-guard"
import { canAttemptV4TextMerge, resolveV4Conflict, type V4ConflictPolicy, type V4ConflictResolution } from "./conflicts"
import type { V4Keyring } from "./crypto"
import { encryptV4Payload } from "./crypto"
import {
  createV4CandidateCommit,
  publishV4CandidateRef,
  resolveV4PublicationBase,
  uploadV4ObjectStream,
  uploadV4TreeFiles,
  type V4GitTreeFile,
  type V4GitTreeGithub,
  type V4GitTreeProgressItem,
} from "./git-tree-writer"
import { reconcileV4CandidatePublication } from "./publish-reconciler"
import { buildV4JournalPages, type V4JournalChange } from "./history-journal"
import { isV4LocalIndexCacheComplete, type V4IndexFileRecord, type V4LocalFileStat, type V4LocalIndex } from "./local-index"
import { assertV4LocalTargetPrecondition, createV4LocalIo, V4LocalTargetChangedError, type V4LocalIo, type V4LocalTargetPrecondition, type V4SessionVault } from "./local-io"
import { trashV4LocalUserFile } from "./local-delete-policy"
import { bucketForV4PathId, normalizeV4VaultPath } from "./paths"
import { computeV4GitBlobSha1 } from "./git-blob-identity"
import { planV4Sync, type V4LogicalFile, type V4PlannedChange, type V4PlannedConflict, type V4SyncOperation } from "./planner"
import { assertV4RemoteRecordSet, buildV4RemoteMetadata, decodeV4RemoteHead, decodeV4RemoteShard, v4RemoteShardPath } from "./remote-index"
import { effectiveV4PathLayout, expectedV4PathLayout, V4_CONFIG_PATH, V4_HEAD_PATH, V4_ROOT, type V4RemoteConfig, type V4RemoteHead } from "./protocol-types"
import { loadV4RemoteConfig, loadV4RemoteState, remoteV4StateFromLocalIndex, type V4RemoteState } from "./remote-loader"
import { V4StorageCodec } from "./storage-codec"
import { collectV4ContentSource, createV4WholeBufferContentSource, DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES, type V4ContentHandle, type V4ContentSource } from "./content-source"
import { abortV4StageAfterFailure, type V4StageRef } from "./staging-store"
import { V4BoundedIoUnavailableError, V4SyncFileSizeCapabilityError } from "./platform-io"
import { shouldWriteV4Parts, V4_PART_BYTES } from "./large-files"
import { hashV4StableContentSource, V4SourceChangedError } from "./object-stream"
import { selectV4WriterPartBytes } from "./part-write-policy"
import type { V4PullBinding, V4PushBinding, V4ResolvedBatch, V4StagedWriteBinding } from "./resolved-batch"
import { boundedMap } from "./bounded-map"
import { V4DecisionRequiredError } from "./decision-required"
import { V4ByteCache } from "./byte-cache"
import {
  estimateV4PackGroupResources,
  planV4PackGroups,
  type V4PackCandidateMeta,
} from "./pack-planner"
import {
  createV4ResourceController,
  estimateV4GitBlobTransportBytes,
  resolveV4ResourceLimits,
  type V4ResourceController,
  type V4ResourceLimits,
} from "./resource-controller"
import type { V4QueuedChange } from "./sync-coordinator"
import { applyV4RecoveryLocalMutations, assertUniqueV4RecoveryStageOwners, V4RecoveryRequiredError, type V4RecoveryStore } from "./recovery-store"
import type { V4RecoveryLocalMutation, V4RecoveryPayload, V4RecoverySnapshot } from "./recovery-types"
import type { V4DirectionalProgress, V4SyncProgressPatch } from "./progress"
import { deferV4Cancellation, throwIfV4Aborted, V4CancelledError } from "./cancellation"
import { V4ReencryptionSyncFencedError } from "./reencryption-sync-fence"

export type { V4SessionVault, V4SessionVaultFile } from "./local-io"
export { assertV4PathLayoutCompatible } from "./remote-loader"
export type { V4PullBinding, V4PushBinding, V4ResolvedBatch, V4StagedWriteBinding } from "./resolved-batch"

export interface V4SessionGithub extends V4GitTreeGithub {
  getFileBytes(path: string, ref?: string): Promise<{ bytes: Uint8Array; sha: string } | null>
  getTreeAt?(treeSha: string, recursive?: boolean): Promise<GitHubTree>
  /**
   * Set by remotes whose whole history is authenticated and linear, and may be cleaned up. Throws
   * unless the tip continues from the base. Replaces the walk that detects foreign Git commits.
   */
  verifyAuthenticatedAdvance?(baseSha: string | undefined, tipSha: string): Promise<void>
  /** Optional hint that these files will be read next. */
  prefetchFiles?(paths: readonly string[], commitSha: string): Promise<void>
  /**
   * Object storage receives plaintext file content and splits, deduplicates and encrypts it itself. Both
   * methods come together. `local` is an older copy whose unchanged parts need no download.
   */
  putContent?(source: V4ContentSource): Promise<{ sha: string; sha256: string; size: number }>
  readContent?(path: string, commitSha: string, local?: V4ContentSource): Promise<AsyncIterable<Uint8Array> | null>
  /** Sends content of a commit that is still held back, because publishing it can no longer be stopped. */
  uploadCommit?(sha: string): Promise<void>
}

export function sameV4ActiveDestinationConfig(actual: V4RemoteConfig, expected: V4RemoteConfig): boolean {
  return actual.mode === "encrypted" && expected.mode === "encrypted"
    && actual.repoId === expected.repoId && actual.formatVersion === expected.formatVersion
    && actual.pathLayout === "opaque-stable-v1" && expected.pathLayout === actual.pathLayout
    && actual.algorithm === "AES-GCM" && actual.algorithm === expected.algorithm
    && actual.kdf === "PBKDF2-SHA-256" && actual.kdf === expected.kdf
    && !!actual.kdfParams && actual.kdfParams.salt === expected.kdfParams?.salt
    && actual.kdfParams.iterations === expected.kdfParams?.iterations
}

export function assertV4ActiveDestinationBaseline(index: V4LocalIndex, head: V4RemoteHead, sha: string): void {
  if (!index.remoteCommitSha || index.mode !== "encrypted" || head.mode !== "encrypted" || head.epoch !== index.epoch
    || (sha === index.remoteCommitSha
      ? head.generation !== index.generation || JSON.stringify(Object.entries(head.shardHashes).sort()) !== JSON.stringify(Object.entries(index.shardHashes).sort())
      : head.generation <= index.generation)) throw new V4ReencryptionSyncFencedError()
}

export interface V4ConflictDetails {
  /** Absent when the file was deleted on that side. */
  local?: { size: number; mtime: number }
  remote?: { size: number; mtime: number }
  /** Identifies this file together with the content on both sides. */
  key: string
  /** Keys of the later conflicts of this run in which the same side deleted its file, or neither did. */
  similar: readonly string[]
  readLocal(): Promise<Uint8Array>
  readRemote(): Promise<Uint8Array>
}

export interface V4SyncSessionInput {
  /** Manual active-route recovery must hash physical bytes even when stat matches the restored baseline. */
  forceFullLocalHash?: boolean
  /** A migrated Destination must never bootstrap or reconcile an unrelated Git history. */
  activeDestinationOnly?: true
  github: V4SessionGithub
  vault: V4SessionVault
  index: V4LocalIndex
  config: V4RemoteConfig
  keyring?: V4Keyring | undefined
  conflictPolicy: V4ConflictPolicy
  abortChangePercent: number
  now?: () => number
  /** Rejects with a V4CancelledError when the user stops the sync instead of answering. */
  askConflict?: (input: { path: string; localMtime: number; remoteMtime: number }, details: V4ConflictDetails) => Promise<V4ConflictResolution>
  includePath?: (path: string) => boolean
  onProgress?: (patch: V4SyncProgressPatch) => void
  onDecryptionMeasured?: (milliseconds: number) => void
  onEncryptionMeasured?: (milliseconds: number) => void
  onHashingMeasured?: (milliseconds: number) => void
  /** Called right before the first step that cannot be taken back. A stop has no effect after it. */
  onFinishing?: () => void
  runState?: V4SyncRunState | undefined
  recoveryStore?: V4RecoveryStore | undefined
  recoveredLocalState?: V4RecoverySnapshot | undefined
  resourceLimits?: Partial<V4ResourceLimits>
  signal?: AbortSignal | undefined
}

export interface V4SyncRunState {
  runId?: string
  conflictCopies: Map<string, { path: string; fileId: string; includeInSync: boolean }>
  conflictCopyStages?: Map<string, { path: string; fileId: string; includeInSync: boolean; stage: V4StageRef }>
}

export interface V4SessionSyncResult {
  mode: "noop" | "pull" | "push" | "pull-push" | "force-pull" | "force-push"
  operation: V4SyncOperation
  changedFiles: number
  pushedFiles: number
  pulledFiles: number
  commitSha?: string
  recoveryRunId?: string | undefined
}

/** Preserve the immutable commit and logical identity that produced a missing-object read. */
export class V4RemoteObjectMissingError extends Error {
  constructor(
    public readonly remotePath: string,
    public readonly remoteCommitSha: string | undefined,
    public readonly fileId: string,
    public readonly remoteVersion: string,
    public readonly storage: V4IndexFileRecord["storage"],
  ) {
    super(`Missing V4 remote object: ${remotePath} (commit=${remoteCommitSha ?? "unknown"}; fileId=${fileId}; version=${remoteVersion}; storage=${storage})`)
    this.name = "V4RemoteObjectMissingError"
  }
}

export class V4ChangeGuardError extends Error {
  constructor(public readonly changePercent: number, public readonly thresholdPercent: number) {
    super(`V4 change guard blocked sync: ${changePercent}% exceeds ${thresholdPercent}%.`)
    this.name = "V4ChangeGuardError"
  }
}

export class V4RecoveryReplanRequiredError extends Error {
  constructor(public readonly verifiedRemoteHead: string) {
    super(`V4 local recovery requires replanning against verified remote head ${verifiedRemoteHead}.`)
    this.name = "V4RecoveryReplanRequiredError"
  }
}

/** GitHub answers 404 both for a deleted branch and for a token that lost access, so nothing is assumed. */
export class V4SyncedRemoteMissingError extends Error {
  constructor() {
    super("The remote this device last synced with was not found. No files were changed. Check that the repository and branch still exist and that your token can access them, then select Sync now. If you removed the remote on purpose, use Force Push to create it again from this vault.")
    this.name = "V4SyncedRemoteMissingError"
  }
}

export class V4PublishedLocalApplyError extends Error {
  constructor(public readonly publishedCommitSha: string, public readonly targetPath: string, cause: unknown) {
    super(`GitHub ref update succeeded at ${publishedCommitSha}, but local Merge apply failed for ${targetPath}. Review the local note and remote branch before retrying; do not Force Push or Force Pull without manual recovery.`, { cause })
    this.name = "V4PublishedLocalApplyError"
  }
}

const PREFETCH_PULLS = 64
const CONTENT_UPLOADS = 8
const CONTENT_DOWNLOADS = 4
/** Larger files are streamed instead of being held in memory. */
const CONTENT_STREAM_BYTES = 4 * 1024 * 1024

type V4PathTopology = {
  directoryCasing: Map<string, string>
  blobPaths: Set<string>
}

function assertV4PathTopology(
  path: string,
  kind: "blob" | "tree",
  topology: V4PathTopology,
  errorMessage: string,
): void {
  let directory = ""
  for (const segment of path.split("/").slice(0, -1)) {
    directory = directory ? `${directory}/${segment}` : segment
    const folded = directory.normalize("NFC").toLowerCase()
    if (topology.blobPaths.has(folded)
      || (topology.directoryCasing.has(folded) && topology.directoryCasing.get(folded) !== directory)) {
      throw new Error(errorMessage)
    }
    topology.directoryCasing.set(folded, directory)
  }
  const foldedPath = path.normalize("NFC").toLowerCase()
  if (kind === "tree") {
    if (topology.blobPaths.has(foldedPath)
      || (topology.directoryCasing.has(foldedPath) && topology.directoryCasing.get(foldedPath) !== path)) {
      throw new Error(errorMessage)
    }
    topology.directoryCasing.set(foldedPath, path)
  } else {
    if (topology.directoryCasing.has(foldedPath)) throw new Error(errorMessage)
    topology.blobPaths.add(foldedPath)
  }
}

function assertV4CompleteRecursiveGitTree(tree: GitHubTree, expectedSha: string, context: string): void {
  if (tree?.sha !== expectedSha || tree.truncated !== false || !Array.isArray(tree.tree)
    || tree.tree.length > 100_000) {
    throw new Error(`${context} GitHub tree is incomplete or mismatched; sync is unsafe.`)
  }
  const seen = new Set<string>()
  const topology: V4PathTopology = { directoryCasing: new Map(), blobPaths: new Set() }
  for (const node of tree.tree) {
    if (!node || typeof node.path !== "string"
      || typeof node.sha !== "string" || !/^[0-9a-f]{40}$/u.test(node.sha)
      || (node.type === "tree" ? node.mode !== "040000"
        : node.type !== "blob" || (node.mode !== "100644" && node.mode !== "100755"))
      || (node.size !== undefined && (!Number.isSafeInteger(node.size) || node.size < 0))) {
      throw new Error(`${context} GitHub tree has an invalid or unsupported entry; sync is unsafe.`)
    }
    let canonicalPath: string
    try { canonicalPath = normalizeV4VaultPath(node.path) }
    catch { throw new Error(`${context} GitHub tree has an unsafe path; sync is unsafe.`) }
    const foldedPath = canonicalPath.normalize("NFC").toLowerCase()
    if (canonicalPath !== node.path || seen.has(foldedPath)) {
      throw new Error(`${context} GitHub tree has a noncanonical or duplicate path; sync is unsafe.`)
    }
    assertV4PathTopology(
      canonicalPath, node.type === "tree" ? "tree" : "blob", topology,
      `${context} GitHub tree has a case-insensitive path topology collision; sync is unsafe.`,
    )
    seen.add(foldedPath)
  }
}

function recordsFromIndex(index: V4LocalIndex): V4IndexFileRecord[] {
  return Object.values(index.shards).flatMap(shard => Object.values(shard.records)).filter(record => !record.deleted)
}

function logical(records: V4IndexFileRecord[]): V4LogicalFile[] {
  return records.filter(record => !record.deleted).map(record => ({
    path: record.path,
    fileId: record.fileId,
    hash: record.plaintextSha256,
    size: record.size,
    mtime: record.mtime,
  }))
}

function assertNoCaseInsensitiveCollisions(files: V4LogicalFile[]): void {
  const seen = new Map<string, V4LogicalFile>()
  const topology: V4PathTopology = { directoryCasing: new Map(), blobPaths: new Set() }
  for (const file of files) {
    if (normalizeV4VaultPath(file.path) !== file.path) {
      throw new Error(`Unsafe cross-platform V4 vault path: ${file.path}`)
    }
    const key = file.path.normalize("NFC").toLowerCase()
    const previous = seen.get(key)
    if (previous && (previous.path !== file.path || previous.fileId !== file.fileId)) {
      throw new Error(`Case-insensitive path collision: ${previous.path} <-> ${file.path}`)
    }
    assertV4PathTopology(file.path, "blob", topology, "Case-insensitive path topology collision; sync is unsafe.")
    seen.set(key, file)
  }
}

function assertProjectedV4PathTopology(files: V4LogicalFile[], changes: V4PlannedChange[]): void {
  const byId = new Map(files.map(file => [file.fileId, file]))
  for (const change of changes) {
    if (change.after) byId.set(change.fileId, change.after)
    else byId.delete(change.fileId)
  }
  assertNoCaseInsensitiveCollisions([...byId.values()])
}

function recordPaths(record: V4IndexFileRecord): string[] {
  return record.storage === "chunked" ? record.partPaths ?? [] : [record.remotePath]
}

function conflictKey({ fileId, path, local, remote }: V4PlannedConflict): string {
  return JSON.stringify([fileId, path, local && [local.path, local.hash], remote && [remote.path, remote.hash]])
}

function descriptorFor(record: V4IndexFileRecord) {
  return {
    remotePath: record.remotePath,
    sha: "",
    size: record.size,
    pathId: record.pathId,
    plaintextSha256: record.plaintextSha256,
    remoteVersion: record.remoteVersion,
    storage: record.storage,
    partPaths: record.partPaths,
    packId: record.packId,
    mtime: record.mtime,
  }
}

function recordsByBucket(records: V4IndexFileRecord[]): Map<string, V4IndexFileRecord[]> {
  const grouped = new Map<string, V4IndexFileRecord[]>()
  for (const record of records) {
    const bucket = bucketForV4PathId(record.pathId)
    const values = grouped.get(bucket) ?? []
    values.push(record)
    grouped.set(bucket, values)
  }
  for (const values of grouped.values()) values.sort((left, right) => left.pathId.localeCompare(right.pathId))
  return grouped
}

function bucketSignature(records: V4IndexFileRecord[] | undefined): string {
  return JSON.stringify(records ?? [])
}

function sameV4StoredContent(previous: V4IndexFileRecord | undefined, current: V4IndexFileRecord): boolean {
  return previous !== undefined && !previous.deleted && !current.deleted
    && previous.pathId === current.pathId
    && previous.fileId === current.fileId
    && previous.remoteVersion === current.remoteVersion
    && previous.remotePath === current.remotePath
    && previous.storage === current.storage
    && previous.packId === current.packId
    && previous.plaintextSha256 === current.plaintextSha256
    && previous.size === current.size
    && JSON.stringify(previous.partPaths ?? []) === JSON.stringify(current.partPaths ?? [])
}

const JOURNAL_ROOT = `${V4_ROOT}/journals/`
/** Keeps the request that removes a long backlog small; the rest follows with later commits. */
const MAX_JOURNAL_REMOVALS = 2_000

function journalPath(journalId: string, page: number, encrypted: boolean): string {
  return `${JOURNAL_ROOT}${journalId}/${String(page).padStart(6, "0")}.${encrypted ? "enc" : "json"}`
}

function causalIdentityState(records: V4IndexFileRecord[], changes: V4QueuedChange[]): {
  identityByPath: Map<string, string>
  touchedBaseRecords: V4IndexFileRecord[]
  survivingCausallyRenamedFileIds: Set<string>
} {
  const identities = new Map(records.map(record => [record.path, record]))
  const touched = new Map<string, V4IndexFileRecord>()
  const passedThroughRenameFileIds = new Set<string>()
  const atOrBelow = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
  const remove = (path: string) => {
    const record = identities.get(path)
    if (record) touched.set(record.fileId, record)
    identities.delete(path)
  }
  for (const change of changes) {
    if (change.type === "delete") {
      remove(change.path)
      continue
    }
    if (change.type === "replace") {
      remove(change.oldPath)
      remove(change.path)
      continue
    }
    if (change.type === "rename") {
      const record = identities.get(change.oldPath)
      remove(change.oldPath)
      remove(change.path)
      if (record) {
        passedThroughRenameFileIds.add(record.fileId)
        identities.set(change.path, record)
      }
      continue
    }
    if (change.type === "folderDelete") {
      for (const path of [...identities.keys()]) if (atOrBelow(path, change.path)) remove(path)
      continue
    }
    if (change.type !== "folderRename") continue
    const moved: Array<[string, V4IndexFileRecord]> = []
    for (const [path, record] of [...identities]) {
      if (!atOrBelow(path, change.oldPath)) continue
      remove(path)
      passedThroughRenameFileIds.add(record.fileId)
      moved.push([`${change.path}${path.slice(change.oldPath.length)}`, record])
    }
    for (const path of [...identities.keys()]) if (atOrBelow(path, change.path)) remove(path)
    for (const [path, record] of moved) identities.set(path, record)
  }
  return {
    identityByPath: new Map([...identities].map(([path, record]) => [path, record.fileId])),
    touchedBaseRecords: [...touched.values()],
    survivingCausallyRenamedFileIds: new Set([...identities.values()]
      .filter(record => passedThroughRenameFileIds.has(record.fileId))
      .map(record => record.fileId)),
  }
}


export class V4SyncSession {
  private readonly codec: V4StorageCodec
  private readonly now: () => number
  private readonly localIo: V4LocalIo
  private readonly resources: V4ResourceController
  private readonly localReadCache: V4ByteCache
  /** By path; see `loadLocalStats`. */
  private readonly localStats = new Map<string, V4LocalFileStat>()
  private readonly packObjectReadsInFlight = new Map<string, Promise<Uint8Array>>()
  private readonly ephemeralStages = new Map<string, Uint8Array>()
  private ephemeralStageSequence = 0

  constructor(private readonly input: V4SyncSessionInput) {
    const resourceLimits = resolveV4ResourceLimits(input.resourceLimits)
    this.resources = createV4ResourceController(resourceLimits)
    this.localReadCache = new V4ByteCache(resourceLimits.maxCacheBytes)
    this.codec = new V4StorageCodec({
      mode: input.config.mode,
      pathLayout: input.config.pathLayout ?? expectedV4PathLayout(input.config.mode),
      keyring: input.keyring,
      resources: this.resources,
      signal: input.signal,
      remoteEncryptsContent: input.github.readContent !== undefined,
      ...(input.onDecryptionMeasured === undefined ? {} : { onDecryptionMeasured: input.onDecryptionMeasured }),
      ...(input.onEncryptionMeasured === undefined ? {} : { onEncryptionMeasured: input.onEncryptionMeasured }),
      ...(input.onHashingMeasured === undefined ? {} : { onHashingMeasured: input.onHashingMeasured }),
    })
    this.now = input.now ?? (() => Date.now())
    this.localIo = createV4LocalIo(input.vault)
  }

  private report(patch: V4SyncProgressPatch): void {
    try {
      this.input.onProgress?.(patch)
    } catch {
      // Progress is observational and must never affect sync behavior.
    }
  }

  private beginFinishing(): void {
    throwIfV4Aborted(this.input.signal)
    this.input.onFinishing?.()
  }

  async sync(options: {
    operation: V4SyncOperation
    allowThresholdOverride: boolean
    changes?: V4QueuedChange[]
  }): Promise<V4SessionSyncResult> {
    throwIfV4Aborted(this.input.signal)
    this.localReadCache.clear()
    this.loadLocalStats()
    const ownedStages: V4StageRef[] = []
    let preserveStagesForRecovery = false
    try {
    const baseCommitSha = this.input.index.remoteCommitSha
    this.report({ phase: "checking-remote", currentPath: undefined, currentDirection: undefined })
    const ref = await this.input.github.getGitRefOrNull()
    if (this.input.activeDestinationOnly && !ref) throw new V4ReencryptionSyncFencedError()
    // An absent remote is only empty for a device that never synced with it. Otherwise planning against
    // nothing would delete every local file.
    if (!ref && baseCommitSha && options.operation === "normal") throw new V4SyncedRemoteMissingError()
    const remoteConfig = await loadV4RemoteConfig({ github: this.input.github, desiredConfig: this.input.config }, ref?.sha, options.operation)
    if (this.input.activeDestinationOnly && (!remoteConfig || !sameV4ActiveDestinationConfig(remoteConfig, this.input.config))) throw new V4ReencryptionSyncFencedError()
    const localCacheComplete = isV4LocalIndexCacheComplete(this.input.index)
    const remote = ref && remoteConfig && remoteConfig.mode !== "encrypted" && localCacheComplete && ref.sha === this.input.index.remoteCommitSha && this.input.index.pathLayout === effectiveV4PathLayout(remoteConfig)
      ? remoteV4StateFromLocalIndex(this.input.index, ref.sha, remoteConfig)
      : await loadV4RemoteState({ github: this.input.github, index: this.input.index, ...(this.input.keyring === undefined ? {} : { keyring: this.input.keyring }) }, ref?.sha, remoteConfig)
    if (this.input.activeDestinationOnly) {
      if (!remote || !ref || !localCacheComplete || !baseCommitSha) throw new V4ReencryptionSyncFencedError()
      assertV4ActiveDestinationBaseline(this.input.index, remote.head, ref.sha)
    }
    if (!remote && ref && this.input.config.mode === "encrypted") {
      throw new V4DecisionRequiredError("Encrypted V4 requires a new empty repository or branch to avoid retaining plaintext history.")
    }
    if (!remote && options.operation !== "forcePush" && (ref !== null || options.operation !== "normal")) {
      throw new V4DecisionRequiredError("Remote is not V4. Force Push is required before sync or Force Pull.")
    }
    if (remote && remote.config.mode !== this.input.config.mode) {
      if (this.input.config.mode === "encrypted") {
        throw new Error("Encrypted V4 requires a new empty repository or branch; plaintext history cannot be retained.")
      }
      if (options.operation !== "forcePush") throw new Error("Remote storage mode differs. Force Push is required.")
    }
    const metadataRemoteRecords = (remote?.records ?? []).map(record => ({ ...record, partPaths: record.partPaths ? [...record.partPaths] : undefined }))
    let externalReconciled = false
    let verifiedTipTree: GitHubTree | undefined
    const authenticatedHistory = !!this.input.github.verifyAuthenticatedAdvance
    if (remote && authenticatedHistory && options.operation === "normal" && remote.commitSha !== baseCommitSha) {
      await this.input.github.verifyAuthenticatedAdvance!(baseCommitSha, remote.commitSha)
    }
    if (remote && !authenticatedHistory && remote.commitSha !== this.input.index.remoteCommitSha) {
      const tip = await this.input.github.getGitCommit(remote.commitSha)
      let commit = tip
      let head = remote.head
      let precedingHead: V4RemoteHead | undefined
      let precedingCommit: GitHubGitCommit | undefined
      let verifiedRoot: { sha: string; treeSha: string; head: V4RemoteHead } | undefined
      const unchangedThroughHistory = new Set(Object.keys(remote.head.shardHashes))
      let hasCoherentPluginAdvance = false
      for (let remaining = remote.head.generation; remaining > 0; remaining--) {
        throwIfV4Aborted(this.input.signal)
        if (commit.message?.split("\n", 1)[0] !== `obsidian-sync-v4:${head.journalId}`) break
        if (commit.parentShas.length === 0) {
          hasCoherentPluginAdvance = !baseCommitSha && head.generation === 1
          if (hasCoherentPluginAdvance) verifiedRoot = { sha: commit.sha, treeSha: commit.treeSha, head }
          break
        }
        if (commit.parentShas.length !== 1) break
        const parentSha = commit.parentShas[0]!
        const parentFile = await this.input.github.getFileBytes(V4_HEAD_PATH, parentSha)
        if (!parentFile) {
          if (!baseCommitSha && head.generation === 1) {
            const bootstrap = await this.input.github.getGitCommit(parentSha)
            hasCoherentPluginAdvance = bootstrap.parentShas.length === 0
              && bootstrap.message === "obsidian-sync-v4:bootstrap"
            if (hasCoherentPluginAdvance) verifiedRoot = { sha: commit.sha, treeSha: commit.treeSha, head }
          }
          break
        }
        const parentHead = await decodeV4RemoteHead(parentFile.bytes, remote.config, this.input.keyring)
        if (parentHead.epoch !== head.epoch
          || parentHead.generation + 1 !== head.generation
          || parentHead.journalId === head.journalId) break
        for (const bucket of unchangedThroughHistory) {
          if (head.shardHashes[bucket] !== parentHead.shardHashes[bucket]) unchangedThroughHistory.delete(bucket)
        }
        if (commit.sha === remote.commitSha) precedingHead = parentHead
        if (parentSha === baseCommitSha) {
          if (this.input.activeDestinationOnly) assertV4ActiveDestinationBaseline(this.input.index, parentHead, parentSha)
          hasCoherentPluginAdvance = true
          break
        }
        head = parentHead
        const parentCommit = await this.input.github.getGitCommit(parentSha)
        if (parentSha === tip.parentShas[0]) precedingCommit = parentCommit
        commit = parentCommit
      }
      let tipTree: GitHubTree | undefined
      if (hasCoherentPluginAdvance) {
        if (!this.input.github.getTreeAt) throw new Error("V4 Git tree verification requires recursive tree support.")
        tipTree = await this.input.github.getTreeAt(tip.treeSha, true)
        assertV4CompleteRecursiveGitTree(tipTree, tip.treeSha, "V4 tip")
        verifiedTipTree = tipTree
        const blobPaths = new Set(tipTree.tree.filter(node => node.type === "blob").map(node => node.path))
        const indexedPaths = new Set(remote.records.filter(record => !record.deleted).map(record => record.path))
        const hasUnindexedPath = [...blobPaths].some(path => path !== V4_CONFIG_PATH
          && !path.startsWith(`${V4_ROOT}/`)
          && !indexedPaths.has(path))
        const hasMissingObject = remote.config.mode === "encrypted"
          && remote.records.some(record => !record.deleted
          && (record.storage === "chunked"
            ? !record.partPaths?.every(path => blobPaths.has(path))
            : !blobPaths.has(record.remotePath)))
        hasCoherentPluginAdvance = !hasUnindexedPath && !hasMissingObject
        if (hasCoherentPluginAdvance) {
          const knownBase = localCacheComplete && baseCommitSha && this.input.index.epoch === remote.head.epoch
            ? new Map(recordsFromIndex(this.input.index).map(record => [record.fileId, record]))
            : undefined
          const stableRecords = knownBase
            ? remote.records.filter(record => {
              const previous = knownBase.get(record.fileId)
              return !record.deleted && previous !== undefined
                && previous.remoteVersion === record.remoteVersion
                && previous.remotePath === record.remotePath
                && previous.storage === record.storage
                && JSON.stringify(previous.partPaths ?? []) === JSON.stringify(record.partPaths ?? [])
            })
            : remote.records.filter(record => !record.deleted && precedingHead !== undefined
              && remote.head.shardHashes[record.pathId.slice(0, 2)] !== undefined
              && remote.head.shardHashes[record.pathId.slice(0, 2)] === precedingHead.shardHashes[record.pathId.slice(0, 2)])
          if (!knownBase && precedingHead) {
            const changedTipBuckets = new Map<string, V4IndexFileRecord[]>()
            for (const record of remote.records) {
              if (record.deleted) continue
              const bucket = record.pathId.slice(0, 2)
              if (precedingHead.shardHashes[bucket] === undefined
                || precedingHead.shardHashes[bucket] === remote.head.shardHashes[bucket]) continue
              const candidates = changedTipBuckets.get(bucket) ?? []
              candidates.push(record)
              changedTipBuckets.set(bucket, candidates)
            }
            for (const [bucket, candidates] of changedTipBuckets) {
              throwIfV4Aborted(this.input.signal)
              const parentFile = await this.input.github.getFileBytes(
                v4RemoteShardPath(bucket, remote.config.mode), tip.parentShas[0]!,
              )
              if (!parentFile) throw new Error(`V4 parent shard is missing: ${bucket}; sync is unsafe.`)
              const parentShard = await decodeV4RemoteShard(parentFile.bytes, bucket, remote.config, this.input.keyring)
              const parentRecords = Object.values(parentShard.records).sort((left, right) => left.pathId.localeCompare(right.pathId))
              if (await sha256Hex(utf8ToBytes(bucketSignature(parentRecords))) !== precedingHead.shardHashes[bucket]) {
                throw new Error(`V4 parent shard does not match its authenticated HEAD: ${bucket}; sync is unsafe.`)
              }
              for (const record of candidates) {
                if (sameV4StoredContent(parentShard.records[record.pathId], record)) stableRecords.push(record)
              }
            }
          }
          if (stableRecords.length > 0) {
            const anchorSha = knownBase ? baseCommitSha! : tip.parentShas[0]!
            const anchor = precedingCommit?.sha === anchorSha
              ? precedingCommit
              : await this.input.github.getGitCommit(anchorSha)
            const anchorTree = await this.input.github.getTreeAt(anchor.treeSha, true)
            assertV4CompleteRecursiveGitTree(anchorTree, anchor.treeSha, "V4 unchanged-blob anchor")
            const anchorBlobs = new Map(anchorTree.tree.filter(node => node.type === "blob").map(node => [node.path, node.sha]))
            const tipBlobs = new Map(tipTree.tree.filter(node => node.type === "blob").map(node => [node.path, node.sha]))
            hasCoherentPluginAdvance = stableRecords.every(record => {
              const paths = record.storage === "chunked" ? record.partPaths ?? [] : [record.remotePath]
              return paths.length > 0 && paths.every(path => tipBlobs.has(path) && tipBlobs.get(path) === anchorBlobs.get(path))
            })
            if (hasCoherentPluginAdvance && !knownBase && verifiedRoot && verifiedRoot.sha !== anchorSha) {
              const rootStableRecords: V4IndexFileRecord[] = []
              const changedBuckets = new Map<string, V4IndexFileRecord[]>()
              for (const record of stableRecords) {
                const bucket = record.pathId.slice(0, 2)
                if (unchangedThroughHistory.has(bucket)) {
                  rootStableRecords.push(record)
                } else {
                  const candidates = changedBuckets.get(bucket) ?? []
                  candidates.push(record)
                  changedBuckets.set(bucket, candidates)
                }
              }
              for (const [bucket, candidates] of changedBuckets) {
                if (verifiedRoot.head.shardHashes[bucket] === undefined) continue
                throwIfV4Aborted(this.input.signal)
                const rootFile = await this.input.github.getFileBytes(
                  v4RemoteShardPath(bucket, remote.config.mode), verifiedRoot.sha,
                )
                if (!rootFile) throw new Error(`V4 root shard is missing: ${bucket}; sync is unsafe.`)
                const rootShard = await decodeV4RemoteShard(rootFile.bytes, bucket, remote.config, this.input.keyring)
                const rootRecords = Object.values(rootShard.records).sort((left, right) => left.pathId.localeCompare(right.pathId))
                if (await sha256Hex(utf8ToBytes(bucketSignature(rootRecords))) !== verifiedRoot.head.shardHashes[bucket]) {
                  throw new Error(`V4 root shard does not match its authenticated HEAD: ${bucket}; sync is unsafe.`)
                }
                for (const record of candidates) {
                  if (sameV4StoredContent(rootShard.records[record.pathId], record)) rootStableRecords.push(record)
                }
              }
              if (rootStableRecords.length > 0) {
                throwIfV4Aborted(this.input.signal)
                const rootTree = await this.input.github.getTreeAt(verifiedRoot.treeSha, true)
                assertV4CompleteRecursiveGitTree(rootTree, verifiedRoot.treeSha, "V4 stable-record history anchor")
                const rootBlobs = new Map(rootTree.tree.filter(node => node.type === "blob").map(node => [node.path, node.sha]))
                hasCoherentPluginAdvance = rootStableRecords.every(record => {
                  const paths = record.storage === "chunked" ? record.partPaths ?? [] : [record.remotePath]
                  return paths.length > 0 && paths.every(path => tipBlobs.get(path) === rootBlobs.get(path))
                })
              }
            }
          }
        }
      }
      if (!hasCoherentPluginAdvance) {
        if (this.input.activeDestinationOnly) throw new V4ReencryptionSyncFencedError()
        await this.reconcileExternalCommit(remote, tip.treeSha, tipTree)
        externalReconciled = true
      }
    }

    const includePath = this.input.includePath ?? (() => true)
    const allRemoteRecords = remote?.records ?? []
    let externalMetadataNeedsRepair = false
    if (externalReconciled) {
      const metadataBuckets = recordsByBucket(metadataRemoteRecords)
      const reconciledBuckets = recordsByBucket(allRemoteRecords)
      externalMetadataNeedsRepair = metadataBuckets.size !== reconciledBuckets.size
        || [...metadataBuckets].some(([bucket, records]) => bucketSignature(records) !== bucketSignature(reconciledBuckets.get(bucket)))
    }
    const isLayoutMigration = !!remote
      && effectiveV4PathLayout(remote.config) !== expectedV4PathLayout(this.input.config.mode)
    if (isLayoutMigration && allRemoteRecords.some(record => !includePath(record.path))) {
      throw new Error("Legacy V4 migration cannot continue while encrypted records are excluded by sync scope. Include all legacy paths and retry Force Push.")
    }
    const remoteRecords = allRemoteRecords.filter(record => includePath(record.path))
    const hasKnownBase = localCacheComplete && !!this.input.index.remoteCommitSha
    const causalState = isLayoutMigration || !hasKnownBase
      ? causalIdentityState(remoteRecords, options.changes ?? [])
      : undefined
    const identityBaseRecords = isLayoutMigration
      ? []
      : hasKnownBase
        ? recordsFromIndex(this.input.index)
        : options.operation === "normal"
          ? causalState!.touchedBaseRecords
          : []
    const runCopyIdentityByPath = new Map([...this.input.runState?.conflictCopies.values() ?? []]
      .filter(copy => copy.includeInSync)
      .map(copy => [copy.path, copy.fileId] as const))
    const identitySeedByPath = new Map([...causalState?.identityByPath ?? [], ...runCopyIdentityByPath])
    // A resumed pull can have created a remote file before the old index was
    // replaced. Reuse its identity only from a completed WAL receipt for
    // this exact verified remote commit, with independently matching bytes.
    // Never coalesce unrelated same-name files or an explicit delete/rename.
    const recovery = this.input.recoveredLocalState
    const recoveredPulls = new Map<string, V4IndexFileRecord>()
    const changes = options.changes ?? []
    if (options.operation === "normal" && remote && !isLayoutMigration && hasKnownBase
      && recovery?.header.phase === "replan-required"
      && (recovery.header.verifiedRemoteHead === remote.commitSha
        || recovery.payload?.publishedCreateVerifiedHead === remote.commitSha)
      && changes.every(change => change.type === "modify" || change.type === "rescan")) {
      const completed = new Set(recovery.payload?.completedMutationIds ?? [])
      const remoteByPath = new Map(remoteRecords.filter(record => !record.deleted).map(record => [record.path, record]))
      const basePaths = new Set(identityBaseRecords.map(record => record.path.normalize("NFC").toLowerCase()))
      const baseIds = new Set(identityBaseRecords.map(record => record.fileId))
      // Recover a published create at the verified candidate or its proven descendant.
      if (recovery.header.candidateCommitSha === remote.commitSha
        || (recovery.header.candidateCommitSha && recovery.payload?.publishedCreateVerifiedHead === remote.commitSha)) {
        for (const receipt of recovery.payload?.publishedCreates ?? []) {
          const record = remoteByPath.get(receipt.path)
          if (!record || record.fileId !== receipt.fileId
            || basePaths.has(record.path.normalize("NFC").toLowerCase()) || baseIds.has(record.fileId)
            || receipt.hash !== record.plaintextSha256 || receipt.size !== record.size) continue
          recoveredPulls.set(record.path, record)
        }
      }
      // Descendant evidence does not authorize reusing stale pull receipts.
      for (const mutation of recovery.header.verifiedRemoteHead === remote.commitSha ? recovery.payload?.mutations ?? [] : []) {
        if (mutation.kind !== "stage-write" || mutation.precondition.exists || !completed.has(mutation.id)) continue
        const record = remoteByPath.get(mutation.path)
        if (!record || mutation.id !== `pull:${record.fileId}:write`
          || basePaths.has(record.path.normalize("NFC").toLowerCase()) || baseIds.has(record.fileId)
          || mutation.stage.hash !== record.plaintextSha256 || mutation.stage.size !== record.size) continue
        recoveredPulls.set(record.path, record)
      }
    }
    const scanChanges: V4QueuedChange[] = recoveredPulls.size > 0
      ? [...changes, { type: "rescan", mtime: this.now() }]
      : changes
    const localFiles = (await this.scanLocalStable(identityBaseRecords, scanChanges, identitySeedByPath, runCopyIdentityByPath)).filter(file => includePath(file.path))
    const localIds = new Set(localFiles.map(file => file.fileId))
    for (const file of localFiles) {
      const record = recoveredPulls.get(file.path)
      if (!record || file.hash !== record.plaintextSha256 || file.size !== record.size
        || localIds.has(record.fileId)) continue
      localIds.delete(file.fileId)
      file.fileId = record.fileId
      localIds.add(file.fileId)
    }
    if (options.operation === "normal" && remote && !isLayoutMigration && hasKnownBase) {
      this.adoptSamePathIdentity(localFiles, identityBaseRecords, remoteRecords, new Set(runCopyIdentityByPath.values()))
    }
    const syntheticConflictCopyIds = new Set<string>()
    for (const copy of this.input.runState?.conflictCopyStages?.values() ?? []) {
      if (!copy.includeInSync || localFiles.some(file => file.fileId === copy.fileId || file.path === copy.path)) continue
      localFiles.push({ path: copy.path, fileId: copy.fileId, hash: copy.stage.hash, size: copy.stage.size, mtime: copy.stage.mtime })
      syntheticConflictCopyIds.add(copy.fileId)
    }
    const localById = new Map(localFiles.map(file => [file.fileId, file]))
    const baseRecords = !hasKnownBase && options.operation === "normal" && causalState
      ? identityBaseRecords.filter(record => !causalState.survivingCausallyRenamedFileIds.has(record.fileId)
        || localById.get(record.fileId)?.hash === record.plaintextSha256)
      : identityBaseRecords.filter(record => includePath(record.path))
    assertNoCaseInsensitiveCollisions(localFiles)
    assertNoCaseInsensitiveCollisions(logical(remoteRecords))
    this.report({ phase: "planning", currentPath: undefined, currentDirection: undefined })
    const plan = planV4Sync({
      operation: options.operation,
      base: logical(baseRecords),
      local: localFiles,
      remote: isLayoutMigration ? [] : logical(remoteRecords),
    })
    const finalLocalFileIds = new Set(localFiles.map(file => file.fileId))
    const migrationDeletionPushItems: V4GitTreeProgressItem[] = isLayoutMigration
      ? [...new Map(remoteRecords
        .filter(record => !finalLocalFileIds.has(record.fileId))
        .map(record => [record.fileId, { fileId: record.fileId, path: record.path }])).values()]
      : []
    let pullCompleted = 0
    let pushCompleted = 0
    let pullTotal = plan.pulls.length
    let pushTotal = plan.pushes.length + migrationDeletionPushItems.length
    const directional = (completed: number, total: number | undefined): V4DirectionalProgress => total === undefined
      ? { completed }
      : { completed, total }
    const counters = (totalsKnown: boolean) => ({
      pull: directional(pullCompleted, totalsKnown ? pullTotal : undefined),
      push: directional(pushCompleted, totalsKnown ? pushTotal : undefined),
    })
    const conflictsResolved = plan.conflicts.length === 0
    this.report({
      phase: "planning",
      currentPath: undefined,
      currentDirection: undefined,
      ...counters(conflictsResolved),
    })
    const changedFiles = isLayoutMigration
      ? new Set([...localFiles.map(file => file.fileId), ...remoteRecords.map(record => record.fileId)]).size
      : plan.changedFiles
    const guard = evaluateV4ChangeGuard({
      thresholdPercent: this.input.abortChangePercent,
      changedFiles,
      baseFiles: baseRecords.length,
      localFiles: localFiles.length,
      remoteFiles: remoteRecords.length,
    })
    if (guard.blocked && !options.allowThresholdOverride) {
      this.report({ phase: "blocked", currentPath: undefined, currentDirection: undefined, ...counters(conflictsResolved) })
      throw new V4ChangeGuardError(guard.changePercent, guard.thresholdPercent)
    }
    // A genuinely absent branch still needs its first authenticated V4 config/HEAD,
    // even when the local vault has no notes. Existing V4 no-ops must stay read-only.
    if (changedFiles === 0 && remote && options.operation !== "forcePush" && !externalMetadataNeedsRepair) {
      if (remote) this.replaceIndex(allRemoteRecords, remote.head, remote.commitSha)
      this.localReadCache.clear()
      return { mode: "noop", operation: options.operation, changedFiles: 0, pushedFiles: 0, pulledFiles: 0 }
    }

    const recordsById = new Map((isLayoutMigration ? [] : allRemoteRecords).map(record => [record.fileId, record]))
    const baseRecordsById = new Map(baseRecords.map(record => [record.fileId, record]))
    const remoteCommitSha = remote?.commitSha
    const batch: V4ResolvedBatch = {
      runId: this.input.runState?.runId ?? toBase64Url(randomBytes(12)),
      pulls: plan.pulls.map(change => this.bindPull(change, recordsById, remoteCommitSha)),
      pushes: plan.pushes.map(change => this.bindPush(change, recordsById)),
      stagedWrites: [],
    }
    for (const binding of batch.pushes) {
      const copy = this.input.runState?.conflictCopyStages?.get(binding.change.fileId)
      if (copy && binding.change.after?.hash === copy.stage.hash) binding.source = this.stageHandle(copy.stage)
    }
    const prefetchedRemoteBodies = new Map<string, Uint8Array>()
    const stagedCopyPulls: Array<{ pull: V4PullBinding; push?: V4PushBinding; reserved: { path: string; fileId: string; includeInSync: boolean } }> = []
    for (const [conflictIndex, conflict] of plan.conflicts.entries()) {
      this.report({
        phase: "resolving-conflicts",
        currentPath: conflict.path,
        currentDirection: undefined,
        ...counters(false),
      })
      const remoteRecord = recordsById.get(conflict.fileId)
      const baseRecord = baseRecordsById.get(conflict.fileId)
      let remoteBytes: Uint8Array | undefined
      let resolution: V4ConflictResolution
      const canMergeFromMetadata = this.input.conflictPolicy === "merge"
        && !!conflict.local && !!conflict.remote && !!baseRecord && !!remoteRecord
        && (remoteRecord.remoteVersion === baseRecord.remoteVersion || !!baseCommitSha)
        && canAttemptV4TextMerge(conflict.path, [baseRecord.size, conflict.local.size, conflict.remote.size])
      if (canMergeFromMetadata) {
        const localBytes = await this.readLocal(conflict.local!.path)
        remoteBytes = await this.readRecord(remoteRecord!, remoteCommitSha)
        const baseBytes = remoteRecord!.remoteVersion === baseRecord!.remoteVersion
          ? remoteBytes
          : await this.readMergeBase(baseRecord!, baseCommitSha)
        resolution = resolveV4Conflict({
          policy: this.input.conflictPolicy,
          path: conflict.path,
          localMtime: conflict.local?.mtime ?? 0,
          remoteMtime: conflict.remote?.mtime ?? 0,
          ...(baseBytes === undefined ? {} : { baseBytes }),
          localBytes,
          remoteBytes,
        })
      } else {
        resolution = resolveV4Conflict({
          policy: this.input.conflictPolicy,
          path: conflict.path,
          localMtime: conflict.local?.mtime ?? 0,
          remoteMtime: conflict.remote?.mtime ?? 0,
        })
      }
      if (resolution.action === "ask") {
        if (!this.input.askConflict) throw new Error(`Conflict requires user decision: ${conflict.path}`)
        const { local, remote: remoteFile } = conflict
        resolution = await this.input.askConflict({ path: conflict.path, localMtime: local?.mtime ?? 0, remoteMtime: remoteFile?.mtime ?? 0 }, {
          ...(local ? { local: { size: local.size, mtime: local.mtime } } : {}),
          ...(remoteFile ? { remote: { size: remoteFile.size, mtime: remoteFile.mtime } } : {}),
          key: conflictKey(conflict),
          similar: plan.conflicts.slice(conflictIndex + 1).filter(other => !other.local === !local && !other.remote === !remoteFile).map(conflictKey),
          readLocal: () => this.readLocal(local!.path),
          readRemote: async () => remoteBytes = await this.readRecord(remoteRecord!, remoteCommitSha),
        })
        if (resolution.action === "ask") throw new V4CancelledError(`Conflict cancelled: ${conflict.path}`)
      }
      if (remoteBytes && remoteRecord) prefetchedRemoteBodies.set(remoteRecord.fileId, remoteBytes)

      if (resolution.action === "use-remote") {
        const pull = this.changeBetween(conflict.local, conflict.remote)
        if (pull) {
          pullTotal++
          batch.pulls.push(this.bindPull(pull, recordsById, remoteCommitSha))
        }
      } else if (resolution.action === "merged" && conflict.local && resolution.mergedBytes) {
        const mergeMtime = this.now()
        const stage = await this.stageBytes(resolution.mergedBytes, mergeMtime, conflict.local.size, ownedStages)
        const mergedAfter: V4LogicalFile = {
          ...conflict.local,
          hash: stage.hash,
          size: stage.size,
          mtime: stage.mtime,
        }
        const mergedChange = this.changeBetween(conflict.remote, mergedAfter)
        if (mergedChange) {
          pushTotal++
          const binding: V4PushBinding = { change: mergedChange, source: this.stageHandle(stage) }
          batch.pushes.push(binding)
          batch.stagedWrites.push({ change: mergedChange, stage })
        }
      } else {
        if (resolution.action === "keep-local-copy-remote" && conflict.remote && remoteRecord) {
          let reservedCopy = this.input.runState?.conflictCopies.get(conflict.fileId)
          if (!reservedCopy) {
            const path = await this.conflictCopyPath(conflict.remote.path)
            reservedCopy = { path, fileId: await this.newFileId(path), includeInSync: includePath(path) }
            this.input.runState?.conflictCopies.set(conflict.fileId, reservedCopy)
          }
          const copyPath = reservedCopy.path
          const copyFileId = reservedCopy.fileId
          const carriedStage = syntheticConflictCopyIds.has(copyFileId)
            ? this.input.runState?.conflictCopyStages?.get(copyFileId)?.stage
            : undefined
          const existingCopy = carriedStage ? undefined : localById.get(copyFileId)
          const copyChange: V4PlannedChange = {
            fileId: copyFileId,
            kind: existingCopy ? "modify" : "create",
            path: copyPath,
            before: existingCopy,
            after: {
              path: copyPath,
              fileId: copyFileId,
              hash: conflict.remote.hash,
              size: conflict.remote.size,
              mtime: conflict.remote.mtime,
            },
          }
          pullTotal++
          const pullBinding: V4PullBinding = { change: copyChange, remoteRecord, remoteCommitSha, stage: carriedStage }
          batch.pulls.push(pullBinding)
          let pushBinding: V4PushBinding | undefined
          if (reservedCopy.includeInSync && !batch.pushes.some(binding => binding.change.fileId === copyFileId)) {
            pushTotal++
            pushBinding = { change: copyChange }
            batch.pushes.push(pushBinding)
          }
          if (!carriedStage) stagedCopyPulls.push({ pull: pullBinding, ...(pushBinding === undefined ? {} : { push: pushBinding }), reserved: reservedCopy })
        }
        const localPush = this.changeBetween(conflict.remote, conflict.local)
        if (localPush) {
          pushTotal++
          batch.pushes.push(this.bindPush(localPush, recordsById))
        }
      }
      const isFinalConflict = conflictIndex === plan.conflicts.length - 1
      if (isFinalConflict) {
        this.report({
          phase: "resolving-conflicts",
          currentPath: conflict.path,
          currentDirection: undefined,
          ...counters(true),
        })
      }
    }

    assertProjectedV4PathTopology(localFiles, [
      ...batch.pulls.map(binding => binding.change),
      ...batch.stagedWrites.map(binding => binding.change),
    ])
    assertProjectedV4PathTopology(
      logical(isLayoutMigration ? [] : allRemoteRecords),
      batch.pushes.map(binding => binding.change),
    )

    // Reject unsupported incoming sizes before staging or applying any pull.
    for (const binding of batch.pulls) {
      if (binding.change.kind !== "delete" && binding.remoteRecord) {
        this.assertSyncFileSize("download", binding.change.path, binding.remoteRecord.size)
      }
    }

    if (!this.input.recoveryStore) {
      for (const binding of batch.stagedWrites) {
        await this.assertStagedWritePreconditions(binding, localById)
      }
    }

    for (const stagedCopy of stagedCopyPulls) {
      const remoteRecord = stagedCopy.pull.remoteRecord!
      const bytes = prefetchedRemoteBodies.get(remoteRecord.fileId) ?? await this.readRecord(remoteRecord, stagedCopy.pull.remoteCommitSha)
      const stage = await this.stageBytes(bytes, remoteRecord.mtime, stagedCopy.pull.change.before?.size ?? 0, ownedStages)
      stagedCopy.pull.stage = stage
      if (stagedCopy.push) stagedCopy.push.source = this.stageHandle(stage)
      if (this.input.runState) {
        const stages = this.input.runState.conflictCopyStages ?? new Map()
        stages.set(stagedCopy.reserved.fileId, { ...stagedCopy.reserved, stage })
        this.input.runState.conflictCopyStages = stages
      }
    }

    let pulledFiles = 0
    let recoveryPlan: { payload: V4RecoveryPayload; pullCompletionIds: Set<string> } | undefined
    if (this.input.recoveryStore) {
      recoveryPlan = await this.prepareRecoveryLocalPayload(batch, ownedStages, localById)
      pulledFiles = batch.pulls.length
    } else {
      for (const binding of batch.pulls) {
        await this.applyPullBinding(binding, ownedStages, localById, () => {
          pullCompleted++
          this.report({ currentPath: binding.change.path, currentDirection: "pull", pull: directional(pullCompleted, pullTotal) })
        })
        pulledFiles++
      }
    }

    // No-push short-circuit requires a real remote V4 HEAD. Missing branches must
    // flow through the ordinary safe first-publication path (including recovery).
    if (batch.pushes.length === 0 && remote && options.operation !== "forcePush" && !externalReconciled) {
      if (this.input.recoveryStore && recoveryPlan) {
        // A saved plan is also carried out at the next start, so it must not outlive a stopped Force Pull.
        if (options.operation === "forcePull") this.beginFinishing()
        preserveStagesForRecovery = recoveryPlan.payload.mutations.length > 0
        let recovery = await this.input.recoveryStore.save({
          runId: batch.runId,
          phase: "remote-verified",
          expectedRemoteHead: baseCommitSha ?? null,
          verifiedRemoteHead: remote!.commitSha,
          payload: recoveryPlan.payload,
        })
        const applied = await applyV4RecoveryLocalMutations({
          store: this.input.recoveryStore,
          snapshot: recovery,
          io: this.localIo,
          onApplying: mutation => this.report({ phase: "applying", currentPath: mutation.path, currentDirection: mutation.id.startsWith("pull:") ? "pull" : "push" }),
          signal: this.input.signal,
          onApplied: (mutation, committed) => {
            this.rememberCommitted(mutation, committed)
            if (!recoveryPlan!.pullCompletionIds.has(mutation.id)) return
            pullCompleted++
            this.report({ currentPath: mutation.path, currentDirection: "pull", pull: directional(pullCompleted, pullTotal) })
          },
        })
        recovery = applied.snapshot
        if (applied.replanRequired) {
          preserveStagesForRecovery = false
          throw new V4RecoveryReplanRequiredError(remote!.commitSha)
        }
        preserveStagesForRecovery = false
      }
      this.replaceIndex(allRemoteRecords, remote!.head, remote!.commitSha)
      this.localReadCache.clear()
      return {
        mode: options.operation === "forcePull" ? "force-pull" : "pull",
        operation: options.operation,
        changedFiles,
        pushedFiles: 0,
        pulledFiles,
        recoveryRunId: this.input.recoveryStore ? batch.runId : undefined,
      }
    }

    const pushContentPaths = new Set(batch.pushes.flatMap(binding => binding.source?.kind === "vault" ? [binding.source.path] : []))
    this.localReadCache.retain(pushContentPaths)
    const files: V4GitTreeFile[] = []
    const deletions = new Set<string>()
    const journalChanges: V4JournalChange[] = []
    const journalByFileId = new Map<string, V4JournalChange>()
    if (externalReconciled) {
      const beforeById = new Map(metadataRemoteRecords.map(record => [record.fileId, record]))
      const afterById = new Map(allRemoteRecords.map(record => [record.fileId, record]))
      const toLogical = (record: V4IndexFileRecord | undefined): V4LogicalFile | undefined =>
        record && { path: record.path, fileId: record.fileId, hash: record.plaintextSha256, size: record.size, mtime: record.mtime }
      for (const fileId of new Set([...beforeById.keys(), ...afterById.keys()])) {
        const before = beforeById.get(fileId)
        const after = afterById.get(fileId)
        if (before && after && before.path === after.path && before.plaintextSha256 === after.plaintextSha256) continue
        const change = this.changeBetween(toLogical(before), toLogical(after))
        if (!change) continue
        const journal: V4JournalChange = {
          fileId,
          kind: change.kind,
          path: change.path,
          previousPath: change.previousPath,
          before: before ? descriptorFor(before) : undefined,
          after: after ? descriptorFor(after) : undefined,
        }
        journalChanges.push(journal)
        journalByFileId.set(fileId, journal)
      }
    }
    const journalId = `${this.now()}-${toBase64Url(randomBytes(6))}`
    batch.journalId = journalId
    const publicationBase = await resolveV4PublicationBase(this.input.github, ref?.sha ?? null)
    const completedPushIds = new Set<string>()
    const completePush = (item: V4GitTreeProgressItem, currentPath = item.path): void => {
      if (completedPushIds.has(item.fileId)) return
      completedPushIds.add(item.fileId)
      pushCompleted++
      this.report({ currentPath, currentDirection: "push", push: directional(pushCompleted, pushTotal) })
    }
    let latestUploadPath: string | undefined
    const onUploadStarted = (item: V4GitTreeProgressItem): void => {
      latestUploadPath = item.path
      this.report({
        phase: "uploading",
        currentPath: item.path,
        currentDirection: "push",
        push: directional(pushCompleted, pushTotal),
      })
    }
    const onUploaded = (item: V4GitTreeProgressItem): void => completePush(item, latestUploadPath ?? item.path)
    const withBlobTransport = (bytes: Uint8Array, task: () => Promise<string>): Promise<string> =>
      this.resources.withTransportBytes(estimateV4GitBlobTransportBytes(bytes.byteLength), task, this.input.signal)
    const streamedEntries: Array<{ path: string; mode: "100644"; type: "blob"; sha: string }> = []
    const streamedUploadedPushIds = new Set<string>()
    const pushContexts = batch.pushes.map(binding => {
      const change = binding.change
      const previous = recordsById.get(change.fileId)
      const after = change.kind === "delete" ? undefined : change.after
      const reusesEncryptedContent = !!binding.reuseRecord || (!!after
        && change.kind === "rename"
        && !!previous
        && after.hash === previous.plaintextSha256
        && this.input.config.mode === "encrypted")
      return { binding, change, previous, after, reusesEncryptedContent }
    })
    for (const context of pushContexts) {
      const existing = journalByFileId.get(context.change.fileId)
      const journal: V4JournalChange = existing ?? {
        fileId: context.change.fileId,
        kind: context.change.kind,
        path: context.change.path,
        previousPath: context.change.previousPath,
        before: context.previous ? descriptorFor(context.previous) : undefined,
      }
      if (existing) {
        journal.kind = context.change.kind
        journal.path = context.change.path
        journal.previousPath = context.change.previousPath
        journal.after = undefined
      } else {
        journalChanges.push(journal)
      }
      journalByFileId.set(context.change.fileId, journal)
    }
    const packCandidates: V4PackCandidateMeta[] = this.input.config.mode === "encrypted" && !this.input.github.putContent
      ? pushContexts
        .filter(context => context.after && context.change.kind !== "delete" && !context.reusesEncryptedContent)
        .map(context => ({ fileId: context.change.fileId, path: context.after!.path, size: context.after!.size }))
      : []
    const packGroups = planV4PackGroups(packCandidates, {
      maxPlaintextBytes: this.resources.limits.maxPackPlaintextBytes,
      maxResidentBytes: this.resources.limits.maxResidentBytes,
      maxTransportTransientBytes: this.resources.limits.maxTransportTransientBytes,
    })
    const packGroupByFileId = new Map<string, number>()
    packGroups.forEach((group, groupIndex) => group.forEach(candidate => packGroupByFileId.set(candidate.fileId, groupIndex)))
    const contextByFileId = new Map(pushContexts.map(context => [context.change.fileId, context]))
    const processedPackGroups = new Set<number>()
    if (this.input.github.putContent) {
      const uploads = pushContexts.filter(context => context.after && context.change.kind !== "delete" && !context.reusesEncryptedContent)
      await boundedMap(uploads, CONTENT_UPLOADS, async ({ binding }) => {
        const after = binding.change.after!
        const item = { fileId: after.fileId, path: after.path }
        onUploadStarted(item)
        const stored = await this.putContent(binding)
        const record: V4IndexFileRecord = {
          path: after.path, ...await this.codec.preparePackEntryRecord(after.path, stored.sha256, stored.size, journalId, after.mtime, after.fileId),
        }
        streamedEntries.push({ path: record.remotePath, mode: "100644", type: "blob", sha: stored.sha })
        streamedUploadedPushIds.add(after.fileId)
        recordsById.set(after.fileId, record)
        journalByFileId.get(after.fileId)!.after = descriptorFor(record)
        this.localReadCache.delete(after.path)
        completePush(item)
      })
    }

    for (const context of pushContexts) {
      const { change, previous, after } = context
      const journal = journalByFileId.get(change.fileId)!
      if (change.kind === "delete") {
        recordsById.delete(change.fileId)
        continue
      }
      if (!after) continue
      if (context.reusesEncryptedContent && previous) {
        const relocated = await this.codec.relocate(previous, after.path)
        const record: V4IndexFileRecord = { ...relocated, path: after.path, mtime: after.mtime }
        recordsById.set(after.fileId, record)
        journal.after = descriptorFor(record)
        this.localReadCache.delete(after.path)
        continue
      }

      if (this.input.github.putContent) continue

      const packGroupIndex = packGroupByFileId.get(change.fileId)
      if (packGroupIndex !== undefined) {
        if (processedPackGroups.has(packGroupIndex)) continue
        processedPackGroups.add(packGroupIndex)
        const groupMeta = packGroups[packGroupIndex]
        if (!groupMeta) throw new Error("V4 pack group missing.")
        const groupContexts = groupMeta.map(candidate => {
          const context = contextByFileId.get(candidate.fileId)
          if (!context) throw new Error("V4 pack group context missing.")
          return context
        })
        const groupBudget = estimateV4PackGroupResources(groupMeta)
        const progressItems = groupContexts.map(groupContext => ({ fileId: groupContext.change.fileId, path: groupContext.after!.path }))
        const uploadedPack = await this.resources.withResidentBytes(groupBudget.residentBytes, () =>
          this.resources.withTransportBytes(groupBudget.transportBytes, async () => {
            for (const item of progressItems) onUploadStarted(item)
            for (const groupContext of groupContexts) {
              this.report({
                phase: "encrypting",
                currentPath: groupContext.after!.path,
                currentDirection: "push",
                push: directional(pushCompleted, pushTotal),
              })
            }
            const packed = await this.codec.preparePackFromSources(`${journalId}-${packGroupIndex}`, groupContexts.map(groupContext => {
              const groupAfter = groupContext.after!
              const sourceHandle = groupContext.binding.source
              return {
                logicalPath: groupAfter.path,
                fileId: groupAfter.fileId,
                source: this.packContentSource(groupContext.binding),
                expectedHash: groupAfter.hash,
                expectedSize: groupAfter.size,
                version: journalId,
                mtime: groupAfter.mtime,
                checkSourceStable: sourceHandle?.kind === "vault"
                  ? () => this.assertVaultSnapshot(sourceHandle)
                  : undefined,
              }
            }), this.input.signal)
            const sha = await this.input.github.createGitBlob(packed.file.bytes)
            return { packed, sha }
          }, this.input.signal),
          this.input.signal,
        )
        streamedEntries.push({ path: uploadedPack.packed.file.path, mode: "100644", type: "blob", sha: uploadedPack.sha })
        for (const item of progressItems) {
          streamedUploadedPushIds.add(item.fileId)
          completePush(item, item.path)
        }
        for (let index = 0; index < uploadedPack.packed.records.length; index++) {
          const groupContext = groupContexts[index]
          const uploadedRecord = uploadedPack.packed.records[index]
          if (!groupContext?.after || !uploadedRecord) throw new Error("V4 uploaded pack mapping is incomplete.")
          const groupAfter = groupContext.after
          const record: V4IndexFileRecord = { ...uploadedRecord, path: groupAfter.path }
          recordsById.set(record.fileId, record)
          journalByFileId.get(record.fileId)!.after = descriptorFor(record)
          this.localReadCache.delete(groupAfter.path)
        }
        continue
      }

      const usesV4Parts = shouldWriteV4Parts(after.size, this.input.config.mode)
      if (usesV4Parts || after.size > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
        const source = await this.openPushContentSource(context.binding)
        const partBytes = usesV4Parts
          ? selectV4WriterPartBytes({
              logicalBytes: after.size,
              maxTransportTransientBytes: this.resources.limits.maxTransportTransientBytes,
              mode: this.input.config.mode,
            })
          : V4_PART_BYTES
        const prepared = await this.codec.prepareFromSource({
          logicalPath: after.path,
          source,
          expectedHash: after.hash,
          version: journalId,
          mtime: after.mtime,
          fileId: after.fileId,
          partBytes,
          checkSourceStable: context.binding.source?.kind === "vault"
            ? () => this.assertVaultSnapshot(context.binding.source as Extract<V4ContentHandle, { kind: "vault" }>)
            : undefined,
        })
        const progressItem = { fileId: after.fileId, path: after.path }
        const uploaded = await uploadV4ObjectStream(this.input.github, {
          objects: prepared.objects(this.input.signal),
          progressItem,
          onLogicalFileUploadStarted: onUploadStarted,
          onLogicalFileUploaded: onUploaded,
          withBlobTransport,
        })
        streamedEntries.push(...uploaded.entries as Array<{ path: string; mode: "100644"; type: "blob"; sha: string }>)
        streamedUploadedPushIds.add(after.fileId)
        const streamedRecord = await prepared.finalize()
        const record: V4IndexFileRecord = { path: after.path, ...streamedRecord }
        recordsById.set(after.fileId, record)
        journal.after = descriptorFor(record)
        this.localReadCache.delete(after.path)
        continue
      }

      const prepared = await this.resources.withResidentBytes(after.size, async () => {
        const bytes = await this.readPushBinding(context.binding)
        this.report({
          phase: this.input.config.mode === "encrypted" ? "encrypting" : "hashing",
          currentPath: after.path,
          currentDirection: "push",
          push: directional(pushCompleted, pushTotal),
        })
        return this.codec.prepare(after.path, bytes, journalId, after.mtime, after.fileId)
      }, this.input.signal)
      const record: V4IndexFileRecord = { path: after.path, ...prepared.record }
      recordsById.set(after.fileId, record)
      files.push(...prepared.files.map(file => ({
        ...file,
        progressItems: [{ fileId: after.fileId, path: after.path }],
      })))
      journal.after = descriptorFor(record)
      this.localReadCache.delete(after.path)
    }

    const finalRecords = [...recordsById.values()]
    await assertV4RemoteRecordSet(finalRecords, this.input.config, this.input.keyring)
    const finalObjectPaths = new Set(finalRecords.flatMap(recordPaths))
    for (const path of allRemoteRecords.flatMap(recordPaths)) if (!finalObjectPaths.has(path)) deletions.add(path)
    const finalByBucket = recordsByBucket(finalRecords)
    const oldByBucket = recordsByBucket(metadataRemoteRecords)
    const buckets = new Set(finalByBucket.keys())
    const oldBuckets = new Set(remote ? Object.keys(remote.head.shardHashes) : [])
    for (const bucket of oldBuckets) if (!buckets.has(bucket)) deletions.add(v4RemoteShardPath(bucket, remote!.config.mode))
    const generation = (remote?.head.generation ?? 0) + 1
    const changedBuckets = new Set<string>()
    for (const bucket of new Set([...oldByBucket.keys(), ...finalByBucket.keys()])) {
      if (bucketSignature(oldByBucket.get(bucket)) !== bucketSignature(finalByBucket.get(bucket))) changedBuckets.add(bucket)
    }
    const shardHashes = { ...(remote?.head.shardHashes ?? {}) }
    for (const bucket of oldBuckets) if (!buckets.has(bucket)) delete shardHashes[bucket]
    for (const bucket of changedBuckets) {
      if (buckets.has(bucket)) shardHashes[bucket] = await sha256Hex(utf8ToBytes(bucketSignature(finalByBucket.get(bucket))))
    }
    const head: V4RemoteHead = {
      formatVersion: 4,
      mode: this.input.config.mode,
      epoch: remote?.head.epoch ?? 1,
      generation,
      journalId,
      shardHashes,
      updatedAt: this.now(),
      deviceId: this.input.index.deviceId,
    }
    const pages = buildV4JournalPages(journalId, journalChanges)
    const oldJournals = await this.supersededJournalPages(remote, publicationBase.message, externalReconciled ? verifiedTipTree : undefined)
    for (const path of oldJournals.paths) deletions.add(path)
    if (oldJournals.complete) head.journalPages = pages.length
    files.push(...await buildV4RemoteMetadata({ config: this.input.config, head, records: finalRecords, ...(this.input.keyring === undefined ? {} : { keyring: this.input.keyring }), buckets: changedBuckets }))
    for (const page of pages) {
      const raw = utf8ToBytes(JSON.stringify(page))
      files.push({
        path: journalPath(journalId, page.page, this.input.config.mode === "encrypted"),
        bytes: this.input.config.mode === "encrypted"
          ? await encryptV4Payload(this.input.keyring!.journalKey, raw, { kind: "journal", aad: `${this.input.config.repoId}:${journalId}:${page.page}` })
          : raw,
      })
    }
    if (options.operation === "forcePush" && ref && this.input.github.getTreeAt) {
      const commit = await this.input.github.getGitCommit(ref.sha)
      const tree = await this.input.github.getTreeAt(commit.treeSha, true)
      assertV4CompleteRecursiveGitTree(tree, commit.treeSha, "Force Push")
      const written = new Set([
        ...files.map(file => file.path),
        ...finalObjectPaths,
        ...[...buckets].map(bucket => v4RemoteShardPath(bucket, this.input.config.mode)),
      ])
      for (const node of tree.tree) {
        const internal = node.path.startsWith(`${V4_ROOT}/`)
        if (node.type !== "blob" || (!internal && !includePath(node.path)) || written.has(node.path) || node.path.startsWith(JOURNAL_ROOT)) continue
        deletions.add(node.path)
      }
    }
    const uploadedPushIds = new Set([
      ...streamedUploadedPushIds,
      ...files.flatMap(file => (file.progressItems ?? []).map(item => item.fileId)),
    ])
    const stagedPushItems: V4GitTreeProgressItem[] = [
      ...batch.pushes.map(binding => ({ fileId: binding.change.fileId, path: binding.change.path })),
      ...migrationDeletionPushItems,
    ]
    for (const item of stagedPushItems) {
      if (!uploadedPushIds.has(item.fileId)) completePush(item)
    }
    const uploaded = await uploadV4TreeFiles(this.input.github, {
      files,
      onLogicalFileUploadStarted: onUploadStarted,
      onLogicalFileUploaded: onUploaded,
      withBlobTransport,
      onUploadsComplete: () => this.report({
        phase: "committing",
        currentPath: undefined,
        currentDirection: undefined,
        push: directional(pushCompleted, pushTotal),
      }),
    })
    const candidate = await createV4CandidateCommit(this.input.github, {
      base: publicationBase,
      message: `obsidian-sync-v4:${journalId}`,
      entries: [...streamedEntries, ...uploaded.entries],
      deletions: [...deletions],
    })
    const publishedCreates = options.operation === "normal" ? pushContexts.flatMap(context => {
      const { binding, change, previous, after } = context
      if (previous || change.kind !== "create" || !after || binding.source?.kind !== "vault"
        || binding.source.path !== after.path) return []
      const scanned = localById.get(after.fileId)
      const record = recordsById.get(after.fileId)
      if (!scanned || !record || scanned.path !== record.path || scanned.hash !== record.plaintextSha256
        || scanned.size !== record.size) return []
      return [{ path: record.path, fileId: record.fileId, hash: record.plaintextSha256, size: record.size }]
    }) : []
    const publicationPayload: V4RecoveryPayload = {
      ...(recoveryPlan?.payload ?? { mutations: [], completedMutationIds: [] }),
      ...(publishedCreates.length ? { publishedCreates } : {}),
    }
    await this.input.github.uploadCommit?.(candidate.commitSha)
    // Once the remote may have changed, this device has to record what it holds.
    this.beginFinishing()
    let recoverySnapshot = this.input.recoveryStore
      ? await this.input.recoveryStore.save({
        runId: batch.runId,
        journalId,
        phase: "publish-intent",
        expectedRemoteHead: candidate.previousHeadSha ?? null,
        candidateCommitSha: candidate.commitSha,
        payload: publicationPayload,
      })
      : undefined
    preserveStagesForRecovery = !!recoverySnapshot && (recoveryPlan?.payload.mutations.length ?? 0) > 0
    if (!this.input.recoveryStore) {
      for (const binding of batch.stagedWrites) {
        await this.assertStagedWritePreconditions(binding, localById)
      }
    }
    await deferV4Cancellation(this.input.signal, () => publishV4CandidateRef(this.input.github, candidate, this.input.signal))
    if (this.input.recoveryStore && recoverySnapshot) {
      const publication = await reconcileV4CandidatePublication(this.input.github, {
        candidateCommitSha: candidate.commitSha,
        expectedHeadSha: candidate.previousHeadSha ?? null,
        journalId,
        signal: this.input.signal,
      })
      if (publication.status !== "published" || publication.publishedCommitSha !== candidate.commitSha) {
        throw new V4RecoveryReplanRequiredError(publication.currentHeadSha ?? candidate.commitSha)
      }
      recoverySnapshot = await this.input.recoveryStore.save({
        runId: batch.runId,
        journalId,
        phase: "remote-verified",
        expectedRemoteHead: candidate.previousHeadSha ?? null,
        candidateCommitSha: candidate.commitSha,
        verifiedRemoteHead: candidate.commitSha,
        payload: publicationPayload,
      })
      if (recoveryPlan) {
        const applied = await applyV4RecoveryLocalMutations({
          store: this.input.recoveryStore,
          snapshot: recoverySnapshot,
          io: this.localIo,
          onApplying: mutation => this.report({ phase: "applying", currentPath: mutation.path, currentDirection: mutation.id.startsWith("pull:") ? "pull" : "push" }),
          signal: this.input.signal,
          onApplied: (mutation, committed) => {
            this.rememberCommitted(mutation, committed)
            if (!recoveryPlan!.pullCompletionIds.has(mutation.id)) return
            pullCompleted++
            this.report({ currentPath: mutation.path, currentDirection: "pull", pull: directional(pullCompleted, pullTotal) })
          },
        })
        recoverySnapshot = applied.snapshot
        if (applied.replanRequired) {
          preserveStagesForRecovery = false
          throw new V4RecoveryReplanRequiredError(candidate.commitSha)
        }
      }
      preserveStagesForRecovery = false
    }
    if (!this.input.recoveryStore) {
      for (const binding of batch.stagedWrites) {
        try {
          await this.applyStagedWrite(binding, localById)
        } catch (error) {
          throw new V4PublishedLocalApplyError(candidate.commitSha, binding.change.path, error)
        }
      }
    }
    const published = { ...candidate, fileShas: uploaded.fileShas }
    this.replaceIndex(finalRecords, head, published.commitSha)
    const mode = options.operation === "forcePush" ? "force-push" : pulledFiles > 0 ? "pull-push" : "push"
    this.localReadCache.clear()
    return {
      mode,
      operation: options.operation,
      changedFiles,
      pushedFiles: batch.pushes.length,
      pulledFiles,
      commitSha: published.commitSha,
      recoveryRunId: this.input.recoveryStore ? batch.runId : undefined,
    }
    } finally {
      if (!preserveStagesForRecovery) await this.cleanupStages(ownedStages)
      this.localReadCache.clear()
    }
  }

  /**
   * History reads each journal at the commit that added it, so a new commit does not have to carry the
   * older ones along. Otherwise the file tree grows with every sync until GitHub no longer returns it.
   * Only paths that are known to exist are named: GitHub rejects a commit that deletes a missing file.
   */
  private async supersededJournalPages(remote: V4RemoteState | null, commitMessage: string | undefined, changedTree?: GitHubTree): Promise<{ paths: string[]; complete: boolean }> {
    if (!remote) return { paths: [], complete: false }
    let { head } = remote
    if (!head.journalId) {
      // The state came from the local index, which does not keep this.
      const file = await this.input.github.getFileBytes(V4_HEAD_PATH, remote.commitSha)
      if (!file) return { paths: [], complete: false }
      head = await decodeV4RemoteHead(file.bytes, remote.config, this.input.keyring)
    }
    // A commit made outside the plugin keeps the head but may have removed journals.
    if (head.journalPages !== undefined && !changedTree && commitMessage === `obsidian-sync-v4:${head.journalId}`) {
      const encrypted = remote.config.mode === "encrypted"
      return { paths: Array.from({ length: head.journalPages }, (_, page) => journalPath(head.journalId, page, encrypted)), complete: true }
    }
    // Written by an older version: find what has piled up.
    const removable = (paths: string[], all: boolean) => ({ paths: paths.slice(0, MAX_JOURNAL_REMOVALS), complete: all && paths.length <= MAX_JOURNAL_REMOVALS })
    const journalsIn = (tree: GitHubTree): string[] => tree.tree.filter(node => node.type === "blob" && node.path.startsWith(JOURNAL_ROOT)).map(node => node.path)
    if (changedTree) return removable(journalsIn(changedTree), true)
    if (!this.input.github.getTreeAt) return { paths: [], complete: false }
    let sha = (await this.input.github.getGitCommit(remote.commitSha)).treeSha
    for (const name of [V4_ROOT, "journals"]) {
      const level = await this.input.github.getTreeAt(sha, false)
      const { tree } = level
      // Object storage has no folders and lists everything at once.
      const listed = journalsIn(level)
      if (listed.length > 0) return removable(listed, true)
      const folder = tree.find(node => node.type === "tree" && node.path === name)
      if (!folder?.sha) return { paths: [], complete: false }
      sha = folder.sha
    }
    const listing = await this.input.github.getTreeAt(sha, true)
    return removable(listing.tree.filter(node => node.type === "blob").map(node => `${JOURNAL_ROOT}${node.path}`), listing.truncated === false)
  }

  private async reconcileExternalCommit(remote: V4RemoteState, treeSha: string, verifiedTree?: GitHubTree): Promise<void> {
    if (remote.config.mode === "encrypted") {
      throw new V4DecisionRequiredError("External GitHub changes touched an encrypted V4 branch without updating its journal. Use Force Push or Force Pull after reviewing the commit.")
    }
    if (!this.input.github.getTreeAt) throw new Error("External GitHub changes require recursive tree support.")
    if (remote.records.some(record => record.storage !== "single")) {
      throw new V4DecisionRequiredError("External GitHub changes cannot be safely reconciled while large or packed V4 objects exist.")
    }
    const tree = verifiedTree ?? await this.input.github.getTreeAt(treeSha, true)
    assertV4CompleteRecursiveGitTree(tree, treeSha, "External")
    const existingByPath = new Map(remote.records.map(record => [record.path, record]))
    const includePath = this.input.includePath ?? (() => true)
    const reconciled: V4IndexFileRecord[] = remote.records.filter(record => !includePath(record.path))
    for (const node of tree.tree) {
      if (node.type !== "blob" || node.path === V4_CONFIG_PATH || node.path.startsWith(`${V4_ROOT}/`)) continue
      if (!includePath(node.path)) continue
      const file = await this.input.github.getFileBytes(node.path, remote.commitSha)
      if (!file) throw new Error("External GitHub blob is missing from the pinned commit; sync is unsafe.")
      if (file.sha !== node.sha || computeV4GitBlobSha1(file.bytes) !== node.sha
        || (node.size !== undefined && file.bytes.byteLength !== node.size)) {
        throw new Error("External GitHub blob does not match the pinned Git tree; sync is unsafe.")
      }
      const previous = existingByPath.get(node.path)
      const plaintextSha256 = await this.observeHash(() => sha256Hex(file.bytes))
      if (previous && previous.plaintextSha256 === plaintextSha256 && previous.size === file.bytes.byteLength) {
        reconciled.push(previous)
        continue
      }
      const pathId = previous?.pathId ?? await sha256Hex(utf8ToBytes(`path:${node.path}`))
      reconciled.push({
        path: node.path,
        pathId,
        fileId: previous?.fileId ?? pathId,
        plaintextSha256,
        size: file.bytes.byteLength,
        mtime: this.now(),
        remoteVersion: `external:${remote.commitSha}`,
        remotePath: node.path,
        storage: "single",
      })
    }
    remote.records = reconciled
  }

  private async scanLocalStable(
    baseRecords: V4IndexFileRecord[],
    changes: V4QueuedChange[],
    identitySeedByPath?: ReadonlyMap<string, string>,
    additionalFilesByPath?: ReadonlyMap<string, string>,
  ): Promise<V4LogicalFile[]> {
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.scanLocal(baseRecords, changes, identitySeedByPath, additionalFilesByPath)
      } catch (error) {
        if (!(error instanceof V4SourceChangedError)) throw error
        lastError = error
        this.localReadCache.clear()
      }
    }
    throw lastError
  }

  private async scanLocal(
    baseRecords: V4IndexFileRecord[],
    changes: V4QueuedChange[],
    identitySeedByPath?: ReadonlyMap<string, string>,
    additionalFilesByPath?: ReadonlyMap<string, string>,
  ): Promise<V4LogicalFile[]> {
    this.report({ phase: "scanning-local", currentPath: undefined, currentDirection: undefined })
    const pathChanges = changes.filter((change): change is Exclude<V4QueuedChange, { type: "rescan" }> => change.type !== "rescan")
    const hasFolderChange = pathChanges.some(change => change.type === "folderRename" || change.type === "folderDelete")
    if (!this.input.forceFullLocalHash && changes.length > 0 && pathChanges.length === changes.length && !hasFolderChange && baseRecords.length > 0 && this.localIo.stat) {
      const byPath = new Map(logical(baseRecords).map(file => [file.path, file]))
      for (const change of pathChanges) {
        if (change.type === "delete") { byPath.delete(change.path); continue }
        const previous = change.type === "replace" ? undefined : change.type === "rename" ? byPath.get(change.oldPath) : byPath.get(change.path)
        if (change.type === "replace") { byPath.delete(change.oldPath); byPath.delete(change.path) }
        if (change.type === "rename") byPath.delete(change.oldPath)
        this.report({ phase: "scanning-local", currentPath: change.path, currentDirection: undefined })
        const stat = await this.localIo.stat(change.path)
        if (!stat) { byPath.delete(change.path); continue }
        this.report({ phase: "hashing", currentPath: change.path, currentDirection: undefined })
        const hash = await this.hashAndRemember(change.path, stat.size, stat.mtime)
        byPath.set(change.path, {
          path: change.path,
          fileId: previous?.fileId ?? await this.newFileId(change.path),
          hash,
          size: stat.size,
          mtime: stat.mtime,
        })
      }
      for (const [path, fileId] of additionalFilesByPath ?? []) {
        if (byPath.has(path)) continue
        this.report({ phase: "scanning-local", currentPath: path, currentDirection: undefined })
        const stat = await this.localIo.stat(path)
        if (!stat) continue
        this.report({ phase: "hashing", currentPath: path, currentDirection: undefined })
        const hash = await this.hashAndRemember(path, stat.size, stat.mtime)
        byPath.set(path, {
          path,
          fileId,
          hash,
          size: stat.size,
          mtime: stat.mtime,
        })
      }
      return [...byPath.values()]
    }
    const identityByPath = new Map<string, V4IndexFileRecord | null>(baseRecords.map(record => [record.path, record]))
    const atOrBelow = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
    for (const change of changes) {
      if (change.type === "rescan") continue
      if (change.type === "delete") {
        identityByPath.delete(change.path)
        continue
      }
      if (change.type === "modify") {
        if (!identityByPath.has(change.path) && !identitySeedByPath?.has(change.path)) identityByPath.set(change.path, null)
        continue
      }
      if (change.type === "replace") {
        identityByPath.delete(change.oldPath)
        identityByPath.delete(change.path)
        identityByPath.set(change.path, null)
        continue
      }
      if (change.type === "rename") {
        const hadSource = identityByPath.has(change.oldPath)
        const record = identityByPath.get(change.oldPath)
        identityByPath.delete(change.oldPath)
        identityByPath.delete(change.path)
        if (hadSource) identityByPath.set(change.path, record ?? null)
        continue
      }
      if (change.type === "folderDelete") {
        for (const path of [...identityByPath.keys()]) if (atOrBelow(path, change.path)) identityByPath.delete(path)
        continue
      }
      if (change.type !== "folderRename") continue
      const moved: Array<[string, V4IndexFileRecord | null]> = []
      for (const [path, record] of [...identityByPath]) {
        if (!atOrBelow(path, change.oldPath)) continue
        identityByPath.delete(path)
        moved.push([`${change.path}${path.slice(change.oldPath.length)}`, record])
      }
      for (const path of [...identityByPath.keys()]) if (atOrBelow(path, change.path)) identityByPath.delete(path)
      for (const [path, record] of moved) identityByPath.set(path, record)
    }
    const files = await this.localIo.listFiles()
    return boundedMap(files, this.resources.limits.maxVaultReads, async file => {
      this.report({ phase: "scanning-local", currentPath: file.path, currentDirection: undefined })
      const identity = identityByPath.get(file.path)
      const existing = identity ?? undefined
      const verified = existing && this.verifiedStat(existing)
      const unchangedStat = !this.input.forceFullLocalHash && existing && existing.size === file.size
        && (existing.mtime === file.mtime || verified?.[0] === file.mtime)
      // A renamed file keeps what is known about its content.
      if (unchangedStat && verified) this.localStats.set(file.path, verified)
      if (!unchangedStat) this.report({ phase: "hashing", currentPath: file.path, currentDirection: undefined })
      const fileId = identity === null
        ? await this.newFileId(file.path)
        : identitySeedByPath?.get(file.path) ?? existing?.fileId ?? await this.newFileId(file.path)
      return {
        path: file.path,
        fileId,
        hash: unchangedStat ? existing.plaintextSha256 : await this.hashAndRemember(file.path, file.size, file.mtime),
        size: file.size,
        mtime: file.mtime,
      }
    })
  }

  private bindPull(
    change: V4PlannedChange,
    records: ReadonlyMap<string, V4IndexFileRecord>,
    remoteCommitSha?: string | undefined,
  ): V4PullBinding {
    return { change, remoteRecord: change.kind === "delete" ? undefined : records.get(change.fileId), remoteCommitSha }
  }

  private bindPush(
    change: V4PlannedChange,
    records: ReadonlyMap<string, V4IndexFileRecord>,
  ): V4PushBinding {
    if (change.kind === "delete" || !change.after) return { change }
    const previous = records.get(change.fileId)
    const reusesEncryptedContent = change.kind === "rename"
      && !!previous
      && change.after.hash === previous.plaintextSha256
      && this.input.config.mode === "encrypted"
    if (reusesEncryptedContent) return { change, reuseRecord: previous }
    return {
      change,
      source: {
        kind: "vault",
        path: change.after.path,
        expectedHash: change.after.hash,
        expectedSize: change.after.size,
        expectedMtime: change.after.mtime,
      },
    }
  }

  private stageHandle(stage: V4StageRef): V4ContentHandle {
    return { kind: "stage", stageId: stage.stageId, expectedHash: stage.hash, expectedSize: stage.size }
  }

  private async stageBytes(
    bytes: Uint8Array,
    mtime: number,
    existingTargetBytes: number,
    ownedStages: V4StageRef[],
  ): Promise<V4StageRef> {
    let stage: V4StageRef | undefined
    if (this.localIo.staging) {
      try {
        stage = await this.localIo.staging.stageSource(createV4WholeBufferContentSource(bytes), {
          mtime,
          existingTargetBytes,
          atomicReplace: false,
          ...(this.input.signal === undefined ? {} : { signal: this.input.signal }),
        })
      } catch (error) {
        const capabilityUnavailable = error instanceof V4BoundedIoUnavailableError
        if (!capabilityUnavailable || bytes.byteLength > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) throw error
      }
    }
    if (!stage) {
      if (bytes.byteLength > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
        throw new V4BoundedIoUnavailableError("bounded-append")
      }
      const stageId = `memory_${++this.ephemeralStageSequence}`
      const copy = new Uint8Array(bytes)
      this.ephemeralStages.set(stageId, copy)
      stage = {
        stageId,
        hash: await this.resources.withCrypto(() => this.observeHash(() => sha256Hex(copy))),
        size: copy.byteLength,
        mtime,
      }
    }
    ownedStages.push(stage)
    return stage
  }

  private async cleanupStages(stages: readonly V4StageRef[]): Promise<void> {
    await boundedMap(stages, 8, async stage => {
      if (this.ephemeralStages.delete(stage.stageId)) return
      try { await this.localIo.staging?.remove(stage) } catch {}
    })
  }

  private async readStage(stage: V4StageRef): Promise<Uint8Array> {
    const memory = this.ephemeralStages.get(stage.stageId)
    if (memory) return new Uint8Array(memory)
    if (!this.localIo.staging) throw new Error(`Missing V4 staging store for ${stage.stageId}`)
    const source = await this.localIo.staging.open(stage)
    return collectV4ContentSource(source, this.resources.limits.maxResidentBytes)
  }

  private packContentSource(binding: V4PushBinding): V4ContentSource {
    const after = binding.change.after
    if (!after) throw new Error(`Missing V4 pack content metadata for ${binding.change.path}`)
    const session = this
    return {
      size: after.size,
      async *chunks(chunkBytes: number, signal?: AbortSignal) {
        let bytes: Uint8Array
        const source = binding.source
        if (source?.kind === "stage") {
          bytes = await session.readStage({ stageId: source.stageId, hash: source.expectedHash, size: source.expectedSize, mtime: after.mtime })
        } else {
          const path = source?.kind === "vault" ? source.path : after.path
          bytes = await session.resources.withVaultRead(() => session.localIo.read(path), session.input.signal)
        }
        if (bytes.byteLength !== after.size) throw new V4SourceChangedError(after.path, `read ${bytes.byteLength} bytes; expected ${after.size}`)
        for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
          if (signal?.aborted) throw signal.reason ?? new Error("V4 pack source read aborted.")
          yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes))
        }
      },
    }
  }

  private async readPushBinding(binding: V4PushBinding): Promise<Uint8Array> {
    const after = binding.change.after
    if (!after) throw new Error(`Missing V4 push content metadata for ${binding.change.path}`)
    const source = binding.source
    if (!source) return this.readLocal(after.path)
    if (source.kind === "vault") return this.readLocal(source.path)
    const stage: V4StageRef = { stageId: source.stageId, hash: source.expectedHash, size: source.expectedSize, mtime: after.mtime }
    return this.readStage(stage)
  }

  private async putContent(binding: V4PushBinding): Promise<{ sha: string; sha256: string; size: number }> {
    const after = binding.change.after!
    const vault = binding.source?.kind === "vault" ? binding.source : undefined
    const stream = after.size > CONTENT_STREAM_BYTES && !!binding.source && !!this.localIo.openContentSource
    return this.resources.withResidentBytes(Math.min(this.resources.limits.maxResidentBytes, stream ? 4 * CONTENT_STREAM_BYTES : 2 * after.size), async () => {
      if (vault) await this.assertVaultSnapshot(vault)
      const stored = await this.input.github.putContent!(stream ? await this.openPushContentSource(binding) : this.packContentSource(binding))
      if (vault) await this.assertVaultSnapshot(vault)
      if (stored.sha256 !== after.hash || stored.size !== after.size) throw new V4SourceChangedError(after.path, "content hash differs from planned snapshot")
      return stored
    }, this.input.signal)
  }

  private async remoteContent(binding: V4PullBinding, record: V4IndexFileRecord): Promise<AsyncIterable<Uint8Array> | undefined> {
    if (!this.input.github.readContent || !binding.remoteCommitSha) return undefined
    const before = binding.change.before
    let local: V4ContentSource | undefined
    if (before && this.localIo.openContentSource) {
      // Only an optimization: the remote verifies every reused part and downloads what is missing.
      try {
        local = await this.localIo.openContentSource({
          kind: "vault", path: before.path, expectedHash: before.hash, expectedSize: before.size, expectedMtime: before.mtime,
        }, this.input.signal)
      } catch { local = undefined }
    }
    const content = await this.input.github.readContent!(record.remotePath, binding.remoteCommitSha, local)
    if (!content) throw new V4RemoteObjectMissingError(record.remotePath, binding.remoteCommitSha, record.fileId, record.remoteVersion, record.storage)
    return content
  }

  private async stageRemotePull(binding: V4PullBinding, ownedStages: V4StageRef[]): Promise<V4StageRef> {
    const record = binding.remoteRecord
    if (!record) throw new Error(`Missing V4 remote record for ${binding.change.path}`)
    this.assertSyncFileSize("download", binding.change.path, record.size)
    if (!this.localIo.staging) throw new V4BoundedIoUnavailableError("bounded-append", binding.change.path)
    const existingTargetBytes = binding.change.before?.path === binding.change.path ? binding.change.before.size : 0
    const sink = await this.localIo.staging.beginStage({
      expectedSize: record.size,
      mtime: record.mtime,
      existingTargetBytes,
      atomicReplace: false,
      ...(this.input.signal === undefined ? {} : { signal: this.input.signal }),
    })
    try {
      const result = await this.codec.readToSink({
        record,
        content: await this.remoteContent(binding, record),
        reader: path => this.readRemoteRecordObject(path, record, binding.remoteCommitSha),
        sink,
        signal: this.input.signal,
      })
      const stage = await sink.finish(result)
      ownedStages.push(stage)
      return stage
    } catch (error) {
      return abortV4StageAfterFailure(sink, error)
    }
  }

  private async prepareRecoveryLocalPayload(
    batch: V4ResolvedBatch,
    ownedStages: V4StageRef[],
    localById: ReadonlyMap<string, V4LogicalFile>,
  ): Promise<{ payload: V4RecoveryPayload; pullCompletionIds: Set<string> }> {
    const mutations: V4RecoveryLocalMutation[] = []
    const pullCompletionIds = new Set<string>()
    const addPull = async (binding: V4PullBinding) => {
      const change = binding.change
      if (change.kind === "delete") {
        const id = `pull:${change.fileId}:delete`
        mutations.push({ id, kind: "trash", path: change.path, precondition: this.pullPrecondition(change, localById) })
        pullCompletionIds.add(id)
        return
      }
      if (!binding.stage) {
        this.report({ phase: "downloading", currentPath: change.path, currentDirection: "pull" })
        binding.stage = await this.stageRemotePull(binding, ownedStages)
      }
      if (this.ephemeralStages.has(binding.stage.stageId)) throw new V4BoundedIoUnavailableError("bounded-append", change.path)
      const writeId = `pull:${change.fileId}:write`
      mutations.push({ id: writeId, kind: "stage-write", path: change.path, stage: binding.stage, precondition: this.pullPrecondition(change, localById) })
      if (change.kind === "rename" && change.previousPath) {
        const trashId = `pull:${change.fileId}:rename-trash`
        mutations.push({ id: trashId, kind: "trash", path: change.previousPath, precondition: this.pullPrecondition(change, localById, change.previousPath) })
        pullCompletionIds.add(trashId)
      } else {
        pullCompletionIds.add(writeId)
      }
    }
    for (const [index, binding] of batch.pulls.entries()) {
      if (index % PREFETCH_PULLS === 0) {
        const next = batch.pulls.slice(index, index + PREFETCH_PULLS)
        await this.prefetchPulls(next)
        if (this.input.github.readContent) {
          await boundedMap(next.filter(item => item.change.kind !== "delete" && !item.stage), CONTENT_DOWNLOADS, async item => {
            this.report({ phase: "downloading", currentPath: item.change.path, currentDirection: "pull" })
            item.stage = await this.stageRemotePull(item, ownedStages)
          })
        }
      }
      await addPull(binding)
    }

    for (const binding of batch.stagedWrites) {
      if (this.ephemeralStages.has(binding.stage.stageId)) throw new V4BoundedIoUnavailableError("bounded-append", binding.change.path)
      const current = localById.get(binding.change.fileId)
      const path = binding.change.path
      const precondition: V4LocalTargetPrecondition = current && current.path === path
        ? { path, exists: true, size: current.size, mtime: current.mtime, hash: current.hash }
        : { path, exists: false }
      mutations.push({ id: `local:${binding.change.fileId}:write`, kind: "stage-write", path, stage: binding.stage, precondition })
      if (binding.change.kind === "rename" && binding.change.previousPath) {
        const previous = localById.get(binding.change.fileId)
        mutations.push({
          id: `local:${binding.change.fileId}:rename-trash`,
          kind: "trash",
          path: binding.change.previousPath,
          precondition: previous && previous.path === binding.change.previousPath
            ? { path: binding.change.previousPath, exists: true, size: previous.size, mtime: previous.mtime, hash: previous.hash }
            : { path: binding.change.previousPath, exists: false },
        })
      }
    }
    const stageOwners = new Map<string, { path: string; stage: V4StageRef }>()
    for (const mutation of mutations) {
      if (mutation.kind === "stage-write") stageOwners.set(mutation.stage.stageId, mutation)
    }
    for (const copy of this.input.runState?.conflictCopyStages?.values() ?? []) {
      const existing = stageOwners.get(copy.stage.stageId)
      if (existing) {
        // A carried conflict copy can already be a planned pull. Only that
        // identical target/receipt may be coalesced; a different target using
        // the same physical stage ID would silently lose its WAL mutation.
        if (existing.path !== copy.path || existing.stage.hash !== copy.stage.hash
          || existing.stage.size !== copy.stage.size || existing.stage.mtime !== copy.stage.mtime) {
          throw new V4RecoveryRequiredError("V4 WAL stage ID is shared by distinct target writes; manual recovery required.")
        }
        continue
      }
      const stat = this.localIo.stat ? await this.localIo.stat(copy.path) : null
      const precondition: V4LocalTargetPrecondition = stat
        ? { path: copy.path, exists: true, size: stat.size, mtime: stat.mtime }
        : { path: copy.path, exists: false }
      mutations.push({
        id: `conflict-copy:${copy.fileId}:write`,
        kind: "stage-write",
        path: copy.path,
        stage: copy.stage,
        precondition,
      })
      stageOwners.set(copy.stage.stageId, { path: copy.path, stage: copy.stage })
    }
    // Use the same invariant as WAL replay, before any WAL save, remote
    // publication, or target precondition read can have side effects.
    assertUniqueV4RecoveryStageOwners(mutations)
    // Pin original file identities for ALL mutations before persisting WAL.
    // A same-size/same-mtime edit between the scan and publication must not
    // authorize an overwrite or trash, including on the small-file path.
    for (const mutation of mutations) {
      if (!mutation.precondition.exists) continue
      const expected = mutation.precondition
      if (!this.localIo.stat || !Number.isSafeInteger(expected.size) || expected.size! < 0) {
        throw new V4LocalTargetChangedError(expected.path)
      }
      const checkStable = async () => {
        const current = await this.localIo.stat!(expected.path)
        if (!current || current.size !== expected.size || current.mtime !== expected.mtime) {
          throw new V4LocalTargetChangedError(expected.path)
        }
      }
      await checkStable()
      let observedHash: string
      if (expected.size! <= DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
        observedHash = await this.resources.withResidentBytes(expected.size!, async () => {
          const bytes = await this.resources.withVaultRead(() => this.localIo.read(expected.path), this.input.signal)
          if (bytes.byteLength !== expected.size) throw new V4LocalTargetChangedError(expected.path)
          return this.resources.withCrypto(() => this.observeHash(() => sha256Hex(bytes)), this.input.signal)
        }, this.input.signal)
      } else {
        if (!this.localIo.openContentSource) throw new V4LocalTargetChangedError(expected.path)
        const source = await this.localIo.openContentSource({
          kind: "vault", path: expected.path, expectedHash: "", expectedSize: expected.size!, expectedMtime: expected.mtime!,
        }, this.input.signal)
        observedHash = await hashV4StableContentSource(source, { chunkBytes: 4 * 1024 * 1024, checkStable, signal: this.input.signal, onHashingMeasured: this.input.onHashingMeasured })
      }
      if (expected.hash && expected.hash !== observedHash) throw new V4LocalTargetChangedError(expected.path)
      expected.hash = observedHash
      await checkStable()
    }
    return { payload: { mutations, completedMutationIds: [] }, pullCompletionIds }
  }

  /**
   * A note created (or deleted and created again) at the same path on two devices gets two file IDs.
   * When both sides changed that path, treat it as one file: equal content needs nothing, and different
   * content goes through the normal conflict policy. A rename or case-only difference that meets another
   * file is still rejected by the planner.
   */
  private adoptSamePathIdentity(
    localFiles: V4LogicalFile[],
    baseRecords: readonly V4IndexFileRecord[],
    remoteRecords: readonly V4IndexFileRecord[],
    reservedCopyIds: ReadonlySet<string>,
  ): void {
    const live = remoteRecords.filter(record => !record.deleted)
    const baseById = new Map(baseRecords.map(record => [record.fileId, record]))
    const remoteByPath = new Map(live.map(record => [record.path, record]))
    const remoteIds = new Set(live.map(record => record.fileId))
    const localIds = new Set(localFiles.map(file => file.fileId))
    for (const file of localFiles) {
      const remote = remoteByPath.get(file.path)
      if (!remote || remote.fileId === file.fileId || reservedCopyIds.has(file.fileId)
        || localIds.has(remote.fileId) || remoteIds.has(file.fileId)) continue
      const changed = (side: { path: string; size: number }, hash: string, base: V4IndexFileRecord | undefined): boolean =>
        !base || (base.path === side.path && (base.plaintextSha256 !== hash || base.size !== side.size))
      if (changed(file, file.hash, baseById.get(file.fileId))
        && changed(remote, remote.plaintextSha256, baseById.get(remote.fileId))) file.fileId = remote.fileId
    }
  }

  private async prefetchPulls(pulls: readonly V4PullBinding[]): Promise<void> {
    const commitSha = pulls.find(binding => binding.remoteCommitSha)?.remoteCommitSha
    if (!this.input.github.prefetchFiles || !commitSha) return
    const paths = pulls.flatMap(binding => binding.remoteRecord && !binding.stage ? recordPaths(binding.remoteRecord) : [])
    await this.input.github.prefetchFiles([...new Set(paths)], commitSha)
  }

  private pullPrecondition(
    change: V4PlannedChange,
    localById: ReadonlyMap<string, V4LogicalFile>,
    path = change.path,
  ): V4LocalTargetPrecondition {
    // change.before is the three-way base, not this device's physical file.
    // An unchanged staged pull can have different local and remote mtimes.
    // Use the scanned local snapshot with its hash to detect genuine edits.
    const current = localById.get(change.fileId)
    if (current?.path === path) {
      return { path, exists: true, size: current.size, mtime: current.mtime, hash: current.hash }
    }
    return { path, exists: false }
  }

  private async applyPullBinding(binding: V4PullBinding, ownedStages: V4StageRef[], localById: ReadonlyMap<string, V4LogicalFile>, onCompleted: () => void): Promise<void> {
    const change = binding.change
    if (change.kind === "delete") {
      await assertV4LocalTargetPrecondition(this.localIo, this.pullPrecondition(change, localById))
      this.report({ phase: "applying", currentPath: change.path, currentDirection: "pull" })
      await trashV4LocalUserFile(this.localIo, change.path)
      onCompleted()
      return
    }
    const record = binding.remoteRecord
    if (!binding.stage && record?.storage === "chunked") {
      this.report({ phase: "downloading", currentPath: change.path, currentDirection: "pull" })
      binding.stage = await this.stageRemotePull(binding, ownedStages)
    }
    const targetPrecondition = this.pullPrecondition(change, localById)
    if (binding.stage && binding.stage.size > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
      await assertV4LocalTargetPrecondition(this.localIo, targetPrecondition)
      if (change.kind === "rename" && change.previousPath) {
        await assertV4LocalTargetPrecondition(this.localIo,
          this.pullPrecondition(change, localById, change.previousPath))
      }
      if (!this.localIo.commitStage) throw new V4BoundedIoUnavailableError("stage-commit", change.path)
      this.report({ phase: "applying", currentPath: change.path, currentDirection: "pull" })
      await this.localIo.commitStage({ stage: binding.stage, path: change.path, precondition: targetPrecondition })
      if (change.kind === "rename" && change.previousPath) {
        await assertV4LocalTargetPrecondition(this.localIo,
          this.pullPrecondition(change, localById, change.previousPath))
        await trashV4LocalUserFile(this.localIo, change.previousPath)
      }
      // In this no-WAL fallback, do not report completion before verified
      // cleanup. Desktop commitStage retains the original until finalizeStage
      // has checked the replacement and backup SHA-256 hashes.
      await this.localIo.finalizeStage?.({
        stage: binding.stage, path: change.path, precondition: targetPrecondition,
      })
      onCompleted()
      return
    }
    let bytes: Uint8Array
    let mtime: number
    if (binding.stage) {
      bytes = await this.readStage(binding.stage)
      mtime = binding.stage.mtime
    } else {
      if (!record) throw new Error(`Missing V4 remote record for ${change.path}`)
      this.report({ phase: "downloading", currentPath: change.path, currentDirection: "pull" })
      bytes = await this.readRecord(record, binding.remoteCommitSha)
      mtime = record.mtime
    }
    await assertV4LocalTargetPrecondition(this.localIo, targetPrecondition)
    this.report({ phase: "applying", currentPath: change.path, currentDirection: "pull" })
    if (change.kind === "rename" && change.previousPath) {
      await assertV4LocalTargetPrecondition(this.localIo,
        this.pullPrecondition(change, localById, change.previousPath))
    }
    await this.localIo.write(change.path, bytes, mtime)
    if (change.kind === "rename" && change.previousPath) {
      await assertV4LocalTargetPrecondition(this.localIo,
        this.pullPrecondition(change, localById, change.previousPath))
      await trashV4LocalUserFile(this.localIo, change.previousPath)
    }
    if (!binding.stage) this.localReadCache.set(change.path, bytes)
    onCompleted()
  }

  private async assertStagedWritePreconditions(
    binding: V4StagedWriteBinding,
    localById: ReadonlyMap<string, V4LogicalFile>,
  ): Promise<V4LocalTargetPrecondition | undefined> {
    const change = binding.change
    const target = this.pullPrecondition(change, localById)
    const previous = change.kind === "rename" && change.previousPath
      ? this.pullPrecondition(change, localById, change.previousPath)
      : undefined
    await assertV4LocalTargetPrecondition(this.localIo, target)
    if (previous) await assertV4LocalTargetPrecondition(this.localIo, previous)
    return previous
  }

  private async applyStagedWrite(binding: V4StagedWriteBinding, localById: ReadonlyMap<string, V4LogicalFile>): Promise<void> {
    const change = binding.change
    this.report({
      phase: "applying",
      currentPath: change.path,
      currentDirection: "push",
    })
    const bytes = await this.readStage(binding.stage)
    const previous = await this.assertStagedWritePreconditions(binding, localById)
    await this.localIo.write(change.path, bytes, binding.stage.mtime)
    if (previous) {
      await assertV4LocalTargetPrecondition(this.localIo, previous)
      if (previous.exists) await trashV4LocalUserFile(this.localIo, previous.path)
    }
  }

  private async readLocal(path: string): Promise<Uint8Array> {
    const cached = this.localReadCache.get(path)
    if (cached) return cached
    const bytes = await this.resources.withVaultRead(() => this.localIo.read(path), this.input.signal)
    this.localReadCache.set(path, bytes)
    return bytes
  }

  private async assertVaultSnapshot(handle: Extract<V4ContentHandle, { kind: "vault" }>): Promise<void> {
    if (!this.localIo.stat) return
    const stat = await this.localIo.stat(handle.path)
    if (!stat || stat.size !== handle.expectedSize || stat.mtime !== handle.expectedMtime) {
      throw new V4SourceChangedError(handle.path, "size or mtime changed")
    }
  }

  private async openPushContentSource(binding: V4PushBinding): Promise<V4ContentSource> {
    const after = binding.change.after
    const handle = binding.source
    if (!after || !handle) throw new Error(`Missing V4 push source for ${binding.change.path}`)
    if (this.localIo.openContentSource) return this.localIo.openContentSource(handle, this.input.signal)
    if (handle.kind === "stage" && this.localIo.staging) {
      return this.localIo.staging.open({ stageId: handle.stageId, size: handle.expectedSize })
    }
    throw new V4BoundedIoUnavailableError("bounded-read", handle.kind === "vault" ? handle.path : undefined)
  }

  private async observeHash<T>(task: () => Promise<T>): Promise<T> {
    const observer = this.input.onHashingMeasured
    if (!observer) return task()
    const started = performance.now()
    try { return await task() } finally {
      const elapsed = performance.now() - started
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        try { observer(elapsed) } catch { /* Observability cannot change Sync results. */ }
      }
    }
  }

  private assertSyncFileSize(direction: "upload" | "download", path: string, size: number): void {
    const ceiling = this.localIo.maxSyncFileBytes
    if (ceiling !== undefined && size > ceiling) {
      throw new V4SyncFileSizeCapabilityError(direction, path, ceiling)
    }
  }

  /**
   * The synced record holds the time of the device that uploaded the file. Received files have another
   * time here, so the time belonging to verified content is remembered separately, bound to its hash.
   */
  private loadLocalStats(): void {
    this.localStats.clear()
    for (const shard of Object.values(this.input.index.shards)) {
      for (const [pathId, stat] of Object.entries(shard.localStats ?? {})) {
        const record = shard.records[pathId]
        if (record) this.localStats.set(record.path, stat)
      }
    }
  }

  private verifiedStat(record: V4IndexFileRecord): V4LocalFileStat | undefined {
    const stat = this.localStats.get(record.path)
    return stat && stat[1] === record.plaintextSha256.slice(0, 16) ? stat : undefined
  }

  private rememberCommitted(mutation: V4RecoveryPayload["mutations"][number], committed: { mtime: number } | void): void {
    if (mutation.kind === "stage-write" && committed) this.localStats.set(mutation.path, [committed.mtime, mutation.stage.hash.slice(0, 16)])
  }

  private async hashAndRemember(path: string, size: number, mtime: number): Promise<string> {
    const hash = await this.hashLocal(path, size, mtime)
    this.localStats.set(path, [mtime, hash.slice(0, 16)])
    return hash
  }

  private async hashLocal(path: string, expectedBytes: number, expectedMtime: number): Promise<string> {
    this.assertSyncFileSize("upload", path, expectedBytes)
    const handle: Extract<V4ContentHandle, { kind: "vault" }> = {
      kind: "vault",
      path,
      expectedHash: "scan-pending",
      expectedSize: expectedBytes,
      expectedMtime,
    }
    await this.assertVaultSnapshot(handle)
    if (expectedBytes > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
      if (!this.localIo.openContentSource) throw new V4BoundedIoUnavailableError("bounded-read", path)
      const source = await this.localIo.openContentSource(handle, this.input.signal)
      return hashV4StableContentSource(source, {
        chunkBytes: Math.min(4 * 1024 * 1024, Math.max(1, expectedBytes)),
        checkStable: () => this.assertVaultSnapshot(handle),
        signal: this.input.signal,
        onHashingMeasured: this.input.onHashingMeasured,
      })
    }
    return this.resources.withResidentBytes(expectedBytes, async () => {
      const bytes = await this.resources.withVaultRead(() => this.localIo.read(path), this.input.signal)
      if (bytes.byteLength !== expectedBytes) throw new V4SourceChangedError(path, `read ${bytes.byteLength} bytes; expected ${expectedBytes}`)
      const hash = await this.resources.withCrypto(() => this.observeHash(() => sha256Hex(bytes)), this.input.signal)
      await this.assertVaultSnapshot(handle)
      this.localReadCache.set(path, bytes)
      return hash
    }, this.input.signal)
  }

  private async readRemoteRecordObject(
    path: string,
    record: V4IndexFileRecord,
    remoteCommitSha?: string | undefined,
  ): Promise<Uint8Array> {
    // A pack is one immutable encrypted Git blob shared by many logical files.
    // Keep it in the EXISTING per-session byte budget, never across Sync runs,
    // and never for a mutable branch ref. Each member is still AES-GCM and
    // plaintext-SHA256 verified by the codec before it reaches the local vault.
    const cacheKey = record.storage === "pack"
      && record.remotePath === path
      && record.packId
      && /^[0-9a-f]{40}$/iu.test(remoteCommitSha ?? "")
      ? `\u0000v4-pack:${remoteCommitSha}:${record.packId}:${path}`
      : undefined
    if (cacheKey) {
      const cached = this.localReadCache.get(cacheKey)
      if (cached) return cached
      const inFlight = this.packObjectReadsInFlight.get(cacheKey)
      if (inFlight) return inFlight
    }
    const fetchObject = async () => {
      const file = await this.input.github.getFileBytes(path, remoteCommitSha)
      if (!file) throw new V4RemoteObjectMissingError(path, remoteCommitSha, record.fileId, record.remoteVersion, record.storage)
      if (cacheKey) this.localReadCache.set(cacheKey, file.bytes)
      return file.bytes
    }
    if (!cacheKey) return fetchObject()
    const inFlight = fetchObject()
    this.packObjectReadsInFlight.set(cacheKey, inFlight)
    try {
      return await inFlight
    } finally {
      this.packObjectReadsInFlight.delete(cacheKey)
    }
  }

  private async readRecord(record: V4IndexFileRecord, remoteCommitSha?: string): Promise<Uint8Array> {
    this.assertSyncFileSize("download", record.path, record.size)
    return this.codec.read(record, path => this.readRemoteRecordObject(path, record, remoteCommitSha), this.input.signal)
  }

  /** Undefined when expired history no longer has the base; the conflict is then kept as a copy. */
  private async readMergeBase(record: V4IndexFileRecord, commitSha?: string): Promise<Uint8Array | undefined> {
    try {
      return await this.readRecord(record, commitSha)
    } catch (error) {
      if (this.input.github.verifyAuthenticatedAdvance && error instanceof V4RemoteObjectMissingError) return undefined
      throw error
    }
  }

  private changeBetween(before?: V4LogicalFile, after?: V4LogicalFile): V4PlannedChange | null {
    if (!before && after) return { fileId: after.fileId, kind: "create", path: after.path, after }
    if (before && !after) return { fileId: before.fileId, kind: "delete", path: before.path, before }
    if (!before || !after) return null
    if (before.path !== after.path) return { fileId: after.fileId, kind: "rename", path: after.path, previousPath: before.path, before, after }
    return { fileId: after.fileId, kind: "modify", path: after.path, before, after }
  }

  private async conflictCopyPath(path: string): Promise<string> {
    // Device IDs identify logical sync writers, not filesystem path segments.
    // Keep ordinary IDs readable; use a deterministic collision-resistant label
    // for user-entered IDs containing separators or long/unsafe characters.
    const deviceId = this.input.index.deviceId
    const label = /^[A-Za-z0-9_-]{1,48}$/u.test(deviceId)
      ? deviceId
      : `device-${(await sha256Hex(utf8ToBytes(deviceId))).slice(0, 16)}`
    const suffix = `.conflict-remote-${label}-${this.now()}`
    const slash = path.lastIndexOf("/")
    const directory = path.slice(0, slash + 1)
    const filename = path.slice(slash + 1)
    const dot = filename.lastIndexOf(".")
    let stem = dot > 0 ? filename.slice(0, dot) : filename
    let extension = dot > 0 ? filename.slice(dot) : ""
    const suffixBytes = utf8ToBytes(suffix).byteLength
    // A source filename may already consume 255 bytes. Keep the copy
    // within the portable per-segment bound without modifying the source.
    if (utf8ToBytes(extension).byteLength >= 255 - suffixBytes) {
      stem = filename
      extension = ""
    }
    const budget = 255 - suffixBytes - utf8ToBytes(extension).byteLength
    if (utf8ToBytes(stem).byteLength > budget) {
      // Two long names may differ only beyond the shortened prefix. Keep a
      // stable digest of the full source path to avoid aliasing their copies.
      const disambiguator = `-${(await sha256Hex(utf8ToBytes(path))).slice(0, 12)}`
      const prefixBudget = budget - utf8ToBytes(disambiguator).byteLength
      let trimmed = ""
      let size = 0
      for (const char of stem) {
        const bytes = utf8ToBytes(char).byteLength
        if (size + bytes > prefixBudget) break
        trimmed += char
        size += bytes
      }
      stem = `${trimmed}${disambiguator}`
    }
    return normalizeV4VaultPath(`${directory}${stem}${suffix}${extension}`)
  }

  private async newFileId(seed: string): Promise<string> {
    return (await sha256Hex(utf8ToBytes(`${seed}:${this.input.index.deviceId}:${this.now()}:${toBase64Url(randomBytes(8))}`))).slice(0, 32)
  }

  private replaceIndex(records: V4IndexFileRecord[], head: V4RemoteHead, commitSha: string): void {
    this.input.index.shards = {}
    for (const record of records) {
      const bucket = bucketForV4PathId(record.pathId)
      const shard = this.input.index.shards[bucket] ?? { bucket, hash: head.shardHashes[bucket] ?? "", records: {} }
      shard.records[record.pathId] = { ...record, dirty: false }
      const stat = this.input.activeDestinationOnly ? undefined : this.verifiedStat(record)
      if (stat && stat[0] !== record.mtime) (shard.localStats ??= {})[record.pathId] = stat
      this.input.index.shards[bucket] = shard
    }
    this.input.index.remoteCommitSha = commitSha
    this.input.index.epoch = head.epoch
    this.input.index.generation = head.generation
    this.input.index.shardHashes = { ...head.shardHashes }
    this.input.index.mode = head.mode
  }
}
