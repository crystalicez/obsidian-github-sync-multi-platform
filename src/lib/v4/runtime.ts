import { Modal, Notice, Platform, TFile } from "obsidian"
import type FastSync from "../../main"
import { GitHubClient, GitHubTransportUnconfirmedError } from "../github-api"
import type { V4RemoteClient } from "./remote-client"
import { fromBase64Url, randomBytes, sha256Hex, toBase64Url, utf8ToBytes } from "../bytes"
import { redactConfiguredSecrets, syncConsoleLog } from "../debug"
import { hasGitHubSyncConfig, withActiveEncryption } from "../sync-policy"
import { readVaultFileBytes, writeVaultFileBytes, trashVaultFileIfExists } from "../vault"
import { deriveV4BootstrapRecoveryKey, deriveV4Keyring, type V4Keyring } from "./crypto"
import { assertV4Pbkdf2Iterations, V4_DEFAULT_PBKDF2_ITERATIONS, V4_MIN_NEW_PBKDF2_ITERATIONS } from "./kdf-policy"
import {
  createEmptyV4LocalIndex,
  loadV4LocalIndex,
  saveV4LocalIndex,
  type V4LocalIndex,
  type V4LocalIndexAdapter,
  v4LocalIndexShardStates,
} from "./local-index"
import { decodeV4RemoteConfig, decodeV4RemoteHead } from "./remote-index"
import { assertV4GitBlobIdentity } from "./git-blob-identity"
import { createV4ScopePredicate, isPathInV4SyncScope } from "./scope"
import { assertV4ActiveDestinationBaseline, sameV4ActiveDestinationConfig, assertV4PathLayoutCompatible, V4ChangeGuardError, V4PublishedLocalApplyError, V4RecoveryReplanRequiredError, V4SyncedRemoteMissingError, V4SyncSession, type V4SyncRunState } from "./sync-session"
import type { V4ConflictResolution } from "./conflicts"
import { V4SyncCoordinator, type V4CoordinatorExecutionResult, type V4QueuedChange, type V4SyncRequest, type V4SyncRetry } from "./sync-coordinator"
import { V4DecisionRequiredError } from "./decision-required"
import { readDeviceValue, writeDeviceValue } from "./device-storage"
import { V4GitMutationOutcomeUnknownError } from "./git-mutation-policy"
import { resolveV4RateLimitDelay } from "./transport-policy"
import { v4FailureGuidance } from "./status"
import { expectedV4PathLayout, V4_FORMAT_VERSION, V4_CONFIG_PATH, V4_HEAD_PATH, type V4RemoteConfig, type V4StorageMode } from "./protocol-types"
import { V4HistoryNotInitializedError, V4HistoryService, type V4HistoryChange, type V4HistoryCommit } from "./history-service"
import { saveV4HistoryVersion } from "./history-recovery"
import { V4LocalTargetChangedError, type V4SessionVault } from "./local-io"
import { V4SourceChangedError } from "./object-stream"
import { ObjectStoreOutcomeUnknownError, ObjectStoreUnreachableError } from "../object-store/types"
import { normalizeV4VaultPath } from "./paths"
import { createV4ContentSource, createV4WholeBufferContentSource, DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES, type V4ContentSource } from "./content-source"
import { createV4PlatformIo, V4ManualRecoveryRequiredError, type V4BinaryAdapterLike, type V4PlatformIo } from "./platform-io"
import { isV4UncVaultPath, V4_NETWORK_VAULT_WARNING } from "./network-storage"
import { createV4DesktopInitiatorLocalReader } from "./reencryption-desktop-initiator-reader"
import { createV4MobileInitiatorLocalReader, inspectV4MobileReencryptionFileSizePreflight } from "./reencryption-mobile-initiator-reader"
import { openV4NewDesktopPluginWalWriter, type V4DesktopPluginWalWriter } from "./reencryption-desktop-plugin-wal-writer"
import { openV4NewMobilePluginWalWriter, type V4MobilePluginWalWriter } from "./reencryption-mobile-plugin-wal-writer"
import { openV4DesktopPluginWalForRecovery } from "./reencryption-desktop-plugin-wal-recovery"
import { openV4MobilePluginWalForRecovery, type V4MobilePluginWalOwner } from "./reencryption-mobile-wal-recovery"
import { tryReserveV4MobileRecoveryAdapter } from "./reencryption-mobile-recovery-reservation"
import { planV4PluginPrivateWalLocation } from "./reencryption-plugin-wal-location"
import { inspectV4ColdStartWalSnapshot } from "./reencryption-cold-start-wal-snapshot"
import { planV4OrphanReencryptionDestination } from "./reencryption-orphan-branch"
import { inspectV4DesktopPluginCompleteRecovery, inspectV4MobilePluginCompleteRecovery, type V4PluginCompleteRecoveryReport } from "./reencryption-plugin-complete-recovery"
import type { V4ReencryptionObjectReceipt } from "./reencryption-staging-receipts"
import {
  inspectV4ReencryptionCandidateGitRefs,
  type V4ReencryptionCandidateGitRefsReport,
} from "./reencryption-candidate-ref-preflight"
import { armV4ReencryptionSyncFence, assertV4ReencryptionSyncFenceClear, V4ReencryptionSyncFencedError, type V4ReencryptionSyncFenceReport } from "./reencryption-sync-fence"
import type { V4InitiatorLocalReader } from "./reencryption-initiator-parity"
import { v4ForceImpact, type V4ForceImpact } from "./force-impact"
import { createV4StagingStore, type V4StagingStore } from "./staging-store"
import { V4ProgressStore, type V4SyncPhase, type V4SyncProgressSnapshot } from "./progress"
import { createV4RunDiagnostics } from "./run-diagnostics"
import type { V4TransportMetricsSnapshot } from "./transport-metrics"
import { createV4RecoveryStore, discardV4RecoveryStages, markV4RecoveryIndexCommitted, recoverV4PendingState, V4RecoveryRequiredError, type V4RecoveryStore } from "./recovery-store"
import { V4KeyringCache } from "./keyring-cache"
import { pauseBackgroundThrottling } from "./background-throttling"
import { boundedMap } from "./bounded-map"
import { V4CancelledError, throwIfV4Aborted } from "./cancellation"
import { V4PublicationRaceError, isV4PublicationRaceError } from "./publication-race"
import { assertV4SpeculativeConfigStillAbsent, guardV4SpeculativeConfigGithub } from "./speculative-config-guard"

import { sanitizeV4SettingsForPersistence } from "./secrets"
import { protectedV4InstalledSettings, resolveV4InstalledActiveIndexRoot, V4_INSTALLED_ACTIVE_ROUTE_PATH, V4InstalledActiveIndexRecoveryError, type V4InstalledActiveRouteObservation } from "./reencryption-installed-active-route"
import { discoverV4InstalledSettingsIntent, V4_INSTALLED_CUTOVER_INTENT_PATH } from "./reencryption-installed-settings-cutover"
import { discoverV4InstalledSecretIdentity, installedSecretReceiptRoot } from "./reencryption-installed-secret"
import { askConflict } from "../../views/conflict-dialog"
import { askToJoinVault } from "../../views/join-dialog"
import { remoteName } from "../../views/format"
import { V4_RUNTIME_INDEX_ROOT } from "./reencryption-index-root"
import { inspectV4ReencryptionColdStartIndexRoute, type V4ReencryptionColdStartRouteReport } from "./reencryption-runtime-index-route"
import { decodeV4ReencryptionCutoverCandidateManifest } from "./reencryption-cutover-candidate-manifest"
import { V4_REENCRYPTION_RUNTIME_ROUTE_ROOT, V4_REENCRYPTION_RUNTIME_ROUTE_PATH } from "./reencryption-index-root"
import { planV4ReencryptionSeparatedRoots } from "./reencryption-separated-selector"
import { V4_REENCRYPTION_SYNC_FENCE_ROOT } from "./reencryption-sync-fence"
import { inspectV4ReencryptionColdStartJournalKey, type V4ReencryptionColdStartJournalReport, type V4ReencryptionColdStartJournalInput, type V4VerifiedOriginalJournalKeyScope } from "./reencryption-cold-start-journal-key"
import {
  inspectV4InstalledPreCutoverRecoveryAfterRestart,
  runV4InstalledPreCutoverRehearsal,
  type V4InstalledPreCutoverRecoveryReport,
  type V4InstalledPreCutoverRehearsalReport,
  type V4InstalledRehearsalPhase,
} from "./reencryption-installed-rehearsal"
const V4_INDEX_ROOT = V4_RUNTIME_INDEX_ROOT
const V4_STAGE_ROOT = "github-sync-v4-stage"
const V4_RECOVERY_ROOT = "github-sync-v4-recovery"
const fallbackStores = new WeakMap<object, Map<string, string>>()
/** The public repository that the user agreed to use without encryption. */
const PUBLIC_REPOSITORY_KEY = "github-sync-accepted-public-repository"


type V4RuntimeConfigSource = "observed-remote" | "speculative-empty"
interface V4RuntimeConfigSelection {
  config: V4RemoteConfig
  source: V4RuntimeConfigSource
}

/** Presence and repeated byte readback of untrusted physical WAL slots only. */
export interface V4ReencryptionExistingWalStructureReport {
  readonly integrityScope: "read-only-untrusted-existing-wal-structure"
  readonly observation: "existing-wal-structure-observed-untrusted" | "manual-recovery-required"
  readonly walAuthenticated: false
  readonly completeRecoveryProven: false
  readonly powerLossDurabilityProven: false
  readonly installedObsidianAcceptanceProven: false
  readonly resumeSyncAuthorized: false
  readonly localCutoverAuthorized: false
  readonly remoteWritesAuthorized: false
  readonly oldPassphraseCleanupAuthorized: false
}

const V4_WAL_STRUCTURE_BASE = Object.freeze({
  integrityScope: "read-only-untrusted-existing-wal-structure" as const,
  walAuthenticated: false as const,
  completeRecoveryProven: false as const,
  powerLossDurabilityProven: false as const,
  installedObsidianAcceptanceProven: false as const,
  resumeSyncAuthorized: false as const,
  localCutoverAuthorized: false as const,
  remoteWritesAuthorized: false as const,
  oldPassphraseCleanupAuthorized: false as const,
})
const V4_WAL_STRUCTURE_MANUAL: V4ReencryptionExistingWalStructureReport = Object.freeze({
  ...V4_WAL_STRUCTURE_BASE, observation: "manual-recovery-required",
})
const V4_COLD_START_ROUTE_MANUAL: V4ReencryptionColdStartRouteReport = Object.freeze({
  integrityScope: "read-only-persisted-index-route-hint",
  observation: "manual-recovery-required",
  diagnosticIndexRoot: null,
  routingHintAuthenticated: false,
  commitDecisionAuthorized: false,
  localCutoverAuthorized: false,
  resumeSyncAuthorized: false,
  rollbackAuthorized: false,
  remoteWritesAuthorized: false,
  oldPassphraseCleanupAuthorized: false,
})

interface V4ArmedReencryptionInitiator {
  readonly runId: string
  readonly sourceRepoId: string
  readonly destinationRepoId: string
  readonly assertExclusiveInitiatorLease: () => Promise<void>
  readonly assertPinned: () => void
  readonly assertQuiescent: () => void
}

export function selectV4RuntimeConfig(discovered: V4RemoteConfig | null, mode: V4StorageMode, repoId: string, newVaultKdfIterations = V4_DEFAULT_PBKDF2_ITERATIONS): V4RemoteConfig {
  if (discovered?.mode === mode) return { ...discovered, repoId, pathLayout: expectedV4PathLayout(mode) }
  if (mode === "plaintext") return { formatVersion: V4_FORMAT_VERSION, mode, repoId, pathLayout: expectedV4PathLayout(mode) }
  assertV4Pbkdf2Iterations(newVaultKdfIterations, V4_MIN_NEW_PBKDF2_ITERATIONS)
  return {
    formatVersion: V4_FORMAT_VERSION,
    mode,
    repoId,
    pathLayout: expectedV4PathLayout(mode),
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: newVaultKdfIterations, salt: toBase64Url(randomBytes(16)) },
  }
}

function createMemoryAdapter(owner: object): V4LocalIndexAdapter {
  let store = fallbackStores.get(owner)
  if (!store) { store = new Map(); fallbackStores.set(owner, store) }
  return {
    async read(path) { const value = store!.get(path); if (value === undefined) throw new Error(`Missing V4 index: ${path}`); return value },
    async write(path, value) { store!.set(path, value) },
    async exists(path) { return store!.has(path) },
    async mkdir() {},
  }
}

function createRuntimePlatformIo(plugin: FastSync): { io: V4PlatformIo; stageRoot: string; desktopRootPath?: string | undefined } {
  const vault = plugin.app.vault as FastSync["app"]["vault"] & {
    configDir?: string
    adapter?: V4BinaryAdapterLike & { getFullPath?(path: string): string }
  }
  const adapter = vault.adapter
  const configDir = vault.configDir || ".obsidian"
  const stageRoot = `${configDir}/plugins/${plugin.manifest.id}/${V4_STAGE_ROOT}`
  const desktop = Platform.isDesktopApp === true
  const resolveDesktopPath = desktop && typeof adapter?.getFullPath === "function"
    ? (path: string) => adapter.getFullPath!(path)
    : undefined
  const desktopRootPath = resolveDesktopPath ? resolveDesktopPath("") : undefined
  return {
    io: createV4PlatformIo({
      platform: desktop ? "desktop" : "mobile",
      adapter,
      resolveDesktopPath,
      desktopRootPath,
    }),
    stageRoot,
    desktopRootPath,
  }
}

function createRuntimeStagingStore(platformIo: V4PlatformIo, stageRoot: string): V4StagingStore {
  const ceiling = DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES
  return createV4StagingStore({
    root: stageRoot,
    wholeBufferCeilingBytes: ceiling,
    backend: {
      boundedAppend: platformIo.capabilities.boundedAppend,
      write: (path, bytes) => platformIo.writeStage(path, bytes),
      append: (path, bytes) => platformIo.appendStage(path, bytes),
      remove: path => platformIo.removeStage(path),
      freeBytes: path => platformIo.freeBytes(path),
      openSource: async (path, size): Promise<V4ContentSource> => {
        if (size > ceiling) return platformIo.openBoundedSource(path, size)
        const bytes = await platformIo.readWhole(path)
        if (bytes.byteLength !== size) throw new Error(`V4 staged content size changed: expected ${size}, got ${bytes.byteLength}.`)
        return createV4WholeBufferContentSource(bytes)
      },
    },
  })
}

function createIndexAdapter(plugin: FastSync): V4LocalIndexAdapter {
  const vault = plugin.app.vault as FastSync["app"]["vault"] & {
    configDir?: string
    adapter?: { read(path: string): Promise<string>; write(path: string, data: string): Promise<void>; exists(path: string): Promise<boolean>; mkdir(path: string): Promise<void>; stat?(path: string): Promise<{ size: number } | null> }
  }
  if (!vault.adapter) return createMemoryAdapter(plugin)
  const base = `${vault.configDir || ".obsidian"}/plugins/${plugin.manifest.id}`
  const resolve = (path: string) => `${base}/${path.replace(/^\/+/, "")}`
  return {
    read: path => vault.adapter!.read(resolve(path)),
    stat: async path => vault.adapter!.stat?.(resolve(path)) ?? null,
    write: (path, value) => vault.adapter!.write(resolve(path), value),
    exists: path => vault.adapter!.exists(resolve(path)),
    mkdir: async path => { try { await vault.adapter!.mkdir(resolve(path)) } catch (error) { if (!/exist/i.test((error as Error).message)) throw error } },
  }
}

export class V4OpenEditorConflictError extends Error {
  constructor(public readonly targetPath: string) {
    super(`Sync paused for ${targetPath}: this note is open in an Obsidian editor. Close the editor after saving your changes, then review the conflict and retry. No automatic local overwrite was attempted.`)
    this.name = "V4OpenEditorConflictError"
  }
}

/** The user has to look at the vault, the settings or the remote first; repeating the sync cannot help. */
const NEEDS_USER = [
  V4DecisionRequiredError, V4ChangeGuardError, V4SyncedRemoteMissingError, V4PublishedLocalApplyError,
  V4ManualRecoveryRequiredError, V4RecoveryRequiredError, V4ReencryptionSyncFencedError, V4InstalledActiveIndexRecoveryError,
]
/** No connection, a server problem, or somebody who edited the same thing at that moment. */
const PASSES_BY_ITSELF = [
  GitHubTransportUnconfirmedError, V4GitMutationOutcomeUnknownError, ObjectStoreUnreachableError, ObjectStoreOutcomeUnknownError,
  V4SourceChangedError, V4LocalTargetChangedError,
]
/** Any other failure may mean damaged data, so it is not repeated for ever. */
const MAX_OTHER_FAILURES = 3
/** Repeating a transfer of this size soon would cost the user a lot of data. */
const LARGE_TRANSFER_BYTES = 16 * 1024 * 1024
/** Gives Obsidian time to save a note that was just closed. */
const OPEN_NOTE_RETRY_MS = 5_000
/** A failure here comes from the vault, not from the connection. */
const LOCAL_PHASES = new Set<V4SyncPhase | undefined>(["scanning-local", "hashing", "planning"])

/**
 * Decides whether a failed sync may repeat itself. `unfinished` means that the recovery journal was
 * written, so something may have been published or changed in the vault.
 */
function retryAfterV4Failure(error: unknown, unfinished: boolean, phase: V4SyncPhase | undefined): V4SyncRetry & { limited?: true } | undefined {
  // The journal keeps what was downloaded, and the next sync continues it or plans it again.
  if (error instanceof V4OpenEditorConflictError) return {}
  const lostRace = error instanceof V4RecoveryReplanRequiredError || (isV4PublicationRaceError(error) && error.publicationOutcome === "not-published")
  if ((unfinished && !lostRace) || NEEDS_USER.some(type => error instanceof type)) return undefined
  const { status, headers } = (error ?? {}) as { status?: number; headers?: object }
  // The GitHub client adds headers only to a rate limit.
  if (status === 429 || (status === 403 && headers)) return { notBefore: Date.now() + (resolveV4RateLimitDelay(error, 1) ?? 0) }
  if (status === 401 || status === 403 || status === 404) return undefined
  if (LOCAL_PHASES.has(phase)) return { afterEdit: true }
  return lostRace || status === 408 || (status ?? 0) >= 500 || PASSES_BY_ITSELF.some(type => error instanceof type) ? {} : { limited: true }
}

const SETTINGS_SAVE_PAUSE_MESSAGES = {
  pending: "Automatic Sync paused during Settings Save. Review and run Sync now manually to reconcile queued local changes.",
  committed: "Automatic Sync paused after Settings Save. Review the saved repository and run Sync now manually before automatic syncing resumes.",
  failed: "Settings save did not complete. Automatic Sync is paused; review Settings and run Sync now manually after resolving the error.",
} as const

export class V4PluginRuntime {
  private readonly coordinator: V4SyncCoordinator
  private readonly adapter: V4LocalIndexAdapter
  private readonly indexAdapterBacking: object | undefined
  private readonly progressStore = new V4ProgressStore()
  private diagnosticsClient?: FastSync["githubClient"]
  private diagnosticsBaseline?: V4TransportMetricsSnapshot
  private peakRendererRssBytes: number | undefined
  private runDecryptionMs: number | undefined
  private runEncryptionMs: number | undefined
  private runHashingMs: number | undefined
  private readonly platformIo: V4PlatformIo
  private readonly uncVault: boolean
  private readonly desktopVaultRoot: string | undefined
  private networkStorageNoticeShown = false
  private readonly stagingStore: V4StagingStore
  private readonly recentlyStagedPaths = new Set<string>()
  /**
   * Queued events do not cover edits made while Obsidian was closed or files that an unfinished run
   * already wrote, so everything is compared until a run in this session has completed.
   */
  private fullScanNeeded = true
  /** Failures of unknown cause since the last completed sync or settings change. */
  private otherFailures = 0
  /** Sync waits until this note is no longer open. */
  private waitingForNote: string | undefined
  private connectionBeforeSave = ""
  /** Already explained since the last completed sync, so automatic retries stay quiet. */
  private readonly shownFailures = new Set<string>()
  /** Checked in this session: private, or public with the user's consent. */
  private repositoryChecked: string | undefined
  private readonly keyringCache = new V4KeyringCache()
  private credentialGeneration = 0
  private debounceRunActive = false
  private reencryptionSyncFenced = false
  private reencryptionFencePending = false
  private recoveryDiagnosticInProgress = false
  /** Set only after this live Runtime successfully persists the D173 Fence. */
  private armedReencryptionInitiator: V4ArmedReencryptionInitiator | undefined
  private disposed = false
  private coldStartIndexRoute?: V4ReencryptionColdStartRouteReport

