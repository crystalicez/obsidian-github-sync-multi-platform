import { v4PathKey } from "./paths"

/** A file as it will be after this sync, with the names it had before. */
export interface V4SettlingFile {
  fileId: string
  path: string
  basePath?: string | undefined
  remotePath?: string | undefined
  /** Changed on this device. Such a file gives way when a name can be used only once. */
  localChange: boolean
}

function ancestors(path: string): string[] {
  const found: string[] = []
  for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) found.push(path.slice(0, slash))
  return found
}

const lastName = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

/**
 * One spelling per folder. `notes` and `Notes` are one folder on most devices, so files that use both would
 * be renamed back and forth. A new spelling wins over the one before; otherwise that of the remote is kept.
 * Returns the new path of every file that has to change.
 */
export function settleV4FolderSpelling(files: readonly V4SettlingFile[]): Map<string, string> {
  const spelling = new Map<string, string>()
  const mixed = new Set<string>()
  for (const file of files) {
    for (const folder of ancestors(file.path)) {
      const key = v4PathKey(folder)
      const name = lastName(folder)
      if ((spelling.get(key) ?? name) !== name) mixed.add(key)
      else spelling.set(key, name)
    }
  }
  const moves = new Map<string, string>()
  if (mixed.size === 0) return moves

  const chosen = new Map<string, { name: string; rank: number }>()
  for (const file of files) {
    const before = new Map([file.basePath, file.remotePath].map((path, index) =>
      [index, new Map(path ? ancestors(path).map(folder => [v4PathKey(folder), lastName(folder)]) : [])] as const))
    for (const folder of ancestors(file.path)) {
      const key = v4PathKey(folder)
      if (!mixed.has(key)) continue
      const name = lastName(folder)
      const baseName = before.get(0)!.get(key)
      const rank = baseName !== undefined && baseName !== name ? 2 : before.get(1)!.get(key) === name ? 1 : 0
      const current = chosen.get(key)
      if (!current || rank > current.rank || (rank === current.rank && name < current.name)) chosen.set(key, { name, rank })
    }
  }
  for (const file of files) {
    const names = file.path.split("/")
    let key = ""
    for (const [index, name] of names.slice(0, -1).entries()) {
      key = key ? `${key}/${v4PathKey(name)}` : v4PathKey(name)
      names[index] = chosen.get(key)?.name ?? name
    }
    const path = names.join("/")
    if (path !== file.path) moves.set(file.fileId, path)
  }
  return moves
}

/** Files that need another name, because two files share one or because a folder has the name of a file. */
export function findV4NameClashes(files: readonly V4SettlingFile[]): string[] {
  const folders = new Set<string>()
  for (const file of files) for (const folder of ancestors(file.path)) folders.add(v4PathKey(folder))
  const taken = new Set<string>()
  const clashes: string[] = []
  for (const file of [...files].sort((left, right) => Number(left.localChange) - Number(right.localChange))) {
    const key = v4PathKey(file.path)
    if (taken.has(key) || folders.has(key)) clashes.push(file.fileId)
    else taken.add(key)
  }
  return clashes
}
