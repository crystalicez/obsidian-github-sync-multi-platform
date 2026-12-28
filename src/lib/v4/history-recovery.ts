import type { Vault } from "obsidian"
import { DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES } from "./content-source"
import type { V4HistoryChange, V4HistoryCommit, V4HistoryService } from "./history-service"
import { abortV4StageAfterFailure, V4InsufficientStagingSpaceError, type V4StagedSink } from "./staging-store"
import type { V4SessionVault } from "./sync-session"

type RecoveryVault = Pick<Vault, "getAbstractFileByPath" | "create">

/**
 * Recovery is deliberately additive: never overwrite or remove any existing Vault file.
 * The atomic Vault.create call must also refuse a path claimed after the pre-check.
 */
export async function createV4HistoricalMarkdownCopy(
  vault: RecoveryVault,
  originalPath: string,
  commitSha: string,
  bytes: Uint8Array,
): Promise<string> {
  const basename = originalPath.split("/").at(-1) ?? ""
  if (!/\.md$/iu.test(basename)) throw new Error("Only Markdown history can be restored as a note.")

  let content: string
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error("Historical Markdown is not valid UTF-8; no recovery file was created.")
  }

  const name = recoveredName(basename.slice(0, -3), commitSha)
  for (let index = 1; index <= 100; index++) {
    const suffix = index === 1 ? "" : `-${index}`
    const path = `${name}${suffix}.md`
    if (vault.getAbstractFileByPath(path)) continue
    // A concurrent create is allowed to fail, but is never retried with the
    // same content on another path: a failed write may have partially succeeded.
    await vault.create(path, content)
    return path
  }
  throw new Error("No unused recovery filename remains.")
}

/** A name for a recovered copy that every platform accepts, without extension. */
function recoveredName(originalStem: string, commitSha: string): string {
  const safeName = originalStem.normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}_-]/gu, "-")
    .replace(/^-+|-+$/gu, "")
  // Iterate by Unicode scalar, not UTF-16 units: slicing can split a
  // supplementary CJK letter into an invalid lone surrogate. Bound UTF-8
  // bytes as well so recovered Markdown names work on Windows and mobile.
  const encoder = new TextEncoder()
  let stem = ""
  let stemBytes = 0
  let characters = 0
  for (const character of safeName) {
    const bytes = encoder.encode(character).byteLength
    if (characters === 64 || stemBytes + bytes > 192) break
    stem += character
    stemBytes += bytes
    characters++
  }
  stem ||= "note"
  const commitLabel = commitSha.replace(/[^A-Za-z0-9]/gu, "").slice(0, 8) || "history"

  return `Recovered-${stem}-${commitLabel}`
}

export class V4HistoryFileTooLargeError extends Error {
  constructor() {
    super("This version is too large for this device. Save it on a computer.")
    this.name = "V4HistoryFileTooLargeError"
  }
}

/** The reason a version was not saved, when it is known to be something else than the connection. */
export function v4HistorySaveProblem(error: unknown): string | undefined {
  if (error instanceof V4HistoryFileTooLargeError) return error.message
  if (!(error instanceof Error)) return undefined
  if (error instanceof V4InsufficientStagingSpaceError || error.name === "QuotaExceededError" || (error as { code?: unknown }).code === "ENOSPC") {
    return "There is not enough free space on this device. Your files were not changed. Free some space and try again."
  }
  // Web Crypto reports changed encrypted content only by this name.
  if (error.name === "OperationError" || /\b(?:is missing|hash mismatch|size mismatch)\b/u.test(error.message)) {
    return "This version is damaged or no longer complete in storage, so it cannot be saved. Your files were not changed. Try another version."
  }
  return undefined
}

/**
 * Saves a version of any type and size under a new name and returns that name. Existing files are never
 * replaced, also not one that appears while the version is downloaded.
 */
export async function saveV4HistoryVersion(input: {
  io: Pick<V4SessionVault, "stat" | "staging" | "commitStage" | "preferStagedCommit">
  service: Pick<V4HistoryService, "readVersion">
  commit: V4HistoryCommit
  change: V4HistoryChange
  /** Must refuse an existing path. */
  createBinary(path: string, bytes: Uint8Array): Promise<unknown>
  signal?: AbortSignal | undefined
  onProgress?: ((done: number, total: number) => void) | undefined
}): Promise<string> {
  const { io, service, commit, change, signal } = input
  const size = (change.after ?? change.before)?.size ?? 0
  const basename = change.path.split("/").at(-1) ?? ""
  const extension = /.\.([A-Za-z0-9]{1,16})$/u.exec(basename)?.[1]
  const name = recoveredName(extension ? basename.slice(0, -extension.length - 1) : basename, commit.sha)
  const unusedPath = async (): Promise<string> => {
    for (let index = 1; index <= 100; index++) {
      const path = `${name}${index === 1 ? "" : `-${index}`}${extension ? `.${extension}` : ""}`
      if (!await io.stat?.(path)) return path
    }
    throw new Error("No unused recovery filename remains.")
  }
  let done = 0
  const observed = (append: (bytes: Uint8Array) => Promise<void> | void) => async (bytes: Uint8Array): Promise<void> => {
    await append(bytes)
    done += bytes.byteLength
    input.onProgress?.(done, size)
  }

  if (!io.preferStagedCommit || !io.staging || !io.commitStage) {
    if (size > DEFAULT_V4_WHOLE_BUFFER_CEILING_BYTES) throw new V4HistoryFileTooLargeError()
    const content = new Uint8Array(size)
    await service.readVersion(commit, change, observed(bytes => content.set(bytes, done)), signal)
    const path = await unusedPath()
    await input.createBinary(path, content)
    return path
  }
  const sink: V4StagedSink = await io.staging.beginStage({ expectedSize: size, mtime: Date.now(), existingTargetBytes: 0, atomicReplace: false, ...(signal ? { signal } : {}) })
  let stage
  try {
    stage = await sink.finish(await service.readVersion(commit, change, observed(bytes => sink.append(bytes)), signal))
  } catch (error) {
    return abortV4StageAfterFailure(sink, error)
  }
  try {
    const path = await unusedPath()
    await io.commitStage({ stage, path, precondition: { path, exists: false } })
    return path
  } catch (error) {
    await io.staging.remove(stage).catch(() => undefined)
    throw error
  }
}
