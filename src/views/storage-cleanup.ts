import { Modal, Notice } from "obsidian"
import type { ObjectStoreRemote } from "../lib/object-store/object-store-remote"
import type { CleanupPlan } from "../lib/object-store/retention"
import type FastSync from "../main"

export function formatStorageSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

const count = (value: number, noun: string): string => `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`

export function describeCleanup(plan: CleanupPlan, historyDays: number): string[] {
  const nothing = plan.expiredGenerations.length === 0 && plan.objectKeys.length === 0 && plan.repackObjects.length === 0
  const lines = [`Storage in use: ${formatStorageSize(plan.storedBytes)}`]
  if (nothing) return [...lines, `Nothing to clean up. No saved version is older than ${count(historyDays, "day")}.`]
  lines.push(`Freed now: ${formatStorageSize(plan.deletableBytes)}`)
  if (plan.expiredGenerations.length > 0) {
    lines.push(`Removes ${count(plan.expiredGenerations.length, "sync")} from history, replaced more than ${count(historyDays, "day")} ago. They cannot be restored afterwards.`)
  }
  if (plan.repackObjects.length > 0) {
    lines.push(`Another ${formatStorageSize(plan.repackReclaimableBytes)} can be freed by a cleanup in ${count(historyDays, "day")}. To prepare that, ${formatStorageSize(plan.repackBytes)} of current files is downloaded and stored again more compactly.`)
  }
  return [...lines, "The current version of every file is kept, on this device and in storage."]
}

/** Shows what cleaning up would remove. Nothing is deleted before the button is pressed. */
export class StorageCleanupModal extends Modal {
  private closed = false

  constructor(private readonly plugin: FastSync, private readonly remote: ObjectStoreRemote, private readonly historyDays: number) {
    super(plugin.app)
  }

  override onOpen(): void {
    this.titleEl.setText("Clean up storage")
    void this.preview()
  }

  override onClose(): void { this.closed = true }

  private show(lines: readonly string[]): void {
    this.contentEl.empty()
    for (const text of lines) this.contentEl.createEl("p", { text })
  }

  private fail(error: unknown): void {
    // Errors raised by the storage layer are free of credentials and response text.
    const message = `Cleanup stopped. ${error instanceof Error ? error.message : "Try again."} Your current files are unaffected.`
    if (this.closed) new Notice(`GitHub Sync: ${message}`)
    else this.show([message])
  }

  private async preview(): Promise<void> {
    this.show(["Checking what can be removed…"])
    try {
      const plan = await this.remote.planCleanup(this.historyDays)
      if (this.closed) return
      this.show(describeCleanup(plan, this.historyDays))
      if (plan.expiredGenerations.length + plan.objectKeys.length + plan.repackObjects.length === 0) return
      const buttons = this.contentEl.createDiv({ cls: "modal-button-container" })
      buttons.createEl("button", { text: "Cancel" }).onclick = () => this.close()
      const confirm = buttons.createEl("button", { text: "Clean up", cls: "mod-warning" })
      confirm.onclick = () => { void this.apply(plan) }
    } catch (error) {
      this.fail(error)
    }
  }

  private async apply(plan: CleanupPlan): Promise<void> {
    if (this.plugin.isSyncInProgress) {
      new Notice("GitHub Sync: Wait for the current sync to finish, then clean up.")
      return
    }
    this.show(["Cleaning up…"])
    try {
      const { repacked } = await this.remote.applyCleanup(plan, (done, total) => {
        if (!this.closed) this.show([`Removing old data: ${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`])
      })
      const result = [
        `Done. Freed ${formatStorageSize(plan.deletableBytes)}.`,
        ...(repacked ? [] : ["Another sync ran at the same time, so files were not stored more compactly. Clean up again to do that."]),
      ]
      if (this.closed) new Notice(`GitHub Sync: Storage cleanup. ${result.join(" ")}`)
      else this.show(result)
    } catch (error) {
      this.fail(error)
    }
  }
}
