import { Platform, type App, type DataAdapter, type Plugin } from "obsidian"
import { sha256Hex, utf8ToBytes } from "./bytes"
import { missingGitHubSyncConfigFields } from "./sync-policy"
import { readDeviceValue, writeDeviceValue } from "./v4/device-storage"
import { sanitizeV4SettingsForPersistence, V4_SECRET_ID_KEYS } from "./v4/secrets"

const DEVICE_KEY = "github-sync-device"
const REFUSED_KEY = "github-sync-refused"
/** Enough for several devices that all keep their own settings. */
const MAX_REFUSED = 50
/** The access key ID is not secret, but it only works with the secret key of the same device. */
const DEVICE_FIELDS = ["vault", "s3AccessKeyId", ...V4_SECRET_ID_KEYS] as const
/** Notes go to another place, or are read with the wrong passphrase, unless the user changes these here. */
export const CONNECTION_FIELDS: readonly string[] = [
  "storageProvider", "s3Endpoint", "s3Bucket", "s3Region", "s3Prefix", "githubOwner", "githubRepo", "githubBranch", "encryptionMode",
]
const SCOPE_SWITCHES: readonly string[] = ["syncEnabled", "syncObsidianConfig", "syncBookmarks", "syncPlugins"]
/** Decide which files leave this device. */
const SCOPE_FIELDS: readonly string[] = ["ignorePathRegex", ...SCOPE_SWITCHES]
type DeviceSettings = Record<string, string | boolean> & { vault: string }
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
  return Object.fromEntries([...DEVICE_FIELDS, ...CONNECTION_FIELDS, ...SCOPE_FIELDS].flatMap(key =>
    typeof value[key] === (SCOPE_SWITCHES.includes(key) ? "boolean" : "string") ? [[key, value[key]]] : [])) as DeviceSettings
}

/** Remembers apart from the vault which device this is, its connection and credentials, and what it may send. */
export function saveDeviceSettings(app: LocalStorageApp, settings: object): void {
  const value = deviceSettings(settings)
  if (!value || JSON.stringify(readDeviceValue(app, DEVICE_KEY)) === JSON.stringify(value)) return
  // An outdated record would name credentials that are gone. Without one, data.json decides.
  if (!writeDeviceValue(app, DEVICE_KEY, value)) writeDeviceValue(app, DEVICE_KEY, null)
}

/**
 * A synced or copied vault folder also brings data.json to other computers. Whichever computer saved last,
 * each keeps its own device ID, credentials and connection, and sends no more files than before. `outside`
 * holds what the file wants instead. `damaged` names the fields of `saved` that do not come from the file.
 */
export function withDeviceSettings<T extends object>(app: LocalStorageApp, saved: T, damaged: readonly string[], getSecret: (id: string) => string | null, createDeviceId: () => string): { settings: T; record: object; outside: Partial<T>; stricter: string[] } {
  const file = saved as Record<string, unknown>
  const ids = V4_SECRET_ID_KEYS.flatMap(key => typeof file[key] === "string" && file[key] ? [[key, file[key]] as const] : [])
  const own = deviceSettings(readDeviceValue(app, DEVICE_KEY))
  const undamaged = (value: object) => Object.fromEntries(Object.entries(value).filter(([key]) => key === "vault" || !damaged.includes(key)))
  if (!own) {
    if (ids.some(([, id]) => getSecret(id) !== null)) return { settings: saved, record: undamaged(saved), outside: {}, stricter: [] }
    // Without credentials of its own, this is a new device, or one whose credentials are not stored yet.
    const vault = ids.length > 0 ? createDeviceId() : file["vault"]
    return { settings: { ...saved, vault }, record: { vault }, outside: {}, stricter: [] }
  }
  // An older version of the plugin on this device may have saved newer credentials.
  const newer = file["vault"] === own.vault ? ids.filter(([, id]) => getSecret(id)) : []
  const record: Record<string, unknown> = { ...own, ...Object.fromEntries(newer) }
  const secretKeyId = record["s3SecretAccessKeySecretId"]
  // Records from before the access key ID belonged to them take the only one there is.
  if (secretKeyId && (secretKeyId === file["s3SecretAccessKeySecretId"] || own["s3AccessKeyId"] === undefined)) record["s3AccessKeyId"] = file["s3AccessKeyId"]
  const connected = V4_SECRET_ID_KEYS.some(key => record[key] && getSecret(record[key] as string))
  // Newer credentials belong to the connection that was saved with them.
  if (!connected || newer.some(([key, id]) => own[key] !== id)) {
    for (const key of CONNECTION_FIELDS) delete record[key]
  }
  const here = { ...saved, ...record }
  const { settings, outside, stricter } = withOutsideChanges(here, here, undamaged(saved), connected)
  for (const key of [...CONNECTION_FIELDS, ...SCOPE_FIELDS]) {
    if (key in record || !damaged.includes(key)) record[key] = (settings as Record<string, unknown>)[key]
  }
  return { settings, record, outside: withoutRefused(app, outside), stricter }
}

