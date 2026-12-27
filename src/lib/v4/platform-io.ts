import type { V4ContentSource } from "./content-source"
import { createV4IncrementalSha256 } from "./incremental-hash"
import { V4FileUnavailableError, V4LocalTargetChangedError, withV4LockedFileRetry } from "./local-io"
import { v4PathKey, v4UnsyncableNameReason } from "./paths"

export type V4PlatformKind = "desktop" | "mobile" | "other"
export type V4BoundedIoCapability = "bounded-read" | "bounded-append" | "free-space" | "stage-commit" | "stage-cleanup"

export class V4ManualRecoveryRequiredError extends Error {
  constructor(public readonly targetPath: string, reason: string) {
    super(`V4 staged recovery needs user review for ${targetPath}: ${reason}. Original backup and local files have been preserved.`)
    this.name = "V4ManualRecoveryRequiredError"
  }
}

/** Writing here could reach files outside the vault or protected files inside it. */
export class V4UnsafePathError extends V4ManualRecoveryRequiredError {
  /** `unsafePath` is the part of the path that is the problem, such as a linked folder. */
  constructor(targetPath: string, reason: string, public readonly unsafePath = targetPath) {
    super(targetPath, reason)
    this.name = "V4UnsafePathError"
  }
}

/** The downloaded copy is gone, for example deleted by a cleanup tool. The file itself was not touched. */
export class V4StageMissingError extends Error {
  constructor(path: string) {
    super(`V4 staged content is missing: ${path}`)
    this.name = "V4StageMissingError"
  }
}

export interface V4FileRenameOptions {
  expectedTarget: { exists: boolean; size?: number; mtime?: number; hash?: string }
  /** Synchronous editor guard, checked immediately before filesystem renames. Also covers a renamed folder. */
  assertNoOpenEditor?: (folder?: string) => void
}

export interface V4StageCommitOptions extends V4FileRenameOptions {
  expectedStageSize: number
  expectedStageSha256: string
}

/** Device capability limit for ordinary Sync; not a repository or migration limit. */
export class V4SyncFileSizeCapabilityError extends Error {
  constructor(public readonly direction: "upload" | "download", public readonly path: string, public readonly maxBytes: number) {
    const limit = maxBytes / (1024 * 1024)
    const action = direction === "upload"
      ? "Keep a backup outside the synced Vault and reduce the file to the supported size. Moving a previously synced file out of the Vault may sync a deletion."
      : "Use a desktop device to back up and reduce this file, then sync the change there first."
    super(`This device cannot ${direction} files larger than ${limit} MiB: ${path}. ${action} Then retry normal Sync. Do not use Force Push or Force Pull to bypass this limit.`)
    this.name = "V4SyncFileSizeCapabilityError"
  }
}

export class V4BoundedIoUnavailableError extends Error {
  readonly capability: V4BoundedIoCapability
  readonly path?: string | undefined

  constructor(capability: V4BoundedIoCapability, path?: string) {
    super(`V4 ${capability} is unavailable${path ? ` for ${path}` : ""}.`)
    this.name = "V4BoundedIoUnavailableError"
    this.capability = capability
    this.path = path
  }
}

export interface V4BinaryAdapterLike {
  readBinary?(path: string): Promise<ArrayBuffer>
  writeBinary?(path: string, data: ArrayBuffer): Promise<void>
  appendBinary?(path: string, data: ArrayBuffer): Promise<void>
  remove?(path: string): Promise<void>
  mkdir?(path: string): Promise<void>
}

export interface V4PlatformIoCapabilities {
  platform: V4PlatformKind
  boundedRead: boolean
  boundedAppend: boolean
  freeSpace: boolean
  recoveryStagedCommit: boolean
  requiresObsidian1123ForAppend: boolean
}

