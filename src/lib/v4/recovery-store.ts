import { bytesToUtf8, fromBase64, sha256Hex, toBase64, utf8ToBytes } from "../bytes"
import { collectV4ContentSource, DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES } from "./content-source"
import { decryptV4Payload, encryptV4Payload } from "./crypto"
import type { V4LocalIndexAdapter } from "./local-index"
import { assertV4LocalTargetPrecondition, V4FileUnavailableError, V4LocalTargetChangedError, type V4LocalIo } from "./local-io"
import { hashV4StableContentSource } from "./object-stream"
import { normalizeV4VaultPath, v4PathKey } from "./paths"
import { V4StageMissingError } from "./platform-io"
import type { V4StageRef } from "./staging-store"
import type { V4RecoveryHeader, V4RecoveryPayload, V4RecoveryPhase, V4RecoverySnapshot } from "./recovery-types"
import { reconcileV4CandidatePublication, type V4PublishReconcileResult, type V4PublishReconcilerGithub } from "./publish-reconciler"

import { boundedMap } from "./bounded-map"
import { throwIfV4Aborted } from "./cancellation"
const V4_RECOVERY_SCHEMA_VERSION = 1 as const
const VALID_PHASES = new Set<V4RecoveryPhase>([
  "publish-intent",
  "remote-verified",
  "local-committing",
  "replan-required",
  "index-committed",
])

export class V4RecoveryRequiredError extends Error {
  constructor(message = "V4 recovery state is unreadable and requires recovery.") {
    super(message)
    this.name = "V4RecoveryRequiredError"
  }
}

export interface V4RecoveryStore {
  load(): Promise<V4RecoverySnapshot | null>
  save(input: Omit<V4RecoveryHeader, "schemaVersion" | "generation" | "payloadCiphertext" | "integrity"> & { payload?: V4RecoveryPayload | undefined }): Promise<V4RecoverySnapshot>
}

function join(root: string, child: string): string {
  return `${root.replace(/\/+$/u, "")}/${child.replace(/^\/+/, "")}`
}

function slotPath(root: string, slot: number): string {
  return join(root, `slot-${slot}.json`)
}

async function ensureDirectoryChain(adapter: V4LocalIndexAdapter, path: string): Promise<void> {
  let current = ""
  for (const segment of path.split("/").filter(Boolean)) {
    current = current ? `${current}/${segment}` : segment
    try { await adapter.mkdir(current) } catch (error) { if (!/exist/iu.test((error as Error).message)) throw error }
  }
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string"
}

function isHeader(value: unknown): value is V4RecoveryHeader {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const header = value as Partial<V4RecoveryHeader>
  return header.schemaVersion === V4_RECOVERY_SCHEMA_VERSION
    && Number.isSafeInteger(header.generation) && (header.generation ?? 0) > 0
    && typeof header.runId === "string" && header.runId.length > 0
    && typeof header.phase === "string" && VALID_PHASES.has(header.phase as V4RecoveryPhase)
    && (header.expectedRemoteHead === null || typeof header.expectedRemoteHead === "string")
    && isOptionalString(header.journalId)
    && isOptionalString(header.candidateCommitSha)
    && isOptionalString(header.verifiedRemoteHead)
    && isOptionalString(header.payloadCiphertext)
    && typeof header.integrity === "string" && /^[0-9a-f]{64}$/u.test(header.integrity)
}

function integrityView(header: Omit<V4RecoveryHeader, "integrity">): object {
  return {
    schemaVersion: header.schemaVersion,
    generation: header.generation,
    runId: header.runId,
    journalId: header.journalId,
    phase: header.phase,
    expectedRemoteHead: header.expectedRemoteHead,
    candidateCommitSha: header.candidateCommitSha,
    verifiedRemoteHead: header.verifiedRemoteHead,
    payloadCiphertext: header.payloadCiphertext,
  }
}

async function integrityFor(header: Omit<V4RecoveryHeader, "integrity">): Promise<string> {
  return sha256Hex(utf8ToBytes(JSON.stringify(integrityView(header))))
}

