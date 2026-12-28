import { normalizeV4VaultPath } from "./paths"
import type { V4LocalIndex } from "./local-index"

/** File counts on the side that a force operation overwrites. */
export interface V4ForceImpact {
  deleted: number
  /** Judged by size and time, so it can include files with the same content. */
  replaced: number
  added: number
}

/** Only valid while the remote still has the commit that `index` describes. */
export function v4ForceImpact(
  operation: "forcePush" | "forcePull",
  index: V4LocalIndex,
  localFiles: ReadonlyArray<{ path: string; stat: { size: number; mtime: number } }>,
  inScope: (path: string) => boolean,
): V4ForceImpact {
  const stored = new Map<string, { size: number; mtime: number }>()
  for (const shard of Object.values(index.shards)) {
    for (const record of Object.values(shard.records)) {
      if (!record.deleted && inScope(record.path)) stored.set(record.path, { size: record.size, mtime: shard.localStats?.[record.pathId]?.[0] ?? record.mtime })
    }
  }
  let onlyLocal = 0
  let replaced = 0
  for (const file of localFiles) {
    if (!inScope(file.path)) continue
    const path = normalizeV4VaultPath(file.path)
    const record = stored.get(path)
    if (!record) onlyLocal++
    else if (record.size !== file.stat.size || record.mtime !== file.stat.mtime) replaced++
    stored.delete(path)
  }
  return operation === "forcePush" ? { deleted: stored.size, replaced, added: onlyLocal } : { deleted: onlyLocal, replaced, added: stored.size }
}