export interface V4PlatformIo {
  readonly capabilities: V4PlatformIoCapabilities
  statFile(path: string): Promise<{ size: number; mtime: number } | null>
  readWhole(path: string): Promise<Uint8Array>
  openBoundedSource(path: string, expectedSize: number): Promise<V4ContentSource>
  writeStage(path: string, bytes: Uint8Array): Promise<void>
  appendStage(path: string, bytes: Uint8Array): Promise<void>
  removeStage(path: string): Promise<void>
  freeBytes(path: string): Promise<number | undefined>
  /** Returns the time of the replaced file, read before its final content was verified. */
  commitStage(stagePath: string, targetPath: string, options: V4StageCommitOptions): Promise<{ mtime: number }>
  /** Rejects with V4UnsafePathError when the path leads through a link or is another name of an existing file. */
  assertPathSafe(path: string): Promise<void>
  /** The path with the spelling that the disk has, or null when nothing is there. */
  actualPath(path: string): Promise<string | null>
  renameFile(from: string, to: string, options: V4FileRenameOptions): Promise<void>
  rollbackStage(stagePath: string, targetPath: string, options: V4StageCommitOptions): Promise<void>
  finalizeStage(stagePath: string, targetPath: string, options: V4StageCommitOptions): Promise<void>
}

export interface V4PlatformIoOptions {
  platform: V4PlatformKind
  adapter?: V4BinaryAdapterLike
  resolveDesktopPath?: ((path: string) => string) | undefined
  /** Required to prove that crash-recovery paths cannot escape the vault. */
  desktopRootPath?: string | undefined
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) as ArrayBuffer
}

function parent(path: string): string {
  return path.replace(/\\/gu, "/").split("/").slice(0, -1).join("/")
}

async function desktopFs() {
  // Obsidian runs the production bundle as CommonJS inside Electron.
  // Browser-side dynamic import of node:* may resolve as a URL rather than Node IO.
  if (typeof exports === "object" && typeof require === "function") return require("node:fs/promises") as typeof import("node:fs/promises")
  return import("node:fs/promises")
}

async function desktopFsSync(): Promise<typeof import("node:fs")> {
  // Load outside the critical rename section. Only short directory-entry
  // renames are synchronous: never hash/read/write large bytes on the renderer
  // thread. The two renames must not yield after the last editor guard.
  if (typeof exports === "object" && typeof require === "function") return require("node:fs") as typeof import("node:fs")
  return import("node:fs")
}

async function desktopPath() {
  if (typeof exports === "object" && typeof require === "function") return require("node:path") as typeof import("node:path")
  return import("node:path")
}

async function ensureDesktopParent(fullPath: string): Promise<void> {
  const [fs, fsSync, path] = await Promise.all([desktopFs(), desktopFsSync(), desktopPath()])
  const folder = path.dirname(fullPath)
  if (!fsSync.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) await fs.mkdir(folder, { recursive: true })
}

function desktopBoundedSource(fullPath: string, expectedSize: number, assertSafe?: () => Promise<void>): V4ContentSource {
  return {
    size: expectedSize,
    async *chunks(chunkBytes: number, signal?: AbortSignal) {
      if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) throw new TypeError("chunkBytes must be a positive safe integer.")
      const fs = await desktopFs()
      await assertSafe?.()
      const before = await fs.stat(fullPath)
      if (before.size !== expectedSize) throw new Error(`V4 desktop source size changed: expected ${expectedSize}, got ${before.size}.`)
      await assertSafe?.()
      const handle = await fs.open(fullPath, "r")
      try {
        let offset = 0
        while (offset < expectedSize) {
          if (signal?.aborted) throw signal.reason ?? new Error("V4 bounded read aborted.")
          const wanted = Math.min(chunkBytes, expectedSize - offset)
          const chunk = new Uint8Array(wanted)
          let filled = 0
          while (filled < wanted) {
            const result = await handle.read(chunk, filled, wanted - filled, offset + filled)
            if (result.bytesRead === 0) throw new Error(`Unexpected EOF while reading ${fullPath}.`)
            filled += result.bytesRead
          }
          offset += filled
          yield chunk
        }
      } finally {
        await handle.close()
      }
    },
  }
}

