import type { ObjectStore } from "./types"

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

export function parseNumberedKey(folder: string, key: string): number {
  const suffix = key.slice(folder.length + 1)
  const number = LIMIT - Number(suffix)
  if (!/^\d{12}$/u.test(suffix) || numberedKey(folder, number) !== key) throw new Error("Object store returned an invalid sequence key.")
  return number
}
