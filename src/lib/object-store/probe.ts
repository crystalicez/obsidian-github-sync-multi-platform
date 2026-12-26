import { randomBytes, toHex, utf8ToBytes } from "../bytes"
import type { ObjectStore } from "./types"

/**
 * "S3-compatible" does not imply conditional writes. A provider that ignores the condition would
 * silently lose another device's changes, so it must be rejected before a repository is created.
 */
export async function assertConditionalWrites(store: ObjectStore): Promise<void> {
  const key = `probe/${toHex(randomBytes(16))}`
  const unsupported = (detail: string): Error => new Error(`Object store does not enforce conditional writes (${detail}).`)
  try {
    const first = await store.putIf(key, utf8ToBytes("1"), { type: "absent" })
    if (first.status !== "written") throw unsupported("create")
    if ((await store.putIf(key, utf8ToBytes("2"), { type: "absent" })).status !== "precondition-failed") throw unsupported("If-None-Match")
    const second = await store.putIf(key, utf8ToBytes("3"), { type: "match", etag: first.etag })
    if (second.status !== "written" || second.etag === first.etag) throw unsupported("If-Match update")
    if ((await store.putIf(key, utf8ToBytes("4"), { type: "match", etag: first.etag })).status !== "precondition-failed") throw unsupported("stale If-Match")
    const final = await store.get(key)
    if (final.status !== "found" || new TextDecoder().decode(final.bytes) !== "3") throw unsupported("read-after-write")
  } finally {
    await store.delete(key).catch(() => undefined)
  }
}