export function createV4PlatformIo(options: V4PlatformIoOptions): V4PlatformIo {
  const desktopReady = options.platform === "desktop" && typeof options.resolveDesktopPath === "function"
  const mobileAppend = options.platform === "mobile" && typeof options.adapter?.appendBinary === "function" && typeof options.adapter?.writeBinary === "function"
  const capabilities: V4PlatformIoCapabilities = {
    platform: options.platform,
    boundedRead: desktopReady,
    boundedAppend: desktopReady || mobileAppend,
    freeSpace: desktopReady,
    recoveryStagedCommit: desktopReady && !!options.desktopRootPath,
    requiresObsidian1123ForAppend: options.platform === "mobile" && mobileAppend,
  }
  const full = (path: string): string => {
    if (!desktopReady) throw new V4BoundedIoUnavailableError("bounded-read", path)
    return options.resolveDesktopPath!(path)
  }
  const statOrNull = async (file: string) => {
    const fs = await desktopFs()
    try { return await fs.stat(file) } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return null
      throw error
    }
  }
  // Normalize absolute vault adapter paths against the known Desktop vault root.
  // The root itself may be a user-configured junction; links INSIDE the vault
  // are not trusted to resolve to user-owned vault content.
  // Checked in one synchronous pass: in Obsidian's window every awaited file call costs milliseconds, which
  // made these checks the slowest part of receiving a file, and yielding would let a path change in between.
  const assertPathsSafeSync = (
    logicals: readonly string[], mustExist: boolean,
    fsSync: typeof import("node:fs"), pathModule: typeof import("node:path"),
  ): void => {
    const root = pathModule.resolve(options.desktopRootPath!)
    const outside = (relative: string): boolean =>
      relative === ".." || relative.startsWith(".." + pathModule.sep) || pathModule.isAbsolute(relative)
    let realRoot: string | undefined
    // Paths checked together share folders; nothing can change between them in one synchronous pass.
    const safeDirectories = new Set<string>()
    for (const logical of logicals) {
      const relative = pathModule.relative(root, pathModule.resolve(full(logical)))
      if (relative === "" || outside(relative)) throw new V4UnsafePathError(logical, "path leaves the configured vault")
      // Verify configured root is real before trusting any descendant.
      if (realRoot === undefined) {
        realRoot = fsSync.realpathSync.native(root)
        if (!fsSync.statSync(realRoot).isDirectory()) throw new V4ManualRecoveryRequiredError(logical, "vault root is not a directory")
      }
      let current = root
      let deepest: string | undefined
      const directories: string[] = []
      const segments = relative.split(pathModule.sep)
      for (const [index, segment] of segments.entries()) {
        current = current.endsWith(pathModule.sep) ? current + segment : current + pathModule.sep + segment
        if (index < segments.length - 1 && safeDirectories.has(current)) continue
        const info = fsSync.lstatSync(current, { throwIfNoEntry: false })
        if (!info) {
          if (mustExist) throw new V4ManualRecoveryRequiredError(logical, "required file is missing")
          break
        }
        if (info.isSymbolicLink()) {
          throw new V4UnsafePathError(logical, "symlink or junction prevents safe vault IO", segments.slice(0, index + 1).join("/"))
        }
        // A file that took the name of a folder needs a new plan, not a review.
        if (index < segments.length - 1 && !info.isDirectory()) throw new V4LocalTargetChangedError(logical)
        deepest = current
        if (info.isDirectory()) directories.push(current)
      }
      // No component is a link, so resolving the last one covers the folders above it.
      if (deepest !== undefined) {
        const actual = pathModule.relative(realRoot, fsSync.realpathSync.native(deepest))
        if (outside(actual)) throw new V4UnsafePathError(logical, "path resolves outside the vault")
        // Windows also opens files by short names, so OBSIDI~1 can be the settings folder.
        if (v4PathKey(actual) !== v4PathKey(pathModule.relative(root, deepest))) {
          throw new V4UnsafePathError(logical, "path is another name of an existing file or folder")
        }
      }
      for (const directory of directories) safeDirectories.add(directory)
    }
  }
  const assertDesktopPathSafe = async (logical: string, mustExist = false): Promise<void> => {
    if (!options.desktopRootPath) return // compatibility for isolated platform-IO tests
    const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
    assertPathsSafeSync([logical], mustExist, fsSync, pathModule)
  }
  const toLogical = (relative: string, pathModule: typeof import("node:path")): string => relative.split(pathModule.sep).join("/")
  const actualPathSync = (logical: string, fsSync: typeof import("node:fs"), pathModule: typeof import("node:path")): string | null => {
    try {
      return toLogical(pathModule.relative(fsSync.realpathSync.native(full("")), fsSync.realpathSync.native(full(logical))), pathModule)
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "")) return null
      throw error
    }
  }
  /**
   * Gives the folders of `logical` the spelling that it has. Where case does not matter, a file written to
   * `Notes/a.md` would otherwise stay in the existing folder `notes`, and the next scan would see a rename.
   */
  const alignFoldersSync = (
    logical: string, options: V4FileRenameOptions,
    fsSync: typeof import("node:fs"), pathModule: typeof import("node:path"),
  ): void => {
    const folder = logical.split("/").slice(0, -1).join("/")
    const actual = folder && actualPathSync(folder, fsSync, pathModule)
    if (!actual || actual === folder) return
    const wanted = folder.split("/")
    const existing = actual.split("/")
    for (const [index, name] of wanted.entries()) {
      const above = wanted.slice(0, index)
      if (existing[index] === name) continue
      const current = [...above, existing[index]!].join("/")
      options.assertNoOpenEditor?.(current)
      fsSync.renameSync(full(current), full([...above, name].join("/")))
    }
  }
  /** Removes a folder that holds nothing but empty folders, so that a file can take its name. */
  const removeEmptyFolderSync = (folder: string, targetPath: string, fsSync: typeof import("node:fs"), pathModule: typeof import("node:path")): void => {
    for (const entry of fsSync.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) throw new V4FileUnavailableError(targetPath, "a folder with the same name still contains files")
      removeEmptyFolderSync(pathModule.join(folder, entry.name), targetPath, fsSync, pathModule)
    }
    fsSync.rmdirSync(folder)
  }
  const recoveryPaths = (stagePath: string, targetPath: string): string[] =>
    [stagePath, stagePath + ".target-backup", stagePath + ".replacement-residue", targetPath]
  const assertRecoveryPaths = async (stagePath: string, targetPath: string): Promise<void> => {
    if (!desktopReady || !options.desktopRootPath) throw new V4ManualRecoveryRequiredError(targetPath, "vault root is not verifiable")
    const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
    assertPathsSafeSync(recoveryPaths(stagePath, targetPath), false, fsSync, pathModule)
  }
  const assertRecoveryPathsSync = (
    stagePath: string, targetPath: string,
    fsSync: typeof import("node:fs"), pathModule: typeof import("node:path"),
  ): void => assertPathsSafeSync(recoveryPaths(stagePath, targetPath), false, fsSync, pathModule)
  const hashFile = async (file: string, size: number): Promise<string | null> => {
    const before = await statOrNull(file)
    if (!before || before.size !== size || !before.isFile()) return null
    const hash = createV4IncrementalSha256()
    for await (const chunk of desktopBoundedSource(file, size).chunks(4 * 1024 * 1024)) hash.update(chunk)
    const after = await statOrNull(file)
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null
    return hash.digestHex()
  }
  const confirmBackup = async (backup: string, expected: V4StageCommitOptions["expectedTarget"]): Promise<boolean> => {
    // Metadata alone is not proof of the original content. Older WALs without
    // an original SHA remain untouched for user review.
    if (!expected.exists || !Number.isSafeInteger(expected.size) || !expected.hash || !/^[0-9a-f]{64}$/u.test(expected.hash)) return false
    const info = await statOrNull(backup)
    return !!info && info.size === expected.size
      && (expected.mtime === undefined || Math.round(info.mtimeMs) === Math.round(expected.mtime))
      && await hashFile(backup, info.size) === expected.hash
  }
  /** Without a backup or residue nothing has to be restored, whatever happened to the target since. */
  const hasUnfinishedCommit = async (stagePath: string): Promise<boolean> => {
    await assertDesktopPathSafe(stagePath)
    const fsSync = await desktopFsSync()
    return [".target-backup", ".replacement-residue"].some(suffix =>
      !!fsSync.lstatSync(full(stagePath) + suffix, { throwIfNoEntry: false }))
  }
  /**
   * The user edited, moved or removed the note after an interrupted run. That stays as it is, and the proven
   * original becomes a file next to it, so that nothing is lost and the next sync does not have to stop.
   */
  const keepOriginalBeside = async (stagePath: string, targetPath: string, reason: string): Promise<void> => {
    const copyPath = targetPath.replace(/(\.[^./]*)?$/u, `.conflict-local-${Date.now()}$1`)
    if (v4UnsyncableNameReason(copyPath)) throw new V4ManualRecoveryRequiredError(targetPath, reason)
    await ensureDesktopParent(full(copyPath))
    const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
    if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, copyPath, fsSync, pathModule)
    if (fsSync.lstatSync(full(copyPath), { throwIfNoEntry: false })) throw new V4ManualRecoveryRequiredError(targetPath, reason)
    fsSync.renameSync(full(stagePath) + ".target-backup", full(copyPath))
  }
  const commitStageOnce = async (stagePath: string, targetPath: string, commitOptions: V4StageCommitOptions): Promise<{ mtime: number }> => {
    if (!desktopReady) throw new V4BoundedIoUnavailableError("stage-commit", targetPath)
    if (options.desktopRootPath) await assertRecoveryPaths(stagePath, targetPath)
    const fs = await desktopFs()
    const fsSync = await desktopFsSync()
    const pathModule = await desktopPath()
    const stage = full(stagePath)
    const target = full(targetPath)
    const backup = `${stage}.target-backup`
    await ensureDesktopParent(target)
    const statOrNull = async (path: string) => { try { return await fs.stat(path) } catch (error) { if ((error as { code?: string }).code === "ENOENT") return null; throw error } }
    const targetBefore = await statOrNull(target)
    const expected = commitOptions.expectedTarget
    if (expected.exists !== !!targetBefore?.isFile()
      || (expected.exists && expected.size !== undefined && targetBefore!.size !== expected.size)
      || (expected.exists && expected.mtime !== undefined && Math.round(targetBefore!.mtimeMs) !== Math.round(expected.mtime))) {
      throw new Error(`V4 local target changed before staged commit: ${targetPath}`)
    }
    const stageStat = await statOrNull(stage)
    if (!stageStat) throw new V4StageMissingError(stagePath)
    if (stageStat.size !== commitOptions.expectedStageSize) throw new Error(`V4 staged content size changed before commit: ${stagePath}`)
    // Do not remove the only complete staged copy before checking its bytes.
    // After a rename, hash mismatches may represent concurrent user edits.
    if (await hashFile(stage, commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
      throw new V4ManualRecoveryRequiredError(targetPath, "staged content hash changed before replacement")
    }
    if (expected.exists && expected.hash) {
      if (await hashFile(target, expected.size!) !== expected.hash) {
        throw new V4ManualRecoveryRequiredError(targetPath, "the original target hash changed before staged commit")
      }
    }
    // A surviving backup belongs to an unresolved transaction.
    // Never silently discard it at the start of the next commit.
    if (fsSync.lstatSync(backup, { throwIfNoEntry: false }) || fsSync.lstatSync(stage + ".replacement-residue", { throwIfNoEntry: false })) {
      throw new V4ManualRecoveryRequiredError(targetPath, "unresolved staged backup or rollback residue exists")
    }
    let backedUp = false
    let stageMoved = false
    try {
      commitOptions.assertNoOpenEditor?.()
      if (expected.exists) {
        if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
        fsSync.renameSync(target, backup); backedUp = true
      }
      // Recheck without yielding between the two synchronous renames.
      // If the guard vetoes, restore the verified original backup.
      commitOptions.assertNoOpenEditor?.()
      if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
      if (options.desktopRootPath) alignFoldersSync(targetPath, commitOptions, fsSync, pathModule)
      // A rename replaces silently, and a note may have been created here since the check above.
      const occupant = fsSync.lstatSync(target, { throwIfNoEntry: false })
      if (occupant?.isDirectory()) removeEmptyFolderSync(target, targetPath, fsSync, pathModule)
      else if (occupant) throw new Error(`V4 local target changed before staged commit: ${targetPath}`)
      fsSync.renameSync(stage, target); stageMoved = true
      const after = await fs.stat(target)
      if (after.size !== commitOptions.expectedStageSize) throw new Error(`V4 committed target size mismatch: ${targetPath}`)
      // Virus scanners like to open a file that has just appeared.
      const committedHash = await withV4LockedFileRetry(async () => {
        const hash = createV4IncrementalSha256()
        for await (const chunk of desktopBoundedSource(target, commitOptions.expectedStageSize).chunks(4 * 1024 * 1024)) hash.update(chunk)
        return hash.digestHex()
      })
      if (committedHash !== commitOptions.expectedStageSha256) throw new Error(`V4 committed target hash mismatch: ${targetPath}`)
      // Retain the original until the caller saves a durable WAL receipt.
      // finalizeStage re-verifies it and cleans it only after that receipt.
      // Taken before the hash: a later edit has another time and is noticed by the next scan.
      return { mtime: Math.round(after.mtimeMs) }
    } catch (error) {
      if (stageMoved) {
        // A caller/user may have changed the newly moved target while the
        // verification was running. Never delete it or overwrite it with the
        // backup based on a size or cached SHA guess.
        throw new V4ManualRecoveryRequiredError(targetPath, `staged replacement requires review after an interrupted commit (${(error as Error).message})`)
      }
      if (backedUp) {
        if (!(await confirmBackup(backup, expected)) || await statOrNull(target)) {
          throw new V4ManualRecoveryRequiredError(targetPath, "backup cannot be proven safe after the staged rename failed")
        }
        try {
          if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
          fsSync.renameSync(backup, target)
        }
        catch {
          throw new V4ManualRecoveryRequiredError(targetPath, "verified original backup could not be restored")
        }
      }
      throw error
    }
  }
  return {
    capabilities,
    async statFile(path) {
      if (!desktopReady || !options.desktopRootPath) throw new V4BoundedIoUnavailableError("bounded-read", path)
      try { await assertDesktopPathSafe(path) } catch (error) {
        if (error instanceof V4LocalTargetChangedError) return null // A file has the name of its folder.
        throw error
      }
      const info = await statOrNull(full(path))
      if (!info?.isFile()) return null
      // Obsidian's FileSystemAdapter reports nearest-integer milliseconds.
      // Truncation made the same NTFS timestamp appear changed by 1 ms.
      return { size: info.size, mtime: Math.round(info.mtimeMs) }
    },
    assertPathSafe: path => assertDesktopPathSafe(path),
    async actualPath(path) {
      const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
      return actualPathSync(path, fsSync, pathModule)
    },
    async readWhole(path) {
      if (desktopReady && options.desktopRootPath) {
        await assertDesktopPathSafe(path, true)
        const fs = await desktopFs()
        return new Uint8Array(await withV4LockedFileRetry(() => fs.readFile(full(path))))
      }
      if (options.adapter?.readBinary) return new Uint8Array(await options.adapter.readBinary(path))
      if (desktopReady) {
        const fs = await desktopFs()
        return new Uint8Array(await fs.readFile(full(path)))
      }
      throw new V4BoundedIoUnavailableError("bounded-read", path)
    },
    async openBoundedSource(path, expectedSize) {
      if (!desktopReady) throw new V4BoundedIoUnavailableError("bounded-read", path)
      return desktopBoundedSource(full(path), expectedSize, () => assertDesktopPathSafe(path, true))
    },
    async writeStage(path, bytes) {
      if (desktopReady) {
        await assertDesktopPathSafe(path)
        const target = full(path)
        await ensureDesktopParent(target)
        await assertDesktopPathSafe(path)
        const fs = await desktopFs()
        await fs.writeFile(target, bytes)
        return
      }
      if (!options.adapter?.writeBinary) throw new V4BoundedIoUnavailableError("bounded-append", path)
      if (options.adapter.mkdir) {
        const folder = parent(path)
        if (folder) { try { await options.adapter.mkdir(folder) } catch (error) { if (!/exist/iu.test((error as Error).message)) throw error } }
      }
      await options.adapter.writeBinary(path, asArrayBuffer(bytes))
    },
    async appendStage(path, bytes) {
      if (desktopReady) {
        await assertDesktopPathSafe(path)
        const target = full(path)
        await ensureDesktopParent(target)
        await assertDesktopPathSafe(path)
        const fs = await desktopFs()
        await fs.appendFile(target, bytes)
        return
      }
      if (!mobileAppend) throw new V4BoundedIoUnavailableError("bounded-append", path)
      await options.adapter!.appendBinary!(path, asArrayBuffer(bytes))
    },
    async removeStage(path) {
      if (desktopReady) {
        await assertDesktopPathSafe(path)
        const [fs, fsSync] = await Promise.all([desktopFs(), desktopFsSync()])
        // A committed stage was already moved into place.
        if (fsSync.lstatSync(full(path), { throwIfNoEntry: false })) await fs.rm(full(path), { force: true })
        return
      }
      if (!options.adapter?.remove) throw new V4BoundedIoUnavailableError("stage-cleanup", path)
      await options.adapter.remove(path)
    },
    async freeBytes(path) {
      if (!desktopReady) return undefined
      await assertDesktopPathSafe(path)
      const target = full(path)
      await ensureDesktopParent(target)
      await assertDesktopPathSafe(path)
      const [fs, pathModule] = await Promise.all([desktopFs(), desktopPath()])
      const stats = await fs.statfs(pathModule.dirname(target))
      return Number(stats.bavail) * Number(stats.bsize)
    },
    async rollbackStage(stagePath, targetPath, commitOptions) {
      if (!desktopReady) return
      const pathModule = await desktopPath()
      const fsSync = await desktopFsSync()
      if (!await hasUnfinishedCommit(stagePath)) return
      await assertRecoveryPaths(stagePath, targetPath)
      const target = full(targetPath)
      const backup = full(stagePath) + ".target-backup"
      if (!(await statOrNull(backup))) {
        const residue = full(stagePath) + ".replacement-residue"
        if (await statOrNull(residue)) {
          // Crash after backup->target restored the original, but before
          // removing the parked replacement. Proof-check *both* files;
          // preserve them for manual review if anything differs.
          if (!(await confirmBackup(target, commitOptions.expectedTarget))
            || await hashFile(residue, commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
            throw new V4ManualRecoveryRequiredError(targetPath, "rollback residue exists without a provably restored original")
          }
          commitOptions.assertNoOpenEditor?.()
          if (!(await confirmBackup(target, commitOptions.expectedTarget))) {
            throw new V4ManualRecoveryRequiredError(targetPath, "restored original changed during residue cleanup")
          }
          // Do not yield between the last confirmed target proof and removing
          // the plugin-owned residue; a late directory junction must fail closed.
          if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
          fsSync.rmSync(residue)
        }
        return
      }
      if (!(await confirmBackup(backup, commitOptions.expectedTarget))) {
        throw new V4ManualRecoveryRequiredError(targetPath, "the backup has no matching original-content hash")
      }
      const residue = full(stagePath) + ".replacement-residue"
      if (await statOrNull(residue)) {
        // This is only safe to complete if it is exactly the staged replacement,
        // left by a crash after the first rename of the rollback.
        if (await statOrNull(target) || await hashFile(residue, commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
          throw new V4ManualRecoveryRequiredError(targetPath, "an unverified rollback residue exists")
        }
      } else if (await statOrNull(target)) {
        if (await hashFile(target, commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
          return keepOriginalBeside(stagePath, targetPath, "local target differs from the staged replacement")
        }
        // Park rather than delete the replacement. A crash during restoration
        // leaves both the original backup and the candidate replacement intact.
        commitOptions.assertNoOpenEditor?.()
        if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
        fsSync.renameSync(target, residue)
      }
      try {
        // The folder can be gone since the interruption. The original still returns to its place.
        await ensureDesktopParent(target)
        commitOptions.assertNoOpenEditor?.()
        if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
        fsSync.renameSync(backup, target)
      } catch (error) {
        if (await statOrNull(residue) && !(await statOrNull(target))) {
          try {
            if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
            fsSync.renameSync(residue, target)
          } catch {}
        }
        throw error
      }
      if (await statOrNull(residue)) {
        if (await hashFile(residue, commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
          throw new V4ManualRecoveryRequiredError(targetPath, "rollback residue changed during recovery")
        }
        if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
        fsSync.rmSync(residue)
      }
    },
    async finalizeStage(stagePath, targetPath, commitOptions) {
      if (!desktopReady || !await hasUnfinishedCommit(stagePath)) return
      await assertRecoveryPaths(stagePath, targetPath)
      const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
      const backup = full(stagePath) + ".target-backup"
      const exists = (file: string): boolean => !!fsSync.lstatSync(file, { throwIfNoEntry: false })
      if (!exists(backup)) {
        if (exists(full(stagePath) + ".replacement-residue")) {
          throw new V4ManualRecoveryRequiredError(targetPath, "rollback residue exists without its original backup")
        }
        return
      }
      if (!(await confirmBackup(backup, commitOptions.expectedTarget))) {
        throw new V4ManualRecoveryRequiredError(targetPath, "the backup has no matching original-content hash")
      }
      if (await hashFile(full(targetPath), commitOptions.expectedStageSize) !== commitOptions.expectedStageSha256) {
        return keepOriginalBeside(stagePath, targetPath, "final target differs from the durable staged receipt")
      }
      // The last async content hash can yield while another process swaps a
      // parent for a junction. Close that avoidable gap before deleting the
      // only verified original backup, without awaiting between path checks
      // and the native deletion. OS-handle-relative operations are still needed
      // to eliminate a concurrent process race between the two syscalls.
      if (options.desktopRootPath) assertRecoveryPathsSync(stagePath, targetPath, fsSync, pathModule)
      fsSync.rmSync(backup)
    },
    commitStage: (stagePath, targetPath, commitOptions) => withV4LockedFileRetry(() => commitStageOnce(stagePath, targetPath, commitOptions)),
    async renameFile(from, to, renameOptions) {
      if (!capabilities.recoveryStagedCommit) throw new V4BoundedIoUnavailableError("stage-commit", to)
      const [fsSync, pathModule] = await Promise.all([desktopFsSync(), desktopPath()])
      const expected = renameOptions.expectedTarget
      const changed = (): Error => new V4LocalTargetChangedError(from)
      await withV4LockedFileRetry(async () => {
        assertPathsSafeSync([from, to], false, fsSync, pathModule)
        const source = actualPathSync(from, fsSync, pathModule)
        // An interrupted run already renamed it.
        if (actualPathSync(to, fsSync, pathModule) === to && (source === null || source === to)) return
        if (source === null || !expected.exists || !expected.hash || await hashFile(full(from), expected.size ?? -1) !== expected.hash) throw changed()
        await ensureDesktopParent(full(to))
        renameOptions.assertNoOpenEditor?.()
        assertPathsSafeSync([from, to], false, fsSync, pathModule)
        const current = fsSync.statSync(full(from), { bigint: true, throwIfNoEntry: false })
        if (!current || Number(current.size) !== expected.size || Math.round(Number(current.mtimeNs) / 1e6) !== Math.round(expected.mtime ?? -1)) throw changed()
        const occupant = fsSync.statSync(full(to), { bigint: true, throwIfNoEntry: false })
        if (occupant?.isDirectory()) removeEmptyFolderSync(full(to), to, fsSync, pathModule)
        else if (occupant && (occupant.ino !== current.ino || occupant.dev !== current.dev)) throw changed()
        alignFoldersSync(to, renameOptions, fsSync, pathModule)
        fsSync.renameSync(full(from), full(to))
      })
    },
  }
}
