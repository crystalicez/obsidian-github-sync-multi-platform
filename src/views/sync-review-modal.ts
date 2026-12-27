import { Modal, type App } from "obsidian"
import { describeV4Review, type V4ReviewedChanges } from "../lib/v4/sync-review"

const LISTED_FILES = 200

/** Resolves to true only when the user allows these changes for this one sync. */
export function askSyncReview(app: App, changes: V4ReviewedChanges): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new Modal(app)
    let settled = false
    const finish = (allowed: boolean): void => {
      if (settled) return
      settled = true
      modal.close()
      resolve(allowed)
    }
    modal.onClose = () => finish(false)
    modal.titleEl.setText("Review changes before sync")
    modal.contentEl.createEl("p", { text: `This sync would ${describeV4Review(changes)}. Nothing has been changed yet.` })
    modal.contentEl.createEl("p", { text: "If you did not expect this, cancel and check whether a folder was moved, a drive is missing, or files were deleted on another device." })
    const list = (title: string, paths: readonly string[]): void => {
      if (paths.length === 0) return
      modal.contentEl.createEl("p", { text: title })
      const items = modal.contentEl.createEl("ul")
      for (const path of paths.slice(0, LISTED_FILES)) items.createEl("li", { text: path })
      if (paths.length > LISTED_FILES) items.createEl("li", { text: `and ${paths.length - LISTED_FILES} more` })
    }
    list("Moved to the trash on this device:", changes.localDeletions)
    list("Deleted on your other devices:", changes.remoteDeletions)
    list("Changed files:", changes.changedFiles)
    const buttons = modal.contentEl.createDiv()
    buttons.createEl("button", { text: "Cancel" }).onclick = () => finish(false)
    const allow = buttons.createEl("button", { text: "Allow once" })
    allow.addClass("mod-warning")
    allow.onclick = () => finish(true)
    modal.open()
  })
}