function isNormalizedRecoveryPath(value: unknown): value is string {
  if (typeof value !== "string") return false
  try { return normalizeV4VaultPath(value) === value } catch { return false }
}

function isValidRecoveryPrecondition(value: unknown, path: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as { path?: unknown; exists?: unknown; size?: unknown; mtime?: unknown; hash?: unknown }
  if (candidate.path !== path || typeof candidate.exists !== "boolean") return false
  if (!candidate.exists) return candidate.size === undefined && candidate.mtime === undefined && candidate.hash === undefined
  return Number.isSafeInteger(candidate.size) && (candidate.size as number) >= 0
    && typeof candidate.mtime === "number" && Number.isFinite(candidate.mtime)
    && (candidate.hash === undefined || (typeof candidate.hash === "string" && /^[0-9a-f]{64}$/u.test(candidate.hash)))
}

function isValidRecoveryStage(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const stage = value as Partial<V4StageRef>
  return typeof stage.stageId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(stage.stageId)
    && typeof stage.hash === "string" && /^[0-9a-f]{64}$/u.test(stage.hash)
    && Number.isSafeInteger(stage.size) && (stage.size ?? -1) >= 0
    && typeof stage.mtime === "number" && Number.isFinite(stage.mtime)
}

function isPayload(value: unknown): value is V4RecoveryPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const payload = value as Partial<V4RecoveryPayload>
  if (!Array.isArray(payload.mutations) || !Array.isArray(payload.completedMutationIds)) return false
  if (payload.operation !== undefined && !["normal", "forcePush", "forcePull"].includes(payload.operation)) return false
  if (payload.abandoned !== undefined && payload.abandoned !== true) return false
  const ids = new Set<string>()
  for (const mutation of payload.mutations) {
    if (!mutation || typeof mutation !== "object" || Array.isArray(mutation)) return false
    const candidate = mutation as V4RecoveryPayload["mutations"][number]
    if (typeof candidate.id !== "string" || !candidate.id || ids.has(candidate.id)) return false
    ids.add(candidate.id)
    if (!isNormalizedRecoveryPath(candidate.path)) return false
    if (candidate.kind === "rename" && !isNormalizedRecoveryPath(candidate.from)) return false
    if (!isValidRecoveryPrecondition(candidate.precondition, candidate.kind === "rename" ? candidate.from : candidate.path)) return false
    if (candidate.kind === "trash" ? isOptionalString(candidate.after) : candidate.kind === "rename") continue
    if (candidate.kind !== "stage-write" || !isValidRecoveryStage(candidate.stage)) return false
  }
  if (payload.publishedCreates !== undefined) {
    if (!Array.isArray(payload.publishedCreates)) return false
    const paths = new Set<string>()
    const fileIds = new Set<string>()
    for (const entry of payload.publishedCreates) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || !isNormalizedRecoveryPath(entry.path)
        || typeof entry.fileId !== "string" || !entry.fileId
        || typeof entry.hash !== "string" || !/^[0-9a-f]{64}$/u.test(entry.hash)
        || !Number.isSafeInteger(entry.size) || entry.size < 0) return false
      const pathKey = entry.path.normalize("NFC").toLowerCase()
      if (paths.has(pathKey) || fileIds.has(entry.fileId)) return false
      paths.add(pathKey)
      fileIds.add(entry.fileId)
    }
  }
  if (payload.publishedCreateVerifiedHead !== undefined
    && (typeof payload.publishedCreateVerifiedHead !== "string"
      || !payload.publishedCreateVerifiedHead
      || !payload.publishedCreates?.length)) return false
  const completed = new Set<string>()
  for (const id of payload.completedMutationIds) {
    if (typeof id !== "string" || !ids.has(id) || completed.has(id)) return false
    completed.add(id)
  }
  return true
}

