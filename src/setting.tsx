import { App, type ButtonComponent, PluginSettingTab, Notice, Setting, Platform } from "obsidian";
import { KofiImage } from "./lib/icons";
import { GitHubClient } from "./lib/github-api";
import { defaultStorageFolder, inspectObjectStorage } from "./lib/object-store/settings";
import { assertSafeGitHubBranch, assertSafeGitHubRepositoryCoordinates } from "./lib/github-config";
import { decodeV4RemoteConfig, decodeV4RemoteHead } from "./lib/v4/remote-index";
import { V4_CONFIG_PATH, V4_HEAD_PATH, effectiveV4PathLayout, expectedV4PathLayout } from "./lib/v4/protocol-types";

import FastSync from "./main";
import { assertPluginSettingsRuntimeSafe, assertPluginSettingsSavable } from "./lib/plugin-settings-validation";
import { SettingsFileError } from "./lib/settings-storage";
import { UnsavedSettingsModal } from "./views/unsaved-settings";
import { randomBytes } from "./lib/bytes";
import { createDebugPayload } from "./lib/debug";
import { V4_NETWORK_VAULT_WARNING } from "./lib/v4/network-storage";
import { V4_DEFAULT_PBKDF2_ITERATIONS, V4_MAX_PBKDF2_ITERATIONS, V4_MIN_NEW_PBKDF2_ITERATIONS } from "./lib/v4/kdf-policy";

/** For vaults that do not exist yet; joining one with a shorter passphrase is always possible. */
const MIN_NEW_PASSPHRASE_LENGTH = 12
/** Without characters that look alike. */
const PASSPHRASE_CHARACTERS = "abcdefghijkmnpqrstuvwxyz23456789"

function generatePassphrase(): string {
  const characters = [...randomBytes(25)].map(byte => PASSPHRASE_CHARACTERS[byte % PASSPHRASE_CHARACTERS.length]).join("")
  return characters.match(/.{5}/gu)!.join("-")
}

// Validation errors can contain user-supplied regex source or other sensitive text.
// Match only known error categories and show fixed, secret-free recovery guidance.
function settingsSaveValidationHint(error: unknown): string {
  const message = error instanceof Error ? error.message : ""
  if (message === "Invalid GitHub owner.") {
    return "Check GitHub owner: enter a username or organization without spaces or slashes."
  }
  if (message === "Invalid GitHub repository.") {
    return "Check GitHub repository: enter only the repository name, not a URL or path."
  }
  if (message === "GitHub branch is required.") {
    return "Enter a GitHub branch name, such as main, then Save changes."
  }
  if (message === "Invalid GitHub branch.") {
    return "Check GitHub branch: remove spaces, '..', repeated slashes, trailing dots, or invalid characters."
  }
  if (message === "GitHub token must not contain only spaces.") {
    return "Check GitHub token: enter a valid token or leave it empty until configured; spaces alone cannot be saved."
  }
  if (message.startsWith("Object store endpoint")) {
    return "Check Endpoint: enter the full https:// S3 address from your storage provider."
  }
  if (message === "Invalid object store bucket name.") {
    return "Check Bucket: use the existing bucket's name, in lowercase letters, digits, dots and hyphens."
  }
  if (message === "Invalid object store prefix.") {
    return "Check Folder: enter a name such as obsidian-sync/my-vault."
  }
  if (message === "Device ID is required.") {
    return "Enter a Device ID for this Obsidian vault. Keep it unique per device, then Save changes."
  }
  if (message.includes("Keep old versions")) {
    return "Check Keep old versions: enter a whole number of days, at least 1."
  }
  if (error instanceof SyntaxError) {
    return "Check Ignore-path regex: correct the invalid regular expression."
  }
  return "Review the Settings values and retry."
}

function connectionCheckValidationHint(fields: { owner: string; repo: string; branch: string }): string | undefined {
  try {
    assertSafeGitHubRepositoryCoordinates(fields.owner, fields.repo)
    assertSafeGitHubBranch(fields.branch)
  } catch (error) {
    return settingsSaveValidationHint(error)
  }
  return undefined
}

export interface PluginSettings {
  // Whether auto-upload is enabled
  syncEnabled: boolean
  // GitHub configuration
  githubOwner: string
  githubRepo: string
  githubBranch: string
  githubToken: string
  githubTokenSecretId: string
  storageProvider: "github" | "s3"
  s3Endpoint: string
  s3Bucket: string
  s3Region: string
  /** Folder inside the bucket; one vault per folder. */
  s3Prefix: string
  s3AccessKeyId: string
  s3SecretAccessKey: string
  s3SecretAccessKeySecretId: string
  s3EncryptionPassphrase: string
  /** Absent until settings are saved by a version that has it. */
  s3EncryptionPassphraseSecretId?: string
  /** Older versions may be removed by a storage cleanup, which the user starts. */
  s3HistoryDays: number
  /** Mode and passphrase of the GitHub repository; see `withActiveEncryption`. */
  encryptionMode: "plaintext" | "encrypted"
  encryptionPassphrase: string
  encryptionPassphraseSecretId: string
  /** Applies only when initializing a new encrypted V4 repository. */
  newVaultKdfIterations: number
  syncOnStartup: boolean
  syncOnLocalChange: boolean
  scheduledSyncEnabled: boolean
  scheduledSyncIntervalSeconds: number
  ignorePathRegex: string
  syncObsidianConfig: boolean
  syncBookmarks: boolean
  syncPlugins: boolean
  abortChangePercent: number
  conflictPolicy: "copy" | "newer" | "merge" | "ask"
  statusBarStatusEnabled: boolean
  consoleLoggingEnabled: boolean

  vault: string
  lastSyncTime: number
  clipboardReadTip: string
}

/**
 * @see https://github.com/settings/tokens for PAT setup
 */

