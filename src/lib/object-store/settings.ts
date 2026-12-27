import { requestUrl } from "obsidian"
import { V4TransportMetrics } from "../v4/transport-metrics"
import { ObjectRepositoryMissingError, openRepositoryKeys } from "./envelope"
import { ObjectStoreRemote } from "./object-store-remote"
import { assertAtomicCreate } from "./probe"
import { S3ObjectStore, type HttpTransport } from "./s3-store"
import { ObjectStoreHttpError, ObjectStoreUnreachableError } from "./types"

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
      throw new ObjectStoreUnreachableError()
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

/** Writes and removes two small probe objects; never creates or changes a repository. */
export async function checkObjectStorage(settings: ObjectStoreSettings): Promise<string> {
  try {
    const store = createStore(settings, new V4TransportMetrics())
    // Reading first gives a clear answer for connection and permission problems.
    const exists = await openRepositoryKeys(store, settings.s3EncryptionPassphrase).then(() => true, (error: unknown) => {
      if (error instanceof ObjectRepositoryMissingError) return false
      throw error
    })
    await assertAtomicCreate(store)
    return exists
      ? "Storage works and the passphrase opens the existing encrypted vault. Save changes, then Sync now."
      : "Storage works and is empty. Save changes, then Sync now to create the encrypted vault."
  } catch (error) {
    if (error instanceof ObjectStoreHttpError && error.code === "SignatureDoesNotMatch") return "Storage rejected the signature. Check the secret access key, and set Region to auto."
    if (error instanceof ObjectStoreHttpError && (error.status === 401 || error.status === 403)) return "Storage denied access. Check the access key, its permissions and the bucket name."
    if (error instanceof ObjectStoreHttpError && error.status === 404) return "Bucket not found. Check the endpoint and bucket name."
    // Every error raised below this layer is free of credentials and response text.
    return `Storage check failed. ${error instanceof Error ? error.message : "Try again."}`
  }
}
