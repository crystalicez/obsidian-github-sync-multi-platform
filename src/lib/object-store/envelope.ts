import { fromBase64, randomBytes, toBase64, toHex, utf8ToBytes } from "../bytes"
import { decryptV4Payload, deriveV4Keyring, encryptV4Payload } from "../v4/crypto"
import { assertV4Pbkdf2Iterations, V4_DEFAULT_PBKDF2_ITERATIONS } from "../v4/kdf-policy"
import { CONFIG_FOLDER, entryTag, HEAD_FOLDER, newestNumber, numberedKey, parseNumberedKey } from "./numbered"
import type { ObjectListEntry, ObjectStore } from "./types"

/** Repositories of version 1 stay as they are; their index is never compressed. */
const CONFIG_VERSION = 2
const MAX_CONFIG_BYTES = 16_384

export interface RepositoryKeys {
  repoId: string
  contentKey: Uint8Array
  indexKey: Uint8Array
  /** Secret for the sync layer above. Independent of the passphrase, so changing that keeps working. */
  syncKey: Uint8Array
  /** Older plugin versions cannot read compressed index objects, and refuse repositories that may have them. */
  compressIndex: boolean
  /** Heads up to this generation are remains of an earlier repository whose config was lost. */
  foreignHeads: number
  /** `entryTag` of the config object these keys came from, when known. */
  configTag?: string | undefined
}

interface RepositoryConfig {
  version: 1 | typeof CONFIG_VERSION
  repoId: string
  /** Only in version 2. */
  foreignHeads?: number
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

export class NewerStorageFormatError extends Error {
  constructor() {
    super("This storage was written by a newer version of the plugin. Update the plugin on this device, then sync again.")
    this.name = "NewerStorageFormatError"
  }
}

function decodeConfig(bytes: Uint8Array): RepositoryConfig {
  if (bytes.byteLength > MAX_CONFIG_BYTES) throw new Error("Object repository config is too large.")
  let value: Partial<RepositoryConfig> | null
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<RepositoryConfig> | null
  } catch { throw new Error("Invalid object repository config.") }
  if (typeof value?.version === "number" && value.version > CONFIG_VERSION) throw new NewerStorageFormatError()
  if (value?.version !== 1 && value?.version !== CONFIG_VERSION) throw new Error("Unsupported object repository config.")
  if (value.version === 1 ? value.foreignHeads !== undefined : !(Number.isSafeInteger(value.foreignHeads) && value.foreignHeads! >= 0)) {
    throw new Error("Invalid object repository config.")
  }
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

type RepositoryFormat = Pick<RepositoryConfig, "version" | "repoId" | "foreignHeads">

/** Binds everything that decides how the repository is read to the passphrase. */
const wrapContext = ({ version, repoId, foreignHeads }: RepositoryFormat) => ({
  kind: "head" as const, aad: `object-store:data-key:${repoId}${version === 1 ? "" : `:${version}:${foreignHeads}`}`,
})

async function sealConfig(format: RepositoryFormat, dataKey: Uint8Array, passphrase: string, iterations: number): Promise<Uint8Array> {
  const kdf = { name: "PBKDF2-SHA-256" as const, iterations, salt: toBase64(randomBytes(16)) }
  const wrapped = await encryptV4Payload(await wrappingKey({ repoId: format.repoId, kdf }, passphrase), dataKey, wrapContext(format))
  const { version, repoId, foreignHeads } = format
  const config: RepositoryConfig = { version, repoId, ...(foreignHeads === undefined ? {} : { foreignHeads }), kdf, wrappedKey: toBase64(wrapped) }
  return utf8ToBytes(JSON.stringify(config))
}

async function unwrapDataKey(config: RepositoryConfig, passphrase: string): Promise<Uint8Array> {
  const dataKey = await decryptV4Payload(await wrappingKey(config, passphrase), fromBase64(config.wrappedKey), wrapContext(config))
    .catch(() => { throw new Error("Object repository passphrase is incorrect or its config was modified.") })
  if (dataKey.byteLength !== 32) throw new Error("Invalid object repository data key.")
  return dataKey
}

async function subkeys({ version, repoId, foreignHeads = 0 }: RepositoryFormat, dataKey: Uint8Array, configTag?: string): Promise<RepositoryKeys> {
  const material = await crypto.subtle.importKey("raw", dataKey as any, "HKDF", false, ["deriveBits"])
  const derive = async (purpose: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: utf8ToBytes(repoId) as any, info: utf8ToBytes(`object-store:${purpose}`) as any,
  }, material, 256))
  return {
    repoId, contentKey: await derive("content"), indexKey: await derive("index"), syncKey: await derive("sync"),
    compressIndex: version !== 1, foreignHeads, configTag,
  }
}

