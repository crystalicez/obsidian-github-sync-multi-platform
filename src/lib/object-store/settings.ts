import { requestUrl } from "obsidian"
import { utf8ToBytes } from "../bytes"
import { createV4IncrementalSha256 } from "../v4/incremental-hash"
import { V4TransportMetrics } from "../v4/transport-metrics"
import { ObjectStoreRemote, type StoredVault } from "./object-store-remote"
import { assertAtomicCreate } from "./probe"
import { S3ObjectStore, type HttpTransport } from "./s3-store"
import { ObjectStoreHttpError } from "./types"

export interface ObjectStoreSettings {
  s3Endpoint: string
  s3Bucket: string
  s3Region: string
  s3Prefix: string
  s3AccessKeyId: string
  s3SecretAccessKey: string
  s3EncryptionPassphrase: string
}

/** Obsidian's request API has no CORS limits and works on mobile. */
function obsidianTransport(metrics: V4TransportMetrics): HttpTransport {
  return async request => {
    const id = metrics.recordRequest({ mutation: request.method !== "GET", requestBytes: request.body?.byteLength ?? 0 })
    try {
      const response = await requestUrl({
        url: request.url, method: request.method, headers: request.headers, throw: false, ...(request.body ? { body: request.body } : {}),
      })
      metrics.recordResponse(response.status, response.arrayBuffer.byteLength)
      return { status: response.status, headers: response.headers, body: response.arrayBuffer }
    } catch {
      metrics.recordNetworkFailure()
      throw new Error("Object storage could not be reached.")
    } finally {
      metrics.finishRequest(id)
    }
  }
}

function createStore(settings: ObjectStoreSettings, metrics: V4TransportMetrics): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: settings.s3Endpoint.trim(), bucket: settings.s3Bucket.trim(), region: settings.s3Region.trim() || "auto", prefix: settings.s3Prefix.trim(),
    credentials: { accessKeyId: settings.s3AccessKeyId.trim(), secretAccessKey: settings.s3SecretAccessKey.trim() },
  }, obsidianTransport(metrics))
}

export function createObjectStoreRemote(settings: ObjectStoreSettings, options: { concurrency: number; kdfIterations: number }): ObjectStoreRemote {
  const metrics = new V4TransportMetrics()
  return new ObjectStoreRemote(createStore(settings, metrics), { passphrase: settings.s3EncryptionPassphrase, metrics, ...options })
}

/**
 * A folder of its own for each vault, so that two vaults are never mixed because both kept the default. Only
 * for new setups: devices of one vault must use the same folder. Some providers accept only ASCII names.
 */
export function defaultStorageFolder(vaultName: string): string {
  const name = vaultName.normalize("NFC").trim()
  const readable = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40)
  if (readable && readable === name) return `obsidian-sync/${readable}`
  const hash = createV4IncrementalSha256()
  hash.update(utf8ToBytes(name))
  // Different names can look the same once simplified.
  return `obsidian-sync/${readable || "vault"}-${hash.digestHex().slice(0, 8)}`
}

/** For the user. Every error raised below this layer is free of credentials and response text. */
export function explainStorageError(error: unknown): string {
  if (error instanceof ObjectStoreHttpError) {
    if (error.code === "SignatureDoesNotMatch") return "Storage rejected the signature. Check the secret access key, and set Region to auto."
    if (/quota/iu.test(error.code)) return error.message
    if (error.status === 401 || error.status === 403) return "Storage denied access. Check the access key, its permissions and the bucket name."
    if (error.status === 404) return "Bucket not found. Check the endpoint and bucket name."
  }
  return error instanceof Error ? error.message : "Try again."
}

export interface StorageCheck {
  message: string
  usable: boolean
  /** Set when the folder already holds a vault that the passphrase opens. Joining combines it with this vault. */
  vault?: StoredVault
}

/** Writes and removes two small probe objects; never creates or changes a repository. */
export async function inspectObjectStorage(settings: ObjectStoreSettings): Promise<StorageCheck> {
  try {
    const metrics = new V4TransportMetrics()
    const store = createStore(settings, metrics)
    // Reading first gives a clear answer for connection and permission problems.
    const vault = await new ObjectStoreRemote(store, { passphrase: settings.s3EncryptionPassphrase, metrics }).describeVault()
    await assertAtomicCreate(store)
    if (!vault) return { usable: true, message: "Storage works and is empty. Save changes, then Sync now to create the encrypted vault." }
    const synced = vault.lastSyncAt === undefined ? "" : `, last synced ${new Date(vault.lastSyncAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
    return {
      usable: true, vault,
      message: `Storage works and the passphrase opens the existing encrypted vault: ${vault.files.toLocaleString("en-US")} file${vault.files === 1 ? "" : "s"}${synced}. `
        + "If this is the same vault, save changes, then Sync now. If not, choose another folder, or both vaults will be combined.",
    }
  } catch (error) {
    const message = explainStorageError(error)
    return { usable: false, message: /^(?:Storage|Bucket)\b/u.test(message) ? message : `Storage check failed. ${message}` }
  }
}

export async function checkObjectStorage(settings: ObjectStoreSettings): Promise<string> {
  return (await inspectObjectStorage(settings)).message
}
