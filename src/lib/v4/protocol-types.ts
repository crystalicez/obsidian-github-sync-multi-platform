export const V4_FORMAT_VERSION = 4 as const;
export const V4_ROOT = ".obsidian-github-sync-v4";
export const V4_CONFIG_PATH = `${V4_ROOT}/config.json`;
export const V4_HEAD_PATH = `${V4_ROOT}/head`;

export type V4StorageMode = "plaintext" | "encrypted";
export type V4ObjectStorage = "single" | "chunked" | "pack";
export type V4PathLayout = "plaintext-v1" | "opaque-stable-v1";
export type V4EffectivePathLayout = V4PathLayout | "encrypted-folders-v0";

export interface V4RemoteConfig {
  formatVersion: typeof V4_FORMAT_VERSION;
  mode: V4StorageMode;
  repoId: string;
  pathLayout?: V4PathLayout | undefined;
  algorithm?: "AES-GCM";
  kdf?: "PBKDF2-SHA-256";
  kdfParams?: { iterations: number; salt: string };
}

export function expectedV4PathLayout(mode: V4StorageMode): V4PathLayout {
  return mode === "encrypted" ? "opaque-stable-v1" : "plaintext-v1";
}

export function effectiveV4PathLayout(config: V4RemoteConfig): V4EffectivePathLayout {
  return config.pathLayout ?? (config.mode === "encrypted" ? "encrypted-folders-v0" : "plaintext-v1");
}

export interface V4RemoteHead {
  formatVersion: typeof V4_FORMAT_VERSION;
  mode: V4StorageMode;
  epoch: number;
  generation: number;
  journalId: string;
  /** Set when the tree of this commit holds only this commit's history journal, in this many pages. */
  journalPages?: number;
  shardHashes: Record<string, string>;
  updatedAt: number;
  deviceId: string;
}

export interface V4FileRecord {
  pathId: string;
  fileId: string;
  plaintextSha256: string;
  size: number;
  mtime: number;
  remoteVersion: string;
  remotePath: string;
  storage: V4ObjectStorage;
  partPaths?: string[] | undefined;
  packId?: string | undefined;
  encryptedPath?: string | undefined;
  deleted?: boolean;
}
