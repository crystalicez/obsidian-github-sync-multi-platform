import { assertSafeGitHubBranch, assertSafeGitHubRepositoryCoordinates } from "./github-config"
import { assertS3Location } from "./object-store/s3-store"
import { compileV4IgnorePathRegex } from "./v4/ignore"
import { assertDistinctV4SecretIds, V4_SECRET_ID_KEYS } from "./v4/secrets"
import { assertV4Pbkdf2Iterations, V4_MIN_NEW_PBKDF2_ITERATIONS } from "./v4/kdf-policy"

type RuntimeSettings = Record<string, unknown>

function asRecord(value: unknown): RuntimeSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid plugin settings: expected an object.")
  }
  return value as RuntimeSettings
}

function requireString(settings: RuntimeSettings, key: string): string {
  const value = settings[key]
  if (typeof value !== "string") throw new Error(`Invalid plugin settings: ${key} must be a string.`)
  return value
}

function optionalString(settings: RuntimeSettings, key: string): void {
  if (settings[key] !== undefined && typeof settings[key] !== "string") {
    throw new Error(`Invalid plugin settings: ${key} must be a string.`)
  }
}

function optionalBoolean(settings: RuntimeSettings, key: string): void {
  if (settings[key] !== undefined && typeof settings[key] !== "boolean") {
    throw new Error(`Invalid plugin settings: ${key} must be a boolean.`)
  }
}

function assertPluginSettingsSafe(value: unknown, allowUnsafeLegacyRouting: boolean): void {
  const settings = asRecord(value)

  const githubOwner = requireString(settings, "githubOwner")
  const githubRepo = requireString(settings, "githubRepo")
  const githubBranch = requireString(settings, "githubBranch")
  if (!allowUnsafeLegacyRouting) {
    assertSafeGitHubRepositoryCoordinates(githubOwner, githubRepo, { allowEmpty: true })
    assertSafeGitHubBranch(githubBranch, true)
  }
  requireString(settings, "vault")
  const ignorePathRegex = requireString(settings, "ignorePathRegex")
  compileV4IgnorePathRegex(ignorePathRegex)

  for (const key of [
    "githubToken",
    "githubTokenSecretId",
    "encryptionPassphrase",
    "encryptionPassphraseSecretId",
    "clipboardReadTip",
    "s3Endpoint",
    "s3Bucket",
    "s3Region",
    "s3Prefix",
    "s3AccessKeyId",
    "s3SecretAccessKey",
    "s3SecretAccessKeySecretId",
    "s3EncryptionPassphrase",
    "s3EncryptionPassphraseSecretId",
  ]) optionalString(settings, key)
  if (settings["storageProvider"] !== undefined && settings["storageProvider"] !== "github" && settings["storageProvider"] !== "s3") {
    throw new Error("Invalid plugin settings: storageProvider is unsupported.")
  }
  assertDistinctV4SecretIds(settings)
  assertV4Pbkdf2Iterations(settings["newVaultKdfIterations"], V4_MIN_NEW_PBKDF2_ITERATIONS)

  if (settings["encryptionMode"] !== "plaintext" && settings["encryptionMode"] !== "encrypted") {
    throw new Error("Invalid plugin settings: encryptionMode is unsupported.")
  }
  if (
    settings["conflictPolicy"] !== "copy"
    && settings["conflictPolicy"] !== "newer"
    && settings["conflictPolicy"] !== "merge"
    && settings["conflictPolicy"] !== "ask"
  ) {
    throw new Error("Invalid plugin settings: conflictPolicy is unsupported.")
  }

  const historyDays = settings["s3HistoryDays"]
  if (historyDays !== undefined && (!Number.isSafeInteger(historyDays) || (historyDays as number) < 1 || (historyDays as number) > 36_500)) {
    throw new Error("Invalid plugin settings: Keep old versions must be a whole number of days, at least 1.")
  }
  const abortChangePercent = settings["abortChangePercent"]
  if (
    typeof abortChangePercent !== "number"
    || !Number.isFinite(abortChangePercent)
    || abortChangePercent < 0
    || abortChangePercent > 100
  ) {
    throw new Error("Invalid plugin settings: abortChangePercent must be between 0 and 100.")
  }

  if (settings["scheduledSyncIntervalSeconds"] !== undefined) {
    const interval = settings["scheduledSyncIntervalSeconds"]
    if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) {
      throw new Error("Invalid plugin settings: scheduledSyncIntervalSeconds must be a positive number.")
    }
  }

  if (settings["lastSyncTime"] !== undefined) {
    const lastSyncTime = settings["lastSyncTime"]
    if (typeof lastSyncTime !== "number" || !Number.isFinite(lastSyncTime) || lastSyncTime < 0) {
      throw new Error("Invalid plugin settings: lastSyncTime must be a non-negative number.")
    }
  }

  for (const key of [
    "syncEnabled",
    "syncOnStartup",
    "syncOnLocalChange",
    "scheduledSyncEnabled",
    "syncObsidianConfig",
    "syncBookmarks",
    "syncPlugins",
    "statusBarStatusEnabled",
    "consoleLoggingEnabled",
  ]) optionalBoolean(settings, key)
}

