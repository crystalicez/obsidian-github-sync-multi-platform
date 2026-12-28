import type { GitHubGitCommit } from "../github-git-types"
import type { GitHubRepositoryIdentity, GitHubTree } from "../github-api"
import type { V4HistoryGithub } from "./history-service"
import type { V4SessionGithub } from "./sync-session"
import type { V4TransportMetricsSnapshot } from "./transport-metrics"

/**
 * What the runtime needs from a remote. GitHubClient satisfies it as is; object storage implements
 * the same commit, tree and ref contract so planning, conflicts and recovery stay in one place.
 */
export interface V4RemoteClient extends V4SessionGithub, V4HistoryGithub {
  getTreeAt(treeSha: string, recursive?: boolean): Promise<GitHubTree>
  getGitCommit(sha: string): Promise<GitHubGitCommit>
  readonly branchName: string
  readonly transportMetricsSnapshot: V4TransportMetricsSnapshot
  setV4AbortSignal(signal?: AbortSignal): void
  /** Re-encryption only, which is a GitHub feature. */
  getRepositoryIdentity(): Promise<GitHubRepositoryIdentity>
  /** GitHub only: anyone can read what is stored without encryption. */
  isPublicRepository?(): Promise<boolean>
  /** Replaces the user's passphrase as V4 key material. Creates the repository when it is missing. */
  v4Passphrase?(): Promise<string>
  /** False when the commit cannot be a sync base because it belongs to another or a recreated repository. */
  ownsCommit?(sha: string): Promise<boolean>
  /** What is stored, before this device joins it. */
  describeVault?(): Promise<{ files: number; lastSyncAt?: number } | null>
}