/** Undefined when the listed config no longer exists. */
export async function readRepositoryId(store: ObjectStore, entry: ObjectListEntry): Promise<string | undefined> {
  const file = await store.get(entry.key, { maxBytes: MAX_CONFIG_BYTES })
  return file.status === "found" ? decodeConfig(file.bytes).repoId : undefined
}

async function readConfig(store: ObjectStore): Promise<{ number: number; config: RepositoryConfig; tag: string }> {
  // A concurrent passphrase change may delete the listed config, so look once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [entry] = await store.list(`${CONFIG_FOLDER}/`, 1)
    if (!entry) throw new ObjectRepositoryMissingError()
    const number = parseNumberedKey(CONFIG_FOLDER, entry.key)
    const file = await store.get(entry.key, { maxBytes: MAX_CONFIG_BYTES })
    if (file.status === "found") return { number, config: decodeConfig(file.bytes), tag: entryTag(entry) }
  }
  throw new Error("Object repository config is changing; try again.")
}

/** Creates the repository exactly once even when two devices initialize together. */
export async function createRepositoryKeys(store: ObjectStore, passphrase: string, iterations = V4_DEFAULT_PBKDF2_ITERATIONS): Promise<RepositoryKeys> {
  if (await newestNumber(store, CONFIG_FOLDER) !== 0) throw new Error("Object repository already exists.")
  // Heads without a config cannot be read by anyone any more, but their numbers are taken.
  const format: RepositoryFormat = { version: CONFIG_VERSION, repoId: toHex(randomBytes(16)), foreignHeads: await newestNumber(store, HEAD_FOLDER) }
  const dataKey = randomBytes(32)
  let configTag: string | undefined
  const result = await store.create(numberedKey(CONFIG_FOLDER, 1), await sealConfig(format, dataKey, passphrase, iterations), etag => { configTag = etag })
  if (result !== "created") throw new Error("Object repository already exists.")
  return subkeys(format, dataKey, configTag)
}

export async function openRepositoryKeys(store: ObjectStore, passphrase: string): Promise<RepositoryKeys> {
  const { config, tag } = await readConfig(store)
  return subkeys(config, await unwrapDataKey(config, passphrase), tag)
}

/**
 * Replaces only the small config object. The old one is deleted, but this does NOT protect data if
 * the old config or the data key was already copied.
 */
export async function changeRepositoryPassphrase(store: ObjectStore, current: string, next: string, iterations = V4_DEFAULT_PBKDF2_ITERATIONS): Promise<void> {
  const { number, config } = await readConfig(store)
  const dataKey = await unwrapDataKey(config, current)
  const created = await store.create(numberedKey(CONFIG_FOLDER, number + 1), await sealConfig(config, dataKey, next, iterations))
  if (created !== "created" || await newestNumber(store, CONFIG_FOLDER) !== number + 1) {
    throw new Error("Object repository config changed on another device; try again.")
  }
  // Every superseded config still opens with its old passphrase, so failing to remove one is an error.
  for (const entry of await store.list(`${CONFIG_FOLDER}/`)) {
    if (entry.key > numberedKey(CONFIG_FOLDER, number + 1)) await store.delete(entry.key)
  }
}