  constructor(private readonly plugin: FastSync) {
    this.indexAdapterBacking = plugin.app.vault.adapter
    this.adapter = createIndexAdapter(plugin)
    const executionIo = createRuntimePlatformIo(plugin)
    this.platformIo = executionIo.io
    this.desktopVaultRoot = executionIo.desktopRootPath
    this.uncVault = isV4UncVaultPath(executionIo.desktopRootPath)
    this.stagingStore = createRuntimeStagingStore(this.platformIo, executionIo.stageRoot)
    this.coordinator = new V4SyncCoordinator({
      execute: (request, changes, signal) => this.execute(request, changes, signal),
      notice: message => new Notice(message),
      debounceMs: 5_000,
      automaticSyncEnabled: () => this.automaticSyncEnabled,
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.armedReencryptionInitiator = undefined
    this.debounceRunActive = false
    this.recentlyStagedPaths.clear()
    this.coordinator.dispose()
    this.progressStore.dispose()
    // Observe *both* outcomes of the final active Sync. A detached finally()
    // would still reject if the Sync unexpectedly failed, creating an
    // unhandled shutdown Promise while clearing secrets. Its own caller
    // continues to observe the original run rejection independently.
    void this.coordinator.whenIdle().then(
      () => this.keyringCache.dispose(),
      () => this.keyringCache.dispose(),
    )
  }

  /**
   * Settings persistence may commit an entirely new remote target. Never
   * allow the preceding local-change debounce to run across that boundary.
   * Edits are retained for explicit Manual Sync rather than discarded.
   */
  settingsSaveStarted(): void {
    if (this.disposed) return
    this.connectionBeforeSave = this.connectionInUse()
    this.coordinator.pauseAutomaticForSettingsSave()
    if (this.debounceRunActive && !this.coordinator.isSyncing) {
      this.debounceRunActive = false
      this.progressStore.finish("failed", {
        phase: "blocked",
        errorMessage: SETTINGS_SAVE_PAUSE_MESSAGES.pending,
      })
    }
  }

  settingsSaveFinished(committed: boolean): void {
    if (this.disposed) return
    const resumed = this.coordinator.finishSettingsSave(committed, this.connectionInUse() === this.connectionBeforeSave)
    const queued = this.coordinator.pendingCount
    const automatic = this.automaticSyncEnabled
    const { lifecycle, errorMessage, willRetry } = this.progressStore.snapshot
    const showsPause = Object.values(SETTINGS_SAVE_PAUSE_MESSAGES).some(message => message === errorMessage)
    if (lifecycle === "failed" && showsPause && (resumed || !automatic)) {
      if (automatic && queued > 0) this.beginWaitingRun()
      else this.progressStore.update({ lifecycle: "idle", phase: undefined, errorMessage: undefined })
    } else if (lifecycle === "failed") {
      this.progressStore.update({ willRetry: automatic && this.coordinator.isWaitingToRetry && (willRetry || true), automaticSyncOff: !automatic })
    }
    // Who starts every sync by hand has nothing that could be paused.
    if (!resumed && automatic) {
      // A failed Save with no queued edits must never leave a green/idle
      // status while automatic syncing is paused. Likewise an older Sync
      // that completes *after* this Save cannot replace the pause with an
      // apparently healthy success. Preserve real Sync failure details.
      const reportPause = () => {
        if (this.disposed || this.coordinator.isSyncing || !this.coordinator.isAutomaticSyncPaused) return
        const snapshot = this.progressStore.snapshot
        // Settings pause messages are not genuine Sync failures. Reflect the
        // latest Save outcome while preserving actual Sync error evidence.
        if (snapshot.lifecycle === "failed"
          && !Object.values(SETTINGS_SAVE_PAUSE_MESSAGES).some(message => message === snapshot.errorMessage)) {
          this.progressStore.update({ willRetry: false })
          return
        }
        this.debounceRunActive = false
        this.progressStore.finish("failed", {
          phase: "blocked",
          errorMessage: committed ? SETTINGS_SAVE_PAUSE_MESSAGES.committed : SETTINGS_SAVE_PAUSE_MESSAGES.failed,
        })
      }
      if (this.coordinator.isSyncing) {
        void this.coordinator.whenIdle().then(reportPause, reportPause)
      } else reportPause()
    }
    if (committed && !resumed && queued > 0) {
      new Notice("GitHub Sync: Settings saved. Queued local edits were not sent automatically. Review the saved repository and run Sync now manually.", 10000)
    } else if (!committed) {
      new Notice(automatic
        ? "GitHub Sync: Settings save did not complete. Automatic Sync is paused for safety; review Settings and run Sync now manually after resolving the error."
        : "GitHub Sync: Settings save did not complete. Review Settings and save again.", 10000)
    }
  }

  /** What decides where notes go and how they are read there. */
  private connectionInUse(): string {
    const settings = withActiveEncryption(this.plugin.settings)
    return JSON.stringify([settings.storageProvider, settings.vault, settings.encryptionMode, settings.encryptionPassphrase, ...settings.storageProvider === "s3"
      ? [settings.s3Endpoint, settings.s3Bucket, settings.s3Region, settings.s3Prefix, settings.s3AccessKeyId, settings.s3SecretAccessKey]
      : [settings.githubOwner, settings.githubRepo, settings.githubBranch, settings.githubToken]])
  }

  credentialsChanged(): void {
    if (this.disposed) return
    this.otherFailures = 0
    this.credentialGeneration++
    this.keyringCache.invalidate()
    // Another storage may be in use now, which has not seen the edits made meanwhile.
    this.fullScanNeeded = true
  }

  /**
   * A live Re-encryption fence preserves original Settings and BOTH keys
   * for Manual Recovery, including after an Obsidian restart. Read the
   * actual on-disk fence at each Settings write boundary.
   */
  /** Read native disk evidence after restart; never authorizes Sync. */
  async inspectFencedReencryptionIndexRoute(): Promise<V4ReencryptionColdStartRouteReport> {
    this.assertNotDisposed()
    const vault = this.plugin.app.vault
    const backing = this.indexAdapterBacking as Pick<V4LocalIndexAdapter, "read" | "exists" | "stat"> | undefined
    const nativeRead = backing?.read
    const nativeExists = backing?.exists
    const nativeStat = backing?.stat
    const configDir = vault.configDir
    const pluginId = this.plugin.manifest.id
    const settings = this.plugin.settings
    const generation = this.credentialGeneration
    const syncGeneration = this.coordinator.syncExecutionGeneration
    const settingsSaveGeneration = this.plugin.settingsSaveGeneration
    const secretStorage = this.plugin.app.secretStorage
    const getSecret = secretStorage.getSecret
    const loadData = this.plugin.loadData
    const source = {
      owner: settings?.githubOwner, repo: settings?.githubRepo,
      branch: settings?.githubBranch, token: settings?.githubToken,
      tokenSecretId: settings?.githubTokenSecretId,
      passphraseSecretId: settings?.encryptionPassphraseSecretId,
      mode: settings?.encryptionMode,
    }
    const stillOwned = () => !this.disposed && !!backing
      && this.plugin.app.vault === vault && vault.adapter === backing
      && this.indexAdapterBacking === backing && vault.configDir === configDir
      && backing.read === nativeRead && backing.exists === nativeExists
      && backing.stat === nativeStat
      && this.plugin.manifest.id === pluginId && this.plugin.settings === settings
      && this.credentialGeneration === generation
      && this.coordinator.syncExecutionGeneration === syncGeneration
      && this.plugin.settingsSaveGeneration === settingsSaveGeneration
      && this.plugin.app.secretStorage === secretStorage
      && secretStorage.getSecret === getSecret && this.plugin.loadData === loadData
      && settings?.githubOwner === source.owner && settings?.githubRepo === source.repo
      && settings?.githubBranch === source.branch && settings?.githubToken === source.token
      && settings?.githubTokenSecretId === source.tokenSecretId
      && settings?.encryptionPassphraseSecretId === source.passphraseSecretId
      && settings?.encryptionMode === source.mode
      && !this.plugin.isSyncInProgress && !this.plugin.isSettingsSaveInProgress?.()
      && !this.coordinator.isSyncing && this.coordinator.pendingCount === 0
      && !this.debounceRunActive && this.recentlyStagedPaths.size === 0
    const observed = stillOwned()
      ? await inspectV4ReencryptionColdStartIndexRoute({
        adapter: this.adapter,
        readPersistedPluginData: () => loadData.call(this.plugin),
        getSecret: id => getSecret.call(secretStorage, id),
      })
      : V4_COLD_START_ROUTE_MANUAL
    const result = stillOwned() ? observed : V4_COLD_START_ROUTE_MANUAL
    this.coldStartIndexRoute = result
    return result
  }

  getReencryptionColdStartIndexRoute(): V4ReencryptionColdStartRouteReport | undefined {
    return this.coldStartIndexRoute
  }

  /**
   * Explicit user-triggered, read-only GitHub check after Obsidian restart.
   * Never run this as startup Sync: the old Backup may be unavailable and
   * recovering the original key cannot authorize mutation.
   */
  async verifyFencedReencryptionOriginalKey(): Promise<V4ReencryptionColdStartJournalReport | null> {
    return this.verifyFencedReencryptionOriginalKeyWithWal()
  }

  private async verifyFencedReencryptionOriginalKeyWithWal(
    walEvidence?: V4ReencryptionColdStartJournalInput["walEvidence"],
    recoveryScope?: V4ReencryptionColdStartJournalInput["recoveryScope"],
    withVerifiedOriginalJournalKey?: (evidence: V4VerifiedOriginalJournalKeyScope) => Promise<void>,
  ): Promise<V4ReencryptionColdStartJournalReport | null> {
    this.assertNotDisposed()
    const route = await this.inspectFencedReencryptionIndexRoute()
    if (route.observation !== "destination-shadow-diagnostic-only"
      && route.observation !== "source-settings-pending") return null

    const settings = this.plugin.settings
    const token = settings.githubToken
    const owner = settings.githubOwner
    const repo = settings.githubRepo
    const branch = settings.githubBranch
    const tokenSecretId = settings.githubTokenSecretId
    const passphraseSecretId = settings.encryptionPassphraseSecretId
    const encryptionMode = settings.encryptionMode
    const originalVault = this.plugin.app.vault
    const configDir = originalVault.configDir
    const pluginId = this.plugin.manifest.id
    const credentialGeneration = this.credentialGeneration
    const syncGeneration = this.coordinator.syncExecutionGeneration
    const settingsSaveGeneration = this.plugin.settingsSaveGeneration
    const backing = this.indexAdapterBacking as Pick<V4LocalIndexAdapter, "read" | "exists" | "stat"> | undefined
    const nativeRead = backing?.read
    const nativeExists = backing?.exists
    const nativeStat = backing?.stat
    const secretStorage = this.plugin.app.secretStorage
    const getSecret = secretStorage.getSecret
    const loadData = this.plugin.loadData
    const stillOwned = () => !this.disposed && !!backing
      && this.indexAdapterBacking === backing
      && this.plugin.app.vault === originalVault && originalVault.adapter === backing
      && originalVault.configDir === configDir && this.plugin.manifest.id === pluginId
      && backing.read === nativeRead && backing.exists === nativeExists
      && backing.stat === nativeStat
      && this.plugin.settings === settings && this.credentialGeneration === credentialGeneration
      && this.coordinator.syncExecutionGeneration === syncGeneration
      && this.plugin.settingsSaveGeneration === settingsSaveGeneration
      && settings.githubToken === token && settings.githubOwner === owner
      && settings.githubRepo === repo && settings.githubBranch === branch
      && settings.githubTokenSecretId === tokenSecretId
      && settings.encryptionPassphraseSecretId === passphraseSecretId
      && settings.encryptionMode === encryptionMode
      && this.plugin.app.secretStorage === secretStorage
      && secretStorage.getSecret === getSecret && this.plugin.loadData === loadData
      && !this.plugin.isSyncInProgress && !this.plugin.isSettingsSaveInProgress?.()
      && !this.coordinator.isSyncing && this.coordinator.pendingCount === 0
      && !this.debounceRunActive && this.recentlyStagedPaths.size === 0
    const assertOwner = () => {
      if (!stillOwned()) throw Error("Re-encryption owner changed during read-only verification.")
    }
    if (!token || !owner || !repo) {
      throw new Error("Re-encryption read-only verification needs the configured GitHub token.")
    }
    if (!stillOwned()) return null
    const rawText = await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH)
    if (!stillOwned()) return null
    const raw: unknown = JSON.parse(rawText)
    const runId = (raw as { runId?: unknown })?.runId
    if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(runId)) {
      throw new Error("Re-encryption routing Intent is not valid.")
    }
    const contractText = await this.adapter.read(
      V4_INDEX_ROOT + "-rekey-cutover-candidate-" + runId + "/contract.json",
    )
    if (!stillOwned()) return null
    const contract = decodeV4ReencryptionCutoverCandidateManifest(contractText)
    const id = contract.identity
    const match = /^([^/#]+)\/([^/#]+)#(.+)$/u.exec(id.backupRepoId)
    if (!match || match[1] !== owner || match[2] !== repo || id.runId !== runId) {
      throw new Error("Re-encryption Backup repo differs from live plugin credentials.")
    }
    const github = new GitHubClient({ token, owner, repo, branch: match[3]! })
    return inspectV4ReencryptionColdStartJournalKey({
      adapter: this.adapter,
      readPersistedPluginData: () => loadData.call(this.plugin),
      getSecret: secretId => getSecret.call(secretStorage, secretId),
      backupGit: github,
      ...(walEvidence ? { walEvidence } : {}),
      ...(recoveryScope ? { recoveryScope } : {}),
      ...(withVerifiedOriginalJournalKey ? { withVerifiedOriginalJournalKey } : {}),
      assertLiveOwner: assertOwner,
    })
  }

  /**
   * Read-only old-key Frozen Backup, WAL and complete new-key Destination
   * scan, using the installed plugin-private WAL and current SecretStorage.
   * Desktop holds the existing cooperative WAL lock; Mobile is best-effort.
   * This does not grant Recovery, Sync or Cutover authority.
   */
  async verifyFencedReencryptionAuthenticatedWal(): Promise<V4ReencryptionColdStartJournalReport | null> {
    if (this.recoveryDiagnosticInProgress) return null
    this.recoveryDiagnosticInProgress = true
    let releaseMobileReservation: (() => void) | undefined
    try {
      this.assertNotDisposed()
      const vault = this.plugin.app.vault
      const settings = this.plugin.settings
      const native = this.indexAdapterBacking as (V4MobilePluginWalOwner["adapter"] & {
        exists(path: string): Promise<boolean>
        getFullPath?: (path: string) => string
      }) | undefined
      const nativeRead = native?.read
      const nativeExists = native?.exists
      const nativeStat = native?.stat
      const nativeList = native?.list
      const nativeGetFullPath = native?.getFullPath
      const secretStorage = this.plugin.app.secretStorage
      const getSecret = secretStorage.getSecret
      const loadData = this.plugin.loadData
      const originalConfigDir = vault.configDir
      const configDir = originalConfigDir || ".obsidian"
      const pluginId = this.plugin.manifest.id
      const desktop = Platform.isDesktopApp === true
      if (!desktop && native && typeof native === "object") {
        const release = tryReserveV4MobileRecoveryAdapter(native)
        if (!release) return null
        releaseMobileReservation = release
      }
      const generation = this.credentialGeneration
      const syncGeneration = this.coordinator.syncExecutionGeneration
      const settingsSaveGeneration = this.plugin.settingsSaveGeneration
      const pinned = {
        owner: settings.githubOwner, repo: settings.githubRepo,
        branch: settings.githubBranch, token: settings.githubToken,
        tokenSecretId: settings.githubTokenSecretId,
        passphraseSecretId: settings.encryptionPassphraseSecretId,
        mode: settings.encryptionMode,
      }
      const checkOwner = () => {
        this.assertNotDisposed()
        if (!native || native !== this.indexAdapterBacking
          || this.plugin.app.vault !== vault || vault.adapter !== native
          || vault.configDir !== originalConfigDir
          || this.plugin.settings !== settings || this.plugin.manifest.id !== pluginId
          || this.credentialGeneration !== generation || Platform.isDesktopApp !== desktop
          || this.coordinator.syncExecutionGeneration !== syncGeneration
          || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
          || native.read !== nativeRead || native.exists !== nativeExists
          || native.stat !== nativeStat || native.list !== nativeList
          || native.getFullPath !== nativeGetFullPath
          || settings.githubOwner !== pinned.owner || settings.githubRepo !== pinned.repo
          || settings.githubBranch !== pinned.branch || settings.githubToken !== pinned.token
          || settings.githubTokenSecretId !== pinned.tokenSecretId
          || settings.encryptionPassphraseSecretId !== pinned.passphraseSecretId
          || settings.encryptionMode !== pinned.mode
          || this.plugin.app.secretStorage !== secretStorage
          || secretStorage.getSecret !== getSecret || this.plugin.loadData !== loadData
          || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
          || this.coordinator.isSyncing || this.coordinator.pendingCount > 0
          || this.debounceRunActive || this.recentlyStagedPaths.size > 0
          || !this.recoveryDiagnosticInProgress) {
          throw Error("Re-encryption authenticated WAL owner changed.")
        }
      }
      checkOwner()
      if (!native || !pinned.owner || !pinned.repo || !pinned.token
        || (desktop && this.uncVault)) return null
      const route = await this.inspectFencedReencryptionIndexRoute()
      checkOwner()
      if (route.observation !== "source-settings-pending"
        && route.observation !== "destination-shadow-diagnostic-only") return null
      const rawText = await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH)
      checkOwner()
      const raw: unknown = JSON.parse(rawText)
      const runId = (raw as { runId?: unknown } | null)?.runId
      if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(runId)) return null
      const contractText = await this.adapter.read(
        V4_INDEX_ROOT + "-rekey-cutover-candidate-" + runId + "/contract.json",
      )
      checkOwner()
      const candidate = decodeV4ReencryptionCutoverCandidateManifest(contractText)
      const destination = candidate.identity.destinationRepoId
      const destinationPrefix = pinned.owner + "/" + pinned.repo + "#"
      const destinationBranch = destination.startsWith(destinationPrefix)
        ? destination.slice(destinationPrefix.length) : ""
      if (candidate.identity.runId !== runId || !destinationBranch
        || !pinned.token || !pinned.owner || !pinned.repo) return null
      const destinationGit = new GitHubClient({
        token: pinned.token, owner: pinned.owner, repo: pinned.repo, branch: destinationBranch,
      })
      const layout = await planV4PluginPrivateWalLocation({ configDir, pluginId, runId })
      checkOwner()
      if (desktop) {
        if (typeof native.getFullPath !== "function") return null
        const reader = await openV4DesktopPluginWalForRecovery({
          adapter: native as typeof native & { getFullPath(path: string): string },
          configDir, pluginId, runId, assertLiveOwner: checkOwner,
        })
        let result: V4ReencryptionColdStartJournalReport | null = null
        try {
          await reader.assertExclusiveStageLease()
          const assertLease = async () => {
            checkOwner()
            await reader.assertExclusiveStageLease()
            checkOwner()
          }
          result = await this.verifyFencedReencryptionOriginalKeyWithWal({
            adapter: reader.adapter, root: layout.journalRoot, destinationGit,
            fullDestination: true,
          }, {
            withExclusiveRecoveryLease: async <T>(body: () => Promise<T>) => {
              await assertLease()
              return body()
            },
            assertExclusiveRecoveryLease: assertLease,
            assertBestEffortWalCheckpoint: () => reader.assertBestEffortCheckpoint(),
          })
          checkOwner()
          await reader.assertBestEffortCheckpoint()
          checkOwner()
        } finally {
          await reader.release()
        }
        // The OS-cooperative WAL release is async. Do not deliver a stale
        // authenticated report if the installed owner changes during unlock.
        checkOwner()
        return result
      }
      const reader = await openV4MobilePluginWalForRecovery({
        adapter: native, configDir, pluginId, runId, assertLiveOwner: checkOwner,
      })
      checkOwner()
      // Mobile has one in-process diagnostic owner, but no cross-process OS lock.
      // Read both existing WAL slots at each boundary and refuse any drift.
      const assertCooperativeLease = async () => { checkOwner() }
      let firstSlots: readonly string[] | undefined
      const checkpoint = async (): Promise<"best-effort-readback-only"> => {
        await assertCooperativeLease()
        const slots = await Promise.all([
          reader.adapter.read(reader.journalRoot + "/slot-0.json"),
          reader.adapter.read(reader.journalRoot + "/slot-1.json"),
        ])
        await assertCooperativeLease()
        if (firstSlots && slots.some((slot, i) => slot !== firstSlots![i])) {
          throw Error("Re-encryption Mobile recovery WAL slots changed.")
        }
        firstSlots = slots
        return "best-effort-readback-only"
      }
      const result = await this.verifyFencedReencryptionOriginalKeyWithWal({
        adapter: reader.adapter, root: reader.journalRoot, destinationGit,
        fullDestination: true,
      }, {
        withExclusiveRecoveryLease: async <T>(body: () => Promise<T>) => {
          await assertCooperativeLease()
          return body()
        },
        assertExclusiveRecoveryLease: assertCooperativeLease,
        assertBestEffortWalCheckpoint: checkpoint,
      })
      checkOwner()
      return result
    } catch {
      return null
    } finally {
      releaseMobileReservation?.()
      this.recoveryDiagnosticInProgress = false
    }
  }