// Default plugin settings
export const DEFAULT_SETTINGS: PluginSettings = {
  // Whether auto-upload is enabled
  syncEnabled: true,
  // GitHub defaults
  githubOwner: "",
  githubRepo: "",
  githubBranch: "main",
  githubToken: "",
  githubTokenSecretId: "",
  storageProvider: "github",
  s3Endpoint: "",
  s3Bucket: "",
  s3Region: "auto",
  s3Prefix: "obsidian-sync",
  s3AccessKeyId: "",
  s3SecretAccessKey: "",
  s3SecretAccessKeySecretId: "",
  s3EncryptionPassphrase: "",
  s3HistoryDays: 30,
  encryptionMode: "plaintext",
  encryptionPassphrase: "",
  encryptionPassphraseSecretId: "",
  newVaultKdfIterations: V4_DEFAULT_PBKDF2_ITERATIONS,
  syncOnStartup: true,
  syncOnLocalChange: true,
  scheduledSyncEnabled: false,
  scheduledSyncIntervalSeconds: 300,
  ignorePathRegex: "",
  syncObsidianConfig: false,
  syncBookmarks: false,
  syncPlugins: false,
  abortChangePercent: 0,
  conflictPolicy: "copy",
  lastSyncTime: 0,
  vault: "defaultVault",
  statusBarStatusEnabled: true,
  consoleLoggingEnabled: false,
  // Clipboard read tip message
  clipboardReadTip: "",
}

export class SettingTab extends PluginSettingTab {
  plugin: FastSync
  tempSettings: PluginSettings | null = null
  bannerEl: HTMLElement | null = null
  private settingsSavePending = false
  private connectionCheckGeneration = 0
  private connectionCheckBusy = false
  private connectionCheckResult = ""
  private connectionCheckMessageEl: HTMLElement | null = null
  private connectionCheckButton: { setDisabled(disabled: boolean): unknown } | null = null
  private connectionCheckFields: Readonly<{
    owner: string; repo: string; branch: string; token: string; mode: PluginSettings["encryptionMode"]
  }> | null = null

  private storageCheck = { message: "", problem: false }
  private storageCheckMessageEl: HTMLElement | null = null
  /** Second entry of the storage passphrase. Never stored. */
  private repeatedPassphrase = ""
  /** The last one that was generated here, for as long as it has to be written down. */
  private generatedPassphrase = ""
  private passphraseShown = false
  private shown = false
  private unsavedModal: UnsavedSettingsModal | null = null

  /** Updates in place: drawing the page again would lose the scroll position and the focus. */
  private showStorageCheck(message: string, problem = false): void {
    this.storageCheck = { message, problem }
    this.storageCheckMessageEl?.setText(message)
    if (problem) this.storageCheckMessageEl?.addClass("is-problem")
    else this.storageCheckMessageEl?.removeClass("is-problem")
  }

  /** The result is shown only while the checked values are still in the form. */
  private async testObjectStorage(): Promise<void> {
    const draft = this.tempSettings
    if (!draft || this.connectionCheckBusy) return
    if (!draft.s3EncryptionPassphrase) {
      this.showStorageCheck("Enter an encryption passphrase before testing.", true)
      return
    }
    const snapshot = JSON.stringify(draft)
    const generation = ++this.connectionCheckGeneration
    this.connectionCheckBusy = true
    this.showStorageCheck("Checking storage…")
    const check = await inspectObjectStorage(draft)
    if (generation !== this.connectionCheckGeneration || !this.tempSettings) return
    this.connectionCheckBusy = false
    if (JSON.stringify(this.tempSettings) !== snapshot) {
      this.showStorageCheck("Settings changed during the check. Test again.", true)
      return
    }
    const weak = check.usable && !check.vault ? this.newPassphraseProblem(draft) : undefined
    this.showStorageCheck(weak ? `Storage works and is empty. ${weak}` : check.message, !check.usable || !!weak)
  }

  private newPassphraseProblem({ s3EncryptionPassphrase: passphrase }: PluginSettings): string | undefined {
    if (passphrase.length < MIN_NEW_PASSPHRASE_LENGTH) return `A new vault needs a passphrase of at least ${MIN_NEW_PASSPHRASE_LENGTH} characters.`
    return passphrase === this.repeatedPassphrase ? undefined : "For a new vault, type the same passphrase in both fields. A typing mistake would make the data unreadable."
  }

  /** A new vault is encrypted for good with what was typed, so a weak or mistyped passphrase is refused. */
  private storagePassphraseProblem(draft: PluginSettings): string | undefined {
    const target = ["storageProvider", "s3Endpoint", "s3Bucket", "s3Prefix", "s3EncryptionPassphrase"] as const
    if (draft.storageProvider !== "s3" || !draft.s3EncryptionPassphrase || target.every(key => draft[key] === this.plugin.settings[key])) return undefined
    return this.newPassphraseProblem(draft)
  }

  /** One that opens the vault already in the folder is always accepted. */
  private async problemUnlessJoining(draft: PluginSettings, problem: string): Promise<string | undefined> {
    const check = await inspectObjectStorage(draft)
    if (check.vault) return undefined
    return check.usable ? problem : `${check.message} Until storage confirms that the passphrase opens an existing vault, the rules for a new one apply. ${problem}`
  }

  private async copyPassphrase(): Promise<void> {
    const passphrase = this.tempSettings?.s3EncryptionPassphrase
    if (!passphrase) {
      new Notice("Sync: Enter or generate a passphrase first.")
      return
    }
    try {
      await navigator.clipboard.writeText(passphrase)
      new Notice("Sync: Passphrase copied. Store it in a password manager.")
    } catch {
      new Notice("Sync: The passphrase could not be copied. Select Show and write it down.")
    }
  }

