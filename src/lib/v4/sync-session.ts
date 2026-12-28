import { randomBytes, sha256Hex, toBase64Url, toHex, utf8ToBytes } from "../bytes"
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
import { isV4LocalIndexCacheComplete, V4_HELD_FILES_MAX_BYTES, type V4HeldFile, type V4IndexFileRecord, type V4LocalFileStat, type V4LocalIndex } from "./local-index"
import { matchV4LocalIdentities, type V4ReceivedFile } from "./local-identity"
import { assertV4LocalTargetPrecondition, createV4LocalIo, V4FileUnavailableError, V4LocalTargetChangedError, type V4LocalIo, type V4LocalTargetPrecondition, type V4SessionVault, type V4SessionVaultFile, type V4SkippedFile } from "./local-io"
import { applyV4LocalSteps, planV4LocalSteps, type V4LocalStep } from "./local-mutation-plan"
import { findV4NameClashes, settleV4FolderSpelling, type V4SettlingFile } from "./path-settlement"
import { assertV4ChangesReviewed, type V4ReviewedChanges } from "./sync-review"
import { trashV4LocalUserFile } from "./local-delete-policy"
import { bucketForV4PathId, normalizeV4VaultPath, v4PathKey, v4UnsyncableNameReason } from "./paths"
import { computeV4GitBlobSha1 } from "./git-blob-identity"
import { planV4Sync, type V4LogicalFile, type V4PlannedChange, type V4SyncOperation } from "./planner"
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
import { applyV4RecoveryLocalMutations, assertUniqueV4RecoveryStageOwners, V4RecoveryRequiredError, type V4RecoveryLocalApplyResult, type V4RecoveryStore } from "./recovery-store"
import type { V4RecoveryLocalMutation, V4RecoveryPayload, V4RecoverySnapshot } from "./recovery-types"
import type { V4DirectionalProgress, V4SyncProgressPatch } from "./progress"
import { deferV4Cancellation, throwIfV4Aborted } from "./cancellation"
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

export interface V4SyncSessionInput {
  /** The index may describe another copy of this vault, so only files that are found as described count as synced. */
  unverifiedBase?: boolean
  /** Changes that the user confirmed after a V4SyncReviewError. */
  approvedChanges?: V4ReviewedChanges
  /** Manual active-route recovery must hash physical bytes even when stat matches the restored baseline. */
  forceFullLocalHash?: boolean
  /** Files whose content did not match what their size and time promised. */
  recheckPaths?: ReadonlySet<string>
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
  askConflict?: (input: { path: string; localMtime: number; remoteMtime: number }) => Promise<V4ConflictResolution>
  includePath?: (path: string) => boolean
  onProgress?: (patch: V4SyncProgressPatch) => void
  onDecryptionMeasured?: (milliseconds: number) => void
  onEncryptionMeasured?: (milliseconds: number) => void
  onHashingMeasured?: (milliseconds: number) => void
  runState?: V4SyncRunState | undefined
  recoveryStore?: V4RecoveryStore | undefined
  recoveredLocalState?: V4RecoverySnapshot | undefined
  resourceLimits?: Partial<V4ResourceLimits>
  signal?: AbortSignal | undefined
}

