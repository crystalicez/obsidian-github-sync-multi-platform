import { randomBytes, toHex, utf8ToBytes } from "../bytes"
import { ObjectStoreOutcomeUnknownError, type ObjectStore } from "./types"

const RACERS = 5

/**
 * "S3-compatible" does not imply atomic create-if-absent. A provider that ignores the condition
 * would silently lose another device's changes, so it must be rejected before a repository exists.
 */
export async function assertAtomicCreate(store: ObjectStore): Promise<void> {
  const id = toHex(randomBytes(16))
  const keys = [`probe/${id}-sequential`, `probe/${id}-race`] as const
  const unsupported = (detail: string): Error => new Error(`Object store does not support atomic create-if-absent (${detail}).`)
  const text = async (key: string): Promise<string | undefined> => {
    const result = await store.get(key)
    return result.status === "found" ? new TextDecoder().decode(result.bytes) : undefined
  }
  try {
    if (await store.create(keys[0], utf8ToBytes("first")) !== "created") throw unsupported("create")
    if (await store.create(keys[0], utf8ToBytes("second")) !== "exists" || await text(keys[0]) !== "first") throw unsupported("overwrite was accepted")

    const outcomes = await Promise.all(Array.from({ length: RACERS }, (_, index) => store.create(keys[1], utf8ToBytes(`${index}`))
      .catch((error: unknown) => {
        if (error instanceof ObjectStoreOutcomeUnknownError) return "unknown" as const
        throw error
      })))
    const winners = outcomes.flatMap((outcome, index) => outcome === "created" ? [`${index}`] : [])
    if (winners.length !== 1 || await text(keys[1]) !== winners[0]) throw unsupported("concurrent create")
  } finally {
    await Promise.all(keys.map(key => store.delete(key).catch(() => undefined)))
  }
}
