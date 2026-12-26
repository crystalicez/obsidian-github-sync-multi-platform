import { fromBase64, randomBytes, toBase64, toHex, utf8ToBytes } from "../bytes"
import { decryptV4Payload, deriveV4Keyring, encryptV4Payload } from "../v4/crypto"
import { assertV4Pbkdf2Iterations, V4_DEFAULT_PBKDF2_ITERATIONS } from "../v4/kdf-policy"
import type { ObjectStore } from "./types"

const CONFIG_KEY = "config.json"
const CONFIG_VERSION = 1

export interface RepositoryKeys {
  repoId: string
  contentKey: Uint8Array
  indexKey: Uint8Array
}

interface RepositoryConfig {
  version: typeof CONFIG_VERSION
  repoId: string
  kdf: { name: "PBKDF2-SHA-256"; iterations: number; salt: string }
  /** Random data key encrypted by the passphrase-derived key. */
  wrappedKey: string
}

export class ObjectRepositoryMissingError extends Error {
  constructor() {
    super("Object repository is not initialized.")
    this.name = "ObjectRepositoryMissingError"
  }
}

function decodeConfig(bytes: Uint8Array): RepositoryConfig {
  if (bytes.byteLength > 16_384) throw new Error("Object repository config is too large.")
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<RepositoryConfig> | null
  if (!value || value.version !== CONFIG_VERSION) throw new Error("Unsupported object repository config.")
  if (typeof value.repoId !== "string" || !/^[0-9a-f]{32}$/u.test(value.repoId)
    || value.kdf?.name !== "PBKDF2-SHA-256" || typeof value.kdf.salt !== "string" || typeof value.wrappedKey !== "string") {
    throw new Error("Invalid object repository config.")
  }
  // Bound attacker-controlled work before any derivation.
  assertV4Pbkdf2Iterations(value.kdf.iterations)
  if (fromBase64(value.kdf.salt).byteLength !== 16) throw new Error("Invalid object repository config.")
  return value as RepositoryConfig
}

async function wrappingKey(config: Pick<RepositoryConfig, "repoId" | "kdf">, passphrase: string): Promise<Uint8Array> {
  if (!passphrase) throw new Error("Object repository passphrase is required.")
  const derived = await deriveV4Keyring({
    passphrase, repoId: `object-store:${config.repoId}`, salt: fromBase64(config.kdf.salt), iterations: config.kdf.iterations,
  })
  return derived.masterKey
}

const wrapContext = (repoId: string) => ({ kind: "head" as const, aad: `object-store:data-key:${repoId}` })

async function sealConfig(repoId: string, dataKey: Uint8Array, passphrase: string, iterations: number): Promise<Uint8Array> {
  const kdf = { name: "PBKDF2-SHA-256" as const, iterations, salt: toBase64(randomBytes(16)) }
  const wrapped = await encryptV4Payload(await wrappingKey({ repoId, kdf }, passphrase), dataKey, wrapContext(repoId))
  const config: RepositoryConfig = { version: CONFIG_VERSION, repoId, kdf, wrappedKey: toBase64(wrapped) }
  return utf8ToBytes(JSON.stringify(config))
}

async function unwrapDataKey(config: RepositoryConfig, passphrase: string): Promise<Uint8Array> {
  const dataKey = await decryptV4Payload(await wrappingKey(config, passphrase), fromBase64(config.wrappedKey), wrapContext(config.repoId))
    .catch(() => { throw new Error("Object repository passphrase is incorrect or its config was modified.") })
  if (dataKey.byteLength !== 32) throw new Error("Invalid object repository data key.")
  return dataKey
}

async function subkeys(repoId: string, dataKey: Uint8Array): Promise<RepositoryKeys> {
  const material = await crypto.subtle.importKey("raw", dataKey as any, "HKDF", false, ["deriveBits"])
  const derive = async (purpose: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: utf8ToBytes(repoId) as any, info: utf8ToBytes(`object-store:${purpose}`) as any,
  }, material, 256))
  return { repoId, contentKey: await derive("content"), indexKey: await derive("index") }
}

/** Creates the repository exactly once even when two devices initialize together. */
export async function createRepositoryKeys(store: ObjectStore, passphrase: string, iterations = V4_DEFAULT_PBKDF2_ITERATIONS): Promise<RepositoryKeys> {
  const repoId = toHex(randomBytes(16))
  const dataKey = randomBytes(32)
  const result = await store.putIf(CONFIG_KEY, await sealConfig(repoId, dataKey, passphrase, iterations), { type: "absent" })
  if (result.status !== "written") throw new Error("Object repository already exists.")
  return subkeys(repoId, dataKey)
}

export async function openRepositoryKeys(store: ObjectStore, passphrase: string): Promise<RepositoryKeys> {
  const file = await store.get(CONFIG_KEY)
  if (file.status !== "found") throw new ObjectRepositoryMissingError()
  const config = decodeConfig(file.bytes)
  return subkeys(config.repoId, await unwrapDataKey(config, passphrase))
}

/**
 * Rewrites only the small config object. This revokes the old passphrase for future reads of the
 * config; it does NOT protect data if the old config or the data key was already copied.
 */
export async function changeRepositoryPassphrase(store: ObjectStore, current: string, next: string, iterations = V4_DEFAULT_PBKDF2_ITERATIONS): Promise<void> {
  const file = await store.get(CONFIG_KEY)
  if (file.status !== "found") throw new ObjectRepositoryMissingError()
  const config = decodeConfig(file.bytes)
  const dataKey = await unwrapDataKey(config, current)
  const result = await store.putIf(CONFIG_KEY, await sealConfig(config.repoId, dataKey, next, iterations), { type: "match", etag: file.etag })
  if (result.status !== "written") throw new Error("Object repository config changed on another device; try again.")
}