export interface V4SyncRunState {
  runId?: string
  /** By the ID of the copied file. An older copy of the same file moves to a key with its hash. */
  conflictCopies: Map<string, { path: string; fileId: string; includeInSync: boolean; originalId: string }>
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
  /** Files that could not be synced. The others were. */
  skippedFiles: V4SkippedFile[]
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

/** A safety net: `settleNames` has already given such files other names. */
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

/** File IDs by path for a device without a base: those of the remote, moved along with local renames. */
function causalIdentities(records: V4IndexFileRecord[], changes: V4QueuedChange[]): Map<string, string> {
  const identities = new Map(records.map(record => [record.path, record.fileId]))
  const atOrBelow = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
  for (const change of changes) {
    if (change.type === "delete") {
      identities.delete(change.path)
      continue
    }
    if (change.type === "replace") {
      identities.delete(change.oldPath)
      identities.delete(change.path)
      continue
    }
    if (change.type === "rename") {
      const fileId = identities.get(change.oldPath)
      identities.delete(change.oldPath)
      identities.delete(change.path)
      if (fileId) identities.set(change.path, fileId)
      continue
    }
    if (change.type === "folderDelete") {
      for (const path of [...identities.keys()]) if (atOrBelow(path, change.path)) identities.delete(path)
      continue
    }
    if (change.type !== "folderRename") continue
    const moved: Array<[string, string]> = []
    for (const [path, fileId] of [...identities]) {
      if (!atOrBelow(path, change.oldPath)) continue
      identities.delete(path)
      moved.push([`${change.path}${path.slice(change.oldPath.length)}`, fileId])
    }
    for (const path of [...identities.keys()]) if (atOrBelow(path, change.path)) identities.delete(path)
    for (const [path, fileId] of moved) identities.set(path, fileId)
  }
  return identities
}


/** True when a change was reported under an older spelling of a known name. Then only the file list shows what is there. */
function namesOtherSpelling(changes: ReadonlyArray<{ type: string; path: string; oldPath?: string }>, records: readonly V4IndexFileRecord[]): boolean {
  const paths = new Set(records.map(record => record.path))
  const unknown = changes.filter(change => !paths.has(change.path)
    && !(change.oldPath !== undefined && paths.has(change.oldPath) && v4PathKey(change.oldPath) === v4PathKey(change.path)))
  if (unknown.length === 0) return false
  const keys = new Set(records.map(record => v4PathKey(record.path)))
  return unknown.some(change => keys.has(v4PathKey(change.path)))
}

export class V4SyncSession {
  private readonly codec: V4StorageCodec
  private readonly now: () => number
  private readonly localIo: V4LocalIo
  private readonly resources: V4ResourceController
  private readonly localReadCache: V4ByteCache
  /** By path; see `loadLocalStats`. */
  private readonly localStats = new Map<string, V4LocalFileStat>()
  private readonly skipped = new Map<string, V4SkippedFile>()
  /** Name keys where sync must not write, move or delete anything in this run. */
  private readonly blocked = new Set<string>()
  /** Files with a name that cannot be synced. */
  private unsyncable: Array<V4SessionVaultFile & { hash?: string }> = []
  /** File IDs of synced files that now have such a name, with that name. */
  private readonly unsyncableById = new Map<string, string>()
  /** Synced files whose current content is not known. */
  private readonly unreadIds = new Set<string>()
  /** Changed on both sides, while the copy of the remote version could not be written. The next sync decides again. */
  private readonly unresolvedIds = new Set<string>()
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
      throw new Error("Encrypted V4 requires a new empty repository or branch to avoid retaining plaintext history.")
    }
    if (!remote && options.operation !== "forcePush" && (ref !== null || options.operation !== "normal")) {
      throw new Error("Remote is not V4. Force Push is required before sync or Force Pull.")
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
    const identityBaseRecords = isLayoutMigration || !hasKnownBase ? [] : this.receivedRecords(includePath)
    const isNormal = options.operation === "normal"
    // Without a base, a deletion or rename here says nothing about files that this device never received.
    const changes: V4QueuedChange[] = isNormal && !hasKnownBase && !isLayoutMigration
      ? [{ type: "rescan", mtime: this.now() }]
      : options.changes ?? []
    const identities = isLayoutMigration || !hasKnownBase ? causalIdentities(remoteRecords, changes) : []
    const runCopyIdentityByPath = new Map([...this.input.runState?.conflictCopies.values() ?? []]
      .filter(copy => copy.includeInSync)
      .map(copy => [copy.path, copy.fileId] as const))
    const identitySeedByPath = new Map([...identities, ...runCopyIdentityByPath])
    // A resumed pull can have created a remote file before the old index was
    // replaced. Reuse its identity only from a completed WAL receipt for
    // this exact verified remote commit, with independently matching bytes.
    // Never coalesce unrelated same-name files or an explicit delete/rename.
    const recovery = this.input.recoveredLocalState
    const recoveredPulls = new Map<string, V4IndexFileRecord>()
    if (isNormal && remote && !isLayoutMigration && hasKnownBase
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
    let localFiles = (await this.scanLocalStable(identityBaseRecords, scanChanges, identitySeedByPath, runCopyIdentityByPath)).filter(file => includePath(file.path))
    if (hasKnownBase) await this.addFilesStillOnDisk(localFiles, identityBaseRecords)
    localFiles = this.withoutClashingNames(localFiles, identityBaseRecords, allRemoteRecords.filter(record => !includePath(record.path)))
    // Another device moved these files to a place that is not in scope here.
    const hiddenIds = new Set(allRemoteRecords.filter(record => !includePath(record.path)).map(record => record.fileId))
    if (!isNormal) for (const file of localFiles) if (hiddenIds.has(file.fileId)) file.fileId = await this.newFileId(file.path)
    const localIds = new Set(localFiles.map(file => file.fileId))
    for (const file of localFiles) {
      const record = recoveredPulls.get(file.path)
      if (!record || file.hash !== record.plaintextSha256 || file.size !== record.size
        || localIds.has(record.fileId)) continue
      localIds.delete(file.fileId)
      file.fileId = record.fileId
      localIds.add(file.fileId)
    }
    const absent = this.unreadFiles(identityBaseRecords, localFiles)
    localFiles.push(...absent)
    // What is on disk, with the last known content for files that could not be read.
    let onDisk = localFiles.filter(file => !this.unsyncableById.has(file.fileId))
    let baseFiles = logical(identityBaseRecords)
    if (this.input.unverifiedBase) {
      const found = new Map(localFiles.map(file => [file.fileId, file.hash]))
      baseFiles = baseFiles.filter(file => found.get(file.fileId) === file.hash)
    }
    let leftovers: V4LogicalFile[] = []
    let displaced: V4LogicalFile[] = []
    if (isNormal && remote && !isLayoutMigration) {
      const diskPaths = new Set(onDisk.map(file => file.path))
      const matched = await matchV4LocalIdentities({
        local: localFiles, base: baseFiles, remote: logical(remoteRecords), received: this.receivedFiles(), hiddenIds,
        reservedIds: new Set(runCopyIdentityByPath.values()), newFileId: path => this.newFileId(path),
      })
      localFiles = matched.local
      baseFiles = matched.base
      displaced = matched.displaced
      leftovers = matched.leftovers.filter(file => diskPaths.has(file.path))
      const notOnDisk = new Set(displaced)
      onDisk = [...localFiles.filter(file => diskPaths.has(file.path) && !notOnDisk.has(file)), ...leftovers]
    }
    const syntheticConflictCopyIds = new Set<string>()
    for (const copy of this.input.runState?.conflictCopyStages?.values() ?? []) {
      if (!copy.includeInSync || localFiles.some(file => file.fileId === copy.fileId || file.path === copy.path)) continue
      localFiles.push({ path: copy.path, fileId: copy.fileId, hash: copy.stage.hash, size: copy.stage.size, mtime: copy.stage.mtime })
      syntheticConflictCopyIds.add(copy.fileId)
    }
    const localById = new Map(localFiles.map(file => [file.fileId, file]))
    const onDiskById = new Map(onDisk.filter(file => !leftovers.includes(file)).map(file => [file.fileId, file]))
    this.report({ phase: "planning", currentPath: undefined, currentDirection: undefined })
    const plan = planV4Sync({
      operation: options.operation,
      base: baseFiles,
      local: localFiles,
      remote: isLayoutMigration ? [] : logical(remoteRecords),
    })
    const remoteFilesById = new Map((isLayoutMigration ? [] : logical(remoteRecords)).map(file => [file.fileId, file]))
    const plannedIds = new Set([...plan.pulls, ...plan.conflicts].map(change => change.fileId))
    for (const before of displaced) {
      const after = remoteFilesById.get(before.fileId)
      if (!after || plannedIds.has(before.fileId)) continue
      plan.pulls.push({ fileId: before.fileId, kind: "modify", path: after.path, before, after })
      plan.changedFiles++
    }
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
      : plan.changedFiles + leftovers.length
    const guard = evaluateV4ChangeGuard({
      thresholdPercent: this.input.abortChangePercent,
      changedFiles,
      baseFiles: baseFiles.length,
      localFiles: localFiles.length,
      remoteFiles: remoteRecords.length,
    })
    if (guard.blocked && !options.allowThresholdOverride && !isNormal) {
      this.report({ phase: "blocked", currentPath: undefined, currentDirection: undefined, ...counters(conflictsResolved) })
      throw new V4ChangeGuardError(guard.changePercent, guard.thresholdPercent)
    }
    const finish = (records: V4IndexFileRecord[], head: V4RemoteHead, commitSha: string, files: V4LogicalFile[], kept: V4LogicalFile[]): void =>
      this.replaceIndex(records, head, commitSha, includePath, files, kept)
    const noChanges = (): V4SessionSyncResult => {
      finish(allRemoteRecords, remote!.head, remote!.commitSha, onDisk, keptFiles)
      this.localReadCache.clear()
      return { mode: "noop", operation: options.operation, changedFiles: 0, pushedFiles: 0, pulledFiles: 0, skippedFiles: this.skippedFiles }
    }
    /** Files that should have been removed or moved but were in use. */
    let keptFiles: V4LogicalFile[] = []
    // A genuinely absent branch still needs its first authenticated V4 config/HEAD,
    // even when the local vault has no notes. Existing V4 no-ops must stay read-only.
    if (changedFiles === 0 && remote && options.operation !== "forcePush" && !externalMetadataNeedsRepair) {
      return noChanges()
    }

    const recordsById = new Map((isLayoutMigration ? [] : allRemoteRecords).map(record => [record.fileId, record]))
    // Only while the record still describes the base can its stored content be used for a merge.
    const baseHashes = new Map(baseFiles.map(file => [file.fileId, file.hash]))
    const baseRecordsById = new Map(recordsFromIndex(this.input.index)
      .filter(record => baseHashes.get(record.fileId) === record.plaintextSha256)
      .map(record => [record.fileId, record]))
    // The setting to keep only the newer file is meant for edits that are known to be edits.
    const conflictPolicy = isNormal && !hasKnownBase && this.input.conflictPolicy === "newer" ? "copy" : this.input.conflictPolicy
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
      const canMergeFromMetadata = conflictPolicy === "merge"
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
          policy: conflictPolicy,
          path: conflict.path,
          localMtime: conflict.local?.mtime ?? 0,
          remoteMtime: conflict.remote?.mtime ?? 0,
          ...(baseBytes === undefined ? {} : { baseBytes }),
          localBytes,
          remoteBytes,
        })
      } else {
        resolution = resolveV4Conflict({
          policy: conflictPolicy,
          path: conflict.path,
          localMtime: conflict.local?.mtime ?? 0,
          remoteMtime: conflict.remote?.mtime ?? 0,
        })
      }
      if (resolution.action === "ask") {
        if (!this.input.askConflict) throw new Error(`Conflict requires user decision: ${conflict.path}`)
        resolution = await this.input.askConflict({ path: conflict.path, localMtime: conflict.local?.mtime ?? 0, remoteMtime: conflict.remote?.mtime ?? 0 })
        if (resolution.action === "ask") throw new Error(`Conflict cancelled: ${conflict.path}`)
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
        // Two names for the same content need no copy.
        const differs = conflict.remote?.hash !== conflict.local?.hash
        if (resolution.action === "keep-local-copy-remote" && conflict.remote && remoteRecord && differs) {
          let reservedCopy = this.input.runState?.conflictCopies.get(conflict.fileId)
          const written = reservedCopy && (localById.get(reservedCopy.fileId) ?? remoteFilesById.get(reservedCopy.fileId))
          if (reservedCopy && written && written.hash !== conflict.remote.hash) {
            // An earlier attempt of this run already made a copy of another version. That one stays.
            this.input.runState?.conflictCopies.set(`${conflict.fileId}:${written.hash}`, reservedCopy)
            reservedCopy = undefined
          }
          if (!reservedCopy) {
            const path = await this.conflictCopyPath(conflict.remote.path, "remote")
            reservedCopy = { path, fileId: await this.newFileId(path), includeInSync: includePath(path), originalId: conflict.fileId }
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

    const pushesNow = options.operation !== "forcePull"
    const renames = this.input.recoveryStore && this.localIo.rename
      ? await this.settleNames({ batch, localFiles, onDiskById, baseFiles, remoteFilesById, recordsById, pushesNow })
      : []
    assertProjectedV4PathTopology(localFiles, [
      ...batch.pulls.map(binding => binding.change),
      ...batch.stagedWrites.map(binding => binding.change),
      ...renames,
    ])
    assertProjectedV4PathTopology([...remoteFilesById.values()], batch.pushes.map(binding => binding.change))

    keptFiles = await this.leaveOutBlockedFiles(batch, onDiskById)
    const keptLeftovers = new Set(leftovers.filter(file => this.isBlocked(file.path)))
    keptFiles.push(...keptLeftovers)
    const steps = planV4LocalSteps({
      onDisk: onDisk.filter(file => !keptLeftovers.has(file)),
      targets: [
        ...renames.map(change => ({ file: change.after!, origin: "local" as const, rename: true })),
        ...batch.pulls.flatMap(({ change }) => change.after ? [{ file: change.after, origin: "pull" as const }] : []),
        ...batch.stagedWrites.map(({ change }) => ({ file: change.after!, origin: "local" as const })),
      ],
      deleted: batch.pulls.flatMap(({ change }) => change.kind === "delete" ? onDiskById.get(change.fileId) ?? [] : []),
      leftovers: leftovers.filter(file => !keptLeftovers.has(file)),
    })
    pullTotal = batch.pulls.length
    pushTotal = batch.pushes.length + migrationDeletionPushItems.length
    if (isNormal) {
      const removedIds = new Set(batch.pulls.flatMap(({ change }) => change.kind === "delete" ? [change.fileId] : []))
      // Content that stays under another name was moved, not deleted.
      const finalHashes = new Set(localFiles.filter(file => !removedIds.has(file.fileId)).map(file => file.hash))
      for (const { change } of [...batch.pulls, ...batch.stagedWrites]) if (change.after) finalHashes.add(change.after.hash)
      assertV4ChangesReviewed({
        tooManyChanges: guard.blocked && !options.allowThresholdOverride,
        changes: [...batch.pulls, ...batch.pushes].map(({ change }) => change),
        approved: this.input.approvedChanges,
        localDeletions: steps.flatMap(step => step.kind === "trash" && removedIds.has(step.file.fileId) && !finalHashes.has(step.file.hash) ? [step.file.path] : []),
        remoteDeletions: batch.pushes.flatMap(({ change }) => change.kind === "delete" && !finalHashes.has(change.before!.hash) ? [change.path] : []),
        localFiles: onDisk.length,
        remoteFiles: remoteFilesById.size,
      })
    }
    if (steps.length === 0 && batch.pulls.length === 0 && batch.pushes.length === 0 && batch.stagedWrites.length === 0
      && migrationDeletionPushItems.length === 0 && remote && options.operation !== "forcePush" && !externalMetadataNeedsRepair) return noChanges()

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
    let recoveryPlan: { payload: V4RecoveryPayload; pullCompletionIds: Set<string>; copies: V4LogicalFile[] } | undefined
    if (this.input.recoveryStore) {
      recoveryPlan = await this.prepareRecoveryLocalPayload(options.operation, batch, steps, onDisk, ownedStages)
      pulledFiles = batch.pulls.length
      pullCompleted = pulledFiles - recoveryPlan.pullCompletionIds.size
    } else {
      for (const binding of batch.pulls) {
        await this.applyPullBinding(binding, ownedStages, localById, () => {
          pullCompleted++
          this.report({ currentPath: binding.change.path, currentDirection: "pull", pull: directional(pullCompleted, pullTotal) })
        })
        pulledFiles++
      }
    }

    /** What is on disk after the changes that could be made. */
    let filesNow = applyV4LocalSteps(onDisk, steps)
    const applyLocally = async (snapshot: V4RecoverySnapshot): Promise<V4RecoveryLocalApplyResult> => {
      const applied = await applyV4RecoveryLocalMutations({
        store: this.input.recoveryStore!,
        snapshot,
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
      const skippedIds = new Set(applied.skipped.map(({ mutation }) => mutation.id))
      for (const { mutation, error } of applied.skipped) if (error) this.leaveOut(mutation.path, error.reason, error)
      filesNow = applyV4LocalSteps([...onDisk, ...recoveryPlan!.copies], steps.filter(step => !skippedIds.has(step.id)))
      keptFiles.push(...steps.filter(step => step.kind === "trash" && skippedIds.has(step.id)).map(step => step.file))
      pulledFiles -= steps.filter(step => skippedIds.has(step.id) && recoveryPlan!.pullCompletionIds.has(step.id)).length
      return applied
    }

    // No-push short-circuit requires a real remote V4 HEAD. Missing branches must
    // flow through the ordinary safe first-publication path (including recovery).
    if (batch.pushes.length === 0 && remote && options.operation !== "forcePush" && !externalReconciled) {
      if (this.input.recoveryStore && recoveryPlan) {
        preserveStagesForRecovery = recoveryPlan.payload.mutations.length > 0
        const recovery = await this.input.recoveryStore.save({
          runId: batch.runId,
          phase: "remote-verified",
          expectedRemoteHead: baseCommitSha ?? null,
          verifiedRemoteHead: remote!.commitSha,
          payload: recoveryPlan.payload,
        })
        const applied = await applyLocally(recovery)
        if (applied.replanRequired) {
          preserveStagesForRecovery = false
          throw new V4RecoveryReplanRequiredError(remote!.commitSha)
        }
        preserveStagesForRecovery = false
      }
      finish(allRemoteRecords, remote!.head, remote!.commitSha, filesNow, keptFiles)
      this.localReadCache.clear()
      return {
        mode: options.operation === "forcePull" ? "force-pull" : "pull",
        operation: options.operation,
        changedFiles,
        pushedFiles: 0,
        pulledFiles,
        skippedFiles: this.skippedFiles,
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
        const applied = await applyLocally(recoverySnapshot)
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
    finish(finalRecords, head, published.commitSha, filesNow, keptFiles)
    const mode = options.operation === "forcePush" ? "force-push" : pulledFiles > 0 ? "pull-push" : "push"
    this.localReadCache.clear()
    return {
      mode,
      operation: options.operation,
      changedFiles,
      pushedFiles: batch.pushes.length,
      pulledFiles,
      commitSha: published.commitSha,
      skippedFiles: this.skippedFiles,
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
      throw new Error("External GitHub changes touched an encrypted V4 branch without updating its journal. Use Force Push or Force Pull after reviewing the commit.")
    }
    if (!this.input.github.getTreeAt) throw new Error("External GitHub changes require recursive tree support.")
    if (remote.records.some(record => record.storage !== "single")) {
      throw new Error("External GitHub changes cannot be safely reconciled while large or packed V4 objects exist.")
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
    this.skipped.clear()
    this.blocked.clear()
    this.unsyncable = []
    const pathChanges = changes.filter((change): change is Exclude<V4QueuedChange, { type: "rescan" }> => change.type !== "rescan")
    const hasFolderChange = pathChanges.some(change => change.type === "folderRename" || change.type === "folderDelete")
    if (!this.input.forceFullLocalHash && changes.length > 0 && pathChanges.length === changes.length && !hasFolderChange && baseRecords.length > 0
      && Object.keys(this.input.index.held ?? {}).length === 0 && this.localIo.stat && !namesOtherSpelling(pathChanges, baseRecords)) {
      // A received file has another time here than in the record, and applying changes compares it with the disk.
      const byPath = new Map(baseRecords.map(record => [record.path, {
        ...logical([record])[0]!, mtime: this.verifiedStat(record)?.[0] ?? record.mtime,
      }]))
      for (const change of pathChanges) {
        if (change.type === "delete") { byPath.delete(change.path); continue }
        // For a new spelling that this plugin has already recorded, the old path is unknown.
        const previous = change.type === "replace" ? undefined
          : change.type === "rename" && (byPath.has(change.oldPath) || v4PathKey(change.oldPath) !== v4PathKey(change.path)) ? byPath.get(change.oldPath)
          : byPath.get(change.path)
        if (change.type === "replace") { byPath.delete(change.oldPath); byPath.delete(change.path) }
        if (change.type === "rename") byPath.delete(change.oldPath)
        this.report({ phase: "scanning-local", currentPath: change.path, currentDirection: undefined })
        const stat = await this.localIo.stat(change.path)
        if (!stat) { byPath.delete(change.path); continue }
        this.report({ phase: "hashing", currentPath: change.path, currentDirection: undefined })
        const hash = await this.hashUnlessUnavailable(change.path, stat.size, stat.mtime)
        if (hash === undefined) { byPath.delete(change.path); continue }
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
        const hash = await this.hashUnlessUnavailable(path, stat.size, stat.mtime)
        if (hash === undefined) continue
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
        // Obsidian reports a new spelling that this plugin has already recorded.
        if (!identityByPath.has(change.oldPath) && v4PathKey(change.oldPath) === v4PathKey(change.path)) continue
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
    const files = (await this.localIo.listFiles()).filter(file => {
      if (file.skipped) this.leaveOut(file.skipped.path, file.skipped.reason)
      const reason = file.skipped ? undefined : v4UnsyncableNameReason(file.path)
      if (reason) {
        this.leaveOut(file.path, reason)
        this.unsyncable.push(file)
      }
      return !file.skipped && !reason
    })
    const scanned = await boundedMap(files, this.resources.limits.maxVaultReads, async file => {
      this.report({ phase: "scanning-local", currentPath: file.path, currentDirection: undefined })
      const identity = identityByPath.get(file.path)
      const existing = identity ?? undefined
      const verified = existing && this.verifiedStat(existing)
      const unchangedStat = !this.input.forceFullLocalHash && !this.input.recheckPaths?.has(file.path) && existing && existing.size === file.size
        // The time in a received record is that of another device. It says nothing here once the own time is known.
        && (verified?.[0] ?? existing.mtime) === file.mtime
      // A renamed file keeps what is known about its content.
      if (unchangedStat && verified) this.localStats.set(file.path, verified)
      if (!unchangedStat) this.report({ phase: "hashing", currentPath: file.path, currentDirection: undefined })
      const fileId = identity === null
        ? await this.newFileId(file.path)
        : identitySeedByPath?.get(file.path) ?? existing?.fileId ?? await this.newFileId(file.path)
      const hash = unchangedStat ? existing.plaintextSha256 : await this.hashUnlessUnavailable(file.path, file.size, file.mtime)
      return hash === undefined ? undefined : { path: file.path, fileId, hash, size: file.size, mtime: file.mtime }
    })
    return scanned.filter(file => file !== undefined)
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

  /** A received rename needs no download, because its content is still here under the old name. */
  private async stageOwnContent(file: V4LogicalFile, binding: V4PullBinding, ownedStages: V4StageRef[]): Promise<V4StageRef | undefined> {
    const record = binding.remoteRecord!
    this.assertSyncFileSize("download", binding.change.path, record.size)
    if (!this.localIo.staging || !this.localIo.openContentSource) return undefined
    // Only a file that cannot be read is worth a download. A full disk or a cancelled sync ends the attempt.
    let readError: unknown
    const reading = async <T>(read: Promise<T>): Promise<T> => {
      try { return await read } catch (error) {
        throwIfV4Aborted(this.input.signal)
        readError = error
        throw error
      }
    }
    let stage: V4StageRef
    try {
      const source = await reading(this.localIo.openContentSource({
        kind: "vault", path: file.path, expectedHash: file.hash, expectedSize: file.size, expectedMtime: file.mtime,
      }, this.input.signal))
      stage = await this.localIo.staging.stageSource({
        size: source.size,
        async *chunks(chunkBytes, signal) {
          const chunks = source.chunks(chunkBytes, signal)[Symbol.asyncIterator]()
          try {
            for (let next = await reading(chunks.next()); !next.done; next = await reading(chunks.next())) yield next.value
          } finally { await chunks.return?.() }
        },
      }, {
        mtime: record.mtime,
        existingTargetBytes: 0,
        atomicReplace: false,
        ...(this.input.signal === undefined ? {} : { signal: this.input.signal }),
      })
    } catch (error) {
      if (readError === undefined || error !== readError) throw error
      return undefined
    }
    // The hash was taken while copying, so a file that changed since the scan is not used.
    if (stage.hash !== record.plaintextSha256 || stage.size !== record.size) {
      await this.cleanupStages([stage])
      return undefined
    }
    ownedStages.push(stage)
    return stage
  }

  private async prepareRecoveryLocalPayload(
    operation: V4RecoveryPayload["operation"],
    batch: V4ResolvedBatch,
    steps: readonly V4LocalStep[],
    onDisk: readonly V4LogicalFile[],
    ownedStages: V4StageRef[],
  ): Promise<{ payload: V4RecoveryPayload; pullCompletionIds: Set<string>; copies: V4LogicalFile[] }> {
    const writeSteps = new Set(steps.filter(step => step.kind === "stage-write").map(step => step.id))
    const incoming = batch.pulls.filter(binding => writeSteps.has(`pull:${binding.change.fileId}:write`))
    const ownByHash = new Map(onDisk.map(file => [file.hash, file]))
    await boundedMap(incoming, CONTENT_DOWNLOADS, async binding => {
      const own = binding.stage ? undefined : ownByHash.get(binding.remoteRecord?.plaintextSha256 ?? "")
      if (own) binding.stage = await this.stageOwnContent(own, binding, ownedStages)
    })
    for (let index = 0; index < incoming.length; index += PREFETCH_PULLS) {
      const next = incoming.slice(index, index + PREFETCH_PULLS).filter(binding => !binding.stage)
      await this.prefetchPulls(next)
      await boundedMap(next, this.input.github.readContent ? CONTENT_DOWNLOADS : 1, async binding => {
        this.report({ phase: "downloading", currentPath: binding.change.path, currentDirection: "pull" })
        binding.stage = await this.stageRemotePull(binding, ownedStages)
      })
    }
    const stages = new Map<string, V4StageRef | undefined>([
      ...incoming.map(binding => [`pull:${binding.change.fileId}:write`, binding.stage] as const),
      ...batch.stagedWrites.map(binding => [`local:${binding.change.fileId}:write`, binding.stage] as const),
    ])
    // A plaintext remote needs the content again when a received file gets another name.
    for (const push of batch.pushes) {
      if (push.source || push.reuseRecord || !push.change.after) continue
      const pull = batch.pulls.find(binding => binding.change.fileId === push.change.fileId)
      if (pull?.stage) push.source = this.stageHandle(pull.stage)
    }

    const pullCompletionIds = new Set(new Map(steps.filter(step => step.id.startsWith("pull:"))
      .map(step => [step.file.fileId, step.id])).values())
    const renamedFrom = new Map<string, string>()
    const mutations = steps.map((step): V4RecoveryLocalMutation => {
      const { id, path, precondition } = step
      if (step.kind === "trash") return { id, kind: "trash", path, precondition, ...(step.after ? { after: step.after } : {}) }
      if (step.kind === "rename") {
        renamedFrom.set(path, step.from!)
        return { id, kind: "rename", from: step.from!, path, precondition }
      }
      const stage = stages.get(id)
      if (!stage) throw new Error(`Missing V4 staged content for ${path}`)
      if (this.ephemeralStages.has(stage.stageId)) throw new V4BoundedIoUnavailableError("bounded-append", path)
      return { id, kind: "stage-write", path, stage, precondition }
    })
    const copies: V4LogicalFile[] = []
    const stageOwners = new Map<string, { path: string; stage: V4StageRef }>()
    for (const mutation of mutations) {
      if (mutation.kind === "stage-write") stageOwners.set(mutation.stage.stageId, mutation)
    }
    for (const copy of this.input.runState?.conflictCopyStages?.values() ?? []) {
      if (this.isBlocked(copy.path)) continue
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
      // An earlier attempt of this run already wrote it, and the user can have edited it since.
      if (await this.localIo.stat?.(copy.path)) continue
      copies.push({ path: copy.path, fileId: copy.fileId, hash: copy.stage.hash, size: copy.stage.size, mtime: copy.stage.mtime })
      mutations.push({
        id: `conflict-copy:${copy.fileId}:write`,
        kind: "stage-write",
        path: copy.path,
        stage: copy.stage,
        precondition: { path: copy.path, exists: false },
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
      const path = renamedFrom.get(expected.path) ?? expected.path
      if (!this.localIo.stat || !Number.isSafeInteger(expected.size) || expected.size! < 0) {
        throw new V4LocalTargetChangedError(expected.path)
      }
      const checkStable = async () => {
        const current = await this.localIo.stat!(path)
        if (!current || current.size !== expected.size || current.mtime !== expected.mtime) {
          throw new V4LocalTargetChangedError(expected.path)
        }
      }
      let observedHash: string
      try {
        await checkStable()
        if (expected.size! <= DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
          observedHash = await this.resources.withResidentBytes(expected.size!, async () => {
            const bytes = await this.resources.withVaultRead(() => this.localIo.read(path), this.input.signal)
            if (bytes.byteLength !== expected.size) throw new V4LocalTargetChangedError(expected.path)
            return this.resources.withCrypto(() => this.observeHash(() => sha256Hex(bytes)), this.input.signal)
          }, this.input.signal)
        } else {
          if (!this.localIo.openContentSource) throw new V4LocalTargetChangedError(expected.path)
          const source = await this.localIo.openContentSource({
            kind: "vault", path, expectedHash: "", expectedSize: expected.size!, expectedMtime: expected.mtime!,
          }, this.input.signal)
          observedHash = await hashV4StableContentSource(source, { chunkBytes: 4 * 1024 * 1024, checkStable, signal: this.input.signal, onHashingMeasured: this.input.onHashingMeasured })
        }
      } catch (error) {
        // Applying checks the scanned hash again and leaves the file out while it stays in use.
        if (error instanceof V4FileUnavailableError && expected.hash) continue
        throw error
      }
      if (expected.hash && expected.hash !== observedHash) throw new V4LocalTargetChangedError(expected.path)
      expected.hash = observedHash
      await checkStable()
    }
    return { payload: { operation, mutations, completedMutationIds: [] }, pullCompletionIds, copies }
  }

  private get skippedFiles(): V4SkippedFile[] {
    return [...this.skipped.values()]
  }

  /** Leaves one file, or everything in one folder, as it is on both sides and tells the user. */
  private leaveOut(path: string, reason: string, cause?: unknown): void {
    // The index of a migrated destination has a fixed form that cannot remember such files.
    if (this.input.activeDestinationOnly) throw cause ?? new V4FileUnavailableError(path, reason)
    this.skipped.set(path, { path, reason })
    this.blocked.add(v4PathKey(path))
  }

  private isBlocked(path: string): boolean {
    if (this.blocked.size === 0) return false
    const key = v4PathKey(path)
    return [...this.blocked].some(other => key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`))
  }

  private tooLargeReason(): string {
    return `it is larger than ${Math.floor(this.localIo.maxSyncFileBytes! / 1024 / 1024)} MB, the limit on this device`
  }

  /** Records of files that this device really had after the last sync, as it had them. */
  private receivedRecords(includePath: (path: string) => boolean): V4IndexFileRecord[] {
    const held = this.input.index.held ?? {}
    const records = Object.values(this.input.index.shards).flatMap(shard => {
      const notReceived = new Set(shard.notReceived)
      return Object.values(shard.records).filter(record =>
        !record.deleted && !notReceived.has(record.pathId) && !held[record.fileId] && includePath(record.path))
    })
    for (const [fileId, file] of Object.entries(held)) {
      if (!includePath(file.path)) continue
      records.push({
        path: file.path, pathId: "", fileId, plaintextSha256: file.hash, size: file.size, mtime: file.mtime,
        remoteVersion: "", remotePath: "", storage: "single",
      })
    }
    return records
  }

  /** What the interrupted sync before this one wrote. Such content is not an edit of the user. */
  private receivedFiles(): Map<string, V4ReceivedFile> {
    const received = new Map<string, V4ReceivedFile>()
    const recovery = this.input.recoveredLocalState
    if (recovery?.header.phase !== "replan-required") return received
    for (const mutation of recovery.payload?.mutations ?? []) {
      const fileId = /^(?:pull|local):([^:]+):write$/u.exec(mutation.id)?.[1]
      if (fileId && mutation.kind === "stage-write") received.set(mutation.path, { fileId, hash: mutation.stage.hash })
    }
    return received
  }

  /** Obsidian's file list can be incomplete, for example right after it starts. Only the disk proves a deletion. */
  private async addFilesStillOnDisk(files: V4LogicalFile[], baseRecords: readonly V4IndexFileRecord[]): Promise<void> {
    if (!this.localIo.preferStagedCommit || !this.localIo.stat) return
    const ids = new Set(files.map(file => file.fileId))
    const names = new Set(files.map(file => v4PathKey(file.path)))
    const missing = baseRecords.filter(record =>
      !ids.has(record.fileId) && !names.has(v4PathKey(record.path)) && !this.isBlocked(record.path))
    await boundedMap(missing, this.resources.limits.maxVaultReads, async record => {
      try {
        const stat = await this.localIo.stat!(record.path)
        const hash = stat && await this.hashUnlessUnavailable(record.path, stat.size, stat.mtime)
        if (hash) files.push({ path: record.path, fileId: record.fileId, hash, size: stat.size, mtime: stat.mtime })
      } catch (error) {
        if (!(error instanceof V4FileUnavailableError)) throw error
        this.leaveOut(error.path, error.reason, error)
      }
    })
  }

  /** Leaves out files that cannot have their name on every device next to another file. */
  private withoutClashingNames(
    files: readonly V4LogicalFile[],
    baseRecords: readonly V4IndexFileRecord[],
    ignoredRecords: readonly V4IndexFileRecord[],
  ): V4LogicalFile[] {
    const basePathById = new Map(baseRecords.map(record => [record.fileId, record.path]))
    const known = new Set(basePathById.values())
    const kept = new Map<string, V4LogicalFile>()
    const setAside = (file: V4LogicalFile): void => {
      this.unsyncable.push({
        path: file.path, size: file.size, mtime: file.mtime, hash: file.hash, renamedFrom: basePathById.get(file.fileId) ?? "",
      })
    }
    for (const file of [...files].sort((left, right) => Number(known.has(right.path)) - Number(known.has(left.path)))) {
      const key = v4PathKey(file.path)
      const other = kept.get(key)
      if (!other) {
        kept.set(key, file)
        continue
      }
      this.skipped.set(file.path, { path: file.path, reason: `${other.path} has the same name except for upper and lower case` })
      setAside(file)
    }
    if (ignoredRecords.length > 0) {
      const ignored = new Set<string>()
      const folders = new Set<string>()
      const ancestors = (key: string): string[] => key.split("/").slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join("/"))
      for (const record of ignoredRecords) {
        const key = v4PathKey(record.path)
        ignored.add(key)
        for (const folder of ancestors(key)) folders.add(folder)
      }
      for (const [key, file] of kept) {
        if (!ignored.has(key) && !folders.has(key) && !ancestors(key).some(folder => ignored.has(folder))) continue
        kept.delete(key)
        this.leaveOut(file.path, "your other devices have a file or folder with this name that is ignored on this device")
        setAside(file)
      }
    }
    const order = new Set(kept.values())
    return files.filter(file => order.has(file))
  }

  /** Files that are here but could not be read or cannot be synced. They count as unchanged, not as deleted. */
  private unreadFiles(baseRecords: readonly V4IndexFileRecord[], files: readonly V4LogicalFile[]): V4LogicalFile[] {
    this.unsyncableById.clear()
    this.unreadIds.clear()
    this.unresolvedIds.clear()
    const ids = new Set(files.map(file => file.fileId))
    const unmatched = new Set(this.unsyncable)
    const missing = baseRecords.filter(record => !ids.has(record.fileId))
    const found = missing.filter(record => {
      if (this.isBlocked(record.path)) return true
      const heldAt = this.input.index.held?.[record.fileId]?.unsyncablePath
      const mtime = this.verifiedStat(record)?.[0] ?? record.mtime
      const file = [...unmatched].find(candidate => candidate.path === heldAt || candidate.renamedFrom === record.path
        || (candidate.size === record.size && (candidate.mtime === mtime || candidate.hash === record.plaintextSha256)))
      if (!file) return false
      unmatched.delete(file)
      this.unsyncableById.set(record.fileId, file.path)
      return true
    })
    for (const record of found) this.unreadIds.add(record.fileId)
    return logical(found)
  }

  /**
   * Gives files other names where the merged state could not exist on every device: two files with one name,
   * a file with the name of a folder, or one folder in two spellings. Returns the files to rename here.
   */
  private async settleNames(input: {
    batch: V4ResolvedBatch
    localFiles: readonly V4LogicalFile[]
    onDiskById: ReadonlyMap<string, V4LogicalFile>
    baseFiles: readonly V4LogicalFile[]
    remoteFilesById: ReadonlyMap<string, V4LogicalFile>
    recordsById: ReadonlyMap<string, V4IndexFileRecord>
    pushesNow: boolean
  }): Promise<V4PlannedChange[]> {
    const { batch, remoteFilesById } = input
    const localById = new Map(input.localFiles.map(file => [file.fileId, file]))
    const baseById = new Map(input.baseFiles.map(file => [file.fileId, file]))
    const finals = new Map(localById)
    for (const { change } of [...batch.pulls, ...batch.stagedWrites]) {
      if (change.after) finals.set(change.fileId, change.after)
      else finals.delete(change.fileId)
    }
    const settling = (): V4SettlingFile[] => [...finals.values()].map(file => {
      const local = localById.get(file.fileId)
      const base = baseById.get(file.fileId)
      return {
        fileId: file.fileId, path: file.path, basePath: base?.path, remotePath: remoteFilesById.get(file.fileId)?.path,
        localChange: !!local && (local.path !== base?.path || local.hash !== base.hash),
      }
    })
    const moves = settleV4FolderSpelling(settling())
    for (const [fileId, path] of moves) finals.set(fileId, { ...finals.get(fileId)!, path })
    const files = settling()
    const localChanges = new Set(files.filter(file => file.localChange).map(file => file.fileId))
    for (const fileId of findV4NameClashes(files)) {
      const file = finals.get(fileId)!
      const path = await this.conflictCopyPath(file.path, localChanges.has(fileId) ? "local" : "remote")
      finals.set(fileId, { ...file, path })
      moves.set(fileId, path)
    }

    const renames: V4PlannedChange[] = []
    for (const [fileId, path] of moves) {
      const after = finals.get(fileId)!
      const own = input.onDiskById.get(fileId)
      const pull = batch.pulls.find(binding => binding.change.fileId === fileId)
      const staged = batch.stagedWrites.find(binding => binding.change.fileId === fileId)
      if (pull) pull.change = this.changeBetween(localById.get(fileId), after)!
      else if (staged) staged.change = { ...staged.change, path, after }
      else if (own && own.path !== path) renames.push(this.changeBetween(own, after)!)
      for (const copies of [this.input.runState?.conflictCopies, this.input.runState?.conflictCopyStages]) {
        for (const copy of copies?.values() ?? []) if (copy.fileId === fileId) copy.path = path
      }
      if (!input.pushesNow) continue

      const remote = remoteFilesById.get(fileId)
      const push = batch.pushes.find(binding => binding.change.fileId === fileId)
      const change = remote?.path === path && remote.hash === after.hash ? undefined : this.changeBetween(remote, after)!
      if (!change) batch.pushes = batch.pushes.filter(binding => binding !== push)
      else if (push) push.change = change
      else {
        const binding = this.bindPush(change, input.recordsById)
        // The content is still at the old path when it is uploaded, or arrives with the pull.
        if (binding.source?.kind === "vault") {
          if (own?.hash === after.hash) binding.source = { ...binding.source, path: own.path, expectedMtime: own.mtime }
          else delete binding.source
        }
        batch.pushes.push(binding)
      }
    }
    return renames
  }

  /** Takes changes out of the batch that would touch files sync must leave alone. Returns files that stay for now. */
  private async leaveOutBlockedFiles(batch: V4ResolvedBatch, onDiskById: ReadonlyMap<string, V4LogicalFile>): Promise<V4LogicalFile[]> {
    const ceiling = this.localIo.maxSyncFileBytes
    const checked = new Set<string>()
    for (const { change, remoteRecord } of batch.pulls) {
      if (!change.after) continue
      if (ceiling !== undefined && remoteRecord && remoteRecord.size > ceiling) this.leaveOut(change.path, this.tooLargeReason())
      if (!this.localIo.assertUsable || onDiskById.get(change.fileId)?.path === change.path) continue
      // Only Windows short names, such as NOTES~1.MD, make the file name itself worth checking.
      const probe = change.path.includes("~") ? change.path : change.path.slice(0, Math.max(0, change.path.lastIndexOf("/")))
      if (!probe || checked.has(probe)) continue
      checked.add(probe)
      try { await this.localIo.assertUsable(probe) } catch (error) {
        if (!(error instanceof V4FileUnavailableError)) throw error
        this.leaveOut(error.path, error.reason, error)
      }
    }
    if (this.blocked.size === 0 && this.unreadIds.size === 0) return []

    const kept: V4LogicalFile[] = []
    const left = new Set<string>()
    for (let previous = -1; previous !== left.size;) {
      previous = left.size
      batch.pulls = batch.pulls.filter(({ change }) => {
        const own = onDiskById.get(change.fileId)
        if (!this.isBlocked(change.path) && !(own && this.isBlocked(own.path))) return true
        left.add(change.fileId)
        // It keeps its place, so nothing else can move there.
        if (own) this.blocked.add(v4PathKey(own.path))
        if (own && change.kind === "delete") kept.push(own)
        return false
      })
    }
    for (const copy of this.input.runState?.conflictCopies.values() ?? []) {
      if (left.has(copy.fileId)) this.unresolvedIds.add(copy.originalId)
    }
    batch.pushes = batch.pushes.filter(({ change, source, reuseRecord }) => !this.unresolvedIds.has(change.fileId) && (change.kind === "delete"
      ? !this.isBlocked(change.path)
      : !this.unreadIds.has(change.fileId) && !(left.has(change.fileId) && !source && !reuseRecord)))
    return kept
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

  private async hashUnlessUnavailable(path: string, size: number, mtime: number): Promise<string | undefined> {
    const ceiling = this.localIo.maxSyncFileBytes
    if (ceiling !== undefined && size > ceiling) {
      this.leaveOut(path, this.tooLargeReason(), new V4SyncFileSizeCapabilityError("upload", path, ceiling))
      return undefined
    }
    try { return await this.hashAndRemember(path, size, mtime) } catch (error) {
      if (!(error instanceof V4FileUnavailableError)) throw error
      this.leaveOut(error.path, error.reason, error)
      return undefined
    }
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

  private async conflictCopyPath(path: string, side: "local" | "remote"): Promise<string> {
    // Device IDs identify logical sync writers, not filesystem path segments.
    // Keep ordinary IDs readable; use a deterministic collision-resistant label
    // for user-entered IDs containing separators or long/unsafe characters.
    const deviceId = this.input.index.deviceId
    const label = /^[A-Za-z0-9_-]{1,48}$/u.test(deviceId)
      ? deviceId
      : `device-${(await sha256Hex(utf8ToBytes(deviceId))).slice(0, 16)}`
    const suffix = `.conflict-${side}-${label}-${this.now()}`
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

  /**
   * `onDisk` is what this device has now, if it can differ from the records. The next sync must know about
   * every difference: otherwise it would send an old version, or the lack of a file, as a change of the user.
   */
  private replaceIndex(
    records: V4IndexFileRecord[],
    head: V4RemoteHead,
    commitSha: string,
    includePath: (path: string) => boolean,
    onDisk: readonly V4LogicalFile[],
    kept: readonly V4LogicalFile[],
  ): void {
    const byPath = new Map(onDisk.map(file => [file.path, file]))
    const byId = new Map(onDisk.map(file => [file.fileId, file]))
    const inPlace = new Set(records.filter(record => byPath.get(record.path)?.hash === record.plaintextSha256).map(record => record.fileId))
    const held: Record<string, V4HeldFile> = {}
    const hold = (fileId: string, file: V4LogicalFile, unsyncablePath?: string): void => {
      held[fileId] = { path: file.path, hash: file.hash, size: file.size, mtime: file.mtime, ...(unsyncablePath ? { unsyncablePath } : {}) }
    }
    const baseById = new Map(this.unsyncableById.size + this.unresolvedIds.size > 0 ? logical(this.receivedRecords(() => true)).map(file => [file.fileId, file]) : [])
    this.input.index.shards = {}
    for (const record of records) {
      const bucket = bucketForV4PathId(record.pathId)
      const shard = this.input.index.shards[bucket] ?? { bucket, hash: head.shardHashes[bucket] ?? "", records: {} }
      shard.records[record.pathId] = { ...record, dirty: false }
      this.input.index.shards[bucket] = shard
      if (this.input.activeDestinationOnly) continue
      const stat = this.verifiedStat(record)
      if (stat && stat[0] !== record.mtime) (shard.localStats ??= {})[record.pathId] = stat
      if (record.deleted) continue
      const unsyncablePath = this.unsyncableById.get(record.fileId)
      const isUnresolved = this.unresolvedIds.has(record.fileId)
      const before = unsyncablePath || isUnresolved ? baseById.get(record.fileId) : undefined
      const own = byId.get(record.fileId)
      const other = byPath.get(record.path)
      if (!includePath(record.path)) (shard.notReceived ??= []).push(record.pathId)
      else if (inPlace.has(record.fileId)) continue
      else if (own && !isUnresolved) hold(record.fileId, own)
      else if (before) hold(record.fileId, before, unsyncablePath)
      else if (!isUnresolved && other && inPlace.has(other.fileId)) hold(record.fileId, other)
      else (shard.notReceived ??= []).push(record.pathId)
    }
    const recordIds = new Set(records.map(record => record.fileId))
    for (const file of kept) {
      // The record with this ID describes the new place of the file; this is what is left at the old one.
      if (!recordIds.has(file.fileId)) hold(file.fileId, file)
      else if (inPlace.has(file.fileId)) hold(toHex(randomBytes(16)), file)
    }
    if (Object.keys(held).length > 0) {
      if (utf8ToBytes(JSON.stringify(held)).byteLength > V4_HELD_FILES_MAX_BYTES) {
        throw new Error("Too many files could not be synced, so sync stopped. Your files are safe. Check that no other program is using the vault, then sync again.")
      }
      this.input.index.held = held
    } else delete this.input.index.held
    this.input.index.remoteCommitSha = commitSha
    this.input.index.epoch = head.epoch
    this.input.index.generation = head.generation
    this.input.index.shardHashes = { ...head.shardHashes }
    this.input.index.mode = head.mode
  }
}
