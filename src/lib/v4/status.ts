import {
  formatV4PhaseLabel,
  remainingV4Progress,
  type V4DirectionalProgress,
  type V4SyncProgressSnapshot,
} from "./progress";

export const V4_SYNC_PAUSED_GUIDANCE = "Automatic Sync is paused for this session. Review the error, then run Sync now manually to reconcile. Do not Force Push just to retry.";

export const V4_SYNC_STOPPED_GUIDANCE = "You stopped this sync. Your files are safe. Automatic sync waits until you select Sync now or restart Obsidian.";

export interface V4StatusDisplay {
  text: string;
  title: string;
}

function formatCounter(progress: V4DirectionalProgress): string | undefined {
  if (progress.total === undefined) return progress.completed > 0 ? `${progress.completed}/?` : undefined;
  if (progress.total === 0 && progress.completed === 0) return undefined;
  return `${progress.completed}/${progress.total}`;
}

function formatCounterTitle(label: string, progress: V4DirectionalProgress): string {
  const counter = progress.total === undefined ? `${progress.completed}/?` : `${progress.completed}/${progress.total}`;
  const remaining = remainingV4Progress(progress);
  return remaining === undefined
    ? `${label}: ${counter} · remaining unknown`
    : `${label}: ${counter} · remaining ${remaining}`;
}

export function formatV4ActiveSyncStatus(snapshot: V4SyncProgressSnapshot): V4StatusDisplay {
  const phase = snapshot.phase ? formatV4PhaseLabel(snapshot.phase) : "Syncing";
  const pull = formatCounter(snapshot.pull);
  const push = formatCounter(snapshot.push);
  const counters = [pull && `↓${pull}`, push && `↑${push}`].filter((value): value is string => Boolean(value));
  const detailLines = [
    snapshot.currentPath && `Path: ${snapshot.currentPath}`,
    formatCounterTitle("Pull", snapshot.pull),
    formatCounterTitle("Push", snapshot.push),
  ].filter((value): value is string => Boolean(value));

  if (snapshot.lifecycle === "failed") {
    const failurePhase = snapshot.failurePhase ? formatV4PhaseLabel(snapshot.failurePhase) : phase;
    const failurePath = snapshot.failurePath ?? snapshot.currentPath;
    const title = [
      `Failed during ${failurePhase}`,
      failurePath && `Path: ${failurePath}`,
      formatCounterTitle("Pull", snapshot.pull),
      formatCounterTitle("Push", snapshot.push),
      snapshot.errorMessage && `Error: ${snapshot.errorMessage}`,
      V4_SYNC_PAUSED_GUIDANCE,
    ].filter((value): value is string => Boolean(value)).join("\n");
    return { text: "⏸ Sync: Paused", title };
  }
  if (snapshot.lifecycle === "success") return { text: "✅ Sync: Success", title: ["Success", ...detailLines].join("\n") };
  if (snapshot.lifecycle === "no-change") return { text: "Sync: No changes", title: ["No changes", ...detailLines].join("\n") };
  if (snapshot.lifecycle === "stopped") return { text: "⏸ Sync: Stopped", title: V4_SYNC_STOPPED_GUIDANCE };
  if (snapshot.lifecycle === "idle") return { text: "Sync: Idle", title: "Idle" };

  const suffix = counters.length > 0 ? ` · ${counters.join(" ")}` : "…";
  return { text: `⏳ Sync: ${phase}${suffix}`, title: [phase, ...detailLines].join("\n") };
}
