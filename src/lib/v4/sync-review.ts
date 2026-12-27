import type { V4PlannedChange } from "./planner"

export interface V4ReviewedChanges {
  /** Files that would go to the trash on this device. */
  localDeletions: string[]
  /** Files that would be deleted for all other devices. */
  remoteDeletions: string[]
  /** Every changed file, when the limit for changed files is exceeded. */
  changedFiles: string[]
}

const NEVER_ASK_FILES = 5
const ALWAYS_ASK_FILES = 20
const ASK_SHARE = 0.25

/** Up to 5 deleted files are everyday work. More than 20, or a quarter of all files, may be a mistake. */
export function isLargeV4Deletion(deleted: number, total: number): boolean {
  return deleted > NEVER_ASK_FILES && (deleted > ALWAYS_ASK_FILES || deleted >= total * ASK_SHARE)
}

const count = (files: readonly string[]): string => `${files.length} ${files.length === 1 ? "file" : "files"}`

export function describeV4Review(changes: V4ReviewedChanges): string {
  const parts = [
    ...(changes.localDeletions.length ? [`delete ${count(changes.localDeletions)} on this device`] : []),
    ...(changes.remoteDeletions.length ? [`delete ${count(changes.remoteDeletions)} on your other devices`] : []),
    ...(changes.changedFiles.length ? [`change ${count(changes.changedFiles)}, which is more than the limit in the settings`] : []),
  ]
  return parts.join(" and ")
}

/** Sync stopped before changing anything, because the user should look at the plan first. */
export class V4SyncReviewError extends Error {
  constructor(public readonly changes: V4ReviewedChanges) {
    super(`Sync would ${describeV4Review(changes)}. Nothing was changed yet. Select Sync now to see the files and decide.`)
    this.name = "V4SyncReviewError"
  }
}

export function assertV4ChangesReviewed(input: {
  localDeletions: string[]
  remoteDeletions: string[]
  localFiles: number
  remoteFiles: number
  changes: readonly V4PlannedChange[]
  tooManyChanges: boolean
  approved: V4ReviewedChanges | undefined
}): void {
  const open: V4ReviewedChanges = {
    localDeletions: isLargeV4Deletion(input.localDeletions.length, input.localFiles) ? input.localDeletions : [],
    remoteDeletions: isLargeV4Deletion(input.remoteDeletions.length, input.remoteFiles) ? input.remoteDeletions : [],
    changedFiles: input.tooManyChanges ? [...new Set(input.changes.map(change => change.path))] : [],
  }
  // Files that joined the plan after the user looked need another look.
  const isApproved = (Object.keys(open) as Array<keyof V4ReviewedChanges>).every(kind => {
    const approved = new Set(input.approved?.[kind])
    return open[kind].every(path => approved.has(path))
  })
  if (!isApproved) throw new V4SyncReviewError(open)
}
