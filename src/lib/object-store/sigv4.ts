import { sha256Hex, toHex, utf8ToBytes } from "../bytes"

export interface S3Credentials {
  accessKeyId: string
  secretAccessKey: string
}

export interface SignS3RequestInput {
  method: string
  url: URL
  /** Every header given here is signed. `host` and the required `x-amz-*` headers are added. */
  headers: Record<string, string>
  body: Uint8Array
  region: string
  credentials: S3Credentials
  now: Date
}

async function hmac(key: Uint8Array, value: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key as any, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8ToBytes(value) as any))
}

/** RFC 3986 encoding as required by SigV4; `encodeURIComponent` leaves !'()* untouched. */
export function encodeS3Component(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

/** AWS Signature Version 4 for S3, using only WebCrypto so it runs on Obsidian mobile. */
export async function signS3Request(input: SignS3RequestInput): Promise<Record<string, string>> {
  const timestamp = input.now.toISOString().replace(/[-:]|\.\d{3}/gu, "")
  const date = timestamp.slice(0, 8)
  const payloadHash = await sha256Hex(input.body)
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value.trim()
  headers["host"] = input.url.host
  headers["x-amz-content-sha256"] = payloadHash
  headers["x-amz-date"] = timestamp
  const names = Object.keys(headers).sort(compare)
  const signedHeaders = names.join(";")
  const query = [...input.url.searchParams.entries()]
    .map(([name, value]) => [encodeS3Component(name), encodeS3Component(value)] as const)
    .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]))
    .map(([name, value]) => `${name}=${value}`)
    .join("&")
  const canonicalRequest = [
    input.method,
    input.url.pathname,
    query,
    ...names.map(name => `${name}:${headers[name]}`),
    "",
    signedHeaders,
    payloadHash,
  ].join("\n")
  const scope = `${date}/${input.region}/s3/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope, await sha256Hex(utf8ToBytes(canonicalRequest))].join("\n")
  let key = utf8ToBytes(`AWS4${input.credentials.secretAccessKey}`)
  for (const part of [date, input.region, "s3", "aws4_request"]) key = await hmac(key, part)
  headers["authorization"] = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, `
    + `SignedHeaders=${signedHeaders}, Signature=${toHex(await hmac(key, stringToSign))}`
  // The HTTP stack sets Host itself and rejects a caller-provided value.
  delete headers["host"]
  return headers
}