/** Runtime and Settings Save always enforce strict GitHub routing. */
export function assertPluginSettingsRuntimeSafe(value: unknown): void {
  assertPluginSettingsSafe(value, false)
}

/** Used instead of the default where the default could send notes to another place or without encryption. */
const REPAIRED_VALUES: RuntimeSettings = { vault: "", githubBranch: "", s3Prefix: "", encryptionMode: "encrypted" }

function repairedValue(key: string, settings: RuntimeSettings, defaults: RuntimeSettings): unknown {
  const value = settings[key]
  if (key === "ignorePathRegex") {
    // Without its rules, private files would be sent. An invalid rule keeps sync off, and the text can be corrected.
    return typeof value === "string" ? value : "("
  }
  if (key === "storageProvider") return settings["s3Endpoint"] && settings["s3Bucket"] ? "s3" : "github"
  if (key === "abortChangePercent" && value !== null && Number.isFinite(Number(value))) return Math.min(100, Math.max(0, Number(value)))
  // Nothing runs by itself that the user may have turned off.
  if (typeof defaults[key] === "boolean") return false
  return REPAIRED_VALUES[key] ?? defaults[key] ?? ""
}

/** Replaces only the saved fields that are invalid, so that one of them cannot take the Settings page away. */
export function repairPluginSettingsOnLoad<T extends object>(value: T, defaults: object): { settings: T; repaired: string[] } {
  const settings = { ...value } as RuntimeSettings
  const repaired: string[] = []
  for (const key of Object.keys(settings)) {
    try { assertPluginSettingsSafe({ ...defaults, [key]: settings[key] }, true) }
    catch {
      settings[key] = repairedValue(key, settings, defaults as RuntimeSettings)
      repaired.push(key)
    }
  }
  try { assertDistinctV4SecretIds(settings) }
  catch {
    // It is unknown which credential the shared ID holds.
    const shared = V4_SECRET_ID_KEYS.filter(key => settings[key] && V4_SECRET_ID_KEYS.some(other => other !== key && settings[other] === settings[key]))
    for (const key of shared) settings[key] = ""
    repaired.push(...shared)
  }
  return { settings: settings as T, repaired }
}

/**
 * True when malformed (not merely missing) saved GitHub routing is present. Loading keeps it for the user to
 * correct; no client may be created and no secret migrated until then.
 */
export function hasUnsafeGitHubRouting(settings: { githubOwner: string; githubRepo: string; githubBranch: string }): boolean {
  try {
    assertSafeGitHubRepositoryCoordinates(settings.githubOwner, settings.githubRepo, { allowEmpty: true })
    assertSafeGitHubBranch(settings.githubBranch, true)
    return false
  } catch {
    return true
  }
}

/** Load legacy blank branch/Device ID values for repair, but never save them again. */
export function assertPluginSettingsSavable(value: unknown): void {
  assertPluginSettingsRuntimeSafe(value)
  const settings = value as RuntimeSettings
  const token = settings["githubToken"]
  // Permit an intentionally unconfigured token, but not a nonempty unusable credential.
  if (typeof token === "string" && token.length > 0 && !token.trim()) {
    throw new Error("GitHub token must not contain only spaces.")
  }
  if (settings["storageProvider"] === "s3") {
    const text = (key: string): string => ((settings[key] as string | undefined) ?? "").trim()
    assertS3Location({ endpoint: text("s3Endpoint"), bucket: text("s3Bucket"), prefix: text("s3Prefix") })
  } else if (!(settings["githubBranch"] as string).trim()) throw new Error("GitHub branch is required.")
  if (!(settings["vault"] as string).trim()) throw new Error("Device ID is required.")
}