  /**
   * D277: join an independently authenticated, short-lived Old Journal Key
   * with the actual installed WAL and D248 full Destination proof. Both
   * platform paths remain read-only and return no Sync/Cutover authority.
   */
  async inspectFencedReencryptionCompleteRecovery(): Promise<V4PluginCompleteRecoveryReport | null> {
    if (this.recoveryDiagnosticInProgress) return null
    this.recoveryDiagnosticInProgress = true
    try {
      this.assertNotDisposed()
      const vault = this.plugin.app.vault
      const native = this.indexAdapterBacking as (V4MobilePluginWalOwner["adapter"] & {
        exists(path: string): Promise<boolean>
        getFullPath?: (path: string) => string
      }) | undefined
      if (!native) return null
      const settings = this.plugin.settings
      const configDir = vault.configDir || ".obsidian"
      const pluginId = this.plugin.manifest.id
      const generation = this.credentialGeneration
      const syncGeneration = this.coordinator.syncExecutionGeneration
      const settingsSaveGeneration = this.plugin.settingsSaveGeneration
      const desktop = Platform.isDesktopApp === true
      const secretStorage = this.plugin.app.secretStorage
      const getSecret = secretStorage.getSecret
      const loadData = this.plugin.loadData
      const methods = {
        read: native?.read, exists: native?.exists,
        stat: native?.stat, list: native?.list, fullPath: native?.getFullPath,
      }
      const credentials = {
        owner: settings.githubOwner, repo: settings.githubRepo,
        token: settings.githubToken, branch: settings.githubBranch,
        tokenSecretId: settings.githubTokenSecretId,
        passphraseSecretId: settings.encryptionPassphraseSecretId,
        mode: settings.encryptionMode,
      }
      const checkOwner = () => {
        this.assertNotDisposed()
        if (!native || this.indexAdapterBacking !== native
          || this.plugin.app.vault !== vault || vault.adapter !== native
          || (vault.configDir || ".obsidian") !== configDir
          || this.plugin.manifest.id !== pluginId || this.plugin.settings !== settings
          || this.credentialGeneration !== generation || Platform.isDesktopApp !== desktop
          || this.coordinator.syncExecutionGeneration !== syncGeneration
          || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
          || native.read !== methods.read || native.exists !== methods.exists
          || native.stat !== methods.stat || native.list !== methods.list
          || native.getFullPath !== methods.fullPath
          || settings.githubOwner !== credentials.owner || settings.githubRepo !== credentials.repo
          || settings.githubToken !== credentials.token || settings.githubBranch !== credentials.branch
          || settings.githubTokenSecretId !== credentials.tokenSecretId
          || settings.encryptionPassphraseSecretId !== credentials.passphraseSecretId
          || settings.encryptionMode !== credentials.mode
          || this.plugin.app.secretStorage !== secretStorage
          || secretStorage.getSecret !== getSecret || this.plugin.loadData !== loadData
          || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
          || this.coordinator.isSyncing || this.coordinator.pendingCount > 0
          || this.debounceRunActive || this.recentlyStagedPaths.size > 0
          || !this.recoveryDiagnosticInProgress) {
          throw Error("Re-encryption complete Recovery installed owner changed.")
        }
      }
      checkOwner()
      if (!credentials.token || !credentials.owner || !credentials.repo
        || (desktop && this.uncVault)) return null
      const resultBox: { complete?: V4PluginCompleteRecoveryReport } = {}
      const original = await this.verifyFencedReencryptionOriginalKeyWithWal(
        undefined, undefined, async evidence => {
          checkOwner()
          const { contract, originalJournalKey, sourceConfig,
            physicalRepositoryId, sourceDefaultBranch } = evidence
          const id = contract.identity
          const prefix = credentials.owner + "/" + credentials.repo + "#"
          if (!id.sourceRepoId.startsWith(prefix)
            || !id.backupRepoId.startsWith(prefix)
            || !id.destinationRepoId.startsWith(prefix)) {
            throw Error("Re-encryption Complete Recovery cross-repository Contract.")
          }
          const backupBranch = id.backupRepoId.slice(prefix.length)
          const destinationBranch = id.destinationRepoId.slice(prefix.length)
          if (!backupBranch || !destinationBranch || backupBranch === destinationBranch) {
            throw Error("Re-encryption Complete Recovery invalid saved branch.")
          }
          const backupGit = new GitHubClient({
            token: credentials.token, owner: credentials.owner,
            repo: credentials.repo, branch: backupBranch,
          })
          const destinationGit = new GitHubClient({
            token: credentials.token, owner: credentials.owner,
            repo: credentials.repo, branch: destinationBranch,
          })
          const destinationCommit = await destinationGit.getGitCommit(id.destinationCommitSha)
          checkOwner()
          if (destinationCommit.sha !== id.destinationCommitSha
            || destinationCommit.treeSha !== id.destinationTreeSha
            || destinationCommit.parentShas.length !== 0) {
            throw Error("Re-encryption Destination orphan commit changed.")
          }
          const tree = await destinationGit.getTreeAt(id.destinationTreeSha, true)
          checkOwner()
          if (tree.sha !== id.destinationTreeSha || tree.truncated !== false
            || !Array.isArray(tree.tree) || tree.tree.length > 100_000) {
            throw Error("Re-encryption Destination tree cannot be trusted.")
          }
          const entries = tree.tree.filter(node => node.path === V4_CONFIG_PATH)
          if (entries.length !== 1 || entries[0]?.type !== "blob"
            || entries[0].mode !== "100644") {
            throw Error("Re-encryption Destination immutable config missing.")
          }
          const destinationConfigBytes = await destinationGit.getBlob(entries[0].sha)
          checkOwner()
          assertV4GitBlobIdentity(destinationConfigBytes, entries[0].sha)
          const destinationConfig = decodeV4RemoteConfig(destinationConfigBytes)
          if (destinationConfig.mode !== "encrypted"
            || destinationConfig.repoId !== id.destinationRepoId) {
            throw Error("Re-encryption Destination config does not match the Contract.")
          }
          const plan = planV4OrphanReencryptionDestination({
            sourceRepoId: id.sourceRepoId,
            destinationRepoId: id.destinationRepoId,
            sourceCommitSha: id.sourceCommitSha,
            sourcePhysicalRepositoryId: physicalRepositoryId,
            destinationPhysicalRepositoryId: physicalRepositoryId,
            expectedPhysicalRepositoryId: physicalRepositoryId,
            defaultBranch: sourceDefaultBranch,
          })
          const layout = await planV4PluginPrivateWalLocation({
            configDir, pluginId, runId: id.runId,
          })
          checkOwner()
          let receipts: V4ReencryptionObjectReceipt[] | undefined
          let releaseDesktop: (() => Promise<void>) | undefined
          let releaseMobile: (() => void) | undefined
          try {
            let walAdapter: Pick<V4LocalIndexAdapter, "read" | "exists">
            if (desktop) {
              if (typeof native.getFullPath !== "function") {
                throw Error("Re-encryption Desktop WAL path resolver unavailable.")
              }
              const wal = await openV4DesktopPluginWalForRecovery({
                adapter: native as typeof native & { getFullPath(path: string): string },
                configDir, pluginId, runId: id.runId, assertLiveOwner: checkOwner,
              })
              releaseDesktop = wal.release
              await wal.assertExclusiveStageLease()
              walAdapter = wal.adapter
            } else {
              const reserve = tryReserveV4MobileRecoveryAdapter(native)
              if (!reserve) throw Error("Re-encryption Mobile Recovery already active.")
              releaseMobile = reserve
              const wal = await openV4MobilePluginWalForRecovery({
                adapter: native, configDir, pluginId, runId: id.runId,
                assertLiveOwner: checkOwner,
              })
              walAdapter = wal.adapter
            }
            checkOwner()
            const evidenceReport = await inspectV4ColdStartWalSnapshot({
              adapter: walAdapter, root: layout.journalRoot, contract,
              originalJournalKey,
              destinationCiphertextReadback: {
                git: destinationGit, expectedPhysicalRepositoryId: physicalRepositoryId,
              },
              verifyAuthenticatedReceipts: async authenticated => {
                checkOwner()
                receipts = authenticated.map(receipt => ({ ...receipt }))
                return true
              },
              assertLiveOwner: checkOwner,
            })
            checkOwner()
            if (evidenceReport.observation !== "authenticated-current-wal-still-fenced"
              || !evidenceReport.destinationCiphertextReceiptsReverified
              || !receipts?.length) {
              throw Error("Re-encryption WAL receipts unavailable after authenticated readback.")
            }
          } finally {
            try {
              await releaseDesktop?.()
            } finally {
              releaseMobile?.()
            }
          }
          checkOwner()
          const getSecretPinned = (id: string) => getSecret.call(secretStorage, id)
          const passphrase = getSecretPinned(id.destinationPassphraseSecretId)
          if (!passphrase) throw Error("Re-encryption Destination passphrase unavailable.")
          const backup = {
            adapter: this.adapter,
            backupGit,
            readPersistedPluginData: () => loadData.call(this.plugin),
            getSecret: getSecretPinned,
            assertLiveOwner: checkOwner,
          }
          const destination = {
            adapter: this.adapter,
            destinationGit,
            expectedPhysicalRepositoryId: physicalRepositoryId,
            getSecret: getSecretPinned,
            assertLiveOwner: checkOwner,
            remote: {
              plan,
              sourceConfig,
              sourceTreeSha: id.sourceTreeSha,
              expectedDestinationConfig: destinationConfig,
              destinationCommitSha: id.destinationCommitSha,
              expectedReceipts: receipts,
              destinationPassphrase: passphrase,
            },
          }
          const owner = {
            adapter: native, configDir, pluginId, runId: id.runId,
            assertLiveOwner: checkOwner,
          }
          let complete: V4PluginCompleteRecoveryReport
          if (desktop) {
            if (typeof native.getFullPath !== "function") {
              throw Error("Re-encryption Desktop WAL path resolver unavailable.")
            }
            complete = await inspectV4DesktopPluginCompleteRecovery({
              owner: { ...owner, adapter: native as typeof native & { getFullPath(path: string): string } },
              backup, contract, destination, originalJournalKey,
            })
          } else {
            let entered = false
            let held = false
            const assertLease = async () => {
              checkOwner()
              if (!held) throw Error("Re-encryption Mobile cooperative lease absent.")
            }
            complete = await inspectV4MobilePluginCompleteRecovery({
              owner, backup, contract, destination, originalJournalKey,
              withExclusiveCooperativeRecoveryLease: async <T>(body: () => Promise<T>): Promise<T> => {
                if (entered || held) throw Error("Re-encryption Mobile recovery holder reentered.")
                entered = true
                held = true
                try { checkOwner(); return await body() }
                finally { held = false }
              },
              assertCooperativeRecoveryLease: assertLease,
            })
          }
          checkOwner()
          if (complete.observation !== "authenticated-complete-recovery-evidence-still-fenced"
            || !complete.originalKeyAuthenticated || !complete.completeOldBackupReverified
            || !complete.walReceiptsBoundToDestination
            || !complete.completeDestinationContentsReverified) {
            throw Error("Re-encryption D248 Complete Recovery remains unverified.")
          }
          resultBox.complete = complete
        },
      )
      checkOwner()
      const verified = resultBox.complete
      return original?.originalKeyAuthenticated && original.completeBackupContentsReverified
        && verified?.observation === "authenticated-complete-recovery-evidence-still-fenced"
        ? verified : null
    } catch {
      return null
    } finally {
      this.recoveryDiagnosticInProgress = false
    }
  }

