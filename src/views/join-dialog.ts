import { Modal, type App } from "obsidian"
import { formatLocalTime } from "./format"

export interface JoinQuestion {
  folder: string
  storedFiles: number
  lastSyncAt?: number
  localFiles: number
  /** This vault was synced with the folder, but not under the current device ID. */
  syncedBefore: boolean
  signal: AbortSignal
}

const files = (count: number): string => `${count.toLocaleString()} ${count === 1 ? "file" : "files"}`

/** Asked once, before a vault with files is synced for the first time with a folder that has files too. */
export function askToJoinVault(app: App, { folder, storedFiles, lastSyncAt, localFiles, syncedBefore, signal }: JoinQuestion): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new Modal(app)
    let join = false
    const stop = (): void => modal.close()
    modal.onClose = () => {
      signal.removeEventListener("abort", stop)
      resolve(join)
    }
    signal.addEventListener("abort", stop, { once: true })
    const { contentEl } = modal
    modal.titleEl.setText("Combine this vault with the one in storage?")
    const synced = formatLocalTime(lastSyncAt)
    contentEl.createEl("p", { text: `The folder “${folder}” already holds a vault with ${files(storedFiles)}${synced ? `, last synced ${synced}` : ""}. This vault has ${files(localFiles)} and ${syncedBefore
      ? "was synced with this folder before. It is compared again from the start because its device ID or the storage changed"
      : "has not been synced with that folder yet"}.` })
    contentEl.createEl("p", { text: "If both are the same vault, combine them. Files that exist on only one side are added to the other, and files that differ follow your conflict setting." })
    contentEl.createEl("p", { text: "If they are different vaults, cancel and choose another folder in Settings. Otherwise their notes will be mixed on all your devices." })
    const buttons = contentEl.createDiv({ cls: "modal-button-container" })
    buttons.createEl("button", { text: "Cancel" }).onclick = stop
    buttons.createEl("button", { text: "Combine and sync", cls: "mod-cta" }).onclick = () => {
      join = true
      modal.close()
    }
    modal.open()
  })
}
