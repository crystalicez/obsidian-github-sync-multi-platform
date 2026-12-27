/** Built into every current system; iOS and iPadOS have it since version 16.4. */
const isSupported = (): boolean => typeof CompressionStream === "function" && typeof DecompressionStream === "function"

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream)).arrayBuffer())
}

/** Returns the JSON text unchanged where the system cannot compress. */
export async function compress(json: Uint8Array): Promise<Uint8Array> {
  return isSupported() ? through(json, new CompressionStream("gzip")) : json
}

/** JSON text never starts with the gzip mark. */
export async function decompress(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes
  if (!isSupported()) throw new Error("This storage needs a newer version of the operating system on this device (iOS 16.4 or later).")
  return through(bytes, new DecompressionStream("gzip"))
}
