import { Modal, type App } from "obsidian"
import { throwIfV4Aborted, V4CancelledError } from "../lib/v4/cancellation"
import { buildV4ConflictReview, canPrepareV4ConflictReviewPair, decodeV4ReviewText, type V4ReviewSection } from "../lib/v4/conflict-review"
import { canAttemptV4TextMerge, type V4ConflictResolution } from "../lib/v4/conflicts"
import type { V4ConflictDetails } from "../lib/v4/sync-session"
import { formatLocalTime } from "./format"
import { formatStorageSize } from "./storage-cleanup"

export interface ConflictAnswer { resolution: V4ConflictResolution; forAll: boolean }

const CONTEXT_LINES = 2
const MAX_SHOWN_LINES = 400

/** Asks which version to keep. Closing the question or stopping the sync rejects with a cancellation. */
export function askConflict(app: App, input: { path: string; remoteName: string; details: V4ConflictDetails; signal: AbortSignal }): Promise<ConflictAnswer> {
  const { path, remoteName, details, signal } = input
  const { local, remote } = details
  throwIfV4Aborted(signal)
  return new Promise((resolve, reject) => {
    const modal = new Modal(app)
    const closed = new AbortController()
    let answer: ConflictAnswer | undefined
    const stop = (): void => modal.close()
    modal.onClose = () => {
      signal.removeEventListener("abort", stop)
      closed.abort()
      if (answer) resolve(answer)
      else reject(new V4CancelledError("Sync stopped at a conflict question."))
    }
    signal.addEventListener("abort", stop, { once: true })

    const { contentEl } = modal
    contentEl.addClass("github-sync-conflict")
    modal.titleEl.setText("Which version do you want to keep?")
    contentEl.createEl("p", { text: path, cls: "github-sync-conflict__path" })
    contentEl.createEl("p", {
      text: !local ? `This file was deleted on this device and changed in ${remoteName}.`
        : !remote ? `This file was changed on this device and deleted in ${remoteName}.`
          : `This file was changed on this device and in ${remoteName} since the last sync.`,
    })

    const versions = contentEl.createDiv({ cls: "github-sync-conflict__versions" })
    const describe = (title: string, version: { size: number; mtime: number } | undefined, other: { mtime: number } | undefined): void => {
      const box = versions.createDiv({ cls: "github-sync-conflict__version" })
      box.createEl("strong", { text: title })
      box.createDiv({ text: version ? `${formatLocalTime(version.mtime) ?? "Unknown time"}${other && version.mtime > other.mtime ? " (newer)" : ""}` : "Deleted" })
      if (version) box.createDiv({ text: formatStorageSize(version.size) })
    }
    describe("This device", local, remote)
    describe(remoteName === "GitHub" ? remoteName : "Storage", remote, local)

    if (local && remote) {
      const comparison = contentEl.createDiv({ cls: "github-sync-conflict__comparison" })
      if (canAttemptV4TextMerge(path, [local.size, remote.size])) {
        comparison.setText("Comparing both versions…")
        compare(details, closed.signal).then(sections => {
          if (!closed.signal.aborted) renderComparison(comparison, sections, remoteName)
        }, () => {
          if (!closed.signal.aborted) comparison.setText("The versions could not be compared. You can still choose one.")
        })
      } else comparison.setText("No comparison for this file type or size. Keep both to look at them side by side.")
    }

    let all: HTMLInputElement | undefined
    if (details.similarRemaining > 0) {
      const label = contentEl.createEl("label", { cls: "github-sync-conflict__all-label" })
      all = label.createEl("input", { cls: "github-sync-conflict__all", attr: { type: "checkbox" } })
      const files = `${details.similarRemaining} more ${details.similarRemaining === 1 ? "file" : "files"}`
      label.createEl("span", { text: local && remote ? `Do the same for ${files} changed on both sides` : `Do the same for ${files} ${local ? `deleted in ${remoteName}` : "deleted on this device"}` })
    }

    const buttons = contentEl.createDiv({ cls: "modal-button-container" })
    const choose = (text: string, action: V4ConflictResolution["action"], cls?: string): void => {
      buttons.createEl("button", { text, ...(cls ? { cls } : {}) }).onclick = () => {
        answer = { resolution: { action }, forAll: all?.checked === true }
        modal.close()
      }
    }
    if (local && remote) {
      choose("Keep both", "keep-local-copy-remote", "mod-cta")
      choose("Keep this device's version", "use-local")
      choose(`Use ${remoteName} version`, "use-remote")
    } else {
      choose("Keep the file", local ? "use-local" : "use-remote", "mod-cta")
      choose("Delete it", local ? "use-remote" : "use-local", "mod-warning")
    }
    buttons.createEl("button", { text: "Stop sync" }).onclick = stop
    contentEl.createEl("p", {
      text: "Stopping changes no file. The question comes back at the next sync.",
      cls: "github-sync-conflict__hint",
    })
    modal.open()
  })
}

/** Undefined when the versions differ only in how their lines end, null when they are not text. */
async function compare(details: V4ConflictDetails, signal: AbortSignal): Promise<V4ReviewSection[] | null | undefined> {
  const [localBytes, remoteBytes] = await Promise.all([details.readLocal(), details.readRemote()])
  const local = decodeV4ReviewText(localBytes)
  const remote = decodeV4ReviewText(remoteBytes)
  if (local === null || remote === null || !canPrepareV4ConflictReviewPair(local, remote)) return null
  const [left, right] = [local.replace(/\r\n/gu, "\n"), remote.replace(/\r\n/gu, "\n")]
  return left === right ? undefined : buildV4ConflictReview(left, right, signal)
}

function renderComparison(container: HTMLElement, sections: V4ReviewSection[] | null | undefined, remoteName: string): void {
  container.empty()
  if (!sections) {
    container.setText(sections === null ? "These versions are not readable as text, so they cannot be compared here." : "The text is the same. Only line endings differ.")
    return
  }
  let left = MAX_SHOWN_LINES
  let hidden = 0
  const show = (lines: readonly string[], cls: string, label?: string): void => {
    const shown = lines.slice(0, left)
    left -= shown.length
    hidden += lines.length - shown.length
    if (shown.length === 0) return
    const block = container.createDiv({ cls })
    if (label) block.createDiv({ text: label, cls: "github-sync-conflict__side" })
    block.createEl("pre", { text: shown.join("\n") })
  }
  sections.forEach((section, index) => {
    if (section.kind === "difference") {
      show(section.localLines, "github-sync-conflict__local", "This device")
      show(section.remoteLines, "github-sync-conflict__remote", remoteName === "GitHub" ? remoteName : "Storage")
      return
    }
    // Only the lines around a difference help to recognize the place.
    const { lines } = section
    const after = index > 0 ? CONTEXT_LINES : 0
    const before = index < sections.length - 1 ? CONTEXT_LINES : 0
    if (lines.length <= after + before + 1) show(lines, "github-sync-conflict__context")
    else show([...lines.slice(0, after), "…", ...lines.slice(lines.length - before)], "github-sync-conflict__context")
  })
  if (hidden > 0) container.createDiv({ text: `${hidden.toLocaleString()} more different lines are not shown.`, cls: "github-sync-conflict__hint" })
}