export function createV4RecoveryStore(options: {
  adapter: V4LocalIndexAdapter
  root: string
  repoId: string
  payloadKey?: Uint8Array | undefined
}): V4RecoveryStore {
  const root = options.root.replace(/\/+$/u, "")
  if (!root) throw new Error("V4 recovery root is required.")
  if (!options.repoId) throw new Error("V4 recovery repository id is required.")

  const decodePayload = async (header: V4RecoveryHeader): Promise<V4RecoveryPayload | undefined> => {
    if (!header.payloadCiphertext) return undefined
    let bytes = fromBase64(header.payloadCiphertext)
    if (options.payloadKey) {
      bytes = await decryptV4Payload(options.payloadKey, bytes, {
        kind: "journal",
        aad: `local-recovery:${options.repoId}:${header.runId}:${header.generation}`,
      })
    }
    let parsed: unknown
    try { parsed = JSON.parse(bytesToUtf8(bytes)) } catch { throw new V4RecoveryRequiredError("V4 recovery payload is invalid.") }
    if (!isPayload(parsed)) throw new V4RecoveryRequiredError("V4 recovery payload shape is invalid.")
    return parsed
  }

  const readSlot = async (slot: number): Promise<{ present: boolean; header?: V4RecoveryHeader }> => {
    const path = slotPath(root, slot)
    if (!(await options.adapter.exists(path))) return { present: false }
    let parsed: unknown
    try { parsed = JSON.parse(await options.adapter.read(path)) } catch { return { present: true } }
    if (!isHeader(parsed)) return { present: true }
    const header = parsed
    const { integrity, ...withoutIntegrity } = header
    if (await integrityFor(withoutIntegrity) !== integrity) return { present: true }
    return { present: true, header }
  }

  const load = async (): Promise<V4RecoverySnapshot | null> => {
    const slots = await Promise.all([readSlot(0), readSlot(1)])
    const validHeaders = slots.flatMap(slot => slot.header ? [slot.header] : [])
    if (validHeaders.length === 0) {
      if (slots.some(slot => slot.present)) throw new V4RecoveryRequiredError()
      return null
    }
    const header = validHeaders.reduce((latest, candidate) => candidate.generation > latest.generation ? candidate : latest)
    try {
      const payload = await decodePayload(header)
      return { header, payload }
    } catch (error) {
      if (error instanceof V4RecoveryRequiredError) throw error
      throw new V4RecoveryRequiredError("V4 recovery payload cannot be decrypted.")
    }
  }

  /** Generation of this store's own last save, so that saving again need not read and decrypt it first. */
  let savedGeneration: number | undefined

  return {
    async load() {
      savedGeneration = undefined // What is found on disk now decides, for example after damage.
      return load()
    },
    async save(input) {
      if (input.payload && !isPayload(input.payload)) {
        throw new V4RecoveryRequiredError("V4 recovery payload shape is invalid.")
      }
      const ownGeneration = savedGeneration
      savedGeneration = undefined // Until this save succeeds, what is on disk is unknown.
      const previousGeneration = ownGeneration ?? (await load())?.header.generation ?? 0
      if (!Number.isSafeInteger(previousGeneration) || previousGeneration >= Number.MAX_SAFE_INTEGER) {
        throw new V4RecoveryRequiredError("V4 recovery generation cannot be incremented safely.")
      }
      const generation = previousGeneration + 1
      let payloadCiphertext: string | undefined
      if (input.payload) {
        let bytes = utf8ToBytes(JSON.stringify(input.payload))
        if (options.payloadKey) {
          bytes = await encryptV4Payload(options.payloadKey, bytes, {
            kind: "journal",
            aad: `local-recovery:${options.repoId}:${input.runId}:${generation}`,
          })
        }
        payloadCiphertext = toBase64(bytes)
      }
      const withoutIntegrity: Omit<V4RecoveryHeader, "integrity"> = {
        schemaVersion: V4_RECOVERY_SCHEMA_VERSION,
        generation,
        runId: input.runId,
        journalId: input.journalId,
        phase: input.phase,
        expectedRemoteHead: input.expectedRemoteHead,
        candidateCommitSha: input.candidateCommitSha,
        verifiedRemoteHead: input.verifiedRemoteHead,
        payloadCiphertext,
      }
      const header: V4RecoveryHeader = { ...withoutIntegrity, integrity: await integrityFor(withoutIntegrity) }
      if (ownGeneration === undefined) await ensureDirectoryChain(options.adapter, root)
      await options.adapter.write(slotPath(root, generation % 2), JSON.stringify(header))
      savedGeneration = generation
      return { header, payload: input.payload }
    },
  }
}

