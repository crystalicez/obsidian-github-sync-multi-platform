export interface SecretStorageLike {
  getSecret(id: string): string | null
  setSecret(id: string, value: string): void
}

export interface V4SecretBackedSettings {
  githubToken?: string
  encryptionPassphrase?: string
  s3SecretAccessKey?: string
  githubTokenSecretId?: string
  encryptionPassphraseSecretId?: string
  s3SecretAccessKeySecretId?: string
  s3EncryptionPassphrase?: string
  s3EncryptionPassphraseSecretId?: string
}

/** Object storage has its own passphrase, so that trying it never touches the one of a GitHub repository. */
export const V4_STORAGE_SECRETS = [
  ["s3SecretAccessKey", "s3SecretAccessKeySecretId"],
  ["s3EncryptionPassphrase", "s3EncryptionPassphraseSecretId"],
] as const

export const V4_SECRET_ID_KEYS = ["githubTokenSecretId", "encryptionPassphraseSecretId", ...V4_STORAGE_SECRETS.map(([, idKey]) => idKey)] as const

export interface SecretMigrationResult<T extends V4SecretBackedSettings> {
  settings: T & {
    githubToken: string
    encryptionPassphrase: string
    githubTokenSecretId: string
    encryptionPassphraseSecretId: string
  }
  migrated: boolean
}

/** Prevent credential and passphrase aliasing before any secret-storage mutation. */
export function assertDistinctV4SecretIds(settings: V4SecretBackedSettings): void {
  const tokenId = settings.githubTokenSecretId ?? ""
  const passphraseId = settings.encryptionPassphraseSecretId ?? ""
  if (tokenId && passphraseId && tokenId === passphraseId) {
    throw new Error("GitHub token and encryption passphrase secret IDs must be distinct.")
  }
  const used = new Set([tokenId, passphraseId])
  for (const [, idKey] of V4_STORAGE_SECRETS) {
    const id = settings[idKey]
    if (!id) continue
    if (used.has(id)) throw new Error("Storage secret ID must be distinct.")
    used.add(id)
  }
}

/** Unlike the older credentials, these were never saved in plaintext, so there is nothing to migrate. */
function hydratedStorageSecrets(settings: V4SecretBackedSettings, storage: SecretStorageLike): Pick<V4SecretBackedSettings, "s3SecretAccessKey" | "s3EncryptionPassphrase"> {
  return Object.fromEntries(V4_STORAGE_SECRETS.flatMap(([key, idKey]) => settings[idKey] ? [[key, loadSecret(storage, settings[idKey])]] : []))
}

function loadSecret(storage: SecretStorageLike, id: string): string {
  return id ? storage.getSecret(id) ?? "" : ""
}

function assertSecretReadback(storage: SecretStorageLike, id: string, expected: string): void {
  if (expected && storage.getSecret(id) !== expected) {
    throw new Error("GitHub Sync: SecretStorage readback could not verify a new credential.")
  }
}

/**
 * Hydrate credentials without allocating IDs or writing SecretStorage.
 * Fenced or unreadable startup recovery must not alter either old key.
 */
export function hydrateV4SecretsReadOnly<T extends V4SecretBackedSettings>(
  settings: T,
  storage: SecretStorageLike,
): T & { githubToken: string; encryptionPassphrase: string; githubTokenSecretId: string; encryptionPassphraseSecretId: string } {
  assertDistinctV4SecretIds(settings)
  const githubTokenSecretId = settings.githubTokenSecretId ?? ""
  const encryptionPassphraseSecretId = settings.encryptionPassphraseSecretId ?? ""
  return {
    ...settings,
    ...hydratedStorageSecrets(settings, storage),
    githubTokenSecretId,
    encryptionPassphraseSecretId,
    githubToken: loadSecret(storage, githubTokenSecretId)
      || (typeof settings.githubToken === "string" ? settings.githubToken : ""),
    encryptionPassphrase: loadSecret(storage, encryptionPassphraseSecretId)
      || (typeof settings.encryptionPassphrase === "string" ? settings.encryptionPassphrase : ""),
  }
}

