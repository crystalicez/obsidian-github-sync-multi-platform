import { normalizeV4VaultPath } from "./paths";
import type { V4SyncOperation } from "./planner";
import { V4CancelledError } from "./cancellation";

export type V4SyncTrigger = "startup" | "localChange" | "scheduled" | "manual" | "forcePush" | "forcePull";
export type V4QueuedChange =
  | { type: "modify"; path: string; mtime: number }
  | { type: "replace"; oldPath: string; path: string; mtime: number }
  | { type: "delete"; path: string; mtime: number }
  | { type: "rename"; oldPath: string; path: string; mtime: number }
  | { type: "folderRename"; oldPath: string; path: string; mtime: number }
  | { type: "folderDelete"; path: string; mtime: number }
  | { type: "rescan"; mtime: number };
type V4PathChange = Exclude<V4QueuedChange, { type: "rescan" }>;

export interface V4SyncRequest {
  operation: V4SyncOperation;
  trigger: V4SyncTrigger;
  allowThresholdOverride?: boolean;
}

/** Nothing was published or left half-applied, so the same work can safely run again on its own. */
export interface V4SyncRetry {
  /** The server asked not to be contacted before this time (epoch milliseconds). */
  notBefore?: number;
  /** The cause is in the vault, so a renamed or deleted file may already have solved it. */
  afterEdit?: boolean;
  /** Much data was transferred for nothing, so the longest wait applies at once. */
  longest?: boolean;
}

/** A failure without `retry` pauses automatic sync until a sync started by the user completes. */
export interface V4CoordinatorExecutionResult { changedFiles: number; failed?: true; cancelled?: true; retry?: V4SyncRetry | undefined; }
export interface V4CoordinatorRunResult { changedFiles: number; status: "completed" | "busy" | "skipped" | "failed" | "cancelled"; }

export interface V4SyncCoordinatorOptions {
  execute(request: V4SyncRequest, changes: V4QueuedChange[], signal: AbortSignal): Promise<V4CoordinatorExecutionResult>;
  notice?: (message: string) => void;
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (handle: any) => void;
  debounceMs?: number;
  now?: () => number;
  /** Asked before a retry, because settings can change while it waits. */
  automaticSyncEnabled?: () => boolean;
}

const RETRY_FIRST_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
/** Timers stop while the computer sleeps, so a long wait looks at the clock this often. */
const RETRY_CLOCK_CHECK_MS = 30_000;
/** Gives a new connection a moment to become usable. */
const RETRY_ONLINE_MS = 3_000;

function latestV4ChangeMtime(changes: readonly V4QueuedChange[]): number {
  let latest = -Infinity;
  for (const change of changes) latest = Math.max(latest, change.mtime);
  return latest;
}

/**
 * Obsidian reports a renamed folder first and then, without anything in between, every item inside it.
 * The folder change already moves those items, and moving them again would lose their identity. A rename
 * reported later, or a second time, is a new one.
 */
function withoutImpliedRenames(changes: V4PathChange[]): V4PathChange[] {
  let folder: { oldPath: string; path: string } | undefined;
  const implied = new Set<string>();
  return changes.filter(change => {
    if (folder && (change.type === "rename" || change.type === "folderRename") && !implied.has(change.oldPath)
      && change.oldPath.startsWith(`${folder.oldPath}/`) && change.path === `${folder.path}${change.oldPath.slice(folder.oldPath.length)}`) {
      implied.add(change.oldPath);
      return false;
    }
    folder = change.type === "folderRename" ? change : undefined;
    implied.clear();
    return true;
  });
}