  private displayObjectStorageSettings(set: HTMLElement): void {
    const field = (name: string, description: string, key: "s3Endpoint" | "s3Bucket" | "s3Region" | "s3Prefix" | "s3AccessKeyId" | "s3SecretAccessKey", placeholder: string): void => {
      new Setting(set).setName(name).setDesc(description).setClass("github-sync-settings-storage-field").addText(text => {
        if (key === "s3SecretAccessKey") text.inputEl.type = "password"
        text.setPlaceholder(placeholder).setValue(this.tempSettings![key]).onChange(value => {
          this.tempSettings![key] = value.trim()
          this.updateDirtyState()
        })
      })
    }
    field("Endpoint", "S3 address from your provider. Supabase: https://<project>.storage.supabase.co/storage/v1/s3. Cloudflare R2: https://<account-id>.r2.cloudflarestorage.com.", "s3Endpoint", "https://…")
    field("Bucket", "An existing private bucket.", "s3Bucket", "my-vault")
    field("Folder", "One folder for each vault. On another device of the same vault, enter exactly the folder that the first device uses.", "s3Prefix", "obsidian-sync/my-vault")
    field("Access key ID", "Limit this key to the bucket if your provider allows it.", "s3AccessKeyId", "")
    field("Secret access key", "Kept in Obsidian's secure storage, not in the plugin's data file.", "s3SecretAccessKey", "")
    field("Region", "Keep auto unless your provider requires a specific region.", "s3Region", "auto")

    const inputs: HTMLInputElement[] = []
    const passphrase = new Setting(set).setName("Encryption passphrase").setClass("github-sync-settings-passphrase")
    let showButton: ButtonComponent | undefined
    const show = (shown: boolean): void => {
      this.passphraseShown = shown
      showButton?.setButtonText(shown ? "Hide" : "Show")
      for (const input of inputs) input.type = shown ? "text" : "password"
      const generated = !!this.generatedPassphrase && this.tempSettings!.s3EncryptionPassphrase === this.generatedPassphrase
      passphrase.setDesc(generated
        ? "This passphrase was generated for you. Copy it to a password manager or write it down now. You need it on every other device, and without it the data cannot be recovered."
        : `Object storage is always encrypted and has its own passphrase. Use the same one on every device. At least ${MIN_NEW_PASSPHRASE_LENGTH} characters for a new vault. It cannot be changed later, and without it the data cannot be recovered.`)
    }
    passphrase
      .addText(text => {
        inputs.push(text.inputEl)
        text.setValue(this.tempSettings!.s3EncryptionPassphrase).onChange(value => {
          this.tempSettings!.s3EncryptionPassphrase = value
          show(this.passphraseShown)
          this.updateDirtyState()
        })
      })
      .addButton(button => {
        showButton = button.setButtonText("Show")
        button.onClick(() => show(!this.passphraseShown))
      })
      .addButton(button => button.setButtonText("Copy").onClick(() => { void this.copyPassphrase() }))
    // A saved passphrase may be the only copy of the one that opens the vault.
    if (!this.plugin.settings.s3EncryptionPassphrase) {
      passphrase.addButton(button => button.setButtonText("Generate").onClick(() => {
        const generated = this.generatedPassphrase = generatePassphrase()
        this.tempSettings!.s3EncryptionPassphrase = this.repeatedPassphrase = generated
        for (const input of inputs) input.value = generated
        show(true)
        this.updateDirtyState()
      }))
    }
    new Setting(set)
      .setName("Repeat passphrase")
      .setClass("github-sync-settings-passphrase")
      .setDesc("Needed only for a new vault. Leave it as it is to join an existing one.")
      .addText(text => {
        inputs.push(text.inputEl)
        text.setValue(this.repeatedPassphrase).onChange(value => { this.repeatedPassphrase = value })
      })
    show(this.passphraseShown)
    new Setting(set)
      .setName("Storage check")
      .setDesc("Tests access, safe concurrent writes and the passphrase, and tells whether the folder already holds a vault. Creates and removes two tiny test files.")
      .addButton(button => button
        .setButtonText("Test storage")
        .onClick(() => { void this.testObjectStorage() }))
    this.storageCheckMessageEl = set.createEl("p", { cls: "github-sync-settings-check", attr: { role: "status" } })
    this.showStorageCheck(this.storageCheck.message || "Not checked. Run this before the first sync.", this.storageCheck.problem)
    new Setting(set)
      .setName("Keep old versions (days)")
      .setDesc("Every sync keeps the replaced versions, so storage grows. Versions newer than this can always be restored from Sync Center; older ones are removed only when you clean up.")
      .addText(text => {
        text.inputEl.type = "number"
        text.inputEl.min = "1"
        text.setValue(String(this.tempSettings!.s3HistoryDays)).onChange(value => {
          this.tempSettings!.s3HistoryDays = Number(value)
          this.updateDirtyState()
        })
      })
    new Setting(set)
      .setName("Clean up storage")
      .setDesc("Shows what would be removed and how much space it frees. Nothing is deleted until you confirm.")
      .addButton(button => button
        .setButtonText("Review cleanup")
        .onClick(() => this.runSavedSettingsManualAction(() => this.plugin.openStorageCleanup())))
  }

  private matchesConnectionCheck(fields: NonNullable<SettingTab["connectionCheckFields"]>): boolean {
    const current = this.tempSettings
    return !!current && current.githubOwner === fields.owner
      && current.githubRepo === fields.repo && current.githubBranch === fields.branch
      && current.githubToken === fields.token && current.encryptionMode === fields.mode
  }