export interface V4RecoveryLocalApplyResult {
  snapshot: V4RecoverySnapshot
  replanRequired: boolean
  /** Changes that were not made because a file was in use. `error` is missing where another one was the cause. */
  skipped: V4SkippedMutation[]
}

export interface V4SkippedMutation {
  mutation: V4RecoveryPayload["mutations"][number]
  error?: V4FileUnavailableError
}

function saveFromSnapshot(
  store: V4RecoveryStore,
  snapshot: V4RecoverySnapshot,
  phase: V4RecoveryPhase,
  payload: V4RecoveryPayload | undefined,
): Promise<V4RecoverySnapshot> {
  return store.save({
    runId: snapshot.header.runId,
    journalId: snapshot.header.journalId,
    phase,
    expectedRemoteHead: snapshot.header.expectedRemoteHead,
    candidateCommitSha: snapshot.header.candidateCommitSha,
    verifiedRemoteHead: snapshot.header.verifiedRemoteHead,
    payload,
  })
}

async function targetMatchesStage(io: V4LocalIo, path: string, stage: V4StageRef): Promise<boolean | "missing"> {
  if (!io.stat) return false
  const stat = await io.stat(path)
  if (!stat) return "missing"
  if (stat.size !== stage.size) return false
  if (stage.size <= DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
    try { return await sha256Hex(await io.read(path)) === stage.hash } catch { return false }
  }
  if (!io.openContentSource) return false
  try {
    const source = await io.openContentSource({
      kind: "vault",
      path,
      expectedHash: stage.hash,
      expectedSize: stage.size,
      expectedMtime: stat.mtime,
    })
    return await hashV4StableContentSource(source, { chunkBytes: 4 * 1024 * 1024 }) === stage.hash
  } catch {
    return false
  }
}

/**
 * Stage IDs are physical owners of one stage path (and, on Desktop, one
 * .target-backup / .replacement-residue pair). A stage may not stand in for
 * two distinct WAL mutations: its first commit consumes the path, and its
 * backup cannot prove ownership of another target. Reject before any mutation.
 */
export function assertUniqueV4RecoveryStageOwners(mutations: readonly V4RecoveryPayload["mutations"][number][]): void {
  const used = new Set<string>()
  for (const mutation of mutations) {
    if (mutation.kind !== "stage-write") continue
    if (used.has(mutation.stage.stageId)) {
      throw new V4RecoveryRequiredError("V4 recovery stage is shared by multiple target mutations; manual recovery required.")
    }
    used.add(mutation.stage.stageId)
  }
}

/** Each receipt rewrites the whole journal, so receipts are saved in batches. */
const RECEIPT_BATCH_FILES = 50
const RECEIPT_BATCH_BYTES = 16 * 1024 * 1024
/** More than this is a problem with the folder or drive, not with single files. */
const MAX_UNAVAILABLE_FILES = 50
/** New files written at the same time on desktop. Most of the time per file is waiting for file calls. */
const PARALLEL_NEW_FILES = 8

/**
 * After a crash, up to one batch of applied files has no receipt. Replay recognises those by content
 * hash (or absence) and never overwrites a file that was edited in between.
 */
