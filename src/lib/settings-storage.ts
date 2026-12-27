import { Platform, type App, type DataAdapter, type Plugin } from "obsidian"
import { sha256Hex, utf8ToBytes } from "./bytes"
import { readDeviceValue, writeDeviceValue } from "./v4/device-storage"
import { sanitizeV4SettingsForPersistence, V4_SECRET_ID_KEYS } from "./v4/secrets"

const DEVICE_KEY = "github-sync-device"
/** The access key ID is not secret, but it only works with the secret key of the same device. */
const DEVICE_FIELDS = ["vault", "s3AccessKeyId", ...V4_SECRET_ID_KEYS] as const
/** A mix of two connections could send notes to a place that nobody chose. */
const CONNECTION_FIELDS: readonly string[] = [
  "storageProvider", "s3Endpoint", "s3Bucket", "s3Region", "s3Prefix", "githubOwner", "githubRepo", "githubBranch", "encryptionMode",
]
type DeviceSettings = { vault: string } & Partial<Record<typeof DEVICE_FIELDS[number], string>>
type LocalStorageApp = Pick<App, "loadLocalStorage" | "saveLocalStorage">

const READ_ATTEMPTS = 3
const READ_RETRY_MS = 300

/** The message is safe to show: it never contains saved values. */
export class SettingsFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SettingsFileError"
  }
}

type SettingsFilePlugin = Pick<Plugin, "app" | "manifest" | "loadData">

function settingsFile(plugin: SettingsFilePlugin): { adapter: DataAdapter; path: string } | undefined {
  const { adapter, configDir } = plugin.app.vault ?? {}
  if (!adapter || !plugin.manifest) return undefined
  return { adapter, path: `${plugin.manifest.dir ?? `${configDir || ".obsidian"}/plugins/${plugin.manifest.id}`}/data.json` }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

/** `undefined` when the saved settings exist but cannot be used now. */
async function readOnce(plugin: SettingsFilePlugin): Promise<{ settings: Record<string, unknown> | null } | undefined> {
  const data: unknown = await plugin.loadData()
  if (data === null) return { settings: null }
  if (data === undefined) {
    // Obsidian returns this for a damaged file and for a failed read. Only on phones may the file be missing,
    // and `exists` also answers no when it cannot look.
    const file = Platform.isDesktopApp ? undefined : settingsFile(plugin)
    return file && !await file.adapter.exists(file.path) ? { settings: null } : undefined
  }
  if (!isRecord(data)) return undefined
  // Older versions stored the settings directly at the top level.
  const settings = data["settings"] ?? data
  return isRecord(settings) ? { settings } : undefined
}

/** The saved settings, `null` for a new installation, or `undefined` when they exist but cannot be read. */
export async function readSavedSettings(plugin: SettingsFilePlugin): Promise<Record<string, unknown> | null | undefined> {
  for (let attempt = 1; ; attempt++) {
    const read = await readOnce(plugin).catch(() => undefined)
    if (read) return read.settings
    if (attempt === READ_ATTEMPTS) return undefined
    await new Promise(resolve => globalThis.setTimeout(resolve, READ_RETRY_MS))
  }
}

/** Keeps a copy of settings that could not be read before new ones replace them. Returns its path. */
export async function keepUnreadableSettings(plugin: SettingsFilePlugin): Promise<string | undefined> {
  const read = await readOnce(plugin).catch(() => undefined)
  if (read?.settings) throw new SettingsFileError("Your earlier settings can be read again, so nothing was saved. Restart Obsidian to use them.")
  const file = settingsFile(plugin)
  if (read || !file) return undefined
  const { adapter, path } = file
  // Named by its content, so that saving again does not add another copy.
  const copy = await (async () => {
    const name = path.replace(/\.json$/u, `.damaged-${(await sha256Hex(utf8ToBytes(await adapter.read(path)))).slice(0, 12)}.json`)
    if (!await adapter.exists(name)) await adapter.copy(path, name)
    return await adapter.exists(name) ? name : undefined
  })().catch(() => undefined)
  if (!copy) throw new SettingsFileError("Nothing was saved, because the damaged settings file could not be copied first. Check the disk, then restart Obsidian.")
  return copy
}

function deviceSettings(value: unknown): DeviceSettings | undefined {
  if (!isRecord(value) || typeof value["vault"] !== "string" || !value["vault"]) return undefined
  return Object.fromEntries(DEVICE_FIELDS.flatMap(key => typeof value[key] === "string" ? [[key, value[key]]] : [])) as DeviceSettings
}

/** Remembers which device this is and where its credentials are, apart from the vault. */
export function saveDeviceSettings(app: LocalStorageApp, settings: object): void {
  const value = deviceSettings(settings)
  if (!value || JSON.stringify(readDeviceValue(app, DEVICE_KEY)) === JSON.stringify(value)) return
  // An outdated record would name credentials that are gone. Without one, data.json decides.
  if (!writeDeviceValue(app, DEVICE_KEY, value)) writeDeviceValue(app, DEVICE_KEY, null)
}

/**
 * A synced or copied vault folder also brings data.json to other computers. Whichever computer saved last,
 * each keeps its own device ID and credentials.
 */
export function withDeviceSettings<T extends object>(app: LocalStorageApp, saved: T, getSecret: (id: string) => string | null, createDeviceId: () => string): { settings: T; record: object } {
  const file = saved as Record<string, unknown>
  const ids = V4_SECRET_ID_KEYS.flatMap(key => typeof file[key] === "string" && file[key] ? [[key, file[key]] as const] : [])
  const own = deviceSettings(readDeviceValue(app, DEVICE_KEY))
  if (!own) {
    if (ids.some(([, id]) => getSecret(id) !== null)) return { settings: saved, record: saved }
    // Without credentials of its own, this is a new device, or one whose credentials are not stored yet.
    const vault = ids.length > 0 ? createDeviceId() : file["vault"]
    return { settings: { ...saved, vault }, record: { vault } }
  }
  // An older version of the plugin on this device may have saved newer credentials.
  const newer = file["vault"] === own.vault ? ids.filter(([, id]) => getSecret(id)) : []
  const record: Record<string, unknown> = { ...own, ...Object.fromEntries(newer) }
  const secretKeyId = record["s3SecretAccessKeySecretId"]
  // Records from before the access key ID belonged to them take the only one there is.
  if (secretKeyId && (secretKeyId === file["s3SecretAccessKeySecretId"] || own.s3AccessKeyId === undefined)) record["s3AccessKeyId"] = file["s3AccessKeyId"]
  return { settings: { ...saved, ...record }, record }
}

/**
 * Adds what another device or window saved since `known`, the settings as this one last read or wrote
 * them. A field that was changed here keeps its value from `settings`.
 */
export function withOtherChanges<T extends object>(settings: T, known: object, file: object): T {
  const changedIn = (value: object, key: string) =>
    JSON.stringify((value as Record<string, unknown>)[key]) !== JSON.stringify((known as Record<string, unknown>)[key])
  const ownConnection = CONNECTION_FIELDS.some(key => changedIn(settings, key))
  const others = Object.entries(sanitizeV4SettingsForPersistence(file)).filter(([key]) => changedIn(file, key) && !changedIn(settings, key)
    && !(DEVICE_FIELDS as readonly string[]).includes(key) && !(ownConnection && CONNECTION_FIELDS.includes(key)))
  return { ...settings, ...Object.fromEntries(others) }
}
