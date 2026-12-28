import { createV4IncrementalSha256 } from "./incremental-hash"
import type { V4LocalIndex } from "./local-index"
import type { V4PlatformIo } from "./platform-io"

const BACKUP_SUFFIX = ".target-backup"
const CHUNK_BYTES = 1024 * 1024

/** Obsidian's adapter; paths start at the vault. */
export interface V4OriginalsAdapter {
  exists(path: string): Promise<boolean>
  list(path: string): Promise<{ files: string[] }>
  mkdir(path: string): Promise<void>
  copy(from: string, to: string): Promise<void>
}

export interface V4KeptOriginals {
  /** Files that are back under their own name. */
  restored: string[]
  /** Files whose name is in use or unknown, so that they were put next to it or into the vault's main folder. */
  copies: string[]
  /** Downloaded files that no receipt describes any more remain in the stage folder. */
  hasStages: boolean
}

/**
 * An interrupted run may have moved a user's file aside, and the receipt that says where it belongs can no
 * longer be decrypted. The index of the last sync knows the file by its content. Everything is copied and
 * nothing removed, because the stage folder can also belong to a run with other storage. Repeating is safe.
 */
export async function restoreV4Originals(input: {
  adapter: V4OriginalsAdapter
  io: Pick<V4PlatformIo, "statFile" | "openBoundedSource">
  stageRoot: string
  index: V4LocalIndex
}): Promise<V4KeptOriginals> {
  const { adapter, io, stageRoot } = input
  const kept: V4KeptOriginals = { restored: [], copies: [], hasStages: false }
  if (!await adapter.exists(stageRoot)) return kept
  const { files } = await adapter.list(stageRoot)
  kept.hasStages = files.some(file => file.endsWith(".bin"))
  const read = async (path: string): Promise<{ hash: string; isText: boolean } | null> => {
    const stat = await io.statFile(path)
    if (!stat) return null
    const hash = createV4IncrementalSha256()
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let isText = true
    for await (const chunk of (await io.openBoundedSource(path, stat.size)).chunks(CHUNK_BYTES)) {
      hash.update(chunk)
      if (isText) try { isText = !decoder.decode(chunk, { stream: true }).includes("\0") } catch { isText = false }
    }
    return { hash: hash.digestHex(), isText }
  }
  for (const backup of files.filter(file => file.endsWith(BACKUP_SUFFIX))) {
    const original = await read(backup)
    if (!original) continue
    const id = backup.slice(stageRoot.length + 1).replace(/\W/gu, "").slice(0, 12)
    const names = Object.values(input.index.shards).flatMap(shard => Object.values(shard.records))
      .filter(record => !record.deleted && record.plaintextSha256 === original.hash).map(record => record.path)
    let target: string | undefined
    for (const name of names) if (!await io.statFile(name)) { target = name; break }
    const restored = target !== undefined
    if (target === undefined) {
      const name = names[0]?.replace(/(\.[^./]*)?$/u, `.conflict-local-${id}$1`) ?? `Recovered file ${id}.${original.isText ? "md" : "bin"}`
      // An earlier attempt may have made the copy. If it is cut off, or was edited since, another one is made.
      target = name
      let existing = await read(target)
      for (let number = 2; existing && existing.hash !== original.hash; number++) {
        target = name.replace(/(\.[^./]*)$/u, `-${number}$1`)
        existing = await read(target)
      }
      if (existing) continue
    }
    const folder = target.split("/").slice(0, -1).join("/")
    if (folder && !await adapter.exists(folder)) await adapter.mkdir(folder)
    await adapter.copy(backup, target)
    if ((await read(target))?.hash !== original.hash) throw new Error(`An original file could not be restored: ${target}. It is kept in ${backup}.`)
    kept[restored ? "restored" : "copies"].push(target)
  }
  return kept
}

export function describeV4KeptOriginals(kept: V4KeptOriginals, stageRoot: string): string {
  return [
    "Storage was replaced or repaired while an earlier sync was unfinished, so that sync was ended. None of your files were deleted.",
    ...(kept.restored.length > 0 ? [`Restored: ${listNames(kept.restored)}.`] : []),
    ...(kept.copies.length > 0 ? [`Kept as copies to compare: ${listNames(kept.copies)}.`] : []),
    ...(kept.hasStages ? [`Downloaded files that were not put in place remain in ${stageRoot}.`] : []),
  ].join(" ")
}

export function listNames(names: readonly string[]): string {
  const first = [...names].sort().slice(0, 3).join(", ")
  return names.length > 3 ? `${first} and ${names.length - 3} more` : first
}