export async function applyV4RecoveryLocalMutations(input: {
  store: V4RecoveryStore
  snapshot: V4RecoverySnapshot
  io: V4LocalIo
  onApplying?: (mutation: V4RecoveryPayload["mutations"][number]) => void
  /** `committed` is present when the written file was verified and its time is known. */
  onApplied?: (mutation: V4RecoveryPayload["mutations"][number], committed?: { mtime: number } | void) => void
  signal?: AbortSignal | undefined
}): Promise<V4RecoveryLocalApplyResult> {
  let snapshot = input.snapshot
  const payload: V4RecoveryPayload = snapshot.payload
    ? { ...snapshot.payload, completedMutationIds: [...snapshot.payload.completedMutationIds] }
    : { mutations: [], completedMutationIds: [] }
  // Verify stage ownership before stat/commit/receipt/finalize on any target.
  // Shared stage paths cannot be applied twice, even in a non-native fallback.
  assertUniqueV4RecoveryStageOwners(payload.mutations)
  const completed = new Set(payload.completedMutationIds)

  type Mutation = V4RecoveryPayload["mutations"][number]
  let unsaved: Mutation[] = []
  const unsavedPaths = new Set<string>()
  let unsavedBytes = 0
  const pathsOf = (mutation: Mutation): string[] => mutation.kind === "rename" ? [mutation.from, mutation.path] : [mutation.path]
  const skipped: V4SkippedMutation[] = []
  const skippedIds = new Set<string>()
  const skippedPaths = new Set<string>()
  const finalize = async (mutation: Mutation): Promise<void> => {
    if (mutation.kind !== "stage-write") return
    await input.io.finalizeStage?.({ stage: mutation.stage, path: mutation.path, precondition: mutation.precondition })
    try { await input.io.staging?.remove(mutation.stage) } catch {}
  }
  const saveReceipts = async (): Promise<void> => {
    if (unsaved.length === 0) return
    const batch = unsaved
    unsaved = []
    unsavedPaths.clear()
    unsavedBytes = 0
    for (const mutation of batch) completed.add(mutation.id)
    payload.completedMutationIds = [...completed]
    snapshot = await saveFromSnapshot(input.store, snapshot, "local-committing", payload)
    // Stages and original backups must outlive the crash window of their receipts.
    await boundedMap(batch, input.io.preferStagedCommit ? PARALLEL_NEW_FILES : 1, finalize)
  }
  const applied = async (mutation: Mutation, committed: { mtime: number } | void): Promise<void> => {
    unsaved.push(mutation)
    for (const path of pathsOf(mutation)) unsavedPaths.add(v4PathKey(path))
    if (mutation.kind === "stage-write") unsavedBytes += mutation.stage.size
    // Desktop keeps the original of an overwritten file as a backup that blocks sync if the user edits
    // the file before the backup is finalized, so do not leave those open.
    const hasBackup = !!input.io.preferStagedCommit && mutation.kind === "stage-write" && mutation.precondition.exists
    if (hasBackup || unsaved.length >= RECEIPT_BATCH_FILES || unsavedBytes >= RECEIPT_BATCH_BYTES) await saveReceipts()
    input.onApplied?.(mutation, committed)
  }
  /** Replay runs in order, so a later change to the same name must not be mistaken for an earlier one. */
  const overlaps = (paths: ReadonlySet<string>, path: string): boolean => {
    const key = v4PathKey(path)
    return paths.has(key) || [...paths].some(other => other.startsWith(`${key}/`) || key.startsWith(`${other}/`))
  }
  const skip = (mutation: Mutation, error?: V4FileUnavailableError): void => {
    skipped.push(error ? { mutation, error } : { mutation })
    skippedIds.add(mutation.id)
    for (const path of pathsOf(mutation)) skippedPaths.add(v4PathKey(path))
    if (error && skipped.filter(item => item.error).length > MAX_UNAVAILABLE_FILES) {
      throw new Error(`Sync stopped because more than ${MAX_UNAVAILABLE_FILES} files could not be changed. ${error.message} Check that other programs are not using the vault and that you may write to it, then sync again.`)
    }
  }
  /** A skipped change leaves its file where it is, so what needs that name or replaces that file waits as well. */
  const waitsForSkipped = (mutation: Mutation): boolean => skipped.length > 0
    && ((mutation.kind === "trash" && mutation.after !== undefined && skippedIds.has(mutation.after))
      || pathsOf(mutation).some(path => overlaps(skippedPaths, path)))
  const replan = async (): Promise<V4RecoveryLocalApplyResult> => {
    await saveReceipts()
    snapshot = await saveFromSnapshot(input.store, snapshot, "replan-required", payload)
    return { snapshot, replanRequired: true, skipped }
  }

  /** Changes the file and nothing else, so that several can run at the same time. */
  const perform = async (mutation: Mutation): Promise<{ mtime: number } | void> => {
    input.onApplying?.(mutation)
    if (mutation.kind === "trash") {
      const current = input.io.stat ? await input.io.stat(mutation.path) : undefined
      if (!input.io.stat || current) {
        await assertV4LocalTargetPrecondition(input.io, mutation.precondition)
        await input.io.trash(mutation.path)
      }
      return
    }
    if (mutation.kind === "rename") {
      if (!input.io.rename) throw new V4RecoveryRequiredError(`V4 recovery cannot rename a file: ${mutation.id}`)
      return input.io.rename(mutation.from, mutation.path, mutation.precondition)
    }

    const target = await targetMatchesStage(input.io, mutation.path, mutation.stage)
    if (target === true) return
    // A staged commit checks right before its rename that a new file still does not exist.
    const absent = target === "missing" && !mutation.precondition.exists && !!input.io.preferStagedCommit
    if (!absent) await assertV4LocalTargetPrecondition(input.io, mutation.precondition)
    if (input.io.preferStagedCommit || mutation.stage.size > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
      if (!input.io.commitStage) throw new V4RecoveryRequiredError(`V4 recovery cannot commit staged content: ${mutation.id}`)
      return input.io.commitStage({ stage: mutation.stage, path: mutation.path, precondition: mutation.precondition })
    }
      if (!input.io.staging) throw new V4RecoveryRequiredError(`V4 recovery stage is unavailable: ${mutation.id}`)
      const source = await input.io.staging.open(mutation.stage)
      const bytes = await collectV4ContentSource(source, DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES, input.signal)
      if (await sha256Hex(bytes) !== mutation.stage.hash) throw new V4RecoveryRequiredError(`V4 recovery stage hash mismatch: ${mutation.id}`)
      return input.io.write(mutation.path, bytes, mutation.stage.mtime)
  }

  /** The next mutations that can run together: new files on desktop that have nothing to do with each other. */
  const nextGroup = (start: number): Mutation[] => {
    const group: Mutation[] = []
    const paths = new Set<string>()
    let bytes = 0
    for (const mutation of payload.mutations.slice(start, start + PARALLEL_NEW_FILES)) {
      const independent = !!input.io.preferStagedCommit && mutation.kind === "stage-write" && !mutation.precondition.exists
        && !completed.has(mutation.id) && !waitsForSkipped(mutation) && !overlaps(paths, mutation.path)
      if (mutation.kind === "stage-write") bytes += mutation.stage.size
      if (group.length > 0 && (!independent || bytes > RECEIPT_BATCH_BYTES)) break
      group.push(mutation)
      paths.add(v4PathKey(mutation.path))
      if (!independent) break
    }
    return group
  }
  const isTargetChanged = (error: unknown): boolean =>
    error instanceof V4LocalTargetChangedError || error instanceof V4StageMissingError || /local target changed/i.test((error as Error).message)

  try {
    for (let next = 0; next < payload.mutations.length;) {
      throwIfV4Aborted(input.signal)
      const group = nextGroup(next)
      next += group.length
      if (completed.has(group[0]!.id)) {
        await finalize(group[0]!)
        continue
      }
      if (waitsForSkipped(group[0]!)) {
        skip(group[0]!)
        continue
      }
      if (group.some(mutation => pathsOf(mutation).some(path => overlaps(unsavedPaths, path)))) await saveReceipts()
      const results = await Promise.allSettled(group.map(perform))
      // Everything that was written gets its receipt, also when another file of the group failed.
      const errors: unknown[] = []
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") await applied(group[index]!, result.value)
        else if (result.reason instanceof V4FileUnavailableError) skip(group[index]!, result.reason)
        else errors.push(result.reason)
      }
      // A changed file only needs a new plan; any other error must not be hidden by that.
      const failure = errors.find(error => !isTargetChanged(error))
      if (failure !== undefined) throw failure
      if (errors.length > 0) return await replan()
      throwIfV4Aborted(input.signal)
    }
    await saveReceipts()
    return { snapshot, replanRequired: false, skipped }
  } catch (error) {
    // Keep the receipts of a stopped run. Replay still works without them, so report the first error.
    try { await saveReceipts() } catch {}
    throw error
  }
}

