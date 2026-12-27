import type { App, DataAdapter, Plugin } from "obsidian"
import { readDeviceValue, writeDeviceValue } from "./v4/device-storage"
import { V4_SECRET_ID_KEYS } from "./v4/secrets"

const DEVICE_KEY = "github-sync-device"
const DEVICE_FIELDS = ["vault", ...V4_SECRET_ID_KEYS] as const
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
    // Obsidian returns this for a damaged file and for a failed read, and on some systems for a missing file.
    const file = settingsFile(plugin)
    return !file || !await file.adapter.exists(file.path) ? { settings: null } : undefined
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
  const copy = file.path.replace(/\.json$/u, `.damaged-${Date.now()}.json`)
  const kept = await file.adapter.copy(file.path, copy).then(() => file.adapter.exists(copy), () => false)
  if (!kept) throw new SettingsFileError("Nothing was saved, because the damaged settings file could not be copied first. Check the disk, then restart Obsidian.")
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
export function withDeviceSettings<T extends object>(app: LocalStorageApp, saved: T, getSecret: (id: string) => string | null, createDeviceId: () => string): { settings: T; otherDevice: boolean } {
  const file = saved as Record<string, unknown>
  const ids = V4_SECRET_ID_KEYS.flatMap(key => typeof file[key] === "string" && file[key] ? [[key, file[key]] as const] : [])
  const own = deviceSettings(readDeviceValue(app, DEVICE_KEY))
  if (!own) {
    const otherDevice = ids.length > 0 && ids.every(([, id]) => getSecret(id) === null)
    return { settings: otherDevice ? { ...saved, vault: createDeviceId() } : saved, otherDevice }
  }
  // An older version of the plugin on this device may have saved newer credentials.
  const newer = file["vault"] === own.vault ? ids.filter(([, id]) => getSecret(id)) : []
  return { settings: { ...saved, ...own, ...Object.fromEntries(newer) }, otherDevice: false }
}
