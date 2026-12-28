import { sha256Hex } from "../bytes"
import { DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES, type V4ContentHandle, type V4ContentSource } from "./content-source"
import { hashV4StableContentSource } from "./object-stream"
import type { V4StageRef, V4StagingStore } from "./staging-store"

/** A file that sync left alone, or the folder that contains such files. */
export interface V4SkippedFile {
  path: string
  /** Completes the sentence "<path> was skipped because ...". */
  reason: string
}

/** This one file cannot be read or changed now. Sync leaves it alone, goes on with the others and reports it. */
export class V4FileUnavailableError extends Error {
  constructor(public readonly path: string, public readonly reason: string, cause?: unknown) {
    super(`${path} could not be synced because ${reason}.`, { cause })
    this.name = "V4FileUnavailableError"
  }
}

/** Another program has the file open, the system refuses access, or a cloud drive cannot deliver the content. */
export function isV4LockedFileError(error: unknown): boolean {
  return ["EBUSY", "EPERM", "EACCES", "EIO", "UNKNOWN"].includes((error as { code?: string } | null)?.code ?? "")
}

const LOCKED_FILE_RETRY_DELAYS_MS = [50, 150, 400]

/** Virus scanners and search indexers lock a file for a moment, so a locked file is tried again shortly. */
export async function withV4LockedFileRetry<T>(task: () => Promise<T>): Promise<T> {
  for (const delay of LOCKED_FILE_RETRY_DELAYS_MS) {
    try { return await task() } catch (error) {
      if (!isV4LockedFileError(error)) throw error
      await new Promise(resolve => globalThis.setTimeout(resolve, delay))
    }
  }
  return task()
}

export interface V4SessionVaultFile {
  path: string
  size: number
  mtime: number
  /** Set when this file exists but cannot be synced. */
  skipped?: V4SkippedFile
  /** The name it had before it got one that cannot be synced. */
  renamedFrom?: string
}

export interface V4SessionVault {
  listFiles(): Promise<V4SessionVaultFile[]>
  stat?(path: string): Promise<V4SessionVaultFile | null>
  read(path: string): Promise<Uint8Array>
  /** May return the modification time the file had when its content was verified. */
  write(path: string, bytes: Uint8Array, mtime?: number): Promise<{ mtime: number } | void>
  trash(path: string): Promise<void>
  /** Moves an unchanged file to a free name, or changes only the case or Unicode form of its name. */
  rename?(from: string, to: string, precondition: V4LocalTargetPrecondition): Promise<void>
  /** Rejects with V4FileUnavailableError when files must not be written there, for example inside a link. */
  assertUsable?(path: string): Promise<void>
  openContentSource?(handle: V4ContentHandle, signal?: AbortSignal): Promise<V4ContentSource>
  staging?: V4StagingStore
  /** Explicit platform ceiling; absence permits bounded desktop transfers. */
  maxSyncFileBytes?: number
  /** Desktop: small WAL writes must use a crash-recoverable staged commit. */
  preferStagedCommit?: boolean
  /** May return the modification time the file had when its final content was verified. */
  commitStage?(input: { stage: V4StageRef; path: string; precondition: V4LocalTargetPrecondition }): Promise<{ mtime: number } | void>
  rollbackStage?(input: { stage: V4StageRef; path: string; precondition: V4LocalTargetPrecondition }): Promise<void>
  finalizeStage?(input: { stage: V4StageRef; path: string; precondition: V4LocalTargetPrecondition }): Promise<void>
}

export type V4LocalIo = V4SessionVault

export function createV4LocalIo(vault: V4SessionVault): V4LocalIo {
  const localIo: V4LocalIo = {
    listFiles: () => vault.listFiles(),
    read: path => vault.read(path),
    write: (path, bytes, mtime) => vault.write(path, bytes, mtime),
    trash: path => vault.trash(path),
  }
  if (vault.stat) localIo.stat = path => vault.stat!(path)
  if (vault.rename) localIo.rename = (from, to, precondition) => vault.rename!(from, to, precondition)
  if (vault.assertUsable) localIo.assertUsable = path => vault.assertUsable!(path)
  if (vault.openContentSource) localIo.openContentSource = (handle, signal) => vault.openContentSource!(handle, signal)
  if (vault.staging) localIo.staging = vault.staging
  if (vault.maxSyncFileBytes !== undefined) localIo.maxSyncFileBytes = vault.maxSyncFileBytes
  if (vault.preferStagedCommit) localIo.preferStagedCommit = true
  if (vault.commitStage) localIo.commitStage = input => vault.commitStage!(input)
  if (vault.rollbackStage) localIo.rollbackStage = input => vault.rollbackStage!(input)
  if (vault.finalizeStage) localIo.finalizeStage = input => vault.finalizeStage!(input)
  return localIo
}

export interface V4LocalTargetPrecondition {
  path: string
  exists: boolean
  size?: number
  mtime?: number
  /** Original local content hash for safe crash rollback. Older WALs may omit it. */
  hash?: string
}

export class V4LocalTargetChangedError extends Error {
  constructor(public readonly path: string) {
    super(`V4 local target changed while remote content was in flight: ${path}`)
    this.name = "V4LocalTargetChangedError"
  }
}

export async function assertV4LocalTargetPrecondition(io: Pick<V4LocalIo, "stat" | "read" | "openContentSource">, expected: V4LocalTargetPrecondition): Promise<void> {
  // Without stat there is no evidence that a local user file remains unchanged.
  // Fail closed rather than permitting a recovered write or trash to proceed.
  if (!io.stat) throw new V4LocalTargetChangedError(expected.path)
  const current = await io.stat(expected.path)
  if (!expected.exists) {
    if (current) throw new V4LocalTargetChangedError(expected.path)
    return
  }
  if (!current || current.size !== expected.size || current.mtime !== expected.mtime) {
    throw new V4LocalTargetChangedError(expected.path)
  }
  if (!expected.hash) return
  try {
    let found: string
    if (current.size > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) {
      if (!io.openContentSource) throw new V4LocalTargetChangedError(expected.path)
      const source = await io.openContentSource({
        kind: "vault", path: expected.path, expectedHash: expected.hash,
        expectedSize: current.size, expectedMtime: current.mtime,
      })
      found = await hashV4StableContentSource(source, { chunkBytes: 4 * 1024 * 1024 })
    } else {
      if (!io.read) throw new V4LocalTargetChangedError(expected.path)
      const bytes = await io.read(expected.path)
      if (bytes.byteLength !== current.size) throw new V4LocalTargetChangedError(expected.path)
      found = await sha256Hex(bytes)
    }
    const after = await io.stat(expected.path)
    if (!after || after.size !== current.size || after.mtime !== current.mtime || found !== expected.hash) {
      throw new V4LocalTargetChangedError(expected.path)
    }
  } catch (error) {
    if (error instanceof V4FileUnavailableError) throw error
    throw new V4LocalTargetChangedError(expected.path)
  }
}