  private async existingBranchCheckResult(bytes: Uint8Array | undefined, fields: NonNullable<SettingTab["connectionCheckFields"]>, github: GitHubClient, commitSha: string): Promise<string> {
    if (!bytes) {
      return "Existing branch has no V4 configuration. Normal Sync will not overwrite unrelated history. Choose a new empty branch in Settings."
    }
    let remote
    try {
      remote = decodeV4RemoteConfig(bytes)
    } catch {
      return "Existing branch has an invalid or unsupported V4 configuration. Choose a new empty branch in Settings; do not overwrite it."
    }
    if (remote.repoId !== `${fields.owner}/${fields.repo}#${fields.branch}`) {
      return "Existing V4 branch has a different repository identity. Check owner, repository and branch, or choose a new empty branch."
    }
    if (remote.mode !== fields.mode) {
      return `Existing V4 branch uses ${remote.mode} storage, but Settings use ${fields.mode}. Select the matching mode or a new empty branch.`
    }
    if (effectiveV4PathLayout(remote) !== expectedV4PathLayout(remote.mode)) {
      return "Existing V4 branch uses an older path layout. Choose a new empty branch instead of starting normal Sync."
    }
    const head = await github.getFileBytes(V4_HEAD_PATH, commitSha)
    if (!head) {
      return "Existing V4 branch is incomplete: required V4 head metadata is missing. Use a new empty branch in Settings or restore this branch from a backup; do not Force Push."
    }
    if (remote.mode === "plaintext") {
      try {
        await decodeV4RemoteHead(head.bytes, remote)
      } catch {
        return "Existing V4 branch has invalid head metadata. Use a new empty branch in Settings or restore this branch from a backup; do not Force Push."
      }
    }
    return "Repository and branch are accessible at the checked commit with matching V4 configuration and head metadata. Save changes to use this configuration. Sync will recheck GitHub. This read-only check has not verified write permission, encrypted HEAD integrity or the passphrase."
  }

  private async testGitHubConnection(): Promise<void> {
    if (!this.tempSettings || this.connectionCheckBusy) return
    const fields = {
      owner: this.tempSettings.githubOwner,
      repo: this.tempSettings.githubRepo,
      branch: this.tempSettings.githubBranch,
      token: this.tempSettings.githubToken,
      mode: this.tempSettings.encryptionMode,
    }
    const generation = ++this.connectionCheckGeneration
    this.connectionCheckFields = fields
    this.connectionCheckBusy = true
    this.showConnectionCheck("Checking repository and branch (read-only)…")

    let result: string
    const invalidFields = connectionCheckValidationHint(fields)
    try {
      if (!fields.owner || !fields.repo || !fields.branch || !fields.token.trim()) {
        result = "Enter a GitHub owner, repository, branch and token before testing."
      } else if (invalidFields) {
        result = invalidFields
      } else {
        const github = new GitHubClient(fields)
        const identity = await github.getRepositoryIdentity()
        if (generation !== this.connectionCheckGeneration || !this.matchesConnectionCheck(fields)) {
          result = "Connection settings changed during the check. Test again."
        } else if (identity.fullName.toLowerCase() !== `${fields.owner}/${fields.repo}`.toLowerCase()) {
          result = "Repository identity differs from these settings. Check owner and repository."
        } else {
          const ref = await github.getGitRefOrNull()
          if (generation !== this.connectionCheckGeneration || !this.matchesConnectionCheck(fields)) {
            result = "Connection settings changed during the check. Test again."
          } else if (!ref) {
            result = "Configured branch was not found. Repository is accessible. Save changes, then press Sync now to create the branch. This read-only check has not verified write permission."
          } else {
            const config = await github.getFileBytes(V4_CONFIG_PATH, ref.sha)
            result = generation !== this.connectionCheckGeneration || !this.matchesConnectionCheck(fields)
              ? "Connection settings changed during the check. Test again."
              : await this.existingBranchCheckResult(config?.bytes, fields, github, ref.sha)
          }
        }
      }
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status
      if (status === 401) {
        result = "GitHub rejected the token. Check or replace the token."
      } else if (status === 403 || status === 429) {
        result = "GitHub denied the request or applied a rate limit. Check token permissions and try again."
      } else if (status === 404) {
        result = "Repository is not accessible. Check its name and token permissions."
      } else {
        result = "Connection could not be verified. Check owner, repository, branch and network access."
      }
    }
    if (generation !== this.connectionCheckGeneration || !this.tempSettings) return
    this.connectionCheckBusy = false
    this.showConnectionCheck(this.matchesConnectionCheck(fields) ? result : "Connection settings changed during the check. Test again.")
  }

  private showConnectionCheck(message: string): void {
    this.connectionCheckResult = message
    this.connectionCheckMessageEl?.setText(message)
    this.connectionCheckButton?.setDisabled(this.connectionCheckBusy)
  }

  constructor(app: App, plugin: FastSync) {
    super(app, plugin)
    this.plugin = plugin
    this.plugin.clipboardReadTip = ""
  }

  isDirty(): boolean {
    if (!this.tempSettings) return false
    return JSON.stringify(this.tempSettings) !== JSON.stringify(this.plugin.settings)
  }

  // A Settings draft is not the active GitHub target. Never run a manual or
  // destructive operation using previously saved credentials while the form
  // shows a different target (or its Save result is still unknown).
  private runSavedSettingsManualAction(action: () => void): void {
    if (!this.tempSettings) return
    if (this.settingsSavePending || this.isDirty()) {
      new Notice("Sync: Save or discard pending settings changes before syncing.")
      return
    }
    action()
  }

  updateDirtyState(): void {
    if (this.connectionCheckFields && !this.matchesConnectionCheck(this.connectionCheckFields)) {
      // Supersede this request when its credentials change, even if it stalls.
      this.connectionCheckGeneration++
      this.connectionCheckBusy = false
      this.connectionCheckFields = null
      this.showConnectionCheck("Connection settings changed. Test again.")
    }
    if (!this.bannerEl) return
    this.bannerEl.empty()
    if (this.isDirty()) {
      this.bannerEl.addClass("is-dirty")
      const banner = this.bannerEl.createDiv("github-sync-settings-dirty-banner")
      banner.createEl("span", { text: "You have unsaved changes!", cls: "github-sync-settings-dirty-text" })
      
      const btnContainer = banner.createDiv("github-sync-settings-dirty-buttons")
      const saveBtn = btnContainer.createEl("button", { text: "Save changes", cls: "mod-cta" })
      saveBtn.disabled = this.settingsSavePending
      saveBtn.onclick = async () => {
        if (this.settingsSavePending) return
        const saving = this.saveDraft()
        saveBtn.disabled = this.settingsSavePending
        discardBtn.disabled = this.settingsSavePending
        const reason = await saving
        new Notice(`Sync: ${reason ?? "Settings saved"}`, reason ? 10_000 : undefined)
      }

      const discardBtn = btnContainer.createEl("button", { text: "Discard", cls: "mod-warning" })
      discardBtn.disabled = this.settingsSavePending
      discardBtn.onclick = () => {
        if (this.settingsSavePending) return
        this.tempSettings = null
        this.display()
      }
    } else {
      this.bannerEl.removeClass("is-dirty")
    }
  }

