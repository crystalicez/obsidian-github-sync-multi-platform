import { utf8ToBytes } from "../bytes"
import type { V4ContentSource } from "../v4/content-source"

/**
 * Files are cut where their content says so, not at fixed positions. Inserting or removing bytes therefore
 * changes only the chunks around the edit, and all others are recognized as already stored.
 */
export const MIN_CHUNK_BYTES = 256 * 1024
const READ_BYTES = 1024 * 1024
const NORMAL_CHUNK_BYTES = 1024 * 1024
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024
/** Cuts are rarer before the normal size and more likely after it, which keeps sizes close to it. */
const EARLY_SHIFT = 32 - 22
const LATE_SHIFT = 32 - 18

/** Secret per repository, so chunk sizes seen by the storage provider do not identify known files. */
export async function deriveChunkTable(key: Uint8Array): Promise<Uint32Array> {
  const material = await crypto.subtle.importKey("raw", key as any, "HKDF", false, ["deriveBits"])
  return new Uint32Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8ToBytes("object-store:chunk-table"),
  } as any, material, 256 * 32))
}

/** Length of the first chunk of `bytes`, which must hold `MAX_CHUNK_BYTES` or the rest of the file. */
function firstCut(bytes: Uint8Array, table: Uint32Array): number {
  const end = Math.min(bytes.byteLength, MAX_CHUNK_BYTES)
  const normal = Math.min(end, NORMAL_CHUNK_BYTES)
  let hash = 0
  let index = MIN_CHUNK_BYTES
  // Each step shifts older bytes out, so the hash depends on the last 32 bytes only.
  for (; index < normal; index++) {
    hash = (hash << 1) + table[bytes[index]!]! | 0
    if (hash >>> EARLY_SHIFT === 0) return index + 1
  }
  for (; index < end; index++) {
    hash = (hash << 1) + table[bytes[index]!]! | 0
    if (hash >>> LATE_SHIFT === 0) return index + 1
  }
  return end
}

/** Chunks own their bytes. An empty source has none. */
export async function* splitChunks(source: V4ContentSource, table: Uint32Array, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const buffer = new Uint8Array(Math.min(source.size, 2 * MAX_CHUNK_BYTES))
  let start = 0
  let end = 0
  let received = 0
  const take = (): Uint8Array => {
    const from = start
    start += firstCut(buffer.subarray(start, end), table)
    return buffer.slice(from, start)
  }
  for await (const input of source.chunks(READ_BYTES, signal)) {
    received += input.byteLength
    if (received > source.size) throw new Error("The file grew while it was being read.")
    for (let offset = 0; offset < input.byteLength;) {
      if (end === buffer.byteLength) {
        buffer.copyWithin(0, start, end)
        end -= start
        start = 0
      }
      const length = Math.min(buffer.byteLength - end, input.byteLength - offset)
      buffer.set(input.subarray(offset, offset + length), end)
      offset += length
      end += length
      while (end - start >= MAX_CHUNK_BYTES) yield take()
    }
  }
  if (received !== source.size) throw new Error("The file shrank while it was being read.")
  while (end > start) yield take()
}