/**
 * After a Force Pull that failed, only a new Force Pull may replace or remove what it did not reach.
 * Returns whether there was such a plan.
 */
export async function abandonV4RecoveryPlan(store: V4RecoveryStore): Promise<boolean> {
  const latest = await store.load()
  if (latest?.payload?.operation !== "forcePull" || ["index-committed", "replan-required"].includes(latest.header.phase)) return false
  await saveFromSnapshot(store, latest, latest.header.phase, { ...latest.payload, abandoned: true })
  return true
}

export async function recoverV4PendingState(input: {
  store: V4RecoveryStore
  snapshot: V4RecoverySnapshot
  io: V4LocalIo
  currentRemoteHead: string | null
  publicationGithub?: V4PublishReconcilerGithub
  /** A Force Push publishes what is here now, so it does not finish an earlier Force Pull. */
  abandonForcePull?: boolean
  signal?: AbortSignal | undefined
}): Promise<V4RecoveryLocalApplyResult> {
  throwIfV4Aborted(input.signal)
  let snapshot = input.snapshot
  const header = snapshot.header
  if (header.phase === "index-committed") return { snapshot, replanRequired: false, skipped: [] }
  if (header.phase === "replan-required") return { snapshot, replanRequired: true, skipped: [] }

  if (header.phase === "publish-intent") {
    if (header.candidateCommitSha && input.publicationGithub) {
      const result = await reconcileV4CandidatePublication(input.publicationGithub, {
        candidateCommitSha: header.candidateCommitSha,
        expectedHeadSha: header.expectedRemoteHead,
        journalId: header.journalId,
        signal: input.signal,
      })
      snapshot = await reconcileV4RecoveryPublishIntent({ store: input.store, snapshot, result })
      if (snapshot.header.phase === "replan-required") return { snapshot, replanRequired: true, skipped: [] }
    } else {
      if (!header.candidateCommitSha || input.currentRemoteHead !== header.candidateCommitSha) {
        snapshot = await saveFromSnapshot(input.store, snapshot, "replan-required", snapshot.payload)
        return { snapshot, replanRequired: true, skipped: [] }
      }
      snapshot = await input.store.save({
        runId: header.runId,
        journalId: header.journalId,
        phase: "remote-verified",
        expectedRemoteHead: header.expectedRemoteHead,
        candidateCommitSha: header.candidateCommitSha,
        verifiedRemoteHead: header.candidateCommitSha,
        payload: snapshot.payload,
      })
    }
  }

  if (snapshot.header.phase === "remote-verified" || snapshot.header.phase === "local-committing") {
    const verified = snapshot.header.verifiedRemoteHead
    const { operation = "forcePull", abandoned } = snapshot.payload ?? {}
    if (!verified || input.currentRemoteHead !== verified || abandoned || (input.abandonForcePull && operation === "forcePull")) {
      snapshot = await saveFromSnapshot(input.store, snapshot, "replan-required", snapshot.payload)
      return { snapshot, replanRequired: true, skipped: [] }
    }
    const applied = await applyV4RecoveryLocalMutations({ store: input.store, snapshot, io: input.io, signal: input.signal })
    if (applied.replanRequired) return applied
    snapshot = await saveFromSnapshot(input.store, applied.snapshot, "replan-required", applied.snapshot.payload)
    return { ...applied, snapshot, replanRequired: true }
  }

  snapshot = await saveFromSnapshot(input.store, snapshot, "replan-required", snapshot.payload)
  return { snapshot, replanRequired: true, skipped: [] }
}