export function coalesceV4Changes(changes: V4QueuedChange[]): V4QueuedChange[] {
  if (changes.some(change => change.type === "rescan")) {
    const rescanMtime = latestV4ChangeMtime(changes);
    const coalesced = coalesceV4Changes(changes.filter(change => change.type !== "rescan"));
    const causalChanges = coalesced.filter(change => change.type !== "rescan");
    return causalChanges.some(change => change.type !== "modify")
      ? [...causalChanges, { type: "rescan", mtime: rescanMtime }]
      : [{ type: "rescan", mtime: rescanMtime }];
  }
  const byPath = new Map<string | symbol, V4QueuedChange>();
  const pathChanges = withoutImpliedRenames(changes
    .filter((change): change is V4PathChange => change.type !== "rescan")
    .map((raw): V4PathChange => raw.type === "rename" || raw.type === "replace" || raw.type === "folderRename"
      ? { ...raw, oldPath: normalizeV4VaultPath(raw.oldPath), path: normalizeV4VaultPath(raw.path) }
      : { ...raw, path: normalizeV4VaultPath(raw.path) }));

  if (pathChanges.some(change => change.type === "folderRename" || change.type === "folderDelete")) {
    return pathChanges;
  }

  const [first, second] = pathChanges;
  const isSimpleInverseRenameCycle = pathChanges.length === 2
    && first?.type === "rename"
    && second?.type === "rename"
    && first.oldPath === second.path
    && first.path === second.oldPath;
  if (!isSimpleInverseRenameCycle) {
    const priorRenameEndpoints = new Set<string>();
    const priorRenameDestinations = new Set<string>();
    for (const change of pathChanges) {
      if (change.type === "delete" && priorRenameDestinations.has(change.path)) {
        return [...pathChanges, { type: "rescan", mtime: latestV4ChangeMtime(pathChanges) }];
      }
      if (change.type !== "rename") continue;
      if (priorRenameEndpoints.has(change.oldPath) || priorRenameEndpoints.has(change.path)) {
        return [...pathChanges, { type: "rescan", mtime: latestV4ChangeMtime(pathChanges) }];
      }
      priorRenameEndpoints.add(change.oldPath);
      priorRenameEndpoints.add(change.path);
      priorRenameDestinations.add(change.path);
    }
  }

  for (const change of pathChanges) {
    if (change.type === "folderRename") {
      byPath.set(Symbol("folderRename"), change);
      continue;
    }
    if (change.type === "rename") {
      const previous = byPath.get(change.oldPath);
      if (previous?.type === "replace") {
        byPath.delete(change.oldPath);
        byPath.delete(change.path);
        byPath.set(change.path, { type: "replace", oldPath: previous.oldPath, path: change.path, mtime: Math.max(change.mtime, previous.mtime) });
        continue;
      }
      const oldPath = previous?.type === change.type ? previous.oldPath : change.oldPath;
      byPath.delete(change.oldPath);
      byPath.delete(change.path);
      byPath.set(change.path, { type: change.type, oldPath, path: change.path, mtime: Math.max(change.mtime, previous?.mtime ?? change.mtime) });
      continue;
    }
    if (change.type === "delete" || change.type === "folderDelete") {
      const previous = byPath.get(change.path);
      if (change.type === "delete" && previous?.type === "replace") {
        byPath.delete(change.path);
        byPath.set(previous.oldPath, { type: "delete", path: previous.oldPath, mtime: Math.max(previous.mtime, change.mtime) });
        continue;
      }
      const renameType = change.type === "delete" ? "rename" : "folderRename";
      if (previous?.type === renameType) {
        byPath.delete(change.path);
        byPath.set(previous.oldPath, { type: change.type, path: previous.oldPath, mtime: Math.max(previous.mtime, change.mtime) });
        continue;
      }
      byPath.set(change.path, { ...change });
      continue;
    }
    const previous = byPath.get(change.path);
    if (previous?.type === "rename") {
      byPath.set(change.path, { ...previous, mtime: Math.max(previous.mtime, change.mtime) });
      continue;
    }
    if (change.type === "modify" && (previous?.type === "delete" || previous?.type === "replace")) {
      byPath.set(change.path, { type: "replace", oldPath: previous.type === "replace" ? previous.oldPath : change.path, path: change.path, mtime: Math.max(previous.mtime, change.mtime) });
      continue;
    }
    byPath.set(change.path, { ...change });
  }
  return [...byPath.values()];
}