const ruleLines = (rules: string) => rules.split(/\r?\n/u).map(line => line.trim()).filter(line => line && !line.startsWith("#"))

/** Both a file that is ignored here and one that is ignored there stay on this device. */
function stricterValue(here: unknown, theirs: unknown): unknown {
  if (typeof here !== "string" || typeof theirs !== "string") return here === undefined ? theirs : here && theirs
  const own = ruleLines(here)
  const others = ruleLines(theirs)
  if (own.every(line => others.includes(line))) return theirs
  return [here, ...others.filter(line => !own.includes(line))].join("\n")
}

/**
 * Adds what another device or window saved to `here`. A field that differs from `before` was changed by the
 * user and stays. Nothing from outside changes a connection in use or lets more files leave this device:
 * such values are returned as `outside`, for the user to decide. `stricter` names the fields that now let
 * fewer files leave.
 */
export function withOutsideChanges<T extends object>(here: T, before: object, file: object, connected: boolean): { settings: T; outside: Partial<T>; stricter: string[] } {
  const own = here as Record<string, unknown>
  const saved = before as Record<string, unknown>
  const settings = { ...own }
  const outside: Record<string, unknown> = {}
  const usable = missingGitHubSyncConfigFields({
    ...file, vault: "-", githubToken: "-", encryptionPassphrase: "-", s3AccessKeyId: "-", s3SecretAccessKey: "-", s3EncryptionPassphrase: "-",
  }).length === 0
  const keepConnection = !usable || CONNECTION_FIELDS.some(key => own[key] !== saved[key])
  for (const [key, theirs] of Object.entries(sanitizeV4SettingsForPersistence(file))) {
    if (own[key] !== saved[key] || own[key] === theirs || (DEVICE_FIELDS as readonly string[]).includes(key)) continue
    const connection = CONNECTION_FIELDS.includes(key)
    if (connection && keepConnection) continue
    if (!connection || !connected) settings[key] = SCOPE_FIELDS.includes(key) ? stricterValue(own[key], theirs) : theirs
    if (settings[key] !== theirs) outside[key] = theirs
  }
  const stricter = SCOPE_FIELDS.filter(key => own[key] !== undefined && own[key] === saved[key] && (key === "ignorePathRegex"
    ? ruleLines(String(settings[key])).some(line => !ruleLines(String(own[key])).includes(line)) : own[key] && !settings[key]))
  return { settings: settings as T, outside: outside as Partial<T>, stricter }
}

/** One text for each question that the user can answer; a connection is a single one. */
function questions(outside: object): Array<{ keys: string[]; text: string }> {
  const keys = Object.keys(outside).sort()
  const connection = keys.filter(key => CONNECTION_FIELDS.includes(key))
  return [...connection.length > 0 ? [connection] : [], ...keys.filter(key => !connection.includes(key)).map(key => [key])]
    .map(group => ({ keys: group, text: JSON.stringify(group.map(key => [key, (outside as Record<string, unknown>)[key]])) }))
}

const refusedTexts = (app: LocalStorageApp): unknown[] => {
  const value = readDeviceValue(app, REFUSED_KEY)
  return Array.isArray(value) ? value : []
}

/** Remembers on this device that the user keeps its own settings instead of these. */
export function refuseOutside(app: LocalStorageApp, outside: object): void {
  const texts = questions(outside).map(({ text }) => text)
  writeDeviceValue(app, REFUSED_KEY, [...refusedTexts(app).filter(text => !texts.includes(text as string)), ...texts].slice(-MAX_REFUSED))
}

/** Leaves out what the user has already refused, so that two devices that differ on purpose do not ask for ever. */
export function withoutRefused<T extends object>(app: LocalStorageApp, outside: T): T {
  const refused = refusedTexts(app)
  const open = questions(outside).filter(({ text }) => !refused.includes(text)).flatMap(({ keys }) => keys)
  return Object.fromEntries(Object.entries(outside).filter(([key]) => open.includes(key))) as T
}
