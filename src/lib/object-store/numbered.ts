import type { ObjectListEntry, ObjectStore } from "./types"

export const CONFIG_FOLDER = "config"
export const HEAD_FOLDER = "heads"
/** Enough for both newest entries next to a leftover or two. */
const FIRST_KEYS = 4

const DIGITS = 12
const LIMIT = 10 ** DIGITS - 1

/** Numbers are inverted so that an ordinary ascending listing returns the newest object first. */
export function numberedKey(folder: string, number: number): string {
  if (!Number.isSafeInteger(number) || number < 1 || number >= LIMIT) throw new RangeError("Invalid object sequence number.")
  return `${folder}/${String(LIMIT - number).padStart(DIGITS, "0")}`
}

/** Returns 0 when the folder is empty. */
export async function newestNumber(store: ObjectStore, folder: string): Promise<number> {
  const [newest] = await store.list(`${folder}/`, 1)
  return newest ? parseNumberedKey(folder, newest.key) : 0
}

/** The newest config and the newest head. Their folders come first in a listing, so one request is normally enough. */
export async function newestEntries(store: ObjectStore): Promise<{ config: ObjectListEntry | undefined; head: ObjectListEntry | undefined }> {
  const first = await store.list("", FIRST_KEYS)
  const newest = async (folder: string): Promise<ObjectListEntry | undefined> => {
    const found = first.find(entry => entry.key.startsWith(`${folder}/`))
    // "0" follows "/", so a later key proves that the listing is past this folder.
    if (found || first.length < FIRST_KEYS || first.at(-1)!.key >= `${folder}0`) return found
    return (await store.list(`${folder}/`, 1))[0]
  }
  return { config: await newest(CONFIG_FOLDER), head: await newest(HEAD_FOLDER) }
}

/** Tells whether a listed object was written again. Contents are encrypted with random values, so no two writes are equal. */
export const entryTag = (entry: ObjectListEntry): string => entry.etag ?? `${entry.size}:${entry.lastModified}`

export function parseNumberedKey(folder: string, key: string): number {
  const suffix = key.slice(folder.length + 1)
  const number = LIMIT - Number(suffix)
  if (!/^\d{12}$/u.test(suffix) || numberedKey(folder, number) !== key) throw new Error("Object store returned an invalid sequence key.")
  return number
}