export class V4SyncCoordinator {
  private pending: V4QueuedChange[] = [];
  private counted: { seen: number; paths: Set<string> | undefined; at: number; count: number } = { seen: 0, paths: new Set(), at: 0, count: 0 };
  private active: Promise<V4CoordinatorRunResult> | undefined;
  private activeController: AbortController | undefined;
  private timer?: unknown;
  private flushAfterActive = false;
  private automaticSyncPaused = false;
  private failedAttempts = 0;
  /** Set while `timer` waits to repeat a failed sync instead of for edits to settle. */
  private retry: (V4SyncRetry & { deadline: number }) | undefined;
  private retryInterruptedBySettings = false;
  private settingsSavePending = false;
  private settingsChangeRequiresManual = false;
  private settingsSaveGeneration = 0;
  private automaticPausedBeforeSettingsSave = false;
  private debounceGeneration = 0;
  private reencryptionReserved = false;
  private reencryptionDirty = false;
  private disposed = false;
  private executionGeneration = 0;
  private readonly schedule: (callback: () => void, delay: number) => unknown;
  private readonly cancel: (handle: any) => void;
  private readonly debounceMs: number;
  private readonly now: () => number;

  constructor(private readonly options: V4SyncCoordinatorOptions) {
    this.schedule = options.schedule ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
    this.cancel = options.cancel ?? (handle => globalThis.clearTimeout(handle));
    this.debounceMs = options.debounceMs ?? 5_000;
    this.now = options.now ?? (() => Date.now());
  }

  get isSyncing(): boolean { return this.active !== undefined; }
  get isAutomaticSyncPaused(): boolean { return this.automaticSyncPaused; }
  get isWaitingToRetry(): boolean { return this.retry !== undefined; }
  /** Monotonic per-runtime evidence that a Sync started, even after it finished. */
  get syncExecutionGeneration(): number { return this.executionGeneration; }
  get pendingCount(): number { return this.disposed ? 0 : this.countPending(); }

  /**
   * Every vault event shows this number, so it must not go through the whole queue each time. Edits and
   * deletions are counted by path. With other kinds, a long queue is recounted after it grew by 5%.
   */
  private countPending(): number {
    const { pending, counted } = this;
    if (pending.length === 0) return 0;
    while (counted.paths && counted.seen < pending.length) {
      const change = pending[counted.seen++]!;
      if (change.type === "modify" || change.type === "delete") counted.paths.add(normalizeV4VaultPath(change.path));
      else counted.paths = undefined;
    }
    if (counted.paths) return counted.paths.size;
    if (pending.length <= 200 || counted.at === 0 || pending.length - counted.at > pending.length / 20) {
      counted.at = pending.length;
      counted.count = coalesceV4Changes(pending).length;
    }
    return counted.count;
  }

  private replacePending(changes: V4QueuedChange[]): void {
    this.pending = changes;
    this.counted = { seen: 0, paths: new Set(), at: 0, count: 0 };
  }

  /**
   * A Settings write can commit even if saveData rejects. Retire the queued
   * automatic debounce before the first awaited Settings/SecretStorage write.
   * Preserve all pending local edits for explicit Manual Sync reconciliation.
   */
  pauseAutomaticForSettingsSave(): void {
    if (this.disposed) return;
    if (!this.settingsSavePending) this.automaticPausedBeforeSettingsSave = this.automaticSyncPaused;
    this.settingsSavePending = true;
    this.settingsSaveGeneration++;
    this.settingsChangeRequiresManual = true;
    this.automaticSyncPaused = true;
    this.retryInterruptedBySettings ||= this.retry !== undefined;
    this.cancelTimer();
    this.flushAfterActive = false;
  }