  /** Resolves with the reason, which is free of secrets, when the settings were not saved. */
  private async saveDraft(): Promise<string | undefined> {
    const draft = this.tempSettings
    if (!draft) return undefined
    if (this.plugin.unloaded) return "Settings not saved. The plugin was turned off."
    const draftSnapshot = JSON.stringify(draft)
    const nextSettings = JSON.parse(draftSnapshot) as PluginSettings
    try {
      assertPluginSettingsSavable(nextSettings)
    } catch (error) {
      return `Settings not saved. ${settingsSaveValidationHint(error)}`
    }
    this.settingsSavePending = true
    let saved = false
    try {
      const problem = this.storagePassphraseProblem(nextSettings)
      const refusal = problem && await this.problemUnlessJoining(nextSettings, problem)
      if (refusal) return `Settings not saved. ${refusal}`
      await this.plugin.saveSettings(nextSettings)
      saved = true
      this.plugin.updateStatusBar()
      if (this.generatedPassphrase && nextSettings.s3EncryptionPassphrase === this.generatedPassphrase) {
        new Notice("Sync: Store your new encryption passphrase now if you have not done so. You need it on every other device. Show and Copy are next to it in Settings.", 15_000)
      }
      // Preserve edits made while an asynchronous save was in progress.
      if (this.tempSettings === draft && JSON.stringify(draft) === draftSnapshot) this.tempSettings = null
      return undefined
    } catch (error) {
      if (error instanceof SettingsFileError) return error.message
      // Other secure-storage and persistence errors can contain credential values.
      return "Settings not saved. Review the values and secure storage before retrying. If Recovery is active, resolve it first."
    } finally {
      this.settingsSavePending = false
      if (this.shown) {
        if (saved) this.display()
        else this.updateDirtyState()
      } else this.askAboutUnsavedSettings()
    }
  }

  /** Invalid or unfinished settings must not be saved without asking, and typed ones must not get lost. */
  private askAboutUnsavedSettings(): void {
    if (!this.isDirty() || this.unsavedModal) return
    this.unsavedModal = new UnsavedSettingsModal(this.app, {
      save: () => this.saveDraft(),
      discard: () => { this.tempSettings = null },
      edit: () => {
        // Not part of the public API; without it the draft still waits in Settings.
        const { setting } = this.app as App & { setting?: { open?(): void; openTabById?(id: string): void } }
        setting?.open?.()
        setting?.openTabById?.(this.plugin.manifest.id)
      },
      closed: () => { this.unsavedModal = null },
    })
    this.unsavedModal.open()
  }

  override hide(): void {
    this.shown = false
    this.connectionCheckGeneration++
    this.connectionCheckBusy = false
    this.connectionCheckResult = ""
    this.storageCheck = { message: "", problem: false }
    this.storageCheckMessageEl = null
    this.connectionCheckFields = null
    this.connectionCheckMessageEl = null
    this.connectionCheckButton = null
    this.plugin.clipboardReadTip = ""
    this.passphraseShown = false
    if (this.settingsSavePending) return
    if (this.isDirty() && !this.plugin.unloaded) this.askAboutUnsavedSettings()
    else {
      this.tempSettings = null
      this.generatedPassphrase = ""
    }
  }

