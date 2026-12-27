import type { App } from "obsidian"

/**
 * Values that belong to this installation of this vault. Obsidian keeps them outside the vault folder, so
 * they do not travel with a vault that OneDrive, Syncthing or a copied folder also brings to another
 * computer. Storage can be cleared or unavailable at any time.
 */
export function readDeviceValue(app: Pick<App, "loadLocalStorage">, key: string): unknown {
  try { return app.loadLocalStorage(key) ?? null } catch { return null }
}

/** Returns whether the value can be read back, because a full storage may only fail silently. */
export function writeDeviceValue(app: Pick<App, "loadLocalStorage" | "saveLocalStorage">, key: string, value: unknown): boolean {
  try {
    app.saveLocalStorage(key, value)
    return JSON.stringify(app.loadLocalStorage(key)) === JSON.stringify(value)
  } catch { return false }
}
