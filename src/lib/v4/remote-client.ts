import type { GitHubGitCommit } from "../github-git-types"
import type { GitHubRepositoryIdentity, GitHubTree } from "../github-api"
import type { V4HistoryGithub } from "./history-service"
import type { V4SessionGithub } from "./sync-session"
import type { V4TransportMetricsSnapshot } from "./transport-metrics"

export interface V4StorageDamage {
  /** Paths as in storage. */
  damagedFiles: string[]
  /** The file list or other data that every device needs cannot be read. */
  metadataDamaged: boolean
}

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
  /** Replaces the user's passphrase as V4 key material. Creates the repository when it is missing. */
  v4Passphrase?(): Promise<string>
  /** False when the commit cannot be a sync base because it belongs to another or a recreated repository. */
  ownsCommit?(sha: string): Promise<boolean>
  /** Checks what is stored before a Force Push builds on it; afterwards `isContentLost` can answer. */
  prepareForcePush?(): Promise<void>
  /** That check could not read the file list, so storage is described anew. */
  readonly isRebuilding?: boolean
  /** Whether enough is uploaded that it should be published before more follows. */
  readonly publishDue?: boolean
  /** Stored files that some device could not read. Costs no request. */
  knownDamage?(): V4StorageDamage
  /** Downloads and checks everything that is stored. */
  verifyAll?(options: { signal?: AbortSignal; onProgress?: (checkedBytes: number, totalBytes: number) => void }): Promise<V4StorageDamage & { files: number }>
}
