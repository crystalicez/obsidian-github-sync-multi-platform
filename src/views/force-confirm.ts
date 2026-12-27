import type { Modal } from "obsidian"
import type { V4ForceImpact } from "../lib/v4/force-impact"

export interface ForceConfirmContent {
  operation: "forcePush" | "forcePull"
  /** What is overwritten, such as "Repository: owner/name". */
  target: string[]
  remoteName: string
  localFileCount: number
  /** Resolves with undefined when the numbers cannot be told in advance. */
  impact: Promise<V4ForceImpact | undefined>
  onCancel(): void
  onConfirm(): void
}

const files = (count: number): string => `${count.toLocaleString()} ${count === 1 ? "file" : "files"}`

/** Typing the name of the action works with a keyboard, a screen reader and on a phone, but not by accident. */
export function renderForceConfirm(modal: Modal, content: ForceConfirmContent): void {
  const { operation, remoteName, localFileCount } = content
  const push = operation === "forcePush"
  const action = push ? "Force push" : "Force pull"
  const { contentEl } = modal
  modal.titleEl.setText(push ? `Replace everything in ${remoteName}?` : "Replace the files on this device?")
  contentEl.createEl("p", {
    text: push
      ? `Makes ${remoteName} the same as this vault. Files that exist only in ${remoteName} are deleted there, and versions from other devices are replaced.`
      : `Makes this vault the same as ${remoteName}. Files that exist only here are deleted, and changes that were not synced yet are lost.`,
  })
  for (const text of content.target) contentEl.createEl("p", { text })
  const effect = contentEl.createEl("p", {
    attr: { role: "status" },
    text: push
      ? `This vault has ${files(localFileCount)}. How many files in ${remoteName} will be deleted or replaced is not known until ${remoteName} is contacted.`
      : `Up to ${files(localFileCount)} on this device can be deleted or replaced. The exact number is not known until ${remoteName} is contacted.`,
  })
  content.impact.then(impact => {
    if (!impact) return
    const { deleted, replaced, added } = impact
    effect.setText(`${push ? `In ${remoteName}` : "On this device"}, ${files(deleted)} will be deleted, up to ${files(replaced)} replaced and ${files(added)} added.`)
  }, () => undefined)
  contentEl.createEl("p", { text: "To be asked again when many files would change, set “Abort when too many files change” in Settings.", cls: "setting-item-description" })

  const word = action.toLowerCase()
  const label = contentEl.createEl("label", { text: `Type “${word}” to continue:`, cls: "github-sync-force-confirm__label" })
  const input = label.createEl("input", {
    cls: "github-sync-force-confirm__input",
    attr: { type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false" },
  })
  const buttons = contentEl.createDiv({ cls: "modal-button-container" })
  buttons.createEl("button", { text: "Cancel" }).onclick = content.onCancel
  const confirm = buttons.createEl("button", { text: action, cls: "mod-warning" })
  confirm.disabled = true
  input.oninput = () => { confirm.disabled = input.value.trim().toLowerCase() !== word }
  confirm.onclick = () => { if (!confirm.disabled) content.onConfirm() }
}