export async function markV4RecoveryIndexCommitted(store: V4RecoveryStore, runId: string): Promise<V4RecoverySnapshot | null> {
  const latest = await store.load()
  if (!latest || latest.header.runId !== runId) return latest
  if (latest.header.phase === "index-committed") return latest
  return saveFromSnapshot(store, latest, "index-committed", undefined)
}

export async function discardV4RecoveryStages(snapshot: V4RecoverySnapshot, io: V4LocalIo, keepStageIds: ReadonlySet<string> = new Set()): Promise<void> {
  // On native Desktop, stage-derived sidecars do not encode the target path.
  // A shared stage ID can never establish which target owns a backup; do not
  // attempt even the first rollback/finalization or delete any stage bytes.
  if (io.preferStagedCommit) assertUniqueV4RecoveryStageOwners(snapshot.payload?.mutations ?? [])
  const done = new Set(snapshot.payload?.completedMutationIds ?? [])
  // A valid WAL may reference the same staged bytes from several target
  // mutations. Finish *every* target's rollback/finalization before deleting
  // any stage: deduplicating before rollback silently skipped later targets
  // and could delete the only recovery input before a later rollback failed.
  const stagesToRemove = new Map<string, V4StageRef>()
  for (const mutation of snapshot.payload?.mutations ?? []) {
    if (mutation.kind !== "stage-write") continue
    if (keepStageIds.has(mutation.stage.stageId)) continue
    const request = { stage: mutation.stage, path: mutation.path, precondition: mutation.precondition }
    // Never remove the staged file while an unresolved target-backup might
    // be the only copy of the user's original content.
    if (done.has(mutation.id)) await io.finalizeStage?.(request)
    else await io.rollbackStage?.(request)
    stagesToRemove.set(mutation.stage.stageId, mutation.stage)
  }
  for (const stage of stagesToRemove.values()) {
    try { await io.staging?.remove(stage) } catch {}
  }
}