export function migrateV4Secrets<T extends V4SecretBackedSettings>(
  settings: T,
  storage: SecretStorageLike,
  idFactory: (prefix: string) => string,
): SecretMigrationResult<T> {
  let migrated = false
  const githubTokenSecretId = settings.githubTokenSecretId || idFactory("github-token")
  const encryptionPassphraseSecretId =
    settings.encryptionPassphraseSecretId || idFactory("encryption-passphrase")
  assertDistinctV4SecretIds({ ...settings, githubTokenSecretId, encryptionPassphraseSecretId })

  if (!settings.githubTokenSecretId || !settings.encryptionPassphraseSecretId) migrated = true

  const legacyToken = typeof settings.githubToken === "string" ? settings.githubToken : ""
  const legacyPassphrase =
    typeof settings.encryptionPassphrase === "string" ? settings.encryptionPassphrase : ""

  // Snapshot before writing anything: a failed second write cannot strand a
  // partially migrated credential. A partially executed failing write is also
  // rolled back when SecretStorage remains available.
  const previous = new Map<string, string | null>()
  if (legacyToken) previous.set(githubTokenSecretId, storage.getSecret(githubTokenSecretId))
  if (legacyPassphrase && !previous.has(encryptionPassphraseSecretId)) {
    previous.set(encryptionPassphraseSecretId, storage.getSecret(encryptionPassphraseSecretId))
  }
  try {
    if (legacyToken) {
      storage.setSecret(githubTokenSecretId, legacyToken)
      migrated = true
    }
    if (legacyPassphrase) {
      storage.setSecret(encryptionPassphraseSecretId, legacyPassphrase)
      migrated = true
    }
    if (legacyToken) assertSecretReadback(storage, githubTokenSecretId, legacyToken)
    if (legacyPassphrase) assertSecretReadback(storage, encryptionPassphraseSecretId, legacyPassphrase)
  } catch (error) {
    for (const [id, value] of previous) {
      try { storage.setSecret(id, value ?? "") } catch { /* Preserve first error; rollback best-effort. */ }
    }
    throw error
  }

  return {
    settings: {
      ...settings,
      ...hydratedStorageSecrets(settings, storage),
      githubTokenSecretId,
      encryptionPassphraseSecretId,
      githubToken: legacyToken || loadSecret(storage, githubTokenSecretId),
      encryptionPassphrase:
        legacyPassphrase || loadSecret(storage, encryptionPassphraseSecretId),
    },
    migrated,
  }
}

export function storeV4Secrets(
  settings: V4SecretBackedSettings,
  storage: SecretStorageLike,
): void {
  assertDistinctV4SecretIds(settings)
  if (settings.githubTokenSecretId) {
    storage.setSecret(settings.githubTokenSecretId, settings.githubToken ?? "")
  }
  if (settings.encryptionPassphraseSecretId) {
    storage.setSecret(
      settings.encryptionPassphraseSecretId,
      settings.encryptionPassphrase ?? "",
    )
  }
  for (const [key, idKey] of V4_STORAGE_SECRETS) {
    const id = settings[idKey]
    if (!id) continue
    storage.setSecret(id, settings[key] ?? "")
    assertSecretReadback(storage, id, settings[key] ?? "")
  }
  if (settings.githubTokenSecretId) {
    assertSecretReadback(storage, settings.githubTokenSecretId, settings.githubToken ?? "")
  }
  if (settings.encryptionPassphraseSecretId) {
    assertSecretReadback(storage, settings.encryptionPassphraseSecretId, settings.encryptionPassphrase ?? "")
  }
}

export function sanitizeV4SettingsForPersistence<T extends V4SecretBackedSettings>(
  settings: T,
): Omit<T, "githubToken" | "encryptionPassphrase" | "s3SecretAccessKey" | "s3EncryptionPassphrase"> {
  const { githubToken: _githubToken, encryptionPassphrase: _passphrase, s3SecretAccessKey: _storageSecret, s3EncryptionPassphrase: _storagePassphrase, ...safe } = settings
  return safe
}
