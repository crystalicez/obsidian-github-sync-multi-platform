import type { V4LocalIndex } from "./local-index"
import { listNames } from "./replaced-storage"

const count = (files: number): string => `${files.toLocaleString("en-US")} file${files === 1 ? "" : "s"}`

/** The names of stored files, as far as this device knows them. */
export function namesOfStoredFiles(index: V4LocalIndex, storedPaths: readonly string[]): { names: string[]; unknown: number } {
  const wanted = new Set(storedPaths)
  const names: string[] = []
  for (const shard of Object.values(index.shards)) for (const record of Object.values(shard.records)) {
    if ([record.remotePath, ...record.partPaths ?? []].filter(path => wanted.delete(path)).length > 0) names.push(record.path)
  }
  return { names, unknown: wanted.size }
}

function describeFiles({ names, unknown }: { names: readonly string[]; unknown: number }): string {
  const total = count(names.length + unknown)
  return names.length === 0 ? total : `${total} (${listNames(names)}${unknown > 0 ? `, ${unknown} unknown here` : ""})`
}

/** Says what a completed Force Push checked and what it could not store. */
export function describeForcePush(leftOut: readonly string[], rebuilt: boolean): string {
  return [
    "Force Push finished.",
    ...(rebuilt ? ["The file list in storage could not be read, so storage now holds exactly the files of this device."] : []),
    ...(leftOut.length > 0 ? [`${count(leftOut.length)} left out, because the stored content is lost and this device does not have them: ${listNames(leftOut)}. A device that still has them adds them again when it syncs.`] : []),
    "Storage was checked for missing and shortened data. Only the full storage check also finds altered data.",
  ].join(" ")
}

const REPAIR = "Files on this device are safe. Use Force Push on the device with the newest files to repair storage."

/** `files` share an object with what could not be read, so not every one of them must be damaged. */
export function describeDamage(files: { names: readonly string[]; unknown: number }): string {
  const affected = files.names.length + files.unknown > 0 ? ` Affected: up to ${describeFiles(files)}.` : ""
  return `Some data in storage is missing or damaged, so new devices cannot sync.${affected} ${REPAIR}`
}

export function describeVerification(files: number, damaged: { names: readonly string[]; unknown: number }, metadataDamaged: boolean): string {
  const isDamaged = damaged.names.length + damaged.unknown > 0
  if (!isDamaged && !metadataDamaged) return `All stored content was read and is intact: ${count(files)}.`
  return [
    ...(metadataDamaged ? ["The file list in storage is damaged."] : []),
    ...(isDamaged ? [`Missing or damaged in storage: ${describeFiles(damaged)}.`] : []),
    REPAIR,
  ].join(" ")
}