  /**
   * Read-only D251 check of the saved candidate's current remote ref topology.
   * A Git ref matching local claims does not authenticate its encrypted files.
   */
  async inspectFencedReencryptionCandidateGitRefs(): Promise<V4ReencryptionCandidateGitRefsReport | null> {
    try {
      this.assertNotDisposed()
      const vault = this.plugin.app.vault
      const adapterBacking = this.indexAdapterBacking as Pick<V4LocalIndexAdapter, "read" | "exists" | "stat"> | undefined
      const nativeRead = adapterBacking?.read
      const nativeExists = adapterBacking?.exists
      const nativeStat = adapterBacking?.stat
      const settings = this.plugin.settings
      const secretStorage = this.plugin.app.secretStorage
      const getSecret = secretStorage.getSecret
      const loadData = this.plugin.loadData
      const pluginId = this.plugin.manifest.id
      const configDir = vault.configDir
      const generation = this.credentialGeneration
      const syncGeneration = this.coordinator.syncExecutionGeneration
      const settingsSaveGeneration = this.plugin.settingsSaveGeneration
      const token = settings.githubToken
      const owner = settings.githubOwner
      const repo = settings.githubRepo
      const branch = settings.githubBranch
      const tokenSecretId = settings.githubTokenSecretId
      const passphraseSecretId = settings.encryptionPassphraseSecretId
      const encryptionMode = settings.encryptionMode
      const checkOwner = () => {
        this.assertNotDisposed()
        if (this.plugin.app.vault !== vault || vault.adapter !== adapterBacking
          || this.indexAdapterBacking !== adapterBacking || vault.configDir !== configDir
          || adapterBacking?.read !== nativeRead || adapterBacking?.exists !== nativeExists
          || adapterBacking?.stat !== nativeStat
          || this.plugin.manifest.id !== pluginId
          || this.plugin.settings !== settings || this.credentialGeneration !== generation
          || this.coordinator.syncExecutionGeneration !== syncGeneration
          || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
          || settings.githubToken !== token || settings.githubOwner !== owner
          || settings.githubRepo !== repo || settings.githubBranch !== branch
          || settings.githubTokenSecretId !== tokenSecretId
          || settings.encryptionPassphraseSecretId !== passphraseSecretId
          || settings.encryptionMode !== encryptionMode
          || this.plugin.app.secretStorage !== secretStorage
          || secretStorage.getSecret !== getSecret || this.plugin.loadData !== loadData
          || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
          || this.coordinator.isSyncing || this.coordinator.pendingCount > 0
          || this.debounceRunActive || this.recentlyStagedPaths.size > 0) {
          throw Error("Re-encryption Git ref diagnostic owner changed.")
        }
      }
      checkOwner()
      if (!token || !owner || !repo) return null
      const routing = await this.inspectFencedReencryptionIndexRoute()
      checkOwner()
      if (routing.observation !== "destination-shadow-diagnostic-only"
        && routing.observation !== "source-settings-pending") return null
      const markerText = await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH)
      checkOwner()
      const marker: unknown = JSON.parse(markerText)
      const runId = (marker as { runId?: unknown } | null)?.runId
      if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(runId)) return null
      const contractPath = V4_INDEX_ROOT + "-rekey-cutover-candidate-" + runId + "/contract.json"
      const contractText = await this.adapter.read(contractPath)
      checkOwner()
      const contract = decodeV4ReencryptionCutoverCandidateManifest(contractText)
      const id = contract.identity
      const matchRepo = owner + "/" + repo + "#"
      const matchBackup = /^([^/#]+)\/([^/#]+)#(.+)$/u.exec(id.backupRepoId)
      const matchDestination = /^([^/#]+)\/([^/#]+)#(.+)$/u.exec(id.destinationRepoId)
      if (runId !== id.runId || !id.sourceRepoId.startsWith(matchRepo)
        || !id.backupRepoId.startsWith(matchRepo)
        || !id.destinationRepoId.startsWith(matchRepo)
        || !matchBackup || !matchDestination) return null

      const backupGit = new GitHubClient({ token, owner, repo, branch: matchBackup[3]! })
      const destinationGit = new GitHubClient({ token, owner, repo, branch: matchDestination[3]! })
      const result = await inspectV4ReencryptionCandidateGitRefs({
        contract, backupGit, destinationGit, assertLiveOwner: checkOwner,
      })
      checkOwner()
      const after = await this.inspectFencedReencryptionIndexRoute()
      checkOwner()
      if (after.observation !== routing.observation
        || after.diagnosticIndexRoot !== routing.diagnosticIndexRoot
        || await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH) !== markerText
        || await this.adapter.read(contractPath) !== contractText) return null
      checkOwner()
      return result
    } catch {
      return null
    }
  }

  /**
   * Installed D250 structural-only preflight of an EXISTING plugin-private WAL.
   * No ciphertext is authenticated; no migration, Sync or Cutover can follow.
   * Desktop temporarily creates only the existing WAL's cooperative lock.
   */
  async inspectFencedReencryptionExistingWalStructure(): Promise<V4ReencryptionExistingWalStructureReport> {
    let releaseMobileReservation: (() => void) | undefined
    try {
      this.assertNotDisposed()
      const vault = this.plugin.app.vault
      const settings = this.plugin.settings
      const secretStorage = this.plugin.app.secretStorage
      const getSecret = secretStorage.getSecret
      const loadData = this.plugin.loadData
      const backing = this.indexAdapterBacking as (V4MobilePluginWalOwner["adapter"] & {
        exists(path: string): Promise<boolean>
        getFullPath?: (path: string) => string
      }) | undefined
      const originalConfigDir = vault.configDir
      const configDir = originalConfigDir || ".obsidian"
      const pluginId = this.plugin.manifest.id
      const desktop = Platform.isDesktopApp === true
      const generation = this.credentialGeneration
      const syncGeneration = this.coordinator.syncExecutionGeneration
      const settingsSaveGeneration = this.plugin.settingsSaveGeneration
      const indexRead = backing?.read
      const indexExists = backing?.exists
      const nativeStat = backing?.stat
      const nativeList = backing?.list
      const nativeGetFullPath = backing?.getFullPath
      const source = {
        owner: settings.githubOwner, repo: settings.githubRepo,
        branch: settings.githubBranch, token: settings.githubToken,
        tokenSecretId: settings.githubTokenSecretId,
        passphraseSecretId: settings.encryptionPassphraseSecretId,
        mode: settings.encryptionMode,
      }
      const assertOwner = () => {
        this.assertNotDisposed()
        if (!backing || this.indexAdapterBacking !== backing
          || vault !== this.plugin.app.vault || vault.adapter !== backing
          || vault.configDir !== originalConfigDir
          || this.plugin.manifest.id !== pluginId
          || this.plugin.settings !== settings || this.credentialGeneration !== generation
          || this.coordinator.syncExecutionGeneration !== syncGeneration
          || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
          || this.plugin.app.secretStorage !== secretStorage
          || secretStorage.getSecret !== getSecret || this.plugin.loadData !== loadData
          || Platform.isDesktopApp !== desktop
          || backing.read !== indexRead || backing.exists !== indexExists
          || backing.stat !== nativeStat || backing.list !== nativeList
          || backing.getFullPath !== nativeGetFullPath
          || settings.githubOwner !== source.owner || settings.githubRepo !== source.repo
          || settings.githubBranch !== source.branch || settings.githubToken !== source.token
          || settings.githubTokenSecretId !== source.tokenSecretId
          || settings.encryptionPassphraseSecretId !== source.passphraseSecretId
          || settings.encryptionMode !== source.mode
          || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
          || this.coordinator.isSyncing || this.coordinator.pendingCount > 0
          || this.debounceRunActive || this.recentlyStagedPaths.size > 0) {
          throw Error("Re-encryption physical WAL diagnostic owner changed.")
        }
      }
      assertOwner()
      if (!backing || !source.owner || !source.repo || (desktop && this.uncVault)) {
        return V4_WAL_STRUCTURE_MANUAL
      }
      if (!desktop) {
        const release = tryReserveV4MobileRecoveryAdapter(backing)
        if (!release) return V4_WAL_STRUCTURE_MANUAL
        releaseMobileReservation = release
      }
      const route = await this.inspectFencedReencryptionIndexRoute()
      assertOwner()
      if (route.observation !== "destination-shadow-diagnostic-only"
        && route.observation !== "source-settings-pending") return V4_WAL_STRUCTURE_MANUAL
      const markerText = await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH)
      assertOwner()
      const marker: unknown = JSON.parse(markerText)
      const runId = (marker as { runId?: unknown } | null)?.runId
      if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(runId)) {
        return V4_WAL_STRUCTURE_MANUAL
      }
      const candidatePath = V4_INDEX_ROOT + "-rekey-cutover-candidate-" + runId + "/contract.json"
      const contractText = await this.adapter.read(candidatePath)
      assertOwner()
      const contract = decodeV4ReencryptionCutoverCandidateManifest(contractText)
      const id = contract.identity
      const physicalRepo = source.owner + "/" + source.repo + "#"
      if (id.runId !== runId || !id.sourceRepoId.startsWith(physicalRepo)
        || !id.backupRepoId.startsWith(physicalRepo)
        || !id.destinationRepoId.startsWith(physicalRepo)) return V4_WAL_STRUCTURE_MANUAL
      const layout = await planV4PluginPrivateWalLocation({ configDir, pluginId, runId })
      assertOwner()
      const slots = [layout.journalRoot + "/slot-0.json", layout.journalRoot + "/slot-1.json"]
      const doubleRead = async (reader: Pick<V4LocalIndexAdapter, "read" | "exists">) => {
        const values: string[] = []
        for (const slot of slots) {
          assertOwner()
          if (!(await reader.exists(slot))) throw Error("Re-encryption WAL slot missing.")
          const text = await reader.read(slot)
          assertOwner()
          if (typeof text !== "string" || !text.length || text.length > 2 * 1024 * 1024) {
            throw Error("Re-encryption WAL slot malformed or oversized.")
          }
          values.push(text)
        }
        for (const [i, slot] of slots.entries()) {
          assertOwner()
          if (await reader.read(slot) !== values[i]) {
            throw Error("Re-encryption WAL slot changed between reads.")
          }
          assertOwner()
        }
      }
      const recheck = async () => {
        assertOwner()
        const again = await this.inspectFencedReencryptionIndexRoute()
        assertOwner()
        if (again.observation !== route.observation
          || again.diagnosticIndexRoot !== route.diagnosticIndexRoot
          || await this.adapter.read(V4_REENCRYPTION_RUNTIME_ROUTE_PATH) !== markerText
          || await this.adapter.read(candidatePath) !== contractText) {
          throw Error("Re-encryption WAL route changed during readback.")
        }
        assertOwner()
      }
      if (desktop) {
        if (typeof backing.getFullPath !== "function") return V4_WAL_STRUCTURE_MANUAL
        const reader = await openV4DesktopPluginWalForRecovery({
          adapter: backing as typeof backing & { getFullPath(path: string): string },
          configDir, pluginId, runId, assertLiveOwner: assertOwner,
        })
        try {
          await reader.assertExclusiveStageLease()
          await doubleRead(reader.adapter)
          await reader.assertBestEffortCheckpoint()
          await recheck()
        } finally {
          await reader.release()
        }
      } else {
        const reader = await openV4MobilePluginWalForRecovery({
          adapter: backing, configDir, pluginId, runId, assertLiveOwner: assertOwner,
        })
        await doubleRead(reader.adapter)
        await recheck()
      }
      assertOwner()
      return Object.freeze({
        ...V4_WAL_STRUCTURE_BASE,
        observation: "existing-wal-structure-observed-untrusted" as const,
      })
    } catch {
      return V4_WAL_STRUCTURE_MANUAL
    } finally {
      releaseMobileReservation?.()
    }
  }

  /** Read local Destination Shadow for Manual Recovery, not as a Sync writer. */
  async readFencedReencryptionDestinationIndexForRecovery(): Promise<V4LocalIndex | null> {
    this.assertNotDisposed()
    const vault = this.plugin.app.vault
    const backing = this.indexAdapterBacking
    const nativeReader = backing as Pick<V4LocalIndexAdapter, "read" | "exists" | "stat"> | undefined
    const nativeRead = nativeReader?.read
    const nativeExists = nativeReader?.exists
    const nativeStat = nativeReader?.stat
    const configDir = vault.configDir
    const pluginId = this.plugin.manifest.id
    const settings = this.plugin.settings
    const generation = this.credentialGeneration
    const syncGeneration = this.coordinator.syncExecutionGeneration
    const settingsSaveGeneration = this.plugin.settingsSaveGeneration
    const secretStorage = this.plugin.app.secretStorage
    const getSecret = secretStorage.getSecret
    const loadData = this.plugin.loadData
    const source = {
      owner: settings?.githubOwner, repo: settings?.githubRepo,
      branch: settings?.githubBranch, token: settings?.githubToken,
      tokenSecretId: settings?.githubTokenSecretId,
      passphraseSecretId: settings?.encryptionPassphraseSecretId,
      mode: settings?.encryptionMode,
    }
    const stillOwned = () => !this.disposed && !!backing
      && this.plugin.app.vault === vault && vault.adapter === backing
      && this.indexAdapterBacking === backing && vault.configDir === configDir
      && nativeReader?.read === nativeRead && nativeReader?.exists === nativeExists
      && nativeReader?.stat === nativeStat
      && this.plugin.manifest.id === pluginId && this.plugin.settings === settings
      && this.credentialGeneration === generation
      && this.coordinator.syncExecutionGeneration === syncGeneration
      && this.plugin.settingsSaveGeneration === settingsSaveGeneration
      && this.plugin.app.secretStorage === secretStorage
      && secretStorage.getSecret === getSecret && this.plugin.loadData === loadData
      && settings?.githubOwner === source.owner && settings?.githubRepo === source.repo
      && settings?.githubBranch === source.branch && settings?.githubToken === source.token
      && settings?.githubTokenSecretId === source.tokenSecretId
      && settings?.encryptionPassphraseSecretId === source.passphraseSecretId
      && settings?.encryptionMode === source.mode
      && !this.plugin.isSyncInProgress && !this.plugin.isSettingsSaveInProgress?.()
      && !this.coordinator.isSyncing && this.coordinator.pendingCount === 0
      && !this.debounceRunActive && this.recentlyStagedPaths.size === 0
    if (!stillOwned()) return null
    const observed = await this.inspectFencedReencryptionIndexRoute()
    if (!stillOwned() || observed.observation !== "destination-shadow-diagnostic-only"
      || !observed.diagnosticIndexRoot) return null
    const root = observed.diagnosticIndexRoot
    const candidate = await loadV4LocalIndex(this.adapter, root)
    if (!stillOwned()) return null
    const after = await this.inspectFencedReencryptionIndexRoute()
    if (!stillOwned() || after.observation !== "destination-shadow-diagnostic-only"
      || after.diagnosticIndexRoot !== root) return null
    return candidate
  }

  async assertReencryptionSettingsSaveAllowed(proposed?: FastSync["settings"]): Promise<void> {
    // Check the backing before probing the active route: the wrapper follows
    // the live Vault adapter, which may have disappeared or been replaced.
    const assertBacking = () => {
      if (this.disposed || this.reencryptionFencePending || !this.indexAdapterBacking
        || this.plugin.app.vault.adapter !== this.indexAdapterBacking) throw new V4ReencryptionSyncFencedError()
    }
    let active = false
    try {
      assertBacking()
      if (proposed) {
        const exists = await this.adapter.exists(V4_INSTALLED_ACTIVE_ROUTE_PATH)
        if (exists !== true && exists !== false) throw new V4ReencryptionSyncFencedError()
        active = exists
      }
      assertBacking()
    } catch { throw new V4ReencryptionSyncFencedError() }
    // Only the existing Settings transaction may save safe preferences on a
    // fully activated route; never permit a credential or scope replacement.
    if (proposed && active) {
      try {
        const current = this.plugin.settings
        const github = this.plugin.githubClient
        const generation = this.credentialGeneration
        const saveGeneration = this.plugin.settingsSaveGeneration
        const currentSnapshot = JSON.stringify(current)
        const proposedSnapshot = JSON.stringify(proposed)
        if (this.disposed || this.reencryptionFencePending || !github
          || this.coordinator.isSyncing || this.plugin.isSyncInProgress
          || this.plugin.isSettingsSaveInProgress?.() !== true
          || protectedV4InstalledSettings({ settings: current }) !== protectedV4InstalledSettings({ settings: proposed })) throw new V4ReencryptionSyncFencedError()
        const loaded = await this.loadConfiguredRemoteConfig(github, this.repoId(current))
        if (!loaded || loaded.config.mode !== "encrypted") throw new V4ReencryptionSyncFencedError()
        const keyring = await this.keyringForConfig(loaded.config, current.encryptionPassphrase, undefined, generation)
        assertBacking()
        if (this.plugin.settings !== current || this.plugin.settingsSaveGeneration !== saveGeneration
          || JSON.stringify(current) !== currentSnapshot || JSON.stringify(proposed) !== proposedSnapshot) throw new V4ReencryptionSyncFencedError()
        await this.resolveInstalledSyncIndexRoot({
          settings: { ...current }, github, config: loaded.config, keyring,
          credentialGeneration: generation, operation: "normal", settingsSaveCandidate: proposed,
        })
        return
      } catch { throw new V4ReencryptionSyncFencedError() }
    }
    if (this.disposed || this.reencryptionSyncFenced || this.reencryptionFencePending
      || !this.indexAdapterBacking
      || this.plugin.app.vault.adapter !== this.indexAdapterBacking) {
      throw new V4ReencryptionSyncFencedError()
    }
    await assertV4ReencryptionSyncFenceClear(this.adapter)
    if (this.disposed || this.reencryptionSyncFenced || this.reencryptionFencePending
      || !this.indexAdapterBacking
      || this.plugin.app.vault.adapter !== this.indexAdapterBacking) {
      throw new V4ReencryptionSyncFencedError()
    }
  }

  private async keyringForConfig(config: V4RemoteConfig, passphrase: string, signal?: AbortSignal, generation = this.credentialGeneration): Promise<V4Keyring> {
    if (config.mode !== "encrypted" || !config.kdfParams) throw new Error("V4 encrypted keyring requires KDF parameters.")
    throwIfV4Aborted(signal)
    const keyring = await this.keyringCache.get({
      repoId: config.repoId,
      salt: config.kdfParams.salt,
      iterations: config.kdfParams.iterations,
      mode: config.mode,
      credentialGeneration: generation,
    }, async () => {
      throwIfV4Aborted(signal)
      const derived = await deriveV4Keyring({
        passphrase,
        repoId: config.repoId,
        salt: fromBase64Url(config.kdfParams!.salt),
        iterations: config.kdfParams!.iterations,
      })
      throwIfV4Aborted(signal)
      return derived
    })
    throwIfV4Aborted(signal)
    return keyring
  }

  /**
   * Read-only factory bound to live scope/queue/editor state and real
   * Desktop filesystem or Mobile DataAdapter inventory. Mobile cannot
   * establish an OS-wide file lock or prove symlink/physical-snapshot safety.
   * Both return non-authorizing parity evidence; no migration is started.
   */
  createReencryptionInitiatorLocalReader(
    assertExclusiveInitiatorLease: () => Promise<void>,
  ): V4InitiatorLocalReader {
    this.assertNotDisposed()
    if (Platform.isDesktopApp === true
      && (!this.desktopVaultRoot || !this.platformIo.capabilities.boundedRead
        || !this.platformIo.capabilities.recoveryStagedCommit || this.uncVault)) {
      throw new Error("Re-encryption live initiating-vault parity requires a verified local Desktop filesystem.")
    }
    if (typeof assertExclusiveInitiatorLease !== "function") {
      throw new Error("Re-encryption initiating-vault parity requires a real exclusive WAL lease.")
    }
    if (this.coordinator.isSyncing || this.plugin.isSyncInProgress) {
      throw new Error("Re-encryption initiating-vault reader cannot start while Sync is active.")
    }
    const initial = { ...this.plugin.settings }
    const generation = this.credentialGeneration
    const settingsSaveGeneration = this.plugin.settingsSaveGeneration
    const syncGeneration = this.coordinator.syncExecutionGeneration
    const initialVault = this.plugin.app.vault
    const sourceScope = {
      configDir: initialVault.configDir || ".obsidian",
      pluginId: this.plugin.manifest.id,
      ignorePathRegex: initial.ignorePathRegex,
      syncObsidianConfig: initial.syncObsidianConfig,
      syncBookmarks: initial.syncBookmarks,
      syncPlugins: initial.syncPlugins,
    }
    const assertConnection = async () => {
      this.assertNotDisposed()
      const latest = this.plugin.settings
      if (this.credentialGeneration !== generation
        || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
        || latest.githubOwner !== initial.githubOwner || latest.githubRepo !== initial.githubRepo
        || latest.githubBranch !== initial.githubBranch || latest.githubToken !== initial.githubToken
        || latest.encryptionMode !== initial.encryptionMode
        || latest.encryptionPassphrase !== initial.encryptionPassphrase
        || latest.encryptionPassphraseSecretId !== initial.encryptionPassphraseSecretId
        || latest.githubTokenSecretId !== initial.githubTokenSecretId
        || latest.vault !== initial.vault
        || latest.ignorePathRegex !== initial.ignorePathRegex
        || latest.syncObsidianConfig !== initial.syncObsidianConfig
        || latest.syncBookmarks !== initial.syncBookmarks
        || latest.syncPlugins !== initial.syncPlugins
        || this.plugin.app.vault !== initialVault
        || (this.plugin.app.vault.configDir || ".obsidian") !== sourceScope.configDir
        || this.plugin.manifest.id !== sourceScope.pluginId
        || this.plugin.app.vault.adapter !== this.indexAdapterBacking) {
        throw new Error("Re-encryption source connection, Vault identity or local Sync scope changed.")
      }
    }
    const guards = {
      scope: sourceScope,
      assertExclusiveInitiatorLease,
      assertIdleAndNoPendingEdits: async () => {
        this.assertNotDisposed()
        if (this.coordinator.syncExecutionGeneration !== syncGeneration) {
          throw new Error("Re-encryption source Sync started since the initiating reader was created.")
        }
        if (this.coordinator.isSyncing || this.coordinator.pendingCount > 0
          || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
          || this.debounceRunActive || this.recentlyStagedPaths.size > 0) {
          throw new Error("Re-encryption source Sync, Settings save or pending local mutations are not idle.")
        }
      },
      assertSourceConfigurationUnchanged: assertConnection,
      listOpenEditorPaths: async () => {
        const workspace = this.plugin.app.workspace
        if (!workspace || typeof workspace.iterateAllLeaves !== "function") {
          throw new Error("Re-encryption cannot prove that Obsidian editors are closed.")
        }
        const open = new Set<string>()
        const activeEditor = workspace.activeEditor
        const active = activeEditor?.file?.path
        if (activeEditor && !active) {
          throw new Error("Re-encryption cannot prove an unsaved active editor is closed.")
        }
        if (active) open.add(active)
        let unboundMarkdownEditor = false
        workspace.iterateAllLeaves(leaf => {
          const view = leaf.view as {
            file?: { path?: string }
            getViewType?: () => string
          } | undefined
          const file = view?.file?.path
          if (file) open.add(file)
          // A new unsaved Markdown tab can have no TFile/path, so physical
          // vault inventory cannot see its contents. Refuse the migration
          // preflight instead of falsely claiming there are no open editors.
          if (view?.getViewType?.() === "markdown" && !file) {
            unboundMarkdownEditor = true
          }
        })
        if (unboundMarkdownEditor) {
          throw new Error("Re-encryption cannot prove an unsaved Markdown editor is closed.")
        }
        return [...open]
      },
    }
    if (Platform.isDesktopApp === true) {
      return createV4DesktopInitiatorLocalReader({
        ...guards, rootAbsolute: this.desktopVaultRoot!,
      })
    }
    return createV4MobileInitiatorLocalReader({
      ...guards, adapter: this.plugin.app.vault.adapter,
    })
  }

  get isSyncing(): boolean { return this.coordinator.isSyncing }
  get syncExecutionGeneration(): number { return this.coordinator.syncExecutionGeneration }
  get pendingCount(): number { return this.coordinator.pendingCount }

  /**
   * Internal D174 preflight only. No Wizard Run/remote mutation or local
   * cutover is started here. Failure keeps this runtime paused until restart.
   */
  async armReencryptionSyncFence(input: {
    readonly runId: string
    readonly destinationRepoId: string
    readonly assertExclusiveInitiatorLease: () => Promise<void>
  }): Promise<V4ReencryptionSyncFenceReport> {
    this.assertNotDisposed()
    const originalSettings = this.plugin.settings
    const originalVault = this.plugin.app.vault
    const originalConfigDir = originalVault.configDir || ".obsidian"
    const originalPluginId = this.plugin.manifest.id
    const initial = { ...originalSettings }
    if (this.uncVault || !this.indexAdapterBacking
      || this.plugin.app.vault.adapter !== this.indexAdapterBacking
      || initial.encryptionMode !== "encrypted"
      || !initial.encryptionPassphraseSecretId
      || !initial.githubOwner || !initial.githubRepo
      || !initial.vault || typeof input?.assertExclusiveInitiatorLease !== "function") {
      throw new Error("Re-encryption Sync fence requires configured encrypted Source and exclusive lease.")
    }
    if (this.coordinator.isSyncing || this.coordinator.pendingCount !== 0
      || this.debounceRunActive || this.recentlyStagedPaths.size > 0
      || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()) {
      throw new Error("Re-encryption requires no active, pending or staged Sync work.")
    }
    const originalGeneration = this.credentialGeneration
    const originalSyncGeneration = this.coordinator.syncExecutionGeneration
    const originalMobile = Platform.isDesktopApp !== true
    // Pin the caller's migration identity and lease function before ANY await.
    // The input object can be mutated by the caller while disk I/O is pending.
    const runId = input.runId
    const destinationRepoId = input.destinationRepoId
    const initiatorLease = input.assertExclusiveInitiatorLease
    const sourceRepoId = this.repoId(initial)
    const assertPinned = () => {
      this.assertNotDisposed()
      const now = this.plugin.settings
      if (input.runId !== runId || input.destinationRepoId !== destinationRepoId
        || input.assertExclusiveInitiatorLease !== initiatorLease
        || this.plugin.settings !== originalSettings
        || this.plugin.app.vault !== originalVault
        || (originalVault.configDir || ".obsidian") !== originalConfigDir
        || this.plugin.manifest.id !== originalPluginId
        || this.plugin.app.vault.adapter !== this.indexAdapterBacking
        || this.credentialGeneration !== originalGeneration
        || (Platform.isDesktopApp !== true) !== originalMobile
        || now.githubOwner !== initial.githubOwner || now.githubRepo !== initial.githubRepo
        || now.githubBranch !== initial.githubBranch || now.githubToken !== initial.githubToken
        || now.encryptionMode !== initial.encryptionMode
        || now.encryptionPassphrase !== initial.encryptionPassphrase
        || now.encryptionPassphraseSecretId !== initial.encryptionPassphraseSecretId
        || now.githubTokenSecretId !== initial.githubTokenSecretId || now.vault !== initial.vault
        || now.ignorePathRegex !== initial.ignorePathRegex
        || now.syncObsidianConfig !== initial.syncObsidianConfig
        || now.syncBookmarks !== initial.syncBookmarks
        || now.syncPlugins !== initial.syncPlugins
        || this.debounceRunActive || this.recentlyStagedPaths.size > 0
        || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()) {
        throw new Error("Re-encryption Source or Sync status changed; Manual Recovery required.")
      }
    }
    // Mobile must refuse unsupported included file sizes BEFORE the one-way
    // Sync reservation, persisted fence write or watch shutdown. This scan
    // checks only physical metadata and is not an authenticated parity proof.
    // Sync can run while this read-only scan awaits, so pin the generation
    // and recheck the Source, lease and pending edits at every I/O boundary.
    if (originalMobile) {
      const assertPreFenceStable = async () => {
        assertPinned()
        if (this.coordinator.syncExecutionGeneration !== originalSyncGeneration
          || this.coordinator.isSyncing || this.coordinator.pendingCount !== 0) {
          throw new Error("Re-encryption Mobile preflight lost the idle Sync generation.")
        }
        await initiatorLease()
        assertPinned()
        if (this.coordinator.syncExecutionGeneration !== originalSyncGeneration
          || this.coordinator.isSyncing || this.coordinator.pendingCount !== 0) {
          throw new Error("Re-encryption Mobile preflight lost the idle Sync generation.")
        }
      }
      await inspectV4MobileReencryptionFileSizePreflight({
        adapter: originalVault.adapter,
        scope: {
          configDir: originalConfigDir, pluginId: originalPluginId,
          ignorePathRegex: initial.ignorePathRegex,
          syncObsidianConfig: initial.syncObsidianConfig,
          syncBookmarks: initial.syncBookmarks, syncPlugins: initial.syncPlugins,
        },
        assertPreviewStable: assertPreFenceStable,
      })
      await assertPreFenceStable()
    }
    // Desktop reserves synchronously before its first await. Mobile reserves
    // only after the read-only capability scan has passed without Sync drift.
    const assertQuiescent = this.coordinator.reserveReencryptionQuiescence()
    this.reencryptionFencePending = true
    try {
      assertPinned()
      const report = await armV4ReencryptionSyncFence({
        adapter: this.adapter, runId, sourceRepoId,
        destinationRepoId,
        assertExclusiveInitiatorLease: async () => {
          assertQuiescent()
          assertPinned()
          await initiatorLease()
          assertQuiescent()
          assertPinned()
        },
      })
      assertQuiescent()
      assertPinned()
      this.armedReencryptionInitiator = Object.freeze({
        runId, sourceRepoId, destinationRepoId,
        assertExclusiveInitiatorLease: initiatorLease,
        assertPinned, assertQuiescent,
      })
      return report
    } finally {
      // Even an ambiguous mkdir/write response must not restart Sync here.
      this.reencryptionSyncFenced = true
      this.reencryptionFencePending = false
      try {
        this.plugin.disableWatch?.()
      } catch (error) {
        // A failed final watch shutdown cannot leave a write-capable session.
        this.armedReencryptionInitiator = undefined
        throw error
      }
    }
  }
  /**
   * D244/D245: only the same live Runtime that armed D173 may author WAL.
   * This authority is transient and never restored from a persisted Fence.
   */
  private reencryptionWalOwner() {
    this.assertNotDisposed()
    const session = this.armedReencryptionInitiator
    const backing = this.indexAdapterBacking
    const vault = this.plugin.app.vault
    const desktop = Platform.isDesktopApp === true
    if (!session || !this.reencryptionSyncFenced || this.reencryptionFencePending
      || !backing || vault.adapter !== backing) {
      throw Error("Re-encryption WAL requires this live initiating Runtime and its persisted Fence.")
    }
    const settings = this.plugin.settings
    const configDir = vault.configDir || ".obsidian"
    const pluginId = this.plugin.manifest.id
    const assertLiveOwner = () => {
      this.assertNotDisposed()
      if (this.armedReencryptionInitiator !== session
        || !this.reencryptionSyncFenced || this.reencryptionFencePending
        || this.plugin.app.vault !== vault || vault.adapter !== backing
        || this.plugin.settings !== settings
        || (vault.configDir || ".obsidian") !== configDir
        || this.plugin.manifest.id !== pluginId
        || (Platform.isDesktopApp === true) !== desktop
        || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()) {
        throw Error("Re-encryption WAL initiating owner changed; Manual Recovery required.")
      }
      session.assertQuiescent()
      session.assertPinned()
    }
    const assertExclusiveInitiatorLease = async () => {
      assertLiveOwner()
      await session.assertExclusiveInitiatorLease()
      assertLiveOwner()
    }
    assertLiveOwner()
    return {
      session, vault, backing, configDir, pluginId,
      assertLiveOwner, assertExclusiveInitiatorLease,
    }
  }

  /**
   * Desktop-only internal authoring. Not invoked by the installed Wizard.
   * Still requires actual persisted Sync Fence and create-only Node WAL lock.
   */
  async openNewReencryptionDesktopWalForArmedRun(): Promise<V4DesktopPluginWalWriter> {
    if (Platform.isDesktopApp !== true || this.uncVault) {
      throw Error("Re-encryption Desktop WAL requires a local Desktop Vault.")
    }
    const owner = this.reencryptionWalOwner()
    const adapter = owner.vault.adapter as typeof owner.vault.adapter & {
      getFullPath?: (path: string) => string
    }
    if (typeof adapter?.getFullPath !== "function") {
      throw Error("Re-encryption Desktop WAL requires the native Obsidian path resolver.")
    }
    return openV4NewDesktopPluginWalWriter({
      adapter: adapter as typeof adapter & { getFullPath(path: string): string },
      configDir: owner.configDir, pluginId: owner.pluginId, runId: owner.session.runId,
      fenceAdapter: this.adapter,
      sourceRepoId: owner.session.sourceRepoId,
      destinationRepoId: owner.session.destinationRepoId,
      assertLiveOwner: owner.assertLiveOwner,
      assertExclusiveInitiatorLease: owner.assertExclusiveInitiatorLease,
      assertSyncFenceArmed: async () => { owner.assertLiveOwner() },
    })
  }

  /**
   * D245: internal Mobile best-effort WAL writer. No OS lock, atomic rename,
   * durable write, auto-resume or Cutover permission. Not used by Wizard Run.
   */
  async openNewReencryptionMobileWalForArmedRun(): Promise<V4MobilePluginWalWriter> {
    if (Platform.isDesktopApp === true) {
      throw Error("Re-encryption Mobile WAL requires Obsidian Mobile.")
    }
    const owner = this.reencryptionWalOwner()
    const adapter = owner.vault.adapter
    if (!adapter || typeof adapter.stat !== "function"
      || typeof adapter.list !== "function" || typeof adapter.read !== "function"
      || typeof adapter.write !== "function" || typeof adapter.mkdir !== "function") {
      throw Error("Re-encryption Mobile WAL requires a complete native Vault Adapter.")
    }
    return openV4NewMobilePluginWalWriter({
      adapter,
      configDir: owner.configDir, pluginId: owner.pluginId, runId: owner.session.runId,
      fenceAdapter: this.adapter,
      sourceRepoId: owner.session.sourceRepoId,
      destinationRepoId: owner.session.destinationRepoId,
      assertLiveOwner: owner.assertLiveOwner,
      assertExclusiveInitiatorLease: owner.assertExclusiveInitiatorLease,
      assertSyncFenceArmed: async () => { owner.assertLiveOwner() },
    })
  }

  /**
   * D412: Internal fenced pre-cutover Desktop rehearsal from immutable Source
   * through verified Backup, staging, isolated scratch restore, orphan
   * candidate and full Destination publication WITHOUT Settings/Index Cutover.
   */
  async runFencedReencryptionPreCutoverRehearsal(input: {
    readonly runId: string
    readonly backupBranch: string
    readonly destinationBranch: string
    readonly newPassphrase: string
    readonly requestedIterations: number
    readonly acknowledgement: "accept-best-effort-power-loss-recovery-risk"
    readonly assertExclusiveInitiatorLease: () => Promise<void>
    readonly createGitHubClient?: ((branch: string) => GitHubClient) | undefined
    readonly prepareShadowIndex?: boolean | undefined
    readonly stageDestinationSecret?: boolean | undefined
    readonly newSalt?: Uint8Array | undefined
    readonly createdAt?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly onPhase?: ((phase: V4InstalledRehearsalPhase) => void | Promise<void>) | undefined
  }): Promise<V4InstalledPreCutoverRehearsalReport> {
    this.assertNotDisposed()
    if (Platform.isDesktopApp !== true || this.uncVault || !this.desktopVaultRoot) {
      throw new Error("Re-encryption pre-cutover Desktop rehearsal requires a local Desktop Vault.")
    }
    const settings = this.plugin.settings
    const vault = this.plugin.app.vault
    const backing = this.indexAdapterBacking
    if (!backing || vault.adapter !== backing
      || settings.encryptionMode !== "encrypted" || !settings.encryptionPassphrase
      || !settings.githubOwner || !settings.githubRepo || !settings.githubBranch
      || !settings.githubToken || !settings.vault) {
      throw new Error("Re-encryption pre-cutover rehearsal requires an encrypted GitHub connection.")
    }
    const configDir = vault.configDir || ".obsidian"
    const pluginId = this.plugin.manifest.id
    if (!/^[A-Za-z0-9_-]{8,128}$/u.test(input.runId)) {
      throw new Error("Re-encryption pre-cutover rehearsal requires a valid run ID.")
    }
    await planV4PluginPrivateWalLocation({ configDir, pluginId, runId: input.runId })
    const scratchRelRoot = `${configDir}/plugins/${pluginId}/rekey-scratch-${input.runId}`
    const adapterWithFullPath = backing as typeof backing & { getFullPath?: (path: string) => string }
    if (typeof adapterWithFullPath.getFullPath !== "function") {
      throw new Error("Re-encryption Desktop rehearsal requires native path resolution.")
    }
    const scratchAbsRoot = adapterWithFullPath.getFullPath(scratchRelRoot)
    const [fs, nodePath] = typeof exports === "object" && typeof require === "function"
      ? [require("node:fs/promises") as typeof import("node:fs/promises"), require("node:path") as typeof import("node:path")]
      : await Promise.all([import("node:fs/promises"), import("node:path")])
    const initialCredentialGen = this.credentialGeneration
    const initialSettingsSaveGen = this.plugin.settingsSaveGeneration
    const initialSyncGen = this.coordinator.syncExecutionGeneration
    const initialSnapshot = {
      owner: settings.githubOwner,
      repo: settings.githubRepo,
      branch: settings.githubBranch,
      token: settings.githubToken,
      tokenSecretId: settings.githubTokenSecretId,
      passphrase: settings.encryptionPassphrase,
      passphraseSecretId: settings.encryptionPassphraseSecretId,
      deviceId: settings.vault,
      mode: settings.encryptionMode,
      ignorePathRegex: settings.ignorePathRegex,
      syncObsidianConfig: settings.syncObsidianConfig,
      syncBookmarks: settings.syncBookmarks,
      syncPlugins: settings.syncPlugins,
    }
    const assertRuntimeOwner = () => {
      this.assertNotDisposed()
      const current = this.plugin.settings
      if (this.indexAdapterBacking !== backing
        || this.credentialGeneration !== initialCredentialGen
        || this.plugin.settingsSaveGeneration !== initialSettingsSaveGen
        || this.coordinator.syncExecutionGeneration !== initialSyncGen
        || this.coordinator.isSyncing || this.coordinator.pendingCount !== 0
        || this.debounceRunActive || this.recentlyStagedPaths.size !== 0
        || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
        || this.plugin.settings !== settings || this.plugin.app.vault !== vault
        || vault.adapter !== backing || (vault.configDir || ".obsidian") !== configDir
        || this.plugin.manifest.id !== pluginId
        || current.githubOwner !== initialSnapshot.owner
        || current.githubRepo !== initialSnapshot.repo
        || current.githubBranch !== initialSnapshot.branch
        || current.githubToken !== initialSnapshot.token
        || current.githubTokenSecretId !== initialSnapshot.tokenSecretId
        || current.encryptionPassphrase !== initialSnapshot.passphrase
        || current.encryptionPassphraseSecretId !== initialSnapshot.passphraseSecretId
        || current.vault !== initialSnapshot.deviceId
        || current.encryptionMode !== initialSnapshot.mode
        || current.ignorePathRegex !== initialSnapshot.ignorePathRegex
        || current.syncObsidianConfig !== initialSnapshot.syncObsidianConfig
        || current.syncBookmarks !== initialSnapshot.syncBookmarks
        || current.syncPlugins !== initialSnapshot.syncPlugins) {
        throw new Error("Re-encryption pre-cutover rehearsal lost live plugin ownership.")
      }
    }
    const stageDestinationSecret = input.stageDestinationSecret === true
    const storage = this.plugin.app.secretStorage
    const assertSecretOwner = () => {
      assertRuntimeOwner()
      if (this.plugin.app.secretStorage !== storage) throw Error("Re-encryption SecretStorage owner changed.")
    }
    if (stageDestinationSecret && (input.prepareShadowIndex !== true || !initialSnapshot.passphraseSecretId
      || !initialSnapshot.tokenSecretId || initialSnapshot.passphraseSecretId === initialSnapshot.tokenSecretId
      || storage.getSecret(initialSnapshot.passphraseSecretId) !== initialSnapshot.passphrase
      || storage.getSecret(initialSnapshot.tokenSecretId) !== initialSnapshot.token)) {
      throw Error("Re-encryption requires existing Source SecretStorage custody and Shadow staging.")
    }
    const assertScratchInsideVault = async () => {
      const resolvedVault = await fs.realpath(this.desktopVaultRoot!)
      const resolvedScratch = await fs.realpath(scratchAbsRoot)
      const rel = nodePath.relative(resolvedVault, resolvedScratch)
      if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel)) {
        throw new Error("Re-encryption scratch directory escaped the local Vault root.")
      }
      const info = await fs.lstat(scratchAbsRoot)
      if (!info.isDirectory() || info.isSymbolicLink()
        || nodePath.resolve(resolvedScratch).toLowerCase() !== nodePath.resolve(scratchAbsRoot).toLowerCase()) {
        throw new Error("Re-encryption scratch directory is not an isolated real directory.")
      }
    }
    const createClient = input.createGitHubClient ?? ((branch: string) => new GitHubClient({
      token: initialSnapshot.token,
      owner: initialSnapshot.owner,
      repo: initialSnapshot.repo,
      branch,
    }))
    return runV4InstalledPreCutoverRehearsal({
      runId: input.runId,
      owner: initialSnapshot.owner,
      repo: initialSnapshot.repo,
      sourceBranch: initialSnapshot.branch,
      backupBranch: input.backupBranch,
      destinationBranch: input.destinationBranch,
      oldPassphrase: initialSnapshot.passphrase,
      newPassphrase: input.newPassphrase,
      requestedIterations: input.requestedIterations,
      deviceId: initialSnapshot.deviceId,
      acknowledgement: input.acknowledgement,
      assertExclusiveInitiatorLease: input.assertExclusiveInitiatorLease,
      createGitHubClient: createClient,
      shadowAdapter: input.prepareShadowIndex === true ? this.adapter : undefined,
      secretOwner: stageDestinationSecret ? {
        storage, sourcePassphraseSecretId: initialSnapshot.passphraseSecretId,
        githubTokenSecretId: initialSnapshot.tokenSecretId, oldPassphrase: initialSnapshot.passphrase,
        token: initialSnapshot.token, assertOwner: assertSecretOwner,
      } : undefined,
      newSalt: input.newSalt,
      createdAt: input.createdAt,
      signal: input.signal,
      onPhase: input.onPhase,
      runtimeOwner: {
        assertOwnerStillValid: assertRuntimeOwner,
        armFenceAndOpenWal: async ({ runId, destinationRepoId, assertExclusiveInitiatorLease }) => {
          await this.armReencryptionSyncFence({
            runId,
            destinationRepoId,
            assertExclusiveInitiatorLease,
          })
          const wal = await this.openNewReencryptionDesktopWalForArmedRun()
          const initiatorReader = this.createReencryptionInitiatorLocalReader(() => wal.assertExclusiveStageLease())
          if (await fs.lstat(scratchAbsRoot).then(() => true, () => false)) {
            throw new Error("Pre-existing Re-encryption scratch directory requires Manual Recovery.")
          }
          await fs.mkdir(scratchAbsRoot)
          await assertScratchInsideVault()
          const scratch = createRuntimeStagingStore(this.platformIo, scratchRelRoot)
          return {
            wal,
            initiatorReader,
            scratch,
            assertScratchIsIsolated: async () => {
              assertRuntimeOwner()
              this.reencryptionWalOwner()
              await assertScratchInsideVault()
            },
            cleanupScratch: async () => {
              assertRuntimeOwner()
              await assertScratchInsideVault()
              await fs.rm(scratchAbsRoot, { recursive: true, force: true })
            },
          }
        },
      },
    })
  }

  /**
   * D412: Read-only post-restart recovery verification for a fenced
   * pre-cutover rehearsal (before Cutover route or Settings changes).
   */
  async inspectFencedReencryptionPreCutoverRecovery(input: {
    readonly runId: string
    readonly backupBranch: string
    readonly destinationBranch: string
    readonly pinnedSourceCommitSha: string
    readonly sourceTreeSha: string
    readonly destinationCommitSha: string
    readonly destinationTreeSha: string
    readonly expectedFinalWalGeneration: number
    readonly verifyShadowIndex?: boolean | undefined
    readonly recoverStagedSecret?: boolean | undefined
    /** Fresh local physical parity and current Source ref, without activation. */
    readonly verifyPhysicalVault?: boolean | undefined
    readonly expectedFileCount: number
    readonly expectedPlaintextBytes: string
    readonly newPassphrase?: string | undefined
    readonly expectedPhysicalRepositoryId: number
    readonly defaultBranch: string
    readonly createGitHubClient?: ((branch: string) => GitHubClient) | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<V4InstalledPreCutoverRecoveryReport> {
    return this.recoverInstalledPreCutover(input, false)
  }

  /** Discover only nonsecret routing hints from disk. The existing owner-bound
   * recovery scope must authenticate the encrypted receipt before returning
   * verified results or repairing a missing secret. No caller-supplied refs. */
  private async discoverInstalledStagedRecovery() {
    this.assertNotDisposed()
    const settings = this.plugin.settings
    const adapter = this.adapter
    const sourceRepoId = `${settings.githubOwner}/${settings.githubRepo}#${settings.githubBranch}`
    const deviceId = settings.vault
    const credentialGeneration = this.credentialGeneration
    const settingsSaveGeneration = this.plugin.settingsSaveGeneration
    const identity = await discoverV4InstalledSecretIdentity({ adapter, sourceRepoId, deviceId })
    const locatorDigest = await sha256Hex(utf8ToBytes(JSON.stringify(identity)))
    this.assertNotDisposed()
    if (this.adapter !== adapter || this.plugin.settings !== settings
      || this.credentialGeneration !== credentialGeneration || this.plugin.settingsSaveGeneration !== settingsSaveGeneration
      || `${settings.githubOwner}/${settings.githubRepo}#${settings.githubBranch}` !== sourceRepoId || settings.vault !== deviceId) {
      throw Error("Installed migration owner changed during discovery.")
    }
    const prefix = sourceRepoId.slice(0, sourceRepoId.indexOf("#") + 1)
    return {
      locatorDigest,
      input: {
        runId: identity.runId,
        backupBranch: identity.backupRepoId.slice(prefix.length),
        destinationBranch: identity.destinationRepoId.slice(prefix.length),
        pinnedSourceCommitSha: identity.pinnedSourceCommitSha,
        sourceTreeSha: identity.sourceTreeSha,
        destinationCommitSha: identity.destinationCommitSha,
        destinationTreeSha: identity.destinationTreeSha,
        expectedFinalWalGeneration: identity.finalWalGeneration,
        expectedFileCount: identity.verifiedFileCount,
        expectedPlaintextBytes: identity.verifiedPlaintextBytes,
        expectedPhysicalRepositoryId: identity.physicalRepositoryId,
        defaultBranch: identity.defaultBranch,
        verifyShadowIndex: true,
        recoverStagedSecret: true,
      },
    }
  }

  /** Cold-start after the Settings intent: current branch can be Destination,
   * so recover the historical Source only from the fenced, bounded hint.
   * The hint grants nothing until the frozen Backup, WAL and intent agree. */
  private async discoverInstalledSettingsRecovery() {
    this.assertNotDisposed()
    const settings = this.plugin.settings
    const snapshot = JSON.stringify(settings)
    const storage = this.plugin.app.secretStorage
    const identity = await discoverV4InstalledSettingsIntent({
      adapter: this.adapter,
      currentRepoId: this.repoId(settings), deviceId: settings.vault,
    })
    const { sourceSecretId } = identity
    if (sourceSecretId === settings.githubTokenSecretId) throw Error("Invalid historical Source key ID.")
    const oldPassphrase = storage.getSecret(sourceSecretId)
    if (!oldPassphrase || !settings.githubToken || storage.getSecret(settings.githubTokenSecretId) !== settings.githubToken
      || (this.repoId(settings) === identity.identity.sourceRepoId
        && (sourceSecretId !== settings.encryptionPassphraseSecretId || oldPassphrase !== settings.encryptionPassphrase))) throw Error("Historical Source custody unavailable.")
    const i = identity.identity
    const prefix = i.sourceRepoId.slice(0, i.sourceRepoId.indexOf("#") + 1)
    const locatorDigest = await sha256Hex(utf8ToBytes(JSON.stringify([i, identity.intentText, this.repoId(settings), settings.encryptionPassphraseSecretId])))
    this.assertNotDisposed()
    if (this.plugin.settings !== settings || JSON.stringify(settings) !== snapshot || this.plugin.app.secretStorage !== storage) throw Error("Cutover owner changed during discovery.")
    return {
      locatorDigest,
      restart: { ...identity, oldPassphrase, settings, snapshot, storage },
      input: {
        runId: i.runId, backupBranch: i.backupRepoId.slice(prefix.length),
        destinationBranch: i.destinationRepoId.slice(prefix.length),
        pinnedSourceCommitSha: i.pinnedSourceCommitSha, sourceTreeSha: i.sourceTreeSha,
        destinationCommitSha: i.destinationCommitSha, destinationTreeSha: i.destinationTreeSha,
        expectedFinalWalGeneration: i.finalWalGeneration, expectedFileCount: i.verifiedFileCount,
        expectedPlaintextBytes: i.verifiedPlaintextBytes, expectedPhysicalRepositoryId: i.physicalRepositoryId,
        defaultBranch: i.defaultBranch, verifyShadowIndex: true, recoverStagedSecret: true,
      },
    }
  }

  async inspectInstalledStagedRecoveryFromDisk(createGitHubClient?: (branch: string) => GitHubClient): Promise<{
    locatorDigest: string; report: V4InstalledPreCutoverRecoveryReport
  } | null> {
    try {
      if (await this.adapter.exists(V4_INSTALLED_CUTOVER_INTENT_PATH)) {
        const discovered = await this.discoverInstalledSettingsRecovery()
        const report = await this.recoverInstalledPreCutover({ ...discovered.input, createGitHubClient }, false, false, discovered.restart)
        return { locatorDigest: discovered.locatorDigest, report }
      }
      const discovered = await this.discoverInstalledStagedRecovery()
      const report = await this.inspectFencedReencryptionPreCutoverRecovery({ ...discovered.input, createGitHubClient })
      return { locatorDigest: discovered.locatorDigest, report }
    } catch { return null }
  }

  /** After activation, do not try to replay the frozen migration or replace
   * an evolving ordinary Sync cache with the old Shadow. Diagnostic only. */
  async inspectInstalledActiveRouteFromDisk(): Promise<V4InstalledActiveRouteObservation> {
    try {
      this.assertNotDisposed()
      if (!await this.adapter.exists(V4_INSTALLED_ACTIVE_ROUTE_PATH)) return "not-present"
      const owner = this.plugin.settings
      const settings = { ...owner }
      const github = this.plugin.githubClient
      const credentialGeneration = this.credentialGeneration
      const saveGeneration = this.plugin.settingsSaveGeneration
      const syncGeneration = this.coordinator.syncExecutionGeneration
      const idle = () => !this.disposed && this.plugin.settings === owner
        && JSON.stringify(this.plugin.settings) === JSON.stringify(settings)
        && this.plugin.githubClient === github && this.credentialGeneration === credentialGeneration
        && this.plugin.settingsSaveGeneration === saveGeneration && this.coordinator.syncExecutionGeneration === syncGeneration
        && !this.coordinator.isSyncing && !this.plugin.isSyncInProgress && !this.plugin.isSettingsSaveInProgress?.()
      if (!idle() || !github || !settings.encryptionPassphrase) return "active-route-unverified"
      const loaded = await this.loadConfiguredRemoteConfig(github, this.repoId(settings))
      if (!loaded || loaded.config.mode !== "encrypted" || !idle()) return "active-route-unverified"
      const keyring = await this.keyringForConfig(loaded.config, settings.encryptionPassphrase, undefined, credentialGeneration)
      if (!idle()) return "active-route-unverified"
      const root = await this.resolveInstalledSyncIndexRoot({
        settings, github, config: loaded.config, keyring, credentialGeneration, operation: "normal", diagnostic: true,
      })
      return idle() && root !== V4_INDEX_ROOT ? "active-route-verified" : "active-route-unverified"
    } catch (error) {
      return error instanceof V4InstalledActiveIndexRecoveryError ? "active-index-needs-manual-recovery" : "active-route-unverified"
    }
  }

  /** Read-only activation preflight from persisted identity, before or after
   * the Settings transaction. Never an activation grant or a resume action. */
  async inspectInstalledCutoverReadinessFromDisk(createGitHubClient?: (branch: string) => GitHubClient): Promise<V4InstalledPreCutoverRecoveryReport | null> {
    try {
      if (await this.readInstalledActiveRoutePresence()) return null
      const intent = await this.adapter.exists(V4_INSTALLED_CUTOVER_INTENT_PATH)
      this.assertInstalledSyncRouteBacking()
      if (intent !== true && intent !== false) return null
      if (intent) {
        const discovered = await this.discoverInstalledSettingsRecovery()
        const { settings, storage, identity } = discovered.restart
        // A recovered but not yet hydrated Destination key is not readiness.
        if (this.repoId(settings) === identity.destinationRepoId
          && (!settings.encryptionPassphrase || storage.getSecret(settings.encryptionPassphraseSecretId) !== settings.encryptionPassphrase)) return null
        if (await this.readInstalledActiveRoutePresence()) return null
        return await this.recoverInstalledPreCutover({
          ...discovered.input, verifyPhysicalVault: true, createGitHubClient,
        }, false, false, discovered.restart)
      }
      const discovered = await this.discoverInstalledStagedRecovery()
      if (await this.readInstalledActiveRoutePresence()) return null
      return await this.inspectFencedReencryptionPreCutoverRecovery({
        ...discovered.input, verifyPhysicalVault: true, createGitHubClient,
      })
    } catch { return null }
  }

  /**
   * Internal fenced Settings transaction. Explicit acknowledgement, fresh
   * disk identity and the same owner-held WAL proof as readiness. Never
   * publish to in-memory Settings or resume Sync before restart recovery.
   * Not wired to Wizard Execute until activation/recovery is complete.
   */
  async stageInstalledDestinationSettingsFromDisk(input: {
    readonly expectedLocatorDigest: string
    readonly acknowledgement: "accept-best-effort-power-loss-recovery-risk"
    readonly createGitHubClient?: ((branch: string) => GitHubClient) | undefined
  }): Promise<V4InstalledPreCutoverRecoveryReport | null> {
    try {
      if (input.acknowledgement !== "accept-best-effort-power-loss-recovery-risk"
        || !/^[a-f0-9]{64}$/u.test(input.expectedLocatorDigest)) return null
      const discovered = await this.discoverInstalledStagedRecovery()
      if (discovered.locatorDigest !== input.expectedLocatorDigest) return null
      return await this.recoverInstalledPreCutover({
        ...discovered.input, verifyPhysicalVault: true, createGitHubClient: input.createGitHubClient,
      }, false, true)
    } catch { return null }
  }

  /** Explicit activation of the exact recovered Destination, never a
   * Settings/Force override. A fresh Runtime must have hydrated its new key. */
  async activateInstalledDestinationIndexFromDisk(input: {
    readonly expectedLocatorDigest: string
    readonly acknowledgement: "accept-best-effort-power-loss-recovery-risk"
    readonly createGitHubClient?: ((branch: string) => GitHubClient) | undefined
  }): Promise<V4InstalledPreCutoverRecoveryReport | null> {
    try {
      if (input.acknowledgement !== "accept-best-effort-power-loss-recovery-risk"
        || !/^[a-f0-9]{64}$/u.test(input.expectedLocatorDigest)
        || await this.adapter.exists(V4_INSTALLED_ACTIVE_ROUTE_PATH)) return null
      const discovered = await this.discoverInstalledSettingsRecovery()
      const settings = discovered.restart.settings
      if (discovered.locatorDigest !== input.expectedLocatorDigest
        || this.repoId(settings) !== discovered.restart.identity.destinationRepoId
        || !settings.encryptionPassphrase
        || discovered.restart.storage.getSecret(settings.encryptionPassphraseSecretId) !== settings.encryptionPassphrase) return null
      return await this.recoverInstalledPreCutover({
        ...discovered.input, verifyPhysicalVault: true, createGitHubClient: input.createGitHubClient,
      }, false, false, discovered.restart, true)
    } catch { return null }
  }

  async restoreInstalledStagedSecretFromDisk(input: {
    readonly expectedLocatorDigest: string; readonly newPassphrase: string
    readonly createGitHubClient?: ((branch: string) => GitHubClient) | undefined
  }): Promise<V4InstalledPreCutoverRecoveryReport | null> {
    try {
      if (!/^[a-f0-9]{64}$/u.test(input.expectedLocatorDigest) || !input.newPassphrase) return null
      if (await this.adapter.exists(V4_INSTALLED_CUTOVER_INTENT_PATH)) {
        const discovered = await this.discoverInstalledSettingsRecovery()
        if (discovered.locatorDigest !== input.expectedLocatorDigest) return null
        return await this.recoverInstalledPreCutover({ ...discovered.input, newPassphrase: input.newPassphrase, createGitHubClient: input.createGitHubClient }, true, false, discovered.restart)
      }
      const discovered = await this.discoverInstalledStagedRecovery()
      if (discovered.locatorDigest !== input.expectedLocatorDigest) return null
      return await this.restoreFencedReencryptionStagedSecret({ ...discovered.input, newPassphrase: input.newPassphrase, createGitHubClient: input.createGitHubClient })
    } catch { return null }
  }

  /** Explicit, fenced repair of a missing staged Destination secret. No Cutover. */
  async restoreFencedReencryptionStagedSecret(input: Parameters<V4PluginRuntime["inspectFencedReencryptionPreCutoverRecovery"]>[0] & {
    readonly newPassphrase: string
  }): Promise<V4InstalledPreCutoverRecoveryReport> {
    return this.recoverInstalledPreCutover({ ...input, verifyShadowIndex: true, recoverStagedSecret: true }, true)
  }

  private async recoverInstalledPreCutover(input: Parameters<V4PluginRuntime["inspectFencedReencryptionPreCutoverRecovery"]>[0], restoreMissing: boolean, stageSettings = false, restart?: Awaited<ReturnType<V4PluginRuntime["discoverInstalledSettingsRecovery"]>>["restart"], activateIndex = false): Promise<V4InstalledPreCutoverRecoveryReport> {
    this.assertNotDisposed()
    const vault = this.plugin.app.vault
    const backing = this.indexAdapterBacking as (typeof vault.adapter & { getFullPath?: (path: string) => string }) | undefined
    const settings = this.plugin.settings
    const configDir = vault.configDir || ".obsidian"
    const pluginId = this.plugin.manifest.id
    const initialCredentialGen = this.credentialGeneration
    const initialSettingsSaveGen = this.plugin.settingsSaveGeneration
    const initialSyncGen = this.coordinator.syncExecutionGeneration
    const fullSettingsSnapshot = stageSettings || restart ? JSON.stringify(settings) : undefined
    const historicalBranch = restart ? restart.identity.sourceRepoId.split("#")[1]! : settings.githubBranch
    const historicalSecretId = restart?.sourceSecretId ?? settings.encryptionPassphraseSecretId
    const historicalPassphrase = restart?.oldPassphrase ?? settings.encryptionPassphrase
    const loadData = this.plugin.loadData
    const saveData = this.plugin.saveData
    const pinned = {
      owner: settings.githubOwner,
      repo: settings.githubRepo,
      branch: settings.githubBranch,
      token: settings.githubToken,
      tokenSecretId: settings.githubTokenSecretId,
      passphrase: settings.encryptionPassphrase,
      passphraseSecretId: settings.encryptionPassphraseSecretId,
      mode: settings.encryptionMode,
      vault: settings.vault,
    }
    const assertOwner = () => {
      this.assertNotDisposed()
      const current = this.plugin.settings
      if (Platform.isDesktopApp !== true || this.uncVault || !backing || vault.adapter !== backing
        || this.indexAdapterBacking !== backing
        || typeof backing.getFullPath !== "function"
        || this.credentialGeneration !== initialCredentialGen
        || this.plugin.settingsSaveGeneration !== initialSettingsSaveGen
        || this.coordinator.syncExecutionGeneration !== initialSyncGen
        || this.coordinator.isSyncing || this.coordinator.pendingCount !== 0
        || this.debounceRunActive || this.recentlyStagedPaths.size !== 0
        || this.plugin.isSyncInProgress || this.plugin.isSettingsSaveInProgress?.()
        || this.plugin.settings !== settings || this.plugin.app.vault !== vault
        || (vault.configDir || ".obsidian") !== configDir
        || this.plugin.manifest.id !== pluginId
        || current.githubOwner !== pinned.owner || current.githubRepo !== pinned.repo
        || current.githubBranch !== pinned.branch || current.githubToken !== pinned.token
        || current.githubTokenSecretId !== pinned.tokenSecretId
        || current.encryptionPassphrase !== pinned.passphrase
        || current.encryptionPassphraseSecretId !== pinned.passphraseSecretId
        || current.encryptionMode !== pinned.mode || current.vault !== pinned.vault
        || (restart && (restart.settings !== settings || restart.snapshot !== fullSettingsSnapshot || JSON.stringify(current) !== fullSettingsSnapshot
          || this.plugin.app.secretStorage !== restart.storage || restart.storage.getSecret(historicalSecretId) !== historicalPassphrase
          || this.plugin.v4Runtime !== this || this.plugin.loadData !== loadData
          || (activateIndex && (restart.storage.getSecret(pinned.passphraseSecretId) !== pinned.passphrase || !pinned.passphrase))))
        || (stageSettings && (JSON.stringify(current) !== fullSettingsSnapshot || this.plugin.v4Runtime !== this
          || typeof loadData !== "function" || typeof saveData !== "function"
          || this.plugin.loadData !== loadData || this.plugin.saveData !== saveData))) {
        throw new Error("Re-encryption pre-cutover recovery lost live owner.")
      }
    }
    const verifyShadowIndex = input.verifyShadowIndex === true
    const recoverStagedSecret = input.recoverStagedSecret === true
    const storage = this.plugin.app.secretStorage
    const assertSecretOwner = () => {
      assertOwner()
      if (this.plugin.app.secretStorage !== storage) throw Error("Re-encryption SecretStorage owner changed.")
    }
    const createClient = input.createGitHubClient ?? ((branch: string) => new GitHubClient({
      token: pinned.token,
      owner: pinned.owner,
      repo: pinned.repo,
      branch,
    }))
    return inspectV4InstalledPreCutoverRecoveryAfterRestart({
      runId: input.runId,
      owner: pinned.owner,
      repo: pinned.repo,
      sourceBranch: historicalBranch,
      backupBranch: input.backupBranch,
      destinationBranch: input.destinationBranch,
      pinnedSourceCommitSha: input.pinnedSourceCommitSha,
      sourceTreeSha: input.sourceTreeSha,
      destinationCommitSha: input.destinationCommitSha,
      destinationTreeSha: input.destinationTreeSha,
      expectedFinalWalGeneration: input.expectedFinalWalGeneration,
      expectedFileCount: input.expectedFileCount,
      expectedPlaintextBytes: input.expectedPlaintextBytes,
      oldPassphrase: historicalPassphrase,
      newPassphrase: input.newPassphrase,
      restoreMissingSecret: restoreMissing ? true : undefined,
      expectedPhysicalRepositoryId: input.expectedPhysicalRepositoryId,
      defaultBranch: input.defaultBranch,
      assertPersistedFenceActive: () => assertV4ReencryptionSyncFenceClear(this.adapter),
      inspectRoute: () => this.inspectFencedReencryptionIndexRoute(),
      shadow: verifyShadowIndex ? { adapter: this.adapter, deviceId: pinned.vault } : undefined,
      secretOwner: recoverStagedSecret ? {
        storage, sourcePassphraseSecretId: historicalSecretId,
        githubTokenSecretId: pinned.tokenSecretId, oldPassphrase: historicalPassphrase,
        token: pinned.token, assertOwner: assertSecretOwner,
      } : undefined,
      inspectFenceAndNoPartialCutover: async () => {
        assertOwner()
        const fenceText = await this.adapter.read(`${V4_REENCRYPTION_SYNC_FENCE_ROOT}/active.json`)
        const expectedFence = JSON.stringify({
          schemaVersion: 1,
          phase: "migration-fenced-uncommitted",
          runId: input.runId,
          sourceRepoId: `${pinned.owner}/${pinned.repo}#${historicalBranch}`,
          destinationRepoId: `${pinned.owner}/${pinned.repo}#${input.destinationBranch}`,
        })
        if (fenceText !== expectedFence) return false
        const roots = planV4ReencryptionSeparatedRoots(V4_RUNTIME_INDEX_ROOT, input.runId)
        const candidateRoot = `${V4_RUNTIME_INDEX_ROOT}-rekey-cutover-candidate-${input.runId}`
        const checks = await Promise.all([
          this.adapter.exists(candidateRoot),
          this.adapter.exists(roots.shadowIndexRoot),
          this.adapter.exists(roots.selectorPath),
          this.adapter.exists(V4_REENCRYPTION_RUNTIME_ROUTE_PATH),
          this.adapter.exists(installedSecretReceiptRoot(input.runId)),
        ])
        if (restart && (!await this.adapter.exists(V4_REENCRYPTION_RUNTIME_ROUTE_ROOT)
          || await this.adapter.read(V4_INSTALLED_CUTOVER_INTENT_PATH) !== restart.intentText
          || await this.adapter.exists(V4_INSTALLED_ACTIVE_ROUTE_PATH))) return false
        if (!restart && !stageSettings && await this.adapter.exists(V4_REENCRYPTION_RUNTIME_ROUTE_ROOT)) return false
        assertOwner()
        return checks[0] === false && checks[1] === verifyShadowIndex
          && (activateIndex || checks[2] === false) && checks[3] === false
          && checks[4] === recoverStagedSecret && (!recoverStagedSecret || verifyShadowIndex)
      },
      activateDestinationIndex: activateIndex ? true : undefined,
      restartSettingsBinding: restart ? {
        intentText: restart.intentText, currentRepoId: this.repoId(settings),
        currentSecretId: pinned.passphraseSecretId, tokenSecretId: pinned.tokenSecretId,
        io: { read: async () => { assertOwner(); return loadData.call(this.plugin) } },
      } : undefined,
      stageDestinationSettings: stageSettings ? {
        read: async () => { assertOwner(); return loadData.call(this.plugin) },
        write: async data => { assertOwner(); await saveData.call(this.plugin, data); assertOwner() },
      } : undefined,
      createInitiatorReader: input.verifyPhysicalVault === true ? lease => this.createReencryptionInitiatorLocalReader(lease) : undefined,
      openReadOnlyWal: async () => {
        assertOwner()
        const layout = await planV4PluginPrivateWalLocation({ configDir, pluginId, runId: input.runId })
        const reader = await openV4DesktopPluginWalForRecovery({
          adapter: backing as typeof backing & { getFullPath(path: string): string },
          configDir,
          pluginId,
          runId: input.runId,
          assertLiveOwner: assertOwner,
        })
        return {
          ...reader,
          journalRoot: layout.journalRoot,
        }
      },
      createGitHubClient: createClient,
      assertOwnerStillValid: assertOwner,
      signal: input.signal,
    })
  }

  get progressSnapshot(): V4SyncProgressSnapshot {
    return this.snapshotForConsumers(this.progressStore.snapshot)
  }

  subscribeProgress(listener: (snapshot: V4SyncProgressSnapshot) => void): () => void {
    return this.progressStore.subscribe(snapshot => listener(this.snapshotForConsumers(snapshot)))
  }

  manualSync(): Promise<unknown> { return this.coordinator.run({ operation: "normal", trigger: "manual" }) }
  /** False when nothing is running or when the run can only be finished. */
  cancelSync(): boolean { return !this.progressStore.snapshot.finishing && this.coordinator.cancelActive() }
  startupSync(): Promise<unknown> { return this.coordinator.run({ operation: "normal", trigger: "startup" }) }
  scheduledSync(): Promise<unknown> {
    if (this.reencryptionSyncFenced) return Promise.resolve({ status: "skipped", changedFiles: 0 })
    return this.coordinator.run({ operation: "normal", trigger: "scheduled" })
  }
  forcePush(allowThresholdOverride = false): Promise<unknown> { return this.coordinator.run({ operation: "forcePush", trigger: "forcePush", allowThresholdOverride }) }
  forcePull(allowThresholdOverride = false): Promise<unknown> { return this.coordinator.run({ operation: "forcePull", trigger: "forcePull", allowThresholdOverride }) }

  /**
   * Counts what a force operation would change with one look at the remote. Undefined when that is not
   * enough, such as after a sync of another device.
   */
  async forceImpact(operation: "forcePush" | "forcePull"): Promise<V4ForceImpact | undefined> {
    const { settings, githubClient: github } = this.plugin
    // Hidden files are not part of the file list used below.
    if (!github || this.disposed || this.coordinator.isSyncing || settings.syncObsidianConfig || settings.syncBookmarks || settings.syncPlugins) return undefined
    const index = await loadV4LocalIndex(this.adapter, V4_INDEX_ROOT)
    if (!index.remoteCommitSha || index.repoId !== this.repoId(settings) || index.deviceId !== settings.vault) return undefined
    if ((await github.getGitRefOrNull())?.sha !== index.remoteCommitSha) return undefined
    return v4ForceImpact(operation, index, this.plugin.app.vault.getFiles(), this.scopePredicate(settings))
  }

  async createHistoryService(): Promise<V4HistoryService> {
    this.assertNotDisposed()
    const loaded = await this.loadConfiguredRemoteConfig()
    if (!loaded) throw new V4HistoryNotInitializedError()
    const { remoteConfig, config } = loaded
    assertV4PathLayoutCompatible(remoteConfig, config, "normal")
    const keyring = config.mode === "encrypted"
      ? await this.keyringForConfig(config, await this.passphraseFor(this.plugin.githubClient, this.plugin.settings))
      : undefined
    return new V4HistoryService({ github: this.plugin.githubClient, config, keyring })
  }

  /** Saves an old version as a new file and returns its path. */
  async saveHistoryVersion(service: V4HistoryService, commit: V4HistoryCommit, change: V4HistoryChange, options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<string> {
    this.assertNotDisposed()
    const path = await saveV4HistoryVersion({
      io: this.sessionVault(() => true), service, commit, change, ...options,
      onProgress: (done, total) => {
        options.onProgress?.(done, total)
        this.assertNotDisposed()
      },
      createBinary: (path, bytes) => this.plugin.app.vault.createBinary(path, bytes.slice().buffer),
    })
    // Files that the plugin writes itself are otherwise not noticed as changes.
    this.enqueueModify(path, Date.now())
    return path
  }

  async fileIdForPath(path: string): Promise<string | null> {
    this.assertNotDisposed()
    const owner = this.plugin.settings
    const settings = { ...owner }
    const github = this.plugin.githubClient
    const credentialGeneration = this.credentialGeneration
    const saveGeneration = this.plugin.settingsSaveGeneration
    const assertOwner = () => {
      this.assertInstalledSyncRouteBacking()
      if (this.plugin.settings !== owner || JSON.stringify(owner) !== JSON.stringify(settings)
        || this.plugin.githubClient !== github || this.credentialGeneration !== credentialGeneration
        || this.plugin.settingsSaveGeneration !== saveGeneration || this.plugin.isSettingsSaveInProgress?.()) {
        throw new V4ReencryptionSyncFencedError()
      }
    }
    const active = await this.assertInstalledSyncRouteMayBeChecked("normal")
    assertOwner()
    const loaded = await this.loadConfiguredRemoteConfig(github, this.repoId(settings))
    await this.assertInstalledSyncRouteMayBeChecked("normal", active)
    assertOwner()
    if (!loaded) throw new V4HistoryNotInitializedError()
    assertV4PathLayoutCompatible(loaded.remoteConfig, loaded.config, "normal")
    const config = loaded.config
    const root = await this.resolveInstalledSyncIndexRoot({
      settings, github, config,
      keyring: active && config.mode === "encrypted" ? await this.keyringForConfig(config, await this.passphraseFor(github, settings), undefined, credentialGeneration) : undefined,
      credentialGeneration, operation: "normal", expectActiveRoute: active,
    })
    assertOwner()
    const index = await this.loadIndex(config, settings.vault, root)
    await this.assertInstalledSyncRouteMayBeChecked("normal", active)
    assertOwner()
    for (const shard of Object.values(index.shards)) {
      for (const record of Object.values(shard.records)) if (!record.deleted && record.path === path) return record.fileId
    }
    return null
  }

  private get automaticSyncEnabled(): boolean {
    const { settings } = this.plugin
    return settings.syncEnabled && (settings.syncOnLocalChange || settings.scheduledSyncEnabled || settings.syncOnStartup)
      && hasGitHubSyncConfig(settings) && !this.reencryptionSyncFenced
  }

  /** The computer is online again, so a waiting retry need not wait any longer. */
  connectionRestored(): void { this.coordinator.connectionRestored() }

  /** A note was opened or closed. */
  openNotesChanged(): void {
    if (this.waitingForNote === undefined || this.isOpenInEditor(this.waitingForNote)) return
    this.waitingForNote = undefined
    this.coordinator.retryWithin(OPEN_NOTE_RETRY_MS)
  }

  enqueueModify(path: string, mtime: number): void { this.enqueue({ type: "modify", path, mtime }) }
  enqueueDelete(path: string): void { this.enqueue({ type: "delete", path, mtime: Date.now() }) }
  enqueueRename(oldPath: string, path: string): void { this.enqueue({ type: "rename", oldPath, path, mtime: Date.now() }) }
  enqueueFolderRename(oldPath: string, path: string): void { this.enqueue({ type: "folderRename", oldPath, path, mtime: Date.now() }) }
  enqueueFolderDelete(path: string): void { this.enqueue({ type: "folderDelete", path, mtime: Date.now() }) }
  enqueueRescan(): void { this.enqueue({ type: "rescan", mtime: Date.now() }) }

  private enqueue(change: V4QueuedChange): void {
    if (this.disposed || this.reencryptionSyncFenced) return
    if (!this.plugin.settings.syncEnabled || !this.plugin.settings.syncOnLocalChange || !this.plugin.isWatchEnabled
      || !hasGitHubSyncConfig(this.plugin.settings)) return
    const maySolveFailure = change.type !== "modify"
    if (change.type !== "rescan") {
      if (this.plugin.ignoredFiles.has(change.path)) return
      const paths = "oldPath" in change ? [change.path, change.oldPath] : [change.path]
      let usable = true
      try {
        if (!paths.some(path => this.inScope(path))) return
        paths.forEach(normalizeV4VaultPath)
      } catch { usable = false }
      // Sync cannot follow a name that not every device allows, so it compares all files and reports the problem.
      if (!usable) change = { type: "rescan", mtime: change.mtime }
    }
    this.coordinator.enqueue(change, maySolveFailure)
    this.markWaiting()
  }

  private markWaiting(): void {
    if (this.coordinator.isSyncing || this.coordinator.isAutomaticSyncPaused || this.coordinator.isWaitingToRetry) return
    this.beginWaitingRun()
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error("V4 runtime is disposed.")
  }

  private beginWaitingRun(): void {
    const push = { completed: 0, total: this.coordinator.pendingCount }
    if (!this.debounceRunActive) {
      this.debounceRunActive = true
      this.progressStore.beginRun({
        phase: "debouncing",
        operation: "normal",
        trigger: "localChange",
        attempt: 0,
        pull: { completed: 0 },
        push,
      })
    } else {
      this.progressStore.update({ push })
    }
  }

  private snapshotForConsumers(snapshot: V4SyncProgressSnapshot): V4SyncProgressSnapshot {
    const lifecycle = this.debounceRunActive && snapshot.lifecycle === "active" && snapshot.phase === "debouncing"
      ? "waiting" as const
      : snapshot.lifecycle
    if (!this.diagnosticsClient || !this.diagnosticsBaseline) {
      return lifecycle === snapshot.lifecycle ? snapshot : Object.freeze({ ...snapshot, lifecycle })
    }
    if (Platform.isDesktopApp) {
      try {
        const rss = globalThis.process?.memoryUsage?.().rss
        if (typeof rss === "number" && Number.isFinite(rss) && rss > 0) {
          this.peakRendererRssBytes = Math.max(this.peakRendererRssBytes ?? 0, rss)
        }
      } catch { /* RAM sampling is optional and must never fail Sync. */ }
    }
    const diagnostics = createV4RunDiagnostics(
      this.diagnosticsBaseline,
      this.diagnosticsClient.transportMetricsSnapshot,
      snapshot.totalElapsedMs,
      this.peakRendererRssBytes,
      this.runDecryptionMs,
      this.runEncryptionMs,
      this.runHashingMs,
    )
    return Object.freeze({ ...snapshot, lifecycle, diagnostics: Object.freeze(diagnostics) })
  }

  private inScope(path: string): boolean {
    return isPathInV4SyncScope(path, {
        configDir: this.plugin.app.vault.configDir || ".obsidian",
        pluginId: this.plugin.manifest.id,
        ignorePathRegex: this.plugin.settings.ignorePathRegex,
        syncObsidianConfig: this.plugin.settings.syncObsidianConfig,
        syncBookmarks: this.plugin.settings.syncBookmarks,
        syncPlugins: this.plugin.settings.syncPlugins,
    })
  }

  private scopePredicate(settings: FastSync["settings"] = this.plugin.settings): (path: string) => boolean {
    return createV4ScopePredicate({
      configDir: this.plugin.app.vault.configDir || ".obsidian",
      pluginId: this.plugin.manifest.id,
      ignorePathRegex: settings.ignorePathRegex,
      syncObsidianConfig: settings.syncObsidianConfig,
      syncBookmarks: settings.syncBookmarks,
      syncPlugins: settings.syncPlugins,
    })
  }

  private repoId(settings: FastSync["settings"] = this.plugin.settings): string {
    // The endpoint is left out on purpose: one storage can have several host names.
    if (settings.storageProvider === "s3") return `s3:${settings.s3Bucket.trim()}/${settings.s3Prefix.trim().replace(/^\/+|\/+$/gu, "")}`
    return `${settings.githubOwner}/${settings.githubRepo}#${settings.githubBranch || "main"}`
  }

  /** Object storage derives V4 keys from its own data key, so the user's passphrase can change later. */
  private async passphraseFor(github: V4RemoteClient, settings: FastSync["settings"]): Promise<string> {
    return github.v4Passphrase ? github.v4Passphrase() : settings.encryptionPassphrase
  }

  private async loadConfiguredRemoteConfig(github = this.plugin.githubClient, repoId = this.repoId()): Promise<{ remoteConfig: V4RemoteConfig; config: V4RemoteConfig } | null> {
    if (!github) throw new Error("GitHub connection is not configured.")
    const ref = await github.getGitRefOrNull()
    const remote = ref ? await github.getFileBytes(V4_CONFIG_PATH, ref.sha) : null
    if (!remote) return null
    const remoteConfig = decodeV4RemoteConfig(remote.bytes)
    const config = selectV4RuntimeConfig(remoteConfig, remoteConfig.mode, repoId)
    if (remoteConfig.repoId !== config.repoId) throw new Error("V4 remote repository identity mismatch.")
    return { remoteConfig, config }
  }

  private async remoteOrNewConfig(github = this.plugin.githubClient, settings: FastSync["settings"] = this.plugin.settings, repoId = this.repoId(settings)): Promise<V4RuntimeConfigSelection> {
    const loaded = await this.loadConfiguredRemoteConfig(github, repoId)
    if (loaded) return { config: loaded.config, source: "observed-remote" }
    const mode = withActiveEncryption(settings).encryptionMode
    const config = selectV4RuntimeConfig(null, mode, repoId)
    // The derived passphrase is a random 256-bit key, so stretching it again would only cost time.
    if (github?.v4Passphrase && config.kdfParams) config.kdfParams = { ...config.kdfParams, iterations: 1 }
    return { config, source: "speculative-empty" }
  }

  /** Object storage only: two vaults end up in one folder when both keep the same name for it. */
  private async confirmJoin(github: V4RemoteClient, folder: string, inScope: (path: string) => boolean, signal: AbortSignal, syncedBefore: boolean): Promise<void> {
    if (!github.describeVault) return
    const localFiles = this.plugin.app.vault.getFiles().filter(file => inScope(file.path)).length
    if (localFiles === 0) return
    const stored = await github.describeVault()
    if (!stored?.files) return
    throwIfV4Aborted(signal)
    const { files: storedFiles, ...details } = stored
    if (!await askToJoinVault(this.plugin.app, { folder, storedFiles, localFiles, signal, syncedBefore, ...details })) throw new V4CancelledError("Joining the stored vault was not confirmed.")
  }

  private async loadIndex(config: V4RemoteConfig, deviceId = this.plugin.settings.vault, root = V4_INDEX_ROOT): Promise<V4LocalIndex> {
    const loaded = this.matchingIndex(await loadV4LocalIndex(this.adapter, root), config, deviceId)
    if (loaded) return loaded
    if (root !== V4_INDEX_ROOT) throw new V4ReencryptionSyncFencedError()
    return this.emptyIndex(config, deviceId)
  }

  /**
   * The index of one storage is set aside while another is in use. Without it, returning to a storage
   * would bring deleted notes back and turn edits into conflicts. `stored` is where it was kept.
   * `syncedBefore` tells that this vault was synced with this storage, possibly under another device ID.
   */
  private async openIndex(config: V4RemoteConfig, deviceId: string, root: string): Promise<{ index: V4LocalIndex; stored?: string; syncedBefore?: boolean }> {
    if (root !== V4_INDEX_ROOT) return { index: await this.loadIndex(config, deviceId, root) }
    const current = await loadV4LocalIndex(this.adapter, root)
    if (current.repoId === config.repoId) {
      return { index: this.matchingIndex(current, config, deviceId) ?? this.emptyIndex(config, deviceId), syncedBefore: !!current.remoteCommitSha }
    }
    const storedRoot = async (repoId: string): Promise<string> => `${V4_INDEX_ROOT}-other/${(await sha256Hex(utf8ToBytes(repoId))).slice(0, 32)}`
    if (current.repoId) await saveV4LocalIndex(this.adapter, await storedRoot(current.repoId), current)
    const stored = await storedRoot(config.repoId)
    const index = this.matchingIndex(await loadV4LocalIndex(this.adapter, stored), config, deviceId)
    return index ? { index, stored } : { index: this.emptyIndex(config, deviceId) }
  }

  private matchingIndex(index: V4LocalIndex, config: V4RemoteConfig, deviceId: string): V4LocalIndex | undefined {
    return index.repoId === config.repoId && index.deviceId === deviceId && index.mode === config.mode
      && index.pathLayout === (config.pathLayout ?? expectedV4PathLayout(config.mode)) ? index : undefined
  }

  private emptyIndex(config: V4RemoteConfig, deviceId: string): V4LocalIndex {
    return createEmptyV4LocalIndex({
      repoId: config.repoId, deviceId: deviceId || "defaultVault", mode: config.mode, pathLayout: config.pathLayout ?? expectedV4PathLayout(config.mode),
    })
  }

  private async saveIndex(index: V4LocalIndex, previousShardStates: Record<string, string> = {}, root = V4_INDEX_ROOT): Promise<void> {
    await saveV4LocalIndex(this.adapter, root, index, previousShardStates)
  }

  /** A persisted route is never a bare path override. Pin the live owner
   * and authenticate every attempt. Never fall back to the historical Source. */
  private async resolveInstalledSyncIndexRoot(input: {
    settings: FastSync["settings"]; github: V4RemoteClient; config: V4RemoteConfig; keyring: V4Keyring | undefined
    credentialGeneration: number; operation: V4SyncRequest["operation"]
    settingsSaveCandidate?: FastSync["settings"]
    diagnostic?: true
    repairMissing?: true
    checkpointIndex?: true
    expectActiveRoute?: boolean
  }): Promise<string> {
    const active = await this.readInstalledActiveRoutePresence()
    if (input.expectActiveRoute !== undefined && active !== input.expectActiveRoute) throw new V4ReencryptionSyncFencedError()
    if (!active) {
      if (input.settingsSaveCandidate || input.diagnostic) throw new V4ReencryptionSyncFencedError()
      await assertV4ReencryptionSyncFenceClear(this.adapter)
      this.assertInstalledSyncRouteBacking()
      return V4_INDEX_ROOT
    }
    try {
      const { settings, github, config, keyring, credentialGeneration, operation, settingsSaveCandidate } = input
      const proposedSnapshot = settingsSaveCandidate ? JSON.stringify(settingsSaveCandidate) : undefined
      const storage = this.plugin.app.secretStorage
      const current = this.plugin.settings
      const generation = this.plugin.settingsSaveGeneration
      const repoId = this.repoId(settings)
      const load = this.plugin.loadData
      const assertOwner = () => {
        this.assertNotDisposed()
        if (this.plugin.settings !== current || this.plugin.githubClient !== github
          || this.plugin.app.vault.adapter !== this.indexAdapterBacking
          || this.plugin.app.secretStorage !== storage || this.plugin.loadData !== load
          || this.credentialGeneration !== credentialGeneration || this.plugin.settingsSaveGeneration !== generation
          || this.repoId(current) !== repoId || current.vault !== settings.vault
          || current.encryptionMode !== "encrypted" || current.encryptionPassphrase !== settings.encryptionPassphrase
          || current.encryptionPassphraseSecretId !== settings.encryptionPassphraseSecretId
          || current.githubToken !== settings.githubToken || current.githubTokenSecretId !== settings.githubTokenSecretId
          || current.ignorePathRegex !== settings.ignorePathRegex || current.syncObsidianConfig !== settings.syncObsidianConfig
          || current.syncBookmarks !== settings.syncBookmarks || current.syncPlugins !== settings.syncPlugins
          || protectedV4InstalledSettings({ settings: current }) !== protectedV4InstalledSettings({ settings })
          || storage.getSecret(settings.encryptionPassphraseSecretId) !== settings.encryptionPassphrase
          || storage.getSecret(settings.githubTokenSecretId) !== settings.githubToken
          || (settingsSaveCandidate ? (this.plugin.isSettingsSaveInProgress?.() !== true
            || this.coordinator.isSyncing || this.plugin.isSyncInProgress || this.reencryptionFencePending
            || JSON.stringify(settingsSaveCandidate) !== proposedSnapshot
            || protectedV4InstalledSettings({ settings: current }) !== protectedV4InstalledSettings({ settings: settingsSaveCandidate }))
            : this.plugin.isSettingsSaveInProgress?.())) throw new V4ReencryptionSyncFencedError()
      }
      if (operation !== "normal" || !keyring || config.mode !== "encrypted" || config.repoId !== repoId
        || !settings.encryptionPassphrase || !settings.githubToken || github.branchName !== settings.githubBranch) throw new V4ReencryptionSyncFencedError()
      assertOwner()
      const remote = await github.getRepositoryIdentity()
      if (remote.fullName.toLowerCase() !== (settings.githubOwner + "/" + settings.githubRepo).toLowerCase()) throw new V4ReencryptionSyncFencedError()
      const root = await resolveV4InstalledActiveIndexRoot({
        adapter: this.adapter, repoId, deviceId: settings.vault, physicalRepositoryId: remote.id,
        destinationSecretId: settings.encryptionPassphraseSecretId, tokenSecretId: settings.githubTokenSecretId,
        key: keyring.journalKey, readSettings: () => load.call(this.plugin), assertOwner,
        liveSettings: { settings: sanitizeV4SettingsForPersistence(settings) },
        ...(settingsSaveCandidate ? { proposedSettings: { settings: sanitizeV4SettingsForPersistence(settingsSaveCandidate) } } : {}),
        ...(input.repairMissing || input.checkpointIndex ? (() => {
          const evidence = async (head: string) => {
            assertOwner()
            const namespace = (await sha256Hex(utf8ToBytes(config.repoId))).slice(0, 32)
            const root = `${V4_RECOVERY_ROOT}/${namespace}`
            const store = createV4RecoveryStore({ adapter: this.adapter, root, repoId: config.repoId, payloadKey: keyring.journalKey })
            // Bind both raw slots, not only load()'s highest valid generation.
            // A torn newer slot may otherwise look like an older terminal WAL.
            const slots = async () => {
              const values: Array<string | null> = []
              for (const slot of [0, 1]) {
                const path = root + "/slot-" + slot + ".json"
                values.push(await this.adapter.exists(path) ? await sha256Hex(utf8ToBytes(await this.adapter.read(path))) : null)
              }
              return JSON.stringify(values)
            }
            const before = await slots()
            const pending = await store.load()
            if ((pending && pending.header.phase !== "index-committed") || (await github.getGitRefOrNull())?.sha !== head) throw new V4ReencryptionSyncFencedError()
            const latest = await store.load()
            if (JSON.stringify(latest?.header ?? null) !== JSON.stringify(pending?.header ?? null)
              || await slots() !== before) throw new V4ReencryptionSyncFencedError()
            assertOwner()
            return sha256Hex(utf8ToBytes(before))
          }
          return { ...(input.repairMissing ? { repairMissing: evidence } : {}), ...(input.checkpointIndex ? { checkpointIndex: evidence } : {}) }
        })() : {}),
      })
      assertOwner()
      return root
    } catch (error) {
      if (input.diagnostic && error instanceof V4InstalledActiveIndexRecoveryError) throw error
      throw new V4ReencryptionSyncFencedError()
    }
  }

  /** Pending ordinary WAL replay is a local write too. Before replay, prove
   * the current authenticated Destination is still on the known lineage.
   * The session independently repeats the stronger content/tree checks. */
  private async assertActiveDestinationRecoveryHead(github: V4RemoteClient, config: V4RemoteConfig, keyring: V4Keyring, index: V4LocalIndex, signal: AbortSignal): Promise<string> {
    try {
      const ref = await github.getGitRefOrNull()
      if (!ref) throw new V4ReencryptionSyncFencedError()
      const raw = await github.getFileBytes(V4_CONFIG_PATH, ref.sha)
      if (!raw || !sameV4ActiveDestinationConfig(decodeV4RemoteConfig(raw.bytes), config)) throw new V4ReencryptionSyncFencedError()
      const readHead = async (sha: string) => {
        throwIfV4Aborted(signal)
        const file = await github.getFileBytes(V4_HEAD_PATH, sha)
        if (!file) throw new V4ReencryptionSyncFencedError()
        return decodeV4RemoteHead(file.bytes, config, keyring)
      }
      let sha = ref.sha
      let head = await readHead(sha)
      assertV4ActiveDestinationBaseline(index, head, sha)
      while (sha !== index.remoteCommitSha) {
        throwIfV4Aborted(signal)
        const commit = await github.getGitCommit(sha)
        const parent = commit.parentShas[0]
        if (commit.sha !== sha || commit.message?.split("\n", 1)[0] !== `obsidian-sync-v4:${head.journalId}`
          || commit.parentShas.length !== 1 || !parent) throw new V4ReencryptionSyncFencedError()
        const previous = await readHead(parent)
        if (previous.epoch !== head.epoch || previous.generation + 1 !== head.generation
          || previous.journalId === head.journalId) throw new V4ReencryptionSyncFencedError()
        sha = parent
        head = previous
        assertV4ActiveDestinationBaseline(index, head, sha)
      }
      if ((await github.getGitRefOrNull())?.sha !== ref.sha) throw new V4ReencryptionSyncFencedError()
      return ref.sha
    } catch (error) {
      throwIfV4Aborted(signal)
      throw new V4ReencryptionSyncFencedError()
    }
  }

  private assertInstalledSyncRouteBacking(): void {
    if (this.disposed || this.reencryptionFencePending || !this.indexAdapterBacking
      || this.plugin.app.vault.adapter !== this.indexAdapterBacking) throw new V4ReencryptionSyncFencedError()
  }

  private async readInstalledActiveRoutePresence(): Promise<boolean> {
    try {
      this.assertInstalledSyncRouteBacking()
      const active = await this.adapter.exists(V4_INSTALLED_ACTIVE_ROUTE_PATH)
      this.assertInstalledSyncRouteBacking()
      if (active !== true && active !== false) throw new V4ReencryptionSyncFencedError()
      return active
    } catch { throw new V4ReencryptionSyncFencedError() }
  }

  private async assertInstalledSyncRouteMayBeChecked(operation: V4SyncRequest["operation"], expectedActive?: boolean): Promise<boolean> {
    const active = await this.readInstalledActiveRoutePresence()
    if (expectedActive !== undefined && active !== expectedActive) throw new V4ReencryptionSyncFencedError()
    if (active) {
      if (operation !== "normal") throw new V4ReencryptionSyncFencedError()
    } else {
      await assertV4ReencryptionSyncFenceClear(this.adapter)
    }
    this.assertInstalledSyncRouteBacking()
    return active
  }

  /**
   * A clean editor can become dirty between any two awaited operations.
   * Until a pin/lock handshake with Obsidian exists, do not mutate a note
   * open in a Markdown editor at all. This also protects unsaved buffers that
   * are not reflected in disk stat/hash preconditions.
   */
  private assertNoOpenEditorMutation(path: string): void {
    if (this.isOpenInEditor(path)) throw new V4OpenEditorConflictError(path)
  }

  private isOpenInEditor(path: string): boolean {
    const workspace = this.plugin.app.workspace
    if (!workspace) return false // minimal offline runtime fixtures do not have a UI
    if (typeof workspace.iterateAllLeaves !== "function") return true
    const canonical = (value: string) => value.normalize("NFC").toLowerCase()
    const target = canonical(path)
    let open = workspace.activeEditor?.file?.path
      ? canonical(workspace.activeEditor.file.path) === target
      : false
    workspace.iterateAllLeaves(leaf => {
      const view = leaf.view as { file?: { path?: string } } | undefined
      if (view?.file?.path && canonical(view.file.path) === target) open = true
    })
    return open
  }

  private sessionVault(inScope = this.scopePredicate()): V4SessionVault {
    return {
      listFiles: async () => {
        const files = this.plugin.app.vault.getFiles().filter(file => inScope(file.path))
        if (!this.platformIo.capabilities.recoveryStagedCommit) {
          return files.map(file => ({ path: file.path, size: file.stat.size, mtime: file.stat.mtime }))
        }
        // The Obsidian TFile listing may have stale stats until its watcher
        // processes a staged rename. Bound live stat calls to avoid a file
        // descriptor/IO storm while scanning large vaults.
        const indexed = new Set(files.map(file => file.path))
        for (const path of indexed) this.recentlyStagedPaths.delete(path)
        const paths = [...indexed, ...[...this.recentlyStagedPaths].filter(path => inScope(path) && !indexed.has(path))]
        const actual = await boundedMap(paths, 4, async path => {
          const stat = await this.platformIo.statFile(path)
          return stat ? { path, ...stat } : null
        })
        return actual.filter((file): file is { path: string; size: number; mtime: number } => !!file)
      },
      stat: async (path: string) => {
        if (!inScope(path)) return null
        // Staged filesystem renames are visible on disk before Obsidian's watcher
        // updates its TFile cache. Recovery must inspect the real target bytes.
        if (this.platformIo.capabilities.recoveryStagedCommit) {
          const info = await this.platformIo.statFile(path)
          return info ? { path, ...info } : null
        }
        const file = this.plugin.app.vault.getAbstractFileByPath(path)
        return file instanceof TFile ? { path, size: file.stat.size, mtime: file.stat.mtime } : null
      },
      read: async (path: string) => {
        if (this.platformIo.capabilities.recoveryStagedCommit) return this.platformIo.readWhole(path)
        const file = this.plugin.app.vault.getAbstractFileByPath(path)
        if (!(file instanceof TFile)) throw new Error(`Missing local file: ${path}`)
        return readVaultFileBytes(this.plugin.app.vault, file)
      },
      write: async (path: string, bytes: Uint8Array) => {
        this.assertNoOpenEditorMutation(path)
        this.plugin.addIgnoredFile(path)
        try { await writeVaultFileBytes(this.plugin.app.vault, path, bytes) }
        finally { this.plugin.removeIgnoredFile(path) }
      },
      trash: async (path: string) => {
        this.assertNoOpenEditorMutation(path)
        this.plugin.addIgnoredFile(path)
        try {
          await trashVaultFileIfExists(this.plugin.app.vault, this.plugin.app.fileManager, path)
          this.recentlyStagedPaths.delete(path)
        }
        finally { this.plugin.removeIgnoredFile(path) }
      },
      openContentSource: (handle, signal) => createV4ContentSource(handle, {
        wholeBufferCeilingBytes: DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES,
        readVaultWhole: async path => {
          if (this.platformIo.capabilities.recoveryStagedCommit) return this.platformIo.readWhole(path)
          const file = this.plugin.app.vault.getAbstractFileByPath(path)
          if (!(file instanceof TFile)) throw new Error(`Missing local file: ${path}`)
          return readVaultFileBytes(this.plugin.app.vault, file)
        },
        openVaultBounded: this.platformIo.capabilities.boundedRead
          ? (path, expectedSize) => this.platformIo.openBoundedSource(path, expectedSize)
          : undefined,
        openStage: (stageId, expectedSize) => this.stagingStore.open({ stageId, size: expectedSize }),
      }, signal),
      staging: this.stagingStore,
      ...(this.platformIo.capabilities.platform === "mobile" ? { maxSyncFileBytes: DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES } : {}),
      // Only Desktop with a verifiable vault root can safely replay a staged small-file swap.
      preferStagedCommit: this.platformIo.capabilities.recoveryStagedCommit,
      commitStage: async ({ stage, path, precondition }) => {
        this.assertNoOpenEditorMutation(path)
        this.plugin.addIgnoredFile(path)
        try {
          const committed = await this.platformIo.commitStage(this.stagingStore.pathFor(stage.stageId), path, {
            expectedTarget: precondition,
            expectedStageSize: stage.size,
            expectedStageSha256: stage.hash,
            assertNoOpenEditor: () => this.assertNoOpenEditorMutation(path),
          })
          this.recentlyStagedPaths.add(path)
          return committed
        } finally {
          this.plugin.removeIgnoredFile(path)
        }
      },
      rollbackStage: ({ stage, path, precondition }) => this.platformIo.rollbackStage(this.stagingStore.pathFor(stage.stageId), path, {
        expectedTarget: precondition,
        expectedStageSize: stage.size,
        expectedStageSha256: stage.hash,
        assertNoOpenEditor: () => this.assertNoOpenEditorMutation(path),
      }),
      finalizeStage: async ({ stage, path, precondition }) => {
        await this.platformIo.finalizeStage(this.stagingStore.pathFor(stage.stageId), path, {
          expectedTarget: precondition,
          expectedStageSize: stage.size,
          expectedStageSha256: stage.hash,
        })
        if (this.platformIo.capabilities.recoveryStagedCommit) this.recentlyStagedPaths.add(path)
      },
    }
  }

  private async execute(request: V4SyncRequest, changes: V4QueuedChange[], signal: AbortSignal): Promise<V4CoordinatorExecutionResult> {
    // A Settings save may replace the GitHub client while the run is suspended.
    // Pin repository/client/encryption identity across retries and WAL recovery.
    // Attempt-scoped conflict and ignore policies are captured separately below.
    const settings = withActiveEncryption(this.plugin.settings)
    const github = this.plugin.githubClient
    const repoId = this.repoId(settings)
    const runCredentialGeneration = this.credentialGeneration
    throwIfV4Aborted(signal)
    this.diagnosticsClient = github
    this.diagnosticsBaseline = github?.transportMetricsSnapshot
    this.peakRendererRssBytes = undefined
    this.runDecryptionMs = undefined
    this.runEncryptionMs = undefined
    this.runHashingMs = undefined
    const continuingDebounceRun = this.debounceRunActive
    this.debounceRunActive = false
    const runPatch = {
      operation: request.operation,
      trigger: request.trigger,
      finishing: undefined,
      attempt: 1,
      currentPath: undefined,
      currentDirection: undefined,
      pull: { completed: 0, total: undefined },
      push: { completed: 0, total: undefined },
      errorMessage: undefined,
      failurePhase: undefined,
      failurePath: undefined,
      willRetry: undefined,
      automaticSyncOff: undefined,
    } as const
    this.waitingForNote = undefined
    if (continuingDebounceRun) this.progressStore.update({ ...runPatch, lifecycle: "active", phase: "checking-remote" })
    else {
      this.progressStore.beginRun(runPatch)
      this.progressStore.update({ phase: "checking-remote" })
    }
    this.plugin.isSyncInProgress = true
    const fullScanNeeded = this.fullScanNeeded
    this.fullScanNeeded = true
    let unfinished = false
    let bootstrapRecoveryKeyCache: { repoId: string; credentialGeneration: number; key: Uint8Array } | undefined
    const bootstrapRecoveryKeyFor = async (passphrase: string, repoId: string): Promise<Uint8Array> => {
      if (bootstrapRecoveryKeyCache?.repoId === repoId && bootstrapRecoveryKeyCache.credentialGeneration === runCredentialGeneration) {
        return bootstrapRecoveryKeyCache.key
      }
      bootstrapRecoveryKeyCache?.key.fill(0)
      const key = await deriveV4BootstrapRecoveryKey({ passphrase, repoId })
      bootstrapRecoveryKeyCache = { repoId, credentialGeneration: runCredentialGeneration, key }
      return key
    }
    syncConsoleLog(settings, "info", "V4 sync started", {
      operation: request.operation,
      trigger: request.trigger,
    })
    const restoreThrottling = pauseBackgroundThrottling()
    /** An earlier attempt of this run may have published its changes. */
    let maybeStored = false
    try {
      const activeRouteAtStart = await this.assertInstalledSyncRouteMayBeChecked(request.operation)
      if (this.uncVault && !this.networkStorageNoticeShown) {
        this.networkStorageNoticeShown = true
        new Notice(`GitHub Sync: UNC network vault detected. ${V4_NETWORK_VAULT_WARNING}`, 10000)
      }
      if (!github) throw new V4DecisionRequiredError(`${this.plugin.settings.storageProvider === "s3" ? "Storage" : "GitHub"} connection is not configured. Complete it in Settings.`)
      ;(github as unknown as { setV4AbortSignal?(signal?: AbortSignal): void }).setV4AbortSignal?.(signal)
      throwIfV4Aborted(signal)
      if (request.operation !== "forcePull") await this.confirmPublicRepository(github, settings, signal)
      let lastError: unknown
      let progressAttempt = 0
      /** Answers for the files that were counted in the question, each bound to the content on both sides. */
      const conflictAnswers = new Map<string, V4ConflictResolution>()
      let joinConfirmed = false
      const runState: V4SyncRunState = { runId: toBase64Url(randomBytes(12)), conflictCopies: new Map(), conflictCopyStages: new Map() }
      for (let casAttempt = 1; casAttempt <= 3; casAttempt++) {
        // Conflict resolution and ignore scope may change after a losing CAS
        // attempt; pin them for each attempt, never halfway through an attempt.
        const attemptSettings = { ...this.plugin.settings }
        const attemptScope = this.scopePredicate(attemptSettings)
        try {
          throwIfV4Aborted(signal)
          await this.assertInstalledSyncRouteMayBeChecked(request.operation, activeRouteAtStart)
          progressAttempt++
          this.progressStore.update({
            phase: "checking-remote",
            finishing: undefined,
            attempt: progressAttempt,
            currentPath: undefined,
            currentDirection: undefined,
          })
          const configSelection = await this.remoteOrNewConfig(github, settings, repoId)
          if (activeRouteAtStart && configSelection.source !== "observed-remote") throw new V4ReencryptionSyncFencedError()
          const discovered = configSelection.config
          const desiredMode = settings.encryptionMode
          if (discovered.mode !== desiredMode && desiredMode === "encrypted") {
            throw new V4DecisionRequiredError("Encrypted V4 requires a new empty repository or branch; plaintext history cannot be retained.")
          }
          if (discovered.mode !== desiredMode && request.operation !== "forcePush") {
            throw new V4DecisionRequiredError("Remote storage mode differs. Force Push is required.")
          }
          const config = selectV4RuntimeConfig(discovered, desiredMode, repoId, settings.newVaultKdfIterations)
          this.progressStore.update({ phase: "loading-index", currentPath: undefined, currentDirection: undefined })
          if (configSelection.source === "speculative-empty") {
            await assertV4SpeculativeConfigStillAbsent(github, config.repoId)
          }
          const passphrase = settings.encryptionPassphrase && await this.passphraseFor(github, settings)
          const authenticationConfig = discovered.mode === "encrypted" ? discovered : config.mode === "encrypted" ? config : null
          if (authenticationConfig && !passphrase) throw new V4DecisionRequiredError("Encryption passphrase is required.")
          const keyring = authenticationConfig
            ? await this.keyringForConfig(authenticationConfig, passphrase, signal, runCredentialGeneration)
            : undefined
          const routeInput = { settings, github, config, keyring, credentialGeneration: runCredentialGeneration, operation: request.operation,
            expectActiveRoute: activeRouteAtStart }
          const indexRoot = await this.resolveInstalledSyncIndexRoot({ ...routeInput, ...(request.trigger === "manual" && configSelection.source === "observed-remote" ? { repairMissing: true as const } : {}) })
          if (indexRoot !== V4_INDEX_ROOT && configSelection.source !== "observed-remote") throw new V4ReencryptionSyncFencedError()
          if (request.trigger === "startup") this.plugin.enableWatch()
          this.reencryptionSyncFenced = false
          const opened = await this.openIndex(config, settings.vault, indexRoot)
          let { index } = opened
          // Without this, a recreated or replaced storage repository would look like mass deletion.
          if (index.remoteCommitSha && github.ownsCommit && !await github.ownsCommit(index.remoteCommitSha)) {
            index = this.emptyIndex(config, settings.vault)
          }
          if (request.operation === "normal" && !index.remoteCommitSha && !joinConfirmed) {
            await this.confirmJoin(github, settings.s3Prefix, attemptScope, signal, !!opened.syncedBefore)
            joinConfirmed = true
          }
          const previousShardStates = opened.stored && opened.index === index ? {} : v4LocalIndexShardStates(index)
          const recoveryNamespace = (await sha256Hex(utf8ToBytes(config.repoId))).slice(0, 32)
          const recoveryRoot = `${V4_RECOVERY_ROOT}/${recoveryNamespace}`
          let recoveryPayloadKey: Uint8Array | undefined
          if (config.mode === "encrypted") {
            recoveryPayloadKey = configSelection.source === "speculative-empty"
              ? await bootstrapRecoveryKeyFor(passphrase, config.repoId)
              : keyring?.journalKey
          }
          const journaled = (store: V4RecoveryStore): V4RecoveryStore => ({
            load: () => store.load(),
            save: input => {
              unfinished = true
              return store.save(input)
            },
          })
          let recoveryStore = journaled(createV4RecoveryStore({
            adapter: this.adapter,
            root: recoveryRoot,
            repoId: config.repoId,
            payloadKey: recoveryPayloadKey,
          }))
          let pendingRecovery
          try {
            pendingRecovery = await recoveryStore.load()
          } catch (error) {
            if (
              !(error instanceof V4RecoveryRequiredError)
              || config.mode !== "encrypted"
              || configSelection.source !== "observed-remote"
              || !passphrase
            ) throw error
            const bootstrapKey = await bootstrapRecoveryKeyFor(passphrase, config.repoId)
            const bootstrapStore = journaled(createV4RecoveryStore({
              adapter: this.adapter,
              root: recoveryRoot,
              repoId: config.repoId,
              payloadKey: bootstrapKey,
            }))
            try {
              pendingRecovery = await bootstrapStore.load()
              recoveryStore = bootstrapStore
            } catch {
              throw error
            }
          }
          let reconciledRecovery = pendingRecovery
          if (pendingRecovery && pendingRecovery.header.phase !== "index-committed") {
            const recoveryHead = indexRoot !== V4_INDEX_ROOT
              ? await this.assertActiveDestinationRecoveryHead(github, config, keyring!, index, signal)
              : (await github.getGitRefOrNull())?.sha ?? null
            const recovered = await recoverV4PendingState({
              store: recoveryStore,
              snapshot: pendingRecovery,
              io: this.sessionVault(() => true),
              currentRemoteHead: recoveryHead,
              publicationGithub: github,
              signal,
            })
            reconciledRecovery = recovered.snapshot
            if (recovered.replanRequired) {
              const keepStageIds = pendingRecovery.header.runId === runState.runId
                ? new Set([...runState.conflictCopyStages?.values() ?? []].map(copy => copy.stage.stageId))
                : new Set<string>()
              await discardV4RecoveryStages(recovered.snapshot, this.sessionVault(() => true), keepStageIds)
            }
          }
          // What an earlier attempt or session began is settled now.
          unfinished = false
          const includePath = (path: string): boolean => {
            for (const copy of runState.conflictCopies.values()) {
              if (copy.path === path) return copy.includeInSync
            }
            return attemptScope(path)
          }
          const sessionGithub = configSelection.source === "speculative-empty"
            ? guardV4SpeculativeConfigGithub(github, config.repoId)
            : github
          const result = await new V4SyncSession({
            github: sessionGithub,
            vault: this.sessionVault(includePath),
            index,
            config,
            keyring,
            ...(indexRoot !== V4_INDEX_ROOT ? { activeDestinationOnly: true as const } : {}),
            forceFullLocalHash: indexRoot !== V4_INDEX_ROOT && request.trigger === "manual",
            conflictPolicy: attemptSettings.conflictPolicy,
            abortChangePercent: attemptSettings.abortChangePercent,
            askConflict: async ({ path }, details) => {
              const earlier = conflictAnswers.get(details.key)
              if (earlier) return earlier
              const similar = details.similar.filter(key => !conflictAnswers.has(key))
              const { resolution, forAll } = await askConflict(this.plugin.app, { path, details, similar: similar.length, signal, remoteName: remoteName(settings) })
              if (forAll) for (const key of [details.key, ...similar]) conflictAnswers.set(key, resolution)
              return resolution
            },
            includePath,
            runState,
            recoveryStore,
            recoveredLocalState: reconciledRecovery ?? undefined,
            signal,
            onEncryptionMeasured: milliseconds => {
              if (!Number.isFinite(milliseconds) || milliseconds < 0) return
              this.runEncryptionMs = (this.runEncryptionMs ?? 0) + milliseconds
            },
            onHashingMeasured: milliseconds => {
              if (!Number.isFinite(milliseconds) || milliseconds < 0) return
              this.runHashingMs = (this.runHashingMs ?? 0) + milliseconds
            },
            onDecryptionMeasured: milliseconds => {
              if (!Number.isFinite(milliseconds) || milliseconds < 0) return
              this.runDecryptionMs = (this.runDecryptionMs ?? 0) + milliseconds
            },
            onFinishing: () => {
              maybeStored = request.operation === "normal"
              this.progressStore.update({ finishing: true })
            },
            onProgress: patch => {
              if (patch.phase === "checking-remote") return
              this.progressStore.update(patch)
            },
          }).sync({
            operation: request.operation,
            allowThresholdOverride: !!request.allowThresholdOverride,
            changes: changes.length > 0 && (fullScanNeeded || progressAttempt > 1) ? [...changes, { type: "rescan", mtime: Date.now() }] : changes,
          })
          this.progressStore.update({ phase: "saving-index", currentPath: undefined, currentDirection: undefined })
          if (await this.resolveInstalledSyncIndexRoot(routeInput) !== indexRoot) throw new V4ReencryptionSyncFencedError()
          await this.saveIndex(index, previousShardStates, indexRoot)
          // It would only get older from here, and an old base must not decide a later sync.
          if (opened.stored) await this.adapter.write(`${opened.stored}/index.json`, "{}")
          const recoveredRunId = !result.recoveryRunId
            && reconciledRecovery
            && reconciledRecovery.header.phase !== "index-committed"
            && (
              reconciledRecovery.header.phase === "replan-required"
              || (
                !!reconciledRecovery.header.verifiedRemoteHead
                && index.remoteCommitSha === reconciledRecovery.header.verifiedRemoteHead
              )
            )
            ? reconciledRecovery.header.runId
            : undefined
          const recoveryRunId = result.recoveryRunId ?? recoveredRunId
          if (recoveryRunId) await markV4RecoveryIndexCommitted(recoveryStore, recoveryRunId)
          if (indexRoot !== V4_INDEX_ROOT) {
            // A failed redundant checkpoint must not replay an already committed Sync.
            // The checkpoint's authenticated readback will reject torn copies.
            try {
              const terminal = await recoveryStore.load()
              if (terminal && terminal.header.phase !== "index-committed") throw Error("Ordinary recovery remains pending.")
              if (await this.resolveInstalledSyncIndexRoot({ ...routeInput, checkpointIndex: true }) !== indexRoot) throw Error("Active checkpoint route changed.")
            } catch {
              if (!this.disposed) new Notice("GitHub Sync: Sync completed, but the redundant Destination Index checkpoint could not be verified. Keep recovery files.", 10000)
            }
          }
          // Initializing an empty branch creates a real remote config/HEAD commit,
          // despite changing zero logical files. Existing force/no-op UX stays unchanged.
          const initializedEmptyBranch = result.changedFiles === 0
            && request.operation === "normal"
            && configSelection.source === "speculative-empty"
            && !!result.commitSha
          if (result.changedFiles === 0 && request.trigger === "manual" && !initializedEmptyBranch) {
            new Notice("GitHub Sync: No changes")
          }
          if (this.credentialGeneration === runCredentialGeneration) this.fullScanNeeded = false
          this.shownFailures.clear()
          this.otherFailures = 0
          this.progressStore.finish(result.changedFiles === 0 && !initializedEmptyBranch ? "no-change" : "success", { lastSyncTime: Date.now() })
          syncConsoleLog(settings, "info", "V4 sync completed", {
            operation: request.operation,
            trigger: request.trigger,
            changedFiles: result.changedFiles,
            attempt: progressAttempt,
          })
          return { changedFiles: result.changedFiles }
        } catch (error) {
          lastError = error
          if (error instanceof V4ChangeGuardError && !request.allowThresholdOverride && request.operation !== "normal") {
            this.progressStore.update({ phase: "blocked", currentPath: undefined, currentDirection: undefined })
            const confirmed = await this.confirmThresholdOverride(error, request.operation, signal)
            throwIfV4Aborted(signal)
            if (!confirmed) throw new V4DecisionRequiredError("Sync cancelled because the modification threshold was exceeded.")
            request.allowThresholdOverride = true
            casAttempt--
            continue
          }
          const publicationRace = isV4PublicationRaceError(error)
          if (publicationRace && error.publicationOutcome === "not-published") maybeStored = false
          const recoveryReplan = error instanceof V4RecoveryReplanRequiredError && request.operation === "normal"
          if (casAttempt === 3 || (!publicationRace && !recoveryReplan)) {
            if (publicationRace && casAttempt === 3) {
              throw new V4PublicationRaceError({
                phase: error.phase,
                expectedHeadSha: error.expectedHeadSha,
                observedHeadSha: error.observedHeadSha,
                publicationOutcome: error.publicationOutcome,
                evidence: error.evidence,
                cause: error.cause,
                message: "Remote branch changed repeatedly while syncing. Please try again.",
              })
            }
            throw error
          }
          if (publicationRace) runState.conflictCopyStages?.clear()
          this.progressStore.update({
            phase: "retrying",
            attempt: progressAttempt + 1,
            currentPath: undefined,
            currentDirection: undefined,
            pull: { completed: 0, total: undefined },
            push: { completed: 0, total: undefined },
          })
        }
      }
      throw lastError
    } catch (error) {
      if (error instanceof V4ReencryptionSyncFencedError) {
        this.reencryptionSyncFenced = true
        this.plugin.disableWatch?.()
        this.progressStore.update({ phase: "blocked" })
      }
      // A stopped transfer can surface as a different error. The ones below describe files that need attention.
      if (error instanceof V4CancelledError || (signal.aborted && !(error instanceof V4OpenEditorConflictError
        || error instanceof V4ManualRecoveryRequiredError || error instanceof V4PublishedLocalApplyError))) {
        this.waitingForNote = undefined
        this.progressStore.finish("stopped")
        if (!this.disposed) new Notice(maybeStored
          ? `Sync stopped. Your files are safe. Some changes may already be stored in ${remoteName(settings)}. Select Sync now to finish.`
          : "Sync stopped. Your files are safe. Automatic sync waits until you select Sync now.")
        return { changedFiles: 0, cancelled: true }
      }
      let retry = request.operation === "normal" && !signal.aborted && !this.coordinator.isAutomaticSyncPaused
        ? retryAfterV4Failure(error, unfinished, this.progressStore.snapshot.phase) : undefined
      if (retry?.limited && ++this.otherFailures >= MAX_OTHER_FAILURES) retry = undefined
      if (retry && this.transferredBytes() >= LARGE_TRANSFER_BYTES) retry.longest = true
      const automatic = this.automaticSyncEnabled
      const willRetry = automatic && !!retry && (retry.limited ? "limited" : true)
      const openNote = willRetry && error instanceof V4OpenEditorConflictError ? error.targetPath : undefined
      this.waitingForNote = openNote
      // Third-party adapters can reject with null, a string, or an arbitrary
      // value. Never throw again while publishing the terminal failed state,
      // or expose a raw non-Error payload (which may contain credentials).
      const message = openNote !== undefined
        ? `${openNote} was changed on another device, but it is open here. Close the note, and sync continues by itself.`
        : retry && (error instanceof GitHubTransportUnconfirmedError || error instanceof V4GitMutationOutcomeUnknownError)
        ? "GitHub could not be reached."
        : error instanceof Error && typeof error.message === "string" && error.message.trim()
        ? redactConfiguredSecrets(error.message, settings)
        : "Unexpected Sync failure."
      const snapshot = this.progressStore.snapshot
      const publicationRace = isV4PublicationRaceError(error) ? error : undefined
      syncConsoleLog(settings, "warn", "V4 sync failed", {
        operation: request.operation,
        trigger: request.trigger,
        attempt: snapshot.attempt,
        phase: snapshot.phase,
        currentPath: snapshot.currentPath,
        publicationPhase: publicationRace?.phase,
        expectedHeadSha: publicationRace?.expectedHeadSha,
        observedHeadSha: publicationRace?.observedHeadSha,
        publicationOutcome: publicationRace?.publicationOutcome,
        publicationEvidence: publicationRace?.evidence,
        publicationCause: publicationRace?.cause,
        error,
      })
      this.progressStore.finish("failed", { errorMessage: message, willRetry, automaticSyncOff: !automatic })
      const guidance = v4FailureGuidance(this.progressStore.snapshot)
      if (openNote === undefined && error instanceof V4OpenEditorConflictError) {
        this.askUserToReviewOpenEditor(error, guidance)
      } else if (error instanceof V4ManualRecoveryRequiredError) {
        // Never present a destructive override when backup evidence is missing.
        this.askUserToReviewRecovery(error, message, guidance)
      } else if (error instanceof V4PublishedLocalApplyError) {
        this.askUserToReviewPublishedMerge(error, message, guidance)
      } else if (!willRetry || request.trigger === "manual" || !this.shownFailures.has(message)) {
        this.shownFailures.add(message)
        new Notice(openNote !== undefined
          ? `GitHub Sync: ${message}`
          : `GitHub Sync failed: ${/[.!?]$/u.test(message) ? message : `${message}.`} ${guidance}`, 10000)
      }
      return { changedFiles: 0, failed: true, retry }
    } finally {
      restoreThrottling()
      bootstrapRecoveryKeyCache?.key.fill(0)
      ;(github as unknown as { setV4AbortSignal?(signal?: AbortSignal): void } | undefined)?.setV4AbortSignal?.(undefined)
      this.plugin.isSyncInProgress = false
      if (!this.disposed && !this.reencryptionSyncFenced) {
        this.plugin.enableWatch()
        if (this.coordinator.pendingCount > 0 && !["failed", "stopped"].includes(this.progressStore.snapshot.lifecycle)) this.beginWaitingRun()
      }
    }
  }

  /** In both directions since this run began. */
  private transferredBytes(): number {
    const now = this.diagnosticsClient?.transportMetricsSnapshot
    const before = this.diagnosticsBaseline
    return now ? now.requestBytes + now.responseBytes - (before?.requestBytes ?? 0) - (before?.responseBytes ?? 0) : 0
  }

  /** Without encryption, everyone can read a public repository, including older versions of the notes. */
  private async confirmPublicRepository(github: V4RemoteClient, settings: FastSync["settings"], signal: AbortSignal): Promise<void> {
    const repository = `${settings.githubOwner}/${settings.githubRepo}`
    if (settings.storageProvider === "s3" || settings.encryptionMode !== "plaintext" || !github.isPublicRepository
      || this.repositoryChecked === repository) return
    if (readDeviceValue(this.plugin.app, PUBLIC_REPOSITORY_KEY) !== repository && await github.isPublicRepository()) {
      if (!await this.askPublicRepository(repository, signal)) {
        throwIfV4Aborted(signal)
        throw new V4DecisionRequiredError(`${repository} is public and encryption is off, so this sync sent nothing. Use a private repository or turn on encryption in Settings.`)
      }
      writeDeviceValue(this.plugin.app, PUBLIC_REPOSITORY_KEY, repository)
    }
    this.repositoryChecked = repository
  }

  private askPublicRepository(repository: string, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      const modal = new Modal(this.plugin.app)
      const cancel = () => modal.close()
      let accepted = false
      modal.onClose = () => {
        signal.removeEventListener("abort", cancel)
        resolve(accepted)
      }
      signal.addEventListener("abort", cancel, { once: true })
      modal.titleEl.setText("This repository is public")
      modal.contentEl.createEl("p", { text: `Encryption is off. Anyone on the internet can read the notes you sync to ${repository}, and older versions stay readable after you delete a note.` })
      modal.contentEl.createEl("p", { text: "This sync sends nothing until you decide. To keep your notes private, cancel, then use a private repository or turn on encryption." })
      const buttons = modal.contentEl.createDiv()
      buttons.createEl("button", { text: "Cancel" }).onclick = cancel
      const confirm = buttons.createEl("button", { text: "Publish my notes" })
      confirm.addClass("mod-warning")
      confirm.onclick = () => {
        accepted = true
        modal.close()
      }
      modal.open()
    })
  }

  private askUserToReviewPublishedMerge(error: V4PublishedLocalApplyError, safeMessage: string, guidance: string): void {
    const modal = new Modal(this.plugin.app)
    modal.titleEl.setText("GitHub Sync: Published Merge needs manual review")
    modal.contentEl.createEl("p", { text: `The merged note is stored in ${remoteName(this.plugin.settings)}, but this device could not finish writing it locally. The local index may still refer to the older version.` })
    modal.contentEl.createEl("p", { text: `Affected note: ${error.targetPath}` })
    modal.contentEl.createEl("p", { text: `Published commit: ${error.publishedCommitSha}` })
    modal.contentEl.createEl("p", { text: "Leave the vault and the stored data as they are. Back up the vault, inspect all recently merged notes (some may already be written), compare them with the published version in Sync Center, and resolve differences manually before retrying. Do not Force Push or Force Pull to dismiss this warning." })
    modal.contentEl.createEl("p", { text: guidance })
    const buttons = modal.contentEl.createDiv()
    buttons.createEl("button", { text: "Keep files unchanged" }).onclick = () => modal.close()
    buttons.createEl("button", { text: "Copy recovery details" }).onclick = () => {
      void navigator.clipboard?.writeText(safeMessage).catch(() => new Notice("Could not copy recovery details."))
    }
    modal.open()
  }

  private askUserToReviewOpenEditor(error: V4OpenEditorConflictError, guidance: string): void {
    const modal = new Modal(this.plugin.app)
    modal.titleEl.setText("GitHub Sync: Open note needs review")
    modal.contentEl.createEl("p", { text: `Sync paused to protect edits in ${error.targetPath}.` })
    modal.contentEl.createEl("p", { text: "Save your edits, close this note in all Obsidian panes, then retry Sync. The pending recovery journal and staged data are retained until the conflict is reviewed. No overwrite or deletion is authorized by closing this dialog." })
    modal.contentEl.createEl("p", { text: "If the editor contains changes you want to keep, copy or save them before closing the note." })
    modal.contentEl.createEl("p", { text: guidance })
    modal.contentEl.createEl("button", { text: "Keep files unchanged" }).onclick = () => modal.close()
    modal.open()
  }

  private askUserToReviewRecovery(error: V4ManualRecoveryRequiredError, safeMessage: string, guidance: string): void {
    const modal = new Modal(this.plugin.app)
    modal.titleEl.setText("GitHub Sync: Recovery needs your review")
    modal.contentEl.createEl("p", { text: "Automatic recovery has paused because the plugin cannot prove which file should be restored safely." })
    modal.contentEl.createEl("p", { text: `Affected file: ${error.targetPath}` })
    modal.contentEl.createEl("p", { text: safeMessage })
    modal.contentEl.createEl("p", { text: "No automatic overwrite or backup deletion will be attempted. Keep the .target-backup and .replacement-residue files. Review a copy of the vault before making any manual changes." })
    modal.contentEl.createEl("p", { text: guidance })
    const buttons = modal.contentEl.createDiv()
    buttons.createEl("button", { text: "Keep files unchanged" }).onclick = () => modal.close()
    buttons.createEl("button", { text: "Copy recovery details" }).onclick = () => {
      void navigator.clipboard?.writeText(safeMessage).catch(() => new Notice("Could not copy recovery details."))
    }
    modal.open()
  }

  private async confirmThresholdOverride(error: V4ChangeGuardError, operation: "forcePush" | "forcePull", signal: AbortSignal): Promise<boolean> {
    throwIfV4Aborted(signal)
    return new Promise(resolve => {
      const modal = new Modal(this.plugin.app)
      let settled = false
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        modal.close()
        resolve(value)
      }
      const stop = () => finish(false)
      signal.addEventListener("abort", stop, { once: true })
      modal.onClose = () => {
        signal.removeEventListener("abort", stop)
        if (!settled) { settled = true; resolve(false) }
      }
      modal.titleEl.setText("Modification threshold exceeded")
      modal.contentEl.createEl("p", { text: `${error.changePercent}% of logical files would change; the limit is ${error.thresholdPercent}%.` })
      modal.contentEl.createEl("p", { text: "Override the guard for this force operation only?" })
      const buttons = modal.contentEl.createDiv()
      buttons.createEl("button", { text: "Cancel" }).onclick = () => finish(false)
      const confirm = buttons.createEl("button", { text: operation === "forcePush" ? "Override and force push" : "Override and force pull" })
      confirm.addClass("mod-warning")
      confirm.onclick = () => finish(true)
      modal.open()
    })
  }
}