export async function reconcileV4RecoveryPublishIntent(input: {
  store: V4RecoveryStore
  snapshot: V4RecoverySnapshot
  result: V4PublishReconcileResult
}): Promise<V4RecoverySnapshot> {
  const { snapshot, result } = input
  if (snapshot.header.phase !== "publish-intent") return snapshot
  const candidate = snapshot.header.candidateCommitSha
  if (
    result.status === "published"
    && candidate
    && result.publishedCommitSha === candidate
    && result.currentHeadSha === candidate
  ) {
    return input.store.save({
      runId: snapshot.header.runId,
      journalId: snapshot.header.journalId,
      phase: "remote-verified",
      expectedRemoteHead: snapshot.header.expectedRemoteHead,
      candidateCommitSha: candidate,
      verifiedRemoteHead: candidate,
      payload: snapshot.payload,
    })
  }
  // Descendant evidence applies only to exact published creates. Keep the
  // previous verifiedRemoteHead contract: never authorize stale local replay.
  const payload = snapshot.payload ? { ...snapshot.payload } : undefined
  if (payload) {
    delete payload.publishedCreateVerifiedHead
    if (payload.publishedCreates?.length && candidate
      && result.status === "published-advanced"
      && result.evidence === "candidate-ancestor"
      && result.publishedCommitSha === candidate
      && result.currentHeadSha !== candidate
      && result.currentHeadSha === result.verifiedHeadSha) {
      payload.publishedCreateVerifiedHead = result.verifiedHeadSha
    }
  }
  return input.store.save({
    runId: snapshot.header.runId,
    journalId: snapshot.header.journalId,
    phase: "replan-required",
    expectedRemoteHead: snapshot.header.expectedRemoteHead,
    candidateCommitSha: candidate,
    verifiedRemoteHead: undefined,
    payload,
  })
}
