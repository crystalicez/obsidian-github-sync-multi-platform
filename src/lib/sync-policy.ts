import { assertS3Location } from "./object-store/s3-store";
import { compileV4IgnorePathRegex } from "./v4/ignore";
import { assertSafeGitHubBranch, assertSafeGitHubOwner, assertSafeGitHubRepository } from "./github-config";

export interface SyncPolicySettings {
  syncEnabled?: boolean;
  githubToken?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubBranch?: string;
  storageProvider?: "github" | "s3";
  s3Endpoint?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3EncryptionPassphrase?: string;
  vault?: string;
  ignorePathRegex?: string;
  encryptionMode?: "plaintext" | "encrypted";
  encryptionPassphrase?: string;
  syncOnStartup?: boolean;
  scheduledSyncEnabled?: boolean;
  scheduledSyncIntervalSeconds?: unknown;
}

/**
 * The encryption mode and passphrase of the storage in use. Object storage is always encrypted and has a
 * passphrase of its own; `encryptionMode` and `encryptionPassphrase` are saved for GitHub.
 */
export function withActiveEncryption<T extends SyncPolicySettings & { encryptionMode: "plaintext" | "encrypted"; encryptionPassphrase: string }>(settings: T): T {
  return settings.storageProvider === "s3"
    ? { ...settings, encryptionMode: "encrypted", encryptionPassphrase: settings.s3EncryptionPassphrase ?? "" }
    : { ...settings }
}

const MIN_SCHEDULED_SYNC_INTERVAL_SECONDS = 30;

function hasValidGitHubRoutingField(value: string | undefined, validate: (field: string) => void): boolean {
  if (!value) return false
  try { validate(value); return true }
  catch { return false }
}

/** Fixed field labels only; never include credentials in a first-use Notice. */
export function missingGitHubSyncConfigFields(settings: SyncPolicySettings): string[] {
  const missing: string[] = []
  // Rules that cannot be read would let ignored files through.
  try { compileV4IgnorePathRegex(settings.ignorePathRegex ?? "") } catch { missing.push("a valid regex of paths to ignore") }
  if (settings.storageProvider === "s3") {
    try {
      assertS3Location({ endpoint: settings.s3Endpoint?.trim() ?? "", bucket: settings.s3Bucket?.trim() ?? "", prefix: settings.s3Prefix?.trim() ?? "" })
    } catch { missing.push("storage endpoint, bucket and folder") }
    if (!settings.s3AccessKeyId?.trim()) missing.push("access key ID")
    if (!settings.s3SecretAccessKey?.trim()) missing.push("secret access key")
    if (settings.vault !== undefined && !settings.vault.trim()) missing.push("Device ID")
    if (!settings.s3EncryptionPassphrase) missing.push("encryption passphrase")
    return missing
  }
  if (!hasValidGitHubRoutingField(settings.githubOwner, assertSafeGitHubOwner)) missing.push("GitHub owner")
  if (!hasValidGitHubRoutingField(settings.githubRepo, assertSafeGitHubRepository)) missing.push("GitHub repository")
  if (settings.githubBranch !== undefined
    && !hasValidGitHubRoutingField(settings.githubBranch, assertSafeGitHubBranch)) missing.push("GitHub branch")
  if (!settings.githubToken?.trim()) missing.push("GitHub token")
  if (settings.vault !== undefined && !settings.vault.trim()) missing.push("Device ID")
  if (settings.encryptionMode === "encrypted" && !settings.encryptionPassphrase) {
    missing.push("encryption passphrase")
  }
  return missing
}

export function hasGitHubSyncConfig(settings: SyncPolicySettings): boolean {
  return missingGitHubSyncConfigFields(settings).length === 0;
}

export function shouldRunStartupSync(settings: SyncPolicySettings): boolean {
  return Boolean(settings.syncEnabled && settings.syncOnStartup && hasGitHubSyncConfig(settings));
}

export function shouldRunScheduledSync(settings: SyncPolicySettings): boolean {
  return Boolean(settings.syncEnabled && settings.scheduledSyncEnabled && hasGitHubSyncConfig(settings));
}

export function normalizeScheduledSyncIntervalSeconds(value: unknown): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 300;
  return Math.max(MIN_SCHEDULED_SYNC_INTERVAL_SECONDS, Math.floor(seconds));
}