  /**
   * Read GitHub configuration JSON from the clipboard and populate settings automatically
   */
  async handleClipboardPaste(tipEl: HTMLElement): Promise<void> {
    const draft = this.tempSettings
    if (!draft || this.settingsSavePending) {
      tipEl.setText("Finish saving Settings before importing a configuration.")
      return
    }
    const draftSnapshot = JSON.stringify(draft)
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard) {
        throw new Error("Clipboard unavailable")
      }
      const text = await navigator.clipboard.readText()
      // If the tab closed, a Save completed, or a user edited the draft while
      // waiting for clipboard permission, never apply stale clipboard values.
      if (this.tempSettings !== draft || this.settingsSavePending
        || JSON.stringify(draft) !== draftSnapshot) return
      if (text.length > 65_536) throw new Error("Clipboard configuration too large")
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Clipboard configuration is not an object")
      }
      const fields = parsed as Record<string, unknown>
      const owner = fields["githubOwner"] ?? fields["owner"]
      const repo = fields["githubRepo"] ?? fields["repo"]
      const token = fields["githubToken"] ?? fields["token"]
      const branch = fields["githubBranch"] ?? fields["branch"] ?? "main"
      if (typeof owner !== "string" || !owner.trim()
        || typeof repo !== "string" || !repo.trim()
        || typeof token !== "string" || !token.trim()
        || typeof branch !== "string" || !branch.trim()) {
        throw new Error("Clipboard configuration fields are invalid")
      }
      // Use the same validation as a persisted configuration before replacing
      // the draft; invalid JSON must never render object-valued Settings fields.
      assertPluginSettingsRuntimeSafe({
        ...DEFAULT_SETTINGS, githubOwner: owner, githubRepo: repo,
        githubBranch: branch, githubToken: token,
      })
      this.tempSettings = {
        ...draft, githubOwner: owner, githubRepo: repo,
        githubBranch: branch, githubToken: token,
      }
      this.plugin.clipboardReadTip = "Configuration pasted. Review and Save changes."
      this.display()
    } catch {
      // JSON parse errors may include fragments of clipboard credentials.
      // Never log raw clipboard content or parsing exceptions.
      if (this.tempSettings !== draft) return
      tipEl.setText("No configuration detected!")
    }
  }

  private displayOutsideChange(set: HTMLElement): void {
    const change = this.plugin.outsideChange
    if (!change) return
    new Setting(set)
      .setName("Changed on another device")
      .setDesc(`Another device changed ${change}. This device keeps its own settings until you decide. A new sync storage needs its passphrase before you save.`)
      .addButton(button => button
        .setButtonText("Use the other settings")
        .onClick(() => {
          this.tempSettings = this.plugin.withOutsideSettings(this.tempSettings!)
          if (!this.tempSettings.s3EncryptionPassphrase) this.repeatedPassphrase = ""
          this.display()
        }))
      .addButton(button => button
        .setButtonText("Keep this device's settings")
        .onClick(() => this.runSavedSettingsManualAction(() => {
          void this.plugin.keepOwnSettings().then(() => { if (this.tempSettings) this.display() }, () => {
            new Notice("GitHub Sync: Settings not saved. Check free space and try again.")
          })
        })))
  }

  private displayGitHubSettings(set: HTMLElement): void {
    new Setting(set)
      .setName("GitHub connection")
      .setHeading()

    const apiInfoDiv = set.createDiv("obsidian-github-sync-multi-platform-settings")
    const table = apiInfoDiv.createEl("table", { cls: "obsidian-github-sync-multi-platform-settings-openapi" })
    const thead = table.createEl("thead")
    const headerRow = thead.createEl("tr")
    headerRow.createEl("th", { text: "Method" })
    headerRow.createEl("th", { text: "Description" })
    headerRow.createEl("th", { text: "Details" })
    const tbody = table.createEl("tbody")
    const row = tbody.createEl("tr")
    row.createEl("td", { text: "GitHub" })
    row.createEl("td", { text: "Use a GitHub repository to store and sync notes" })
    const linkTd = row.createEl("td")
    linkTd.createEl("a", { text: "GitHub PAT Settings", href: "https://github.com/settings/tokens" })

    const clipboardDiv = set.createDiv("clipboard-read")
    const clipboardBtn = clipboardDiv.createEl("button", {
      text: "Paste remote configuration",
      cls: "clipboard-read-button"
    })
    const clipboardTip = clipboardDiv.createEl("div", { cls: "clipboard-read-description" })
    clipboardTip.setText(this.plugin.clipboardReadTip)
    clipboardBtn.addEventListener("click", () => {
      void this.handleClipboardPaste(clipboardTip)
    })

    new Setting(set)
      .setName("GitHub owner")
      .setDesc("Enter your GitHub username or organization name")
      .addText((text) =>
        text
          .setPlaceholder("Enter your GitHub username or organization name")
          .setValue(this.tempSettings!.githubOwner)
          .onChange((value) => {
            this.tempSettings!.githubOwner = value
            this.updateDirtyState()
          })
      )

    new Setting(set)
      .setName("GitHub repo")
      .setDesc("Enter your GitHub repository name")
      .addText((text) =>
        text
          .setPlaceholder("Enter your GitHub repository name")
          .setValue(this.tempSettings!.githubRepo)
          .onChange((value) => {
            this.tempSettings!.githubRepo = value
            this.updateDirtyState()
          })
      )

    new Setting(set)
      .setName("GitHub branch")
      .setDesc("Enter the branch name (e.g., main). A new branch can be created by your first Sync now after saving Settings.")
      .addText((text) =>
        text
          .setPlaceholder("Enter your GitHub branch name (e.g., main)")
          .setValue(this.tempSettings!.githubBranch)
          .onChange((value) => {
            this.tempSettings!.githubBranch = value
            this.updateDirtyState()
          })
      )

    new Setting(set)
      .setName("GitHub token")
      .setDesc("Personal Access Token used to access the GitHub API")
      .addText((text) => {
        text.inputEl.type = "password"
        text
          .setPlaceholder("Enter your GitHub personal access token")
          .setValue(this.tempSettings!.githubToken)
          .onChange((value) => {
            this.tempSettings!.githubToken = value
            this.updateDirtyState()
          })
      })

    new Setting(set)
      .setName("Connection check")
      .setDesc("Checks repository and branch access plus existing V4 configuration and HEAD metadata. Read-only; does not verify write access, encrypted HEAD integrity or the passphrase.")
      .addButton(button => {
        this.connectionCheckButton = button
        button.setButtonText("Test GitHub connection")
          .setDisabled(this.connectionCheckBusy)
          .onClick(() => { void this.testGitHubConnection() })
      })
    this.connectionCheckMessageEl = set.createEl("p", {
      cls: "setting-item-description",
      text: this.connectionCheckResult || "Not checked. Run this before the first Sync.",
    })
  }

  private displayGitHubEncryptionSettings(set: HTMLElement): void {
    // ==========================================
    // Section 3: Encryption Settings
    // ==========================================
    new Setting(set)
      .setName("Encryption")
      .setHeading()

    new Setting(set)
      .setName("Encrypted sync")
      .setDesc("Encrypted mode hides directory names, filenames, extensions, and content behind stable opaque objects.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.encryptionMode === "encrypted").onChange((value) => {
          this.tempSettings!.encryptionMode = value ? "encrypted" : "plaintext"
          this.display()
        })
      )

    if (this.tempSettings!.encryptionMode === "encrypted") {
      new Setting(set)
        .setName("PBKDF2 iterations for new encrypted repositories")
        .setDesc("600,000 by default; maximum 1,200,000. Used only when initializing a NEW encrypted repository. Existing encrypted repositories always use their remote KDF settings. Changing this does NOT re-encrypt or migrate existing data.")
        .addSlider((slider) => slider
          .setLimits(V4_MIN_NEW_PBKDF2_ITERATIONS, V4_MAX_PBKDF2_ITERATIONS, 100_000)
          .setValue(this.tempSettings!.newVaultKdfIterations)
          .setDynamicTooltip()
          .onChange((value) => {
            this.tempSettings!.newVaultKdfIterations = value
            this.updateDirtyState()
          }))
      new Setting(set)
        .setName("Encryption passphrase")
        .setDesc("Enter the same passphrase on every device. Losing it means the encrypted repo cannot be decrypted.")
        .addText((text) => {
          text.inputEl.type = "password"
          text.setValue(this.tempSettings!.encryptionPassphrase).onChange((value) => {
            this.tempSettings!.encryptionPassphrase = value
            this.updateDirtyState()
          })
        })
    }

    new Setting(set)
      .setName("Create encrypted branch")
      .setDesc("Re-encryption Wizard preview. Requires an existing encrypted V4 branch and will ultimately create a frozen backup branch plus a newly encrypted orphan branch. Source and other devices remain unchanged. Publication is currently disabled until production safety gates pass.")
      .addButton((button) => button
        .setButtonText("Preview wizard")
        .onClick(() => this.plugin.openReencryptionWizard()))
  }

  display(): void {
    const { containerEl: set } = this

    const scrollTop = set.scrollTop
    set.empty()

    this.shown = true
    this.unsavedModal?.dismiss()
    if (!this.tempSettings) {
      this.tempSettings = JSON.parse(JSON.stringify(this.plugin.settings)) as PluginSettings
      // One that was saved while GitHub was in use has not been checked yet.
      this.repeatedPassphrase = this.tempSettings.storageProvider === "s3" ? this.tempSettings.s3EncryptionPassphrase : ""
    }

    this.bannerEl = set.createDiv({ cls: "github-sync-settings-banner" })
    this.updateDirtyState()
    this.displayOutsideChange(set)

    // ==========================================
    // Section 1: General Settings
    // ==========================================
    new Setting(set)
      .setName("Enable synchronization")
      .setDesc("After closing, your notes will not be synced.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.syncEnabled).onChange((value) => {
          this.tempSettings!.syncEnabled = value
          this.updateDirtyState()
        })
      )

    new Setting(set)
      .setName("Show sync status in status bar")
      .setDesc("Display real-time sync progress, last sync time, or errors in the Obsidian status bar. Disable (kill-switch) to save system resources.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.statusBarStatusEnabled).onChange((value) => {
          this.tempSettings!.statusBarStatusEnabled = value
          this.updateDirtyState()
        })
      )

    // ==========================================
    // Section 2: GitHub Connection Settings
    // ==========================================
    if (Platform.isDesktopApp) {
      set.createEl("p", { cls: "setting-item-description", text: V4_NETWORK_VAULT_WARNING })
    }

    const objectStorage = this.tempSettings!.storageProvider === "s3"
    new Setting(set)
      .setName("Storage")
      .setHeading()
    new Setting(set)
      .setName("Sync storage")
      .setDesc("Where the synced vault is kept. Each choice has its own remote copy: after switching, the next sync combines this vault with what is stored there and leaves the old copy unchanged.")
      .addDropdown(dropdown => dropdown
        .addOption("github", "GitHub repository")
        .addOption("s3", "S3-compatible storage (Supabase, Cloudflare R2, …)")
        .setValue(this.tempSettings!.storageProvider)
        .onChange(value => {
          const draft = this.tempSettings!
          draft.storageProvider = value === "s3" ? "s3" : "github"
          if (value === "s3" && !draft.s3Bucket && draft.s3Prefix === DEFAULT_SETTINGS.s3Prefix) {
            draft.s3Prefix = defaultStorageFolder(this.app.vault.getName())
          } else if (value !== "s3" && !draft.s3Bucket && draft.s3Prefix === defaultStorageFolder(this.app.vault.getName())) {
            // Only looking at the other choice is not a change.
            draft.s3Prefix = this.plugin.settings.s3Prefix
          }
          this.display()
        }))
    if (objectStorage) this.displayObjectStorageSettings(set)
    else this.displayGitHubSettings(set)

    new Setting(set)
      .setName("Device ID (this Obsidian vault)")
      .setDesc(`Identifies this device in sync history and conflict copies${objectStorage ? "" : "; it is not the GitHub repository name"}. New installs get a random ID. Keep a different ID on each device. Changing a saved ID resets local sync tracking on next Sync; change a copied Vault's ID before its first Sync, then keep it stable.`)
      .addText((text) =>
        text
          .setPlaceholder("Enter a device ID (e.g., laptop-notes)")
          .setValue(this.tempSettings!.vault)
          .onChange((value) => {
            this.tempSettings!.vault = value
            this.updateDirtyState()
          })
      )

    if (!objectStorage) this.displayGitHubEncryptionSettings(set)

    // ==========================================
    // Section 4: Manual & Force Operations
    // ==========================================
    new Setting(set)
      .setName("Manual sync and force")
      .setHeading()

    new Setting(set)
      .setName("Manual sync")
      .setDesc("Pull remote changes, resolve conflicts, then push only the required local changes.")
      .addButton((button) =>
        button.setButtonText("Sync now").onClick(() => {
          this.runSavedSettingsManualAction(() =>
            this.plugin.runSyncFromUi(() => this.plugin.v4Runtime.manualSync()))
        })
      )

    new Setting(set)
      .setName("Force push local to remote")
      .setDesc("Overwrite the remote state with this local vault.")
      .addButton((button) =>
        button
          .setWarning()
          .setButtonText("Force push")
          .onClick(() => this.runSavedSettingsManualAction(() => {
            void this.plugin.showForceConfirm("forcePush")
          }))
      )

    new Setting(set)
      .setName("Force pull remote to local")
      .setDesc("Overwrite this local vault with the remote state.")
      .addButton((button) =>
        button
          .setWarning()
          .setButtonText("Force pull")
          .onClick(() => this.runSavedSettingsManualAction(() => {
            void this.plugin.showForceConfirm("forcePull")
          }))
      )

    // ==========================================
    // Section 5: Automation & Exclusions
    // ==========================================
    new Setting(set)
      .setName("Automation and exclusions")
      .setHeading()

    new Setting(set)
      .setName("Sync when Obsidian opens")
      .setDesc("Run sync after the workspace is ready.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.syncOnStartup).onChange((value) => {
          this.tempSettings!.syncOnStartup = value
          this.updateDirtyState()
        })
      )

    new Setting(set)
      .setName("Sync when local files change")
      .setDesc("Sync when a local file is created, modified, deleted, or renamed.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.syncOnLocalChange).onChange((value) => {
          this.tempSettings!.syncOnLocalChange = value
          this.updateDirtyState()
        })
      )

    new Setting(set)
      .setName("Scheduled sync")
      .setDesc("Run sync repeatedly at the configured interval.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.scheduledSyncEnabled).onChange((value) => {
          this.tempSettings!.scheduledSyncEnabled = value
          this.display()
        })
      )

    if (this.tempSettings!.scheduledSyncEnabled) {
      new Setting(set)
        .setName("Scheduled sync interval")
        .setDesc("Interval in seconds between scheduled sync attempts (minimum 30 seconds).")
        .addText((text) =>
          text
            .setPlaceholder("300")
            .setValue(String(this.tempSettings!.scheduledSyncIntervalSeconds))
            .onChange((value) => {
              const seconds = Number(value)
              this.tempSettings!.scheduledSyncIntervalSeconds =
                Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 300
              this.updateDirtyState()
            })
        )
    }

    new Setting(set)
      .setName("Regex of path to ignore")
      .setDesc(
        "One regex per line, matched against plaintext vault paths before encryption. Examples: ^Archive/ ignores a folder, (^|/)\\.DS_Store$ ignores .DS_Store, \\.tmp$ ignores .tmp files."
      )
      .addTextArea((text) =>
        text
          .setPlaceholder("^Archive/\n(^|/)\\.DS_Store$\n\\.tmp$")
          .setValue(this.tempSettings!.ignorePathRegex)
          .onChange((value) => {
            this.tempSettings!.ignorePathRegex = value
            this.updateDirtyState()
          })
      )

    new Setting(set)
      .setName("Obsidian configuration")
      .setDesc("Hidden folders are not synced. This includes .obsidian with your settings, themes, plugins and bookmarks.")

    new Setting(set)
      .setName("Abort when too many files change")
      .setDesc("Abort any sync when changed logical files exceed this percentage (1–100). Use 0 to disable.")
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(this.tempSettings!.abortChangePercent))
          .onChange((value) => {
            const parsed = Number(value)
            this.tempSettings!.abortChangePercent = Number.isFinite(parsed)
              ? Math.max(0, Math.min(100, Math.floor(parsed)))
              : 0
            this.updateDirtyState()
          })
      )

    new Setting(set)
      .setName("File conflict policy")
      .setDesc("When both sides changed, keep this device's local file at its normal path and preserve the remote version as a conflict copy when Copy is selected.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("copy", "Copy (keep local, preserve remote copy)")
          .addOption("newer", "Newer")
          .addOption("merge", "Merge text")
          .addOption("ask", "Always ask")
          .setValue(this.tempSettings!.conflictPolicy)
          .onChange((value) => {
            this.tempSettings!.conflictPolicy = value as "copy" | "newer" | "merge" | "ask"
            this.updateDirtyState()
          })
      )

    // ==========================================
    // Section 6: Support & Debug
    // ==========================================
    new Setting(set)
      .setName("Support and debugging")
      .setHeading()

    new Setting(set)
      .setName("Verbose console logging")
      .setDesc("Log sync info, debug details, and warnings to the Obsidian developer console. Secrets are hidden before logging.")
      .addToggle((toggle) =>
        toggle.setValue(this.tempSettings!.consoleLoggingEnabled).onChange((value) => {
          this.tempSettings!.consoleLoggingEnabled = value
          this.updateDirtyState()
        })
      )

    const debugDiv = set.createDiv()
    debugDiv.addClass("obsidian-github-sync-multi-platform-settings-debug")

    const debugButton = debugDiv.createEl("button")
    debugButton.setText("Copy debug information")
    debugButton.onclick = async () => {
      await window.navigator.clipboard.writeText(
        JSON.stringify(
          createDebugPayload(
            this.plugin.settings as unknown as Record<string, unknown>,
            this.plugin.manifest.version
          ),
          null,
          4
        )
      )
      new Notice("Copy debug information to the clipboard, may contain sensitive information!")
    }

    if (Platform.isDesktopApp) {
      const info = debugDiv.createDiv()
      info.setText("Open the console with the shortcut key to see this plugin's logs and other plugin logs.")

      const keys = debugDiv.createDiv()
      keys.addClass("custom-shortcuts")
      if (Platform.isMacOS === true) {
        keys.createEl("kbd", { text: "Cmd (⌘) + option (⌥) + i" })
      } else {
        keys.createEl("kbd", { text: "Ctrl (⌃) + shift (⇧) + i" })
      }
    }

    const supportDiv = set.createDiv("github-sync-support-section")

    new Setting(supportDiv).setName("Donation").setHeading()

    supportDiv.createEl("p", {
      text: "If you like this plugin, please consider donating to support continued development."
    })

    const kofiLink = supportDiv.createEl("a", {
      href: "https://ko-fi.com/thiter",
    })
    const kofiImg = kofiLink.createEl("img", { cls: "kofi-img" })
    kofiImg.src = KofiImage
    set.scrollTop = scrollTop
  }
}
