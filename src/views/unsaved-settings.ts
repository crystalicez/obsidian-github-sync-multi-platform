import { Modal, Notice, type App } from "obsidian"

export interface UnsavedSettingsActions {
  /** Resolves with the reason when the settings could not be saved. */
  save(): Promise<string | undefined>
  discard(): void
  edit(): void
  closed(): void
}

/** Shown when Settings closes with changes that were never saved. The changes are kept until the user decides. */
export class UnsavedSettingsModal extends Modal {
  private decided = false

  constructor(app: App, private readonly actions: UnsavedSettingsActions) { super(app) }

  override onOpen(): void {
    const { contentEl } = this
    this.titleEl.setText("Save your sync settings?")
    contentEl.createEl("p", { text: "You left the settings of GitHub Sync without saving your changes. Until you save them, sync works with the previous settings." })
    const problem = contentEl.createEl("p", { cls: "github-sync-settings-check is-problem", attr: { role: "alert" } })
    const buttons = contentEl.createDiv({ cls: "modal-button-container" })
    const button = (text: string, cls: string | undefined, act: () => void): HTMLButtonElement => {
      const element = buttons.createEl("button", { text, ...(cls ? { cls } : {}) })
      element.onclick = act
      return element
    }
    button("Discard changes", "mod-warning", () => this.finish(this.actions.discard))
    button("Keep editing", undefined, () => this.finish(this.actions.edit))
    const save = button("Save changes", "mod-cta", () => {
      if (save.disabled) return
      save.disabled = true
      problem.setText("")
      void this.actions.save().then(reason => {
        save.disabled = false
        if (reason) problem.setText(reason)
        else this.dismiss()
      })
    })
  }

  override onClose(): void {
    this.actions.closed()
    if (!this.decided) new Notice("GitHub Sync: Your settings changes are not saved yet. Open Settings to save or discard them.", 10_000)
  }

  /** Closes without a reminder: the question was answered or Settings is open again. */
  dismiss(): void {
    this.decided = true
    this.close()
  }

  private finish(action: () => void): void {
    this.dismiss()
    action()
  }
}