  /**
   * On a verified successful Save, resume automatic syncing. An ambiguous
   * failure, a prior Sync failure, or edits queued for another target require
   * a successful Manual Sync.
   */
  finishSettingsSave(committed: boolean, sameTarget = false): boolean {
    if (this.disposed || !this.settingsSavePending) return !this.automaticSyncPaused;
    this.settingsSavePending = false;
    const canResume = committed && !this.automaticPausedBeforeSettingsSave && !this.reencryptionReserved
      && (sameTarget || (!this.active && this.pending.length === 0));
    this.automaticPausedBeforeSettingsSave = false;
    if (canResume) {
      this.automaticSyncPaused = false;
      this.settingsChangeRequiresManual = false;
      if (this.active) this.flushAfterActive = this.pending.length > 0;
      else if (this.retryInterruptedBySettings || this.pending.length > 0 || this.failedAttempts > 0) this.waitToRetry({}, this.debounceMs);
    }
    this.retryInterruptedBySettings = false;
    return !this.automaticSyncPaused;
  }

  /**
   * Irreversible in this runtime. Reserve synchronously, before any awaited
   * WAL or filesystem operation, so a timer or manual Sync cannot race arming.
   * A local event seen after reservation poisons the proof instead of vanishing.
   */
  reserveReencryptionQuiescence(): () => void {
    if (this.disposed || this.reencryptionReserved || this.active
      || this.pending.length > 0 || this.timer !== undefined || this.flushAfterActive) {
      throw new Error("Re-encryption needs idle Sync with no queued or debounced changes.")
    }
    this.reencryptionReserved = true
    return () => {
      if (this.disposed || !this.reencryptionReserved || this.reencryptionDirty
        || this.active || this.pending.length > 0 || this.timer !== undefined || this.flushAfterActive) {
        throw new Error("Re-encryption quiescence changed; Manual Recovery required.")
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeController?.abort(new V4CancelledError("V4 coordinator disposed."))
    this.cancelTimer()
    this.flushAfterActive = false
    this.replacePending([])
  }

  /** Asks the running sync to stop at its next safe point. */
  cancelActive(): boolean {
    if (this.disposed || !this.activeController || this.activeController.signal.aborted) return false;
    this.activeController.abort(new V4CancelledError("Sync stopped by the user."));
    return true;
  }

  /** Changed text cannot solve a failure, and trying again after each pause in typing would only repeat it. */
  enqueue(change: V4QueuedChange, maySolveFailure = change.type !== "modify"): void {
    if (this.disposed) return;
    if (this.reencryptionReserved) { this.reencryptionDirty = true; return; }
    this.pending.push(change);
    // Preserve the historical failure-debounce contract. Only Settings
    // changes retire the old-target timer entirely until Manual Sync.
    if (this.automaticSyncPaused && this.settingsChangeRequiresManual) return;
    if (!this.retry) this.scheduleLocalDebounce();
    else if (this.retry.afterEdit && maySolveFailure) this.retryWithin(this.debounceMs);
  }

  /** Call when the computer is online again. */
  connectionRestored(): void {
    this.failedAttempts = 0;
    // An unsteady connection comes back often and must not repeat a large transfer each time.
    if (!this.retry?.longest) this.retryWithin(RETRY_ONLINE_MS);
  }

  /** Brings a waiting retry forward. */
  retryWithin(delay: number): void {
    if (this.retry) this.waitToRetry(this.retry, Math.min(delay, this.retry.deadline - this.now()));
  }

  private cancelTimer(): void {
    // A callback already queued by the host can fire after cancellation.
    this.debounceGeneration++;
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
    this.retry = undefined;
  }

  private waitToRetry(retry: V4SyncRetry, delay: number): void {
    this.cancelTimer();
    const deadline = Math.max(this.now() + delay, retry.notBefore ?? 0);
    this.retry = { ...retry, deadline };
    const generation = this.debounceGeneration;
    // Measured by the clock and by timers: the clock can be set back, and timers stop during sleep.
    const wait = (remaining: number): void => {
      const step = Math.min(remaining, RETRY_CLOCK_CHECK_MS);
      this.timer = this.schedule(() => {
        if (this.disposed || generation !== this.debounceGeneration) return;
        const left = Math.min(remaining - step, deadline - this.now());
        if (left > 0) return wait(left);
        this.timer = undefined;
        this.retry = undefined;
        if (this.automaticSyncPaused || this.options.automaticSyncEnabled?.() === false) return;
        const changes = this.flushPending();
        this.observeBackgroundRun(this.start({ operation: "normal", trigger: changes.length > 0 ? "localChange" : "scheduled" }, changes));
      }, step);
    };
    wait(Math.max(0, deadline - this.now()));
  }

  private scheduleLocalDebounce(): void {
    // A newer edit supersedes any due follow-up from an older debounce.
    this.flushAfterActive = false;
    this.cancelTimer();
    const generation = this.debounceGeneration;
    this.timer = this.schedule(() => {
      // A callback already queued by the host can fire after cancellation.
      if (this.disposed || generation !== this.debounceGeneration) return;
      this.timer = undefined;
      if (this.automaticSyncPaused) return;
      this.observeBackgroundRun(this.flushLocalChanges());
    }, this.debounceMs);
  }

  async run(request: V4SyncRequest): Promise<V4CoordinatorRunResult> {
    if (this.disposed) return { status: "skipped", changedFiles: 0 };
    if (this.settingsSavePending) {
      if (request.trigger === "scheduled" || request.trigger === "startup"
        || request.trigger === "localChange") return { status: "skipped", changedFiles: 0 };
      this.options.notice?.("GitHub Sync: Wait for Settings Save to finish before syncing.");
      return { status: "busy", changedFiles: 0 };
    }
    if (this.automaticSyncPaused && (request.trigger === "scheduled"
      || request.trigger === "startup" || request.trigger === "localChange")) {
      return { status: "skipped", changedFiles: 0 };
    }
    if (this.reencryptionReserved) {
      if (request.trigger === "scheduled" || request.trigger === "startup") return { status: "skipped", changedFiles: 0 };
      this.options.notice?.("GitHub Sync: Re-encryption preparation has paused Sync. Review migration recovery before retrying.");
      return { status: "busy", changedFiles: 0 };
    }
    if (this.active) {
      if (request.trigger === "scheduled" || request.trigger === "startup") return { status: "skipped", changedFiles: 0 };
      this.options.notice?.("GitHub Sync: Sync already in progress");
      return { status: "busy", changedFiles: 0 };
    }
    if (this.timer !== undefined && (request.trigger === "scheduled" || request.trigger === "startup")) {
      return { status: "skipped", changedFiles: 0 };
    }
    if (this.timer !== undefined) this.cancelTimer();
    const changes = this.flushPending();
    return this.start(request, changes);
  }

  async whenIdle(): Promise<void> {
    while (this.active) await this.active;
  }

  /**
   * Only timer/follow-up runs have no caller to observe a rejection. Do not
   * retry: the failed attempt may have an ambiguous remote write outcome.
   * User-invoked runs still return their original rejecting Promise.
   */
  private observeBackgroundRun(run: Promise<V4CoordinatorRunResult>): void {
    void run.catch(() => {
      if (this.disposed) return;
      try {
        this.options.notice?.("GitHub Sync: Automatic Sync stopped unexpectedly and is paused for this session. Review Sync status, then run Sync now manually.");
      } catch {
        // Even a broken notification handler must not create another unhandled
        // rejection from this detached background task.
      }
    });
  }

  private async flushLocalChanges(): Promise<V4CoordinatorRunResult> {
    if (this.disposed || this.reencryptionReserved || this.automaticSyncPaused || this.options.automaticSyncEnabled?.() === false) {
      return { status: "skipped", changedFiles: 0 };
    }
    if (this.active) {
      this.flushAfterActive = true;
      return { status: "busy", changedFiles: 0 };
    }
    const changes = this.flushPending();
    if (changes.length === 0) return { status: "completed", changedFiles: 0 };
    return this.start({ operation: "normal", trigger: "localChange" }, changes);
  }

  private flushPending(): V4QueuedChange[] {
    const changes = coalesceV4Changes(this.pending);
    this.replacePending([]);
    return changes;
  }

  private start(request: V4SyncRequest, changes: V4QueuedChange[]): Promise<V4CoordinatorRunResult> {
    if (this.disposed || this.reencryptionReserved) return Promise.resolve({ status: "skipped", changedFiles: 0 });
    this.executionGeneration++;
    const startingSettingsSaveGeneration = this.settingsSaveGeneration;
    const controller = new AbortController();
    this.activeController = controller;
    let resolveExecution!: (result: V4CoordinatorRunResult) => void;
    let rejectExecution!: (error: unknown) => void;
    const execution = new Promise<V4CoordinatorRunResult>((resolve, reject) => {
      resolveExecution = resolve;
      rejectExecution = reject;
    });
    let tracked!: Promise<V4CoordinatorRunResult>;
    tracked = execution.finally(() => {
      if (this.active === tracked) this.active = undefined;
      if (this.activeController === controller) this.activeController = undefined;
      if (this.disposed) {
        this.replacePending([]);
        this.flushAfterActive = false;
        return;
      }
      if (this.automaticSyncPaused) {
        this.flushAfterActive = false;
        return;
      }
      if (this.pending.length > 0 && this.flushAfterActive) {
        this.flushAfterActive = false;
        this.observeBackgroundRun(this.flushLocalChanges());
      }
    });
    this.active = tracked;
    // Also used when the user stopped the sync: restarting it by itself would undo that decision.
    const retainFailedChanges = (retry?: V4SyncRetry): void => {
      if (this.disposed) return;
      this.replacePending(changes.concat(this.pending));
      // Force Push and Force Pull are never repeated or replaced by a normal sync without the user.
      if (retry && request.operation === "normal" && !this.automaticSyncPaused) {
        this.flushAfterActive = false;
        const delay = RETRY_FIRST_MS * 2 ** Math.min(this.failedAttempts++, 10);
        this.waitToRetry(retry, retry.longest ? RETRY_MAX_MS : Math.min(RETRY_MAX_MS, delay));
      } else {
        this.automaticSyncPaused = true;
        // A Settings Save in progress must not undo this pause.
        this.automaticPausedBeforeSettingsSave = true;
      }
    };
    const fail = (error: unknown): void => {
      retainFailedChanges();
      rejectExecution(error);
    };
    try {
      this.options.execute(request, changes, controller.signal).then(
        result => {
          if (result.failed) {
            retainFailedChanges(result.retry);
            resolveExecution({ status: "failed", changedFiles: result.changedFiles });
            return;
          }
          if (result.cancelled) {
            retainFailedChanges();
            resolveExecution({ status: "cancelled", changedFiles: result.changedFiles });
            return;
          }
          this.failedAttempts = 0;
          // A run begun before a Settings Save must never rearm automatic
          // changes, even if it finishes after an ambiguous failed Save.
          if (!this.disposed && !this.settingsSavePending && startingSettingsSaveGeneration === this.settingsSaveGeneration
            && (request.trigger === "manual" || request.trigger === "forcePush" || request.trigger === "forcePull")) {
            const needsFreshDebounce = this.automaticSyncPaused && this.pending.length > 0 && this.timer === undefined;
            this.automaticSyncPaused = false;
            this.settingsChangeRequiresManual = false;
            // Recovery may have suppressed or outlasted the local debounce.
            // Rearm pending edits after success without requiring another edit.
            if (needsFreshDebounce) this.scheduleLocalDebounce();
          }
          resolveExecution({ status: "completed", changedFiles: result.changedFiles });
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
    return tracked;
  }
}
