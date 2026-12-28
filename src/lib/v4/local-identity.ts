import { v4PathKey } from "./paths"
import type { V4LogicalFile } from "./planner"

/** Content that an interrupted sync already wrote to this path. */
export interface V4ReceivedFile {
  fileId: string
  hash: string
}

export interface V4LocalIdentities {
  /** What this device has, by file ID. Can include files of `displaced`, which are not on disk. */
  local: V4LogicalFile[]
  base: V4LogicalFile[]
  /** Older copies of files that already arrived under their new name. */
  leftovers: V4LogicalFile[]
  /** Files whose place another received file took. The user did not delete them. */
  displaced: V4LogicalFile[]
}

const sameContent = (left: V4LogicalFile, right: V4LogicalFile): boolean => left.hash === right.hash && left.size === right.size

/**
 * The scan takes a file's identity from its path. That is wrong for a file that another device renamed and
 * that already arrived here, and for the same note created on two devices. Without the right identity a
 * received rename looks like a new file plus a deletion.
 */
export async function matchV4LocalIdentities(input: {
  local: readonly V4LogicalFile[]
  base: readonly V4LogicalFile[]
  remote: readonly V4LogicalFile[]
  received: ReadonlyMap<string, V4ReceivedFile>
  /** Files in the storage that are not in scope here. A file that is sent must not replace one of them. */
  hiddenIds: ReadonlySet<string>
  /** Conflict copies of this run keep their identity. */
  reservedIds: ReadonlySet<string>
  newFileId: (path: string) => Promise<string>
}): Promise<V4LocalIdentities> {
  const base = new Map(input.base.map(file => [file.fileId, file]))
  const originalBase = new Map(base)
  const remoteById = new Map(input.remote.map(file => [file.fileId, file]))
  const remoteByKey = new Map(input.remote.map(file => [v4PathKey(file.path), file]))
  const changed = (file: V4LogicalFile, before: V4LogicalFile | undefined): boolean =>
    !before || before.path !== file.path || !sameContent(before, file)

  const owner = new Map<string, V4LogicalFile>()
  const claims = new Map<V4LogicalFile, string>()
  const leftovers = new Set<V4LogicalFile>()
  const claim = (file: V4LogicalFile, fileId: string): void => {
    claims.set(file, fileId)
    owner.set(fileId, file)
  }
  const candidates = input.local.filter(file => !input.reservedIds.has(file.fileId) && changed(file, originalBase.get(file.fileId)))
  for (const file of candidates) {
    const remote = remoteByKey.get(v4PathKey(file.path))
    if (!remote || !sameContent(file, remote)) continue
    claim(file, remote.fileId)
    // Nobody renamed it here, so the spelling of the other device is taken over.
    if (!base.has(remote.fileId)) base.set(remote.fileId, { ...file, fileId: remote.fileId })
  }
  for (const file of candidates) {
    const received = input.received.get(file.path)
    if (claims.has(file) || received?.hash !== file.hash) continue
    if (owner.has(received.fileId)) {
      leftovers.add(file)
      continue
    }
    claim(file, received.fileId)
    base.set(received.fileId, { ...file, fileId: received.fileId })
  }

  const local: V4LogicalFile[] = []
  for (const file of input.local) {
    if (leftovers.has(file)) continue
    const claimed = claims.get(file)
    const owned = owner.get(file.fileId)
    if (claimed !== undefined) local.push({ ...file, fileId: claimed })
    else if (!owned && !input.hiddenIds.has(file.fileId)) local.push(file)
    else if (changed(file, originalBase.get(file.fileId))) local.push({ ...file, fileId: await input.newFileId(file.path) })
    else if (owned) leftovers.add(file)
    else local.push(file)
  }

  const localIds = new Set(local.map(file => file.fileId))
  const displaced: V4LogicalFile[] = []
  for (const file of claims.keys()) {
    const before = originalBase.get(file.fileId)
    if (localIds.has(file.fileId) || before?.path !== file.path) continue
    displaced.push(before)
    localIds.add(before.fileId)
  }

  // Both devices put a file at the same path. As one file it needs one conflict decision instead of two names.
  for (const file of local) {
    const remote = remoteByKey.get(v4PathKey(file.path))
    if (!remote || remote.fileId === file.fileId || input.reservedIds.has(file.fileId)
      || localIds.has(remote.fileId) || remoteById.has(file.fileId)) continue
    if (!changed(file, base.get(file.fileId)) || !changed(remote, base.get(remote.fileId))) continue
    localIds.add(remote.fileId)
    file.fileId = remote.fileId
  }
  return { local: [...local, ...displaced], base: [...base.values()], leftovers: [...leftovers], displaced }
}
