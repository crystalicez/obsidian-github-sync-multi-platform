import { ItemView, Notice, TFile, WorkspaceLeaf, type EventRef } from "obsidian"
import type FastSync from "../main"
import { missingGitHubSyncConfigFields } from "../lib/sync-policy"
import { createV4HistoricalMarkdownCopy, v4HistorySaveProblem } from "../lib/v4/history-recovery"
import { V4_SYNC_STOPPED_GUIDANCE, v4FailureGuidance } from "../lib/v4/status"
import { V4ReencryptionSyncFencedError } from "../lib/v4/reencryption-sync-fence"
import { V4HistoryNotInitializedError, V4HistoryPreviewLimitError, type V4HistoryChange, type V4HistoryCommit, type V4HistoryService, type V4VersionPreview } from "../lib/v4/history-service"
import {
  formatV4Duration,
  formatV4PhaseLabel,
  formatV4PhaseTiming,
  middleTruncateV4Path,
  remainingV4Progress,
  type V4DirectionalProgress,
  type V4SyncProgressSnapshot,
} from "../lib/v4/progress"

import { formatLocalTime, remoteName } from "./format"
import { formatStorageSize } from "./storage-cleanup"

const CHANGE_LABELS: Record<V4HistoryChange["kind"], string> = { create: "Added", modify: "Changed", delete: "Deleted", rename: "Renamed" }

export const V4_SYNC_CENTER_VIEW = "github-sync-v4-center"

interface V4ViewRenderGeneration {
  open: number
  render: number
  settings: FastSync["settings"]
  githubClient: FastSync["githubClient"]
  runtime: FastSync["v4Runtime"]
}

export class V4SyncCenterView extends ItemView {
  private service: V4HistoryService | undefined
  private serviceSettings: FastSync["settings"] | undefined
  private serviceGithubClient: FastSync["githubClient"] | undefined
  private serviceRuntime: FastSync["v4Runtime"] | undefined
  private page = 1
  private selected: V4HistoryCommit | undefined
  private objectUrl: string | undefined
  private progressCard: HTMLElement | undefined
  private progressLive: HTMLElement | undefined
  private progressContext: HTMLElement | undefined
  private progressDetails: HTMLElement | undefined
  private progressTimings: HTMLElement | undefined
  private progressDiagnostics: HTMLElement | undefined
  private progressLifecycle: V4SyncProgressSnapshot["lifecycle"] | undefined
  private progressLiveSignature: string | undefined
  private progressContextSignature: string | undefined
  private progressDetailsSignature: string | undefined
  private progressTimingsSignature: string | undefined
  private progressDiagnosticsSignature: string | undefined
  private unsubscribeProgress: (() => void) | undefined
  private openGeneration = 0
  private renderGeneration = 0
  private historyListGeneration = 0
  private isOpen = false
  private historyMode: "commits" | "file" = "commits"
  private currentFilePath: string | undefined
  private fileOpenRef: EventRef | undefined
  private renameRef: EventRef | undefined
  private layout: HTMLElement | undefined
  /** The user is reading something from the list; a finished sync must not take it away. */
  private detailOpen = false
  private selectedRow: HTMLElement | undefined
  private newerNote: HTMLElement | undefined
  private syncButton: HTMLButtonElement | undefined
  private syncButtonText: string | undefined
  private observedSyncLifecycle: V4SyncProgressSnapshot["lifecycle"] | undefined

  constructor(leaf: WorkspaceLeaf, private readonly plugin: FastSync) { super(leaf) }
  getViewType(): string { return V4_SYNC_CENTER_VIEW }
  getDisplayText(): string { return "Sync Center" }
  override getIcon(): string { return "git-compare-arrows" }

  override async onOpen(): Promise<void> {
    this.isOpen = true
    this.openGeneration++
    this.renderGeneration++
    this.observedSyncLifecycle = undefined
    this.unsubscribeProgress?.()
    this.unsubscribeProgress = this.plugin.v4Runtime.subscribeProgress(snapshot => {
      const previous = this.observedSyncLifecycle
      this.observedSyncLifecycle = snapshot.lifecycle
      this.renderProgressCard(snapshot)
      if ((previous === "active" || previous === "waiting")
        && (snapshot.lifecycle === "success" || snapshot.lifecycle === "no-change") && this.isOpen) {
        if (this.detailOpen || this.page > 1) {
          if (snapshot.lifecycle === "success") this.newerNote?.setText("A sync finished after this list was loaded. Select Refresh history to see it.")
        } else if (this.historyMode === "file") void this.renderFileMode()
        else void this.renderCommitMode()
      }
    })
    if (this.fileOpenRef) this.app.workspace.offref(this.fileOpenRef)
    this.fileOpenRef = this.app.workspace.on?.("file-open", () => this.refreshFileHistoryForActivePathChange())
    if (this.renameRef) this.app.vault?.offref(this.renameRef)
    this.renameRef = this.app.vault?.on("rename", () => this.refreshFileHistoryForActivePathChange())
    await this.renderCommitMode()
  }
  override async onClose(): Promise<void> {
    this.isOpen = false
    this.openGeneration++
    this.renderGeneration++
    this.unsubscribeProgress?.()
    this.unsubscribeProgress = undefined
    if (this.fileOpenRef) this.app.workspace.offref(this.fileOpenRef)
    this.fileOpenRef = undefined
    if (this.renameRef) this.app.vault?.offref(this.renameRef)
    this.renameRef = undefined
    this.currentFilePath = undefined
    this.clearProgressElements()
    this.releaseObjectUrl()
    this.clearHistoryService()
    this.selected = undefined
    this.observedSyncLifecycle = undefined
  }

  onSettingsSaved(): void {
    this.clearHistoryService()
    this.selected = undefined
    this.page = 1
    this.renderGeneration++
    this.releaseObjectUrl()
    if (this.isOpen) {
      if (this.historyMode === "file") void this.renderFileMode()
      else void this.renderCommitMode()
    }
  }

  private refreshFileHistoryForActivePathChange(): void {
    if (!this.isOpen || this.historyMode !== "file") return
    if (this.app.workspace.getActiveFile()?.path !== this.currentFilePath) void this.renderFileMode()
  }

  private beginRender(): V4ViewRenderGeneration | undefined {
    if (!this.isOpen) return undefined
    return {
      open: this.openGeneration,
      render: ++this.renderGeneration,
      settings: this.plugin.settings,
      githubClient: this.plugin.githubClient,
      runtime: this.plugin.v4Runtime,
    }
  }

  private isCurrent(generation: V4ViewRenderGeneration): boolean {
    return this.isOpen
      && generation.open === this.openGeneration
      && generation.render === this.renderGeneration
      && generation.settings === this.plugin.settings
      && generation.githubClient === this.plugin.githubClient
      && generation.runtime === this.plugin.v4Runtime
  }

  private clearHistoryService(): void {
    this.service = undefined
    this.serviceSettings = undefined
    this.serviceGithubClient = undefined
    this.serviceRuntime = undefined
  }

  private async ensureService(): Promise<V4HistoryService> {
    const settings = this.plugin.settings
    const githubClient = this.plugin.githubClient
    const runtime = this.plugin.v4Runtime
    if (this.service && this.serviceSettings === settings
      && this.serviceGithubClient === githubClient && this.serviceRuntime === runtime) {
      return this.service
    }
    this.clearHistoryService()
    const service = await runtime.createHistoryService()
    if (this.plugin.settings !== settings || this.plugin.githubClient !== githubClient
      || this.plugin.v4Runtime !== runtime) throw new Error("GitHub Settings changed while history was loading.")
    this.service = service
    this.serviceSettings = settings
    this.serviceGithubClient = githubClient
    this.serviceRuntime = runtime
    this.selected = undefined
    this.page = 1
    return service
  }

  private shell(title: string): { body: HTMLElement; detail: HTMLElement } {
    this.releaseObjectUrl()
    this.contentEl.empty()
    this.contentEl.addClass("github-sync-center")
    const header = this.contentEl.createDiv({ cls: "github-sync-center__header" })
    header.createEl("h3", { text: title })
    const actions = header.createDiv({ cls: "github-sync-center__actions" })
    actions.createEl("button", { text: "Commits" }).onclick = () => void this.renderCommitMode()
    actions.createEl("button", { text: "Current file" }).onclick = () => void this.renderFileMode()
    this.clearProgressElements()
    const sync = this.syncButton = actions.createEl("button", { text: "Sync now", cls: "mod-cta" })
    this.syncButtonText = "Sync now"
    sync.onclick = () => {
      if (this.syncButtonText === "Sync now") this.plugin.runManualSyncFromUi()
      else if (this.plugin.v4Runtime.cancelSync()) {
        sync.disabled = true
        sync.setText("Stopping…")
      }
    }
    this.progressCard = this.contentEl.createDiv({ cls: "github-sync-center__progress" })
    const progressHeading = this.progressCard.createDiv({ cls: "github-sync-center__progress-heading" })
    this.progressLive = progressHeading.createEl("strong")
    this.progressLive.setAttribute("role", "status")
    this.progressLive.setAttribute("aria-live", "polite")
    this.progressLive.setAttribute("aria-atomic", "true")
    this.progressContext = progressHeading.createEl("span", { cls: "github-sync-center__muted" })
    this.progressDetails = this.progressCard.createDiv()
    const technical = this.progressCard.createEl("details", { cls: "github-sync-center__technical" })
    technical.createEl("summary", { text: "Technical details" })
    this.progressTimings = technical.createDiv()
    this.progressDiagnostics = technical.createDiv()
    this.renderProgressCard(this.plugin.v4Runtime.progressSnapshot)
    this.detailOpen = false
    const layout = this.layout = this.contentEl.createDiv({ cls: "github-sync-center__layout" })
    const body = layout.createDiv({ cls: "github-sync-center__master" })
    const pane = layout.createDiv({ cls: "github-sync-center__detail" })
    // Shown only where the list and the detail do not fit side by side.
    pane.createEl("button", { text: "Back to list", cls: "github-sync-center__back" }).onclick = () => {
      this.detailOpen = false
      layout.removeClass("is-detail-open")
    }
    return { body, detail: pane.createDiv() }
  }

  private openDetail(row?: HTMLElement): void {
    this.detailOpen = true
    this.layout?.addClass("is-detail-open")
    if (!row) return
    this.selectedRow?.removeClass("is-selected")
    row.addClass("is-selected")
    this.selectedRow = row
  }

  private renderProgressCard(snapshot: V4SyncProgressSnapshot): void {
    const card = this.progressCard
    const live = this.progressLive
    const contextElement = this.progressContext
    const details = this.progressDetails
    const timingsElement = this.progressTimings
    const diagnosticsElement = this.progressDiagnostics
    if (!card || !live || !contextElement || !details || !timingsElement || !diagnosticsElement) return

    if (snapshot.lifecycle !== this.progressLifecycle) {
      if (this.progressLifecycle) card.removeClass(`is-${this.progressLifecycle}`)
      card.addClass(`is-${snapshot.lifecycle}`)
      this.progressLifecycle = snapshot.lifecycle
    }

    const action = snapshot.lifecycle !== "active" || snapshot.phase === "debouncing" ? "Sync now"
      : !snapshot.finishing ? "Stop sync"
        : `Finishing ${snapshot.operation === "forcePush" ? "force push" : snapshot.operation === "forcePull" ? "force pull" : "sync"}`
    if (this.syncButton && action !== this.syncButtonText) {
      this.syncButtonText = action
      this.syncButton.disabled = !!snapshot.finishing && action !== "Sync now"
      this.syncButton.setText(action)
    }

    const heading = this.progressHeading(snapshot)
    const liveSignature = `${snapshot.lifecycle}\u0000${snapshot.phase ?? ""}\u0000${heading}`
    if (liveSignature !== this.progressLiveSignature) {
      live.setText(heading)
      this.progressLiveSignature = liveSignature
    }
    const context = [
      snapshot.operation && this.operationLabel(snapshot.operation),
      snapshot.trigger && this.triggerLabel(snapshot.trigger),
      snapshot.attempt > 0 && `Attempt ${snapshot.attempt}`,
    ].filter((value): value is string => Boolean(value))
    const contextText = context.join(" · ")
    if (contextText !== this.progressContextSignature) {
      contextElement.setText(contextText)
      this.progressContextSignature = contextText
    }

    const detailsSignature = JSON.stringify({
      lifecycle: snapshot.lifecycle,
      currentPath: snapshot.currentPath,
      pull: snapshot.pull,
      push: snapshot.push,
      lastSyncTime: snapshot.lastSyncTime,
      errorMessage: snapshot.errorMessage,
      failurePhase: snapshot.failurePhase,
      failurePath: snapshot.failurePath,
      willRetry: snapshot.willRetry,
      automaticSyncOff: snapshot.automaticSyncOff,
    })
    if (detailsSignature !== this.progressDetailsSignature) {
      details.empty()
      this.renderProgressDetails(details, snapshot)
      this.progressDetailsSignature = detailsSignature
    }

    const timingRows = snapshot.totalElapsedMs > 0 || snapshot.timings.length > 0
      ? [
          ["Total", formatV4Duration(snapshot.totalElapsedMs), true] as const,
          ...snapshot.timings.map(timing => {
            const phaseLabel = formatV4PhaseLabel(timing.phase)
            const label = timing.phase === "encrypting" ? "Encryption" : phaseLabel
            return [label, formatV4PhaseTiming(timing).slice(phaseLabel.length + 1), false] as const
          }),
        ]
      : []
    const timingsSignature = JSON.stringify(timingRows)
    if (timingsSignature !== this.progressTimingsSignature) {
      timingsElement.empty()
      for (const [label, duration, total] of timingRows) this.renderTiming(timingsElement, label, duration, total)
      this.progressTimingsSignature = timingsSignature
    }
    const diagnosticsSignature = JSON.stringify(snapshot.diagnostics
      ? [snapshot.diagnostics, snapshot.totalElapsedMs]
      : null)
    if (diagnosticsSignature !== this.progressDiagnosticsSignature) {
      diagnosticsElement.empty()
      if (snapshot.diagnostics) this.renderDiagnostics(diagnosticsElement, snapshot)
      this.progressDiagnosticsSignature = diagnosticsSignature
    }
  }

  private renderDiagnostics(container: HTMLElement, snapshot: V4SyncProgressSnapshot): void {
    const d = snapshot.diagnostics
    if (!d) return
    const bytes = formatStorageSize
    const rate = (count: number) => snapshot.totalElapsedMs > 0
      ? `${bytes(count * 1000 / snapshot.totalElapsedMs)}/s` : "not measured"
    this.renderTiming(container, "Uploaded", `${bytes(d.uploadBytes)} · run avg ${rate(d.uploadBytes)}`)
    this.renderTiming(container, "Downloaded", `${bytes(d.downloadBytes)} · run avg ${rate(d.downloadBytes)}`)
    this.renderTiming(container, "Requests", `${d.apiRequests} requests · ${d.apiFailures} network/server errors · ${formatV4Duration(d.apiLatencyMs)} cumulative latency`)
    this.renderTiming(container, "Requests in progress", `${d.inFlightApiRequests} requests · oldest ${Math.round(d.oldestInFlightApiMs)}ms`)
    this.renderTiming(container, "Peak memory", d.peakRendererRssBytes === undefined ? "unavailable" : bytes(d.peakRendererRssBytes))
    this.renderTiming(container, "Hashing", d.hashingMs === undefined ? "not measured" : formatV4Duration(d.hashingMs))
    this.renderTiming(container, "Encryption", d.encryptionMs === undefined ? "not measured" : formatV4Duration(d.encryptionMs))
    this.renderTiming(container, "Decryption", d.decryptionMs === undefined ? "not measured" : formatV4Duration(d.decryptionMs))
  }

  private renderProgressDetails(container: HTMLElement, snapshot: V4SyncProgressSnapshot): void {
    if (snapshot.lifecycle === "failed") {
      const failure = container.createDiv({ cls: "github-sync-center__failure" })
      if (snapshot.failurePhase) failure.createDiv({ text: `Failed phase: ${formatV4PhaseLabel(snapshot.failurePhase)}` })
      if (snapshot.failurePath) this.renderPath(failure, snapshot.failurePath, "Failed path")
      if (snapshot.errorMessage) failure.createDiv({ text: `Error: ${snapshot.errorMessage}`, cls: "github-sync-center__error" })
      failure.createDiv({ text: v4FailureGuidance(snapshot), cls: "github-sync-center__muted" })
    }

    if (snapshot.lifecycle === "stopped") container.createDiv({ text: V4_SYNC_STOPPED_GUIDANCE, cls: "github-sync-center__muted" })

    if (snapshot.lifecycle !== "idle") {
      const directions = container.createDiv({ cls: "github-sync-center__progress-directions" })
      this.renderDirection(directions, "Pull", snapshot.pull)
      this.renderDirection(directions, "Push", snapshot.push)
    }

    if (snapshot.currentPath && (snapshot.lifecycle !== "failed" || snapshot.currentPath !== snapshot.failurePath)) {
      this.renderPath(container, snapshot.currentPath)
    }

    if (snapshot.lastSyncTime > 0) {
      container.createDiv({ text: `Last sync: ${formatLocalTime(snapshot.lastSyncTime) ?? ""}`, cls: "github-sync-center__progress-completed github-sync-center__muted" })
    }
  }

  private clearProgressElements(): void {
    this.progressCard = undefined
    this.progressLive = undefined
    this.progressContext = undefined
    this.progressDetails = undefined
    this.progressTimings = undefined
    this.progressDiagnostics = undefined
    this.progressLifecycle = undefined
    this.progressLiveSignature = undefined
    this.progressContextSignature = undefined
    this.progressDetailsSignature = undefined
    this.progressTimingsSignature = undefined
    this.progressDiagnosticsSignature = undefined
    this.syncButton = undefined
    this.syncButtonText = undefined
    this.newerNote = undefined
    this.selectedRow = undefined
    this.layout = undefined
  }

  private renderTiming(container: HTMLElement, label: string, duration: string, total = false): void {
    const row = container.createDiv({ cls: `github-sync-center__timing${total ? " is-total" : ""}` })
    row.createEl("span", { text: label })
    row.createEl("span", { text: duration, cls: "github-sync-center__timing-duration" })
  }

  private progressHeading(snapshot: V4SyncProgressSnapshot): string {
    if (snapshot.lifecycle === "failed") return snapshot.automaticSyncOff ? "Failed" : snapshot.willRetry ? "Failed · Will retry" : "Failed · Auto-Sync paused"
    if (snapshot.lifecycle === "stopped") return "Stopped"
    if (snapshot.lifecycle === "success") return "Success"
    if (snapshot.lifecycle === "no-change") return "No changes"
    if (snapshot.lifecycle === "idle") return "Idle"
    return snapshot.phase ? formatV4PhaseLabel(snapshot.phase) : "Syncing"
  }

  private renderDirection(container: HTMLElement, label: string, progress: V4DirectionalProgress): void {
    const remaining = remainingV4Progress(progress)
    const count = progress.total === undefined ? `${progress.completed}/?` : `${progress.completed}/${progress.total}`
    const detail = remaining === undefined ? "total unknown" : `${remaining} remaining`
    const row = container.createDiv({ cls: "github-sync-center__progress-direction" })
    row.createEl("span", { text: `${label} ${count}`, cls: "github-sync-center__progress-count" })
    row.createEl("span", { text: detail, cls: "github-sync-center__muted" })
  }

  private renderPath(container: HTMLElement, fullPath: string, label = "Path"): void {
    const row = container.createDiv({ cls: "github-sync-center__progress-path-row" })
    row.createEl("span", { text: `${label}:`, cls: "github-sync-center__muted" })
    const path = row.createEl("span", {
      text: middleTruncateV4Path(fullPath, 72),
      cls: "github-sync-center__progress-path",
    })
    path.title = fullPath
  }

  private operationLabel(operation: V4SyncProgressSnapshot["operation"]): string {
    if (operation === "forcePush") return "Force push"
    if (operation === "forcePull") return "Force pull"
    return "Normal"
  }

  private triggerLabel(trigger: V4SyncProgressSnapshot["trigger"]): string {
    const labels = {
      manual: "Manual",
      startup: "Startup",
      scheduled: "Scheduled",
      localChange: "Local change",
      forcePush: "Force push",
      forcePull: "Force pull",
    } as const
    return trigger ? labels[trigger] : ""
  }

  private isHistoryListCurrent(generation: V4ViewRenderGeneration, listGeneration: number, mode: "commits" | "file"): boolean {
    return this.isOpen && this.historyMode === mode && this.historyListGeneration === listGeneration
      && generation.open === this.openGeneration
      && generation.settings === this.plugin.settings
      && generation.githubClient === this.plugin.githubClient
      && generation.runtime === this.plugin.v4Runtime
  }

  private appendHistoryRefresh(container: HTMLElement, generation: V4ViewRenderGeneration, listGeneration: number, retry = false): void {
    const mode = this.historyMode
    const button = container.createEl("button", { text: retry ? "Retry history" : "Refresh history" })
    button.onclick = () => {
      if (!this.isHistoryListCurrent(generation, listGeneration, mode)) return
      this.selected = undefined
      if (!retry) this.page = 1
      if (this.historyMode === "file") void this.renderFileMode()
      else void this.renderCommitMode()
    }
  }

  private async renderCommitMode(): Promise<void> {
    const generation = this.beginRender()
    if (!generation) return
    this.historyMode = "commits"
    const listGeneration = ++this.historyListGeneration
    const { body, detail } = this.shell("Commit history")
    if (this.showMissingHistoryConfiguration(body)) return
    body.createEl("p", { text: "Loading commits…", cls: "github-sync-center__muted" })
    try {
      const service = await this.ensureService()
      if (!this.isCurrent(generation)) return
      const page = await service.listCommits(this.page)
      if (!this.isCurrent(generation)) return
      body.empty()
      const pager = body.createDiv({ cls: "github-sync-center__pager" })
      this.appendHistoryRefresh(pager, generation, listGeneration)
      const previous = pager.createEl("button", { text: "Previous" })
      previous.disabled = this.page <= 1
      previous.onclick = () => {
        if (!this.isHistoryListCurrent(generation, listGeneration, "commits") || previous.disabled) return
        previous.disabled = true
        this.page--
        this.selected = undefined
        void this.renderCommitMode()
      }
      pager.createEl("span", { text: `Page ${this.page}` })
      const next = pager.createEl("button", { text: "Next" })
      next.disabled = !page.hasMore
      next.onclick = () => {
        if (!this.isHistoryListCurrent(generation, listGeneration, "commits") || next.disabled) return
        next.disabled = true
        this.page++
        this.selected = undefined
        void this.renderCommitMode()
      }
      this.newerNote = body.createDiv({ cls: "github-sync-center__muted" })
      if (page.items.length === 0) body.createEl("p", { text: "No commits found." })
      for (const commit of page.items) {
        const row = body.createEl("button", { cls: "github-sync-center__row" })
        const { title, note } = describeCommit(commit)
        row.createDiv({ text: title, cls: "github-sync-center__row-title" })
        row.createDiv({ text: note, cls: "github-sync-center__muted" })
        row.onclick = () => void this.renderCommitDetail(commit, detail, row)
      }
      if (this.selected) {
        await this.renderCommitDetail(this.selected, detail)
        if (!this.isCurrent(generation)) return
      }
      else detail.createEl("p", { text: "Select a commit to inspect its changes.", cls: "github-sync-center__muted" })
    } catch (error) {
      if (this.isCurrent(generation)) {
        this.renderError(body, error)
        this.appendHistoryRefresh(body, generation, listGeneration, true)
      }
    }
  }

  private async renderCommitDetail(commit: V4HistoryCommit, detail: HTMLElement, row?: HTMLElement): Promise<void> {
    const generation = this.beginRender()
    if (!generation) return
    this.selected = commit
    this.openDetail(row)
    this.releaseObjectUrl()
    detail.empty()
    detail.removeClass("is-file-open")
    const { title } = describeCommit(commit)
    detail.createEl("h4", { text: title })
    detail.createEl("p", { text: "Loading changes…", cls: "github-sync-center__muted" })
    try {
      const service = await this.ensureService()
      if (!this.isCurrent(generation)) return
      const changes = await service.getCommitChanges(commit)
      if (!this.isCurrent(generation)) return
      detail.empty()
      detail.createEl("h4", { text: title })
      detail.createEl("p", { text: `${changes.length} changed file${changes.length === 1 ? "" : "s"}`, cls: "github-sync-center__muted" })
      // One at a time: below a long list the preview would be out of sight.
      const list = detail.createDiv({ cls: "github-sync-center__changes" })
      const file = detail.createDiv({ cls: "github-sync-center__file" })
      const back = file.createEl("button", { text: "Back to changes" })
      const preview = file.createDiv({ cls: "github-sync-center__preview" })
      let shown: HTMLElement | undefined
      back.onclick = () => {
        detail.removeClass("is-file-open")
        shown?.focus()
      }
      for (const change of changes) {
        const row = list.createEl("button", { cls: "github-sync-center__change" })
        row.createEl("span", { text: CHANGE_LABELS[change.kind], cls: "github-sync-center__badge" })
        row.createEl("span", { text: change.previousPath ? `${change.previousPath} → ${change.path}` : change.path })
        row.onclick = () => {
          shown?.removeClass("is-selected")
          row.addClass("is-selected")
          shown = row
          detail.addClass("is-file-open")
          back.focus()
          void this.renderPreview(commit, change, preview)
        }
      }
    } catch (error) { if (this.isCurrent(generation)) this.renderError(detail, error) }
  }

  private async renderFileMode(): Promise<void> {
    const generation = this.beginRender()
    if (!generation) return
    this.historyMode = "file"
    const listGeneration = ++this.historyListGeneration
    const active = this.app.workspace.getActiveFile()
    this.currentFilePath = active?.path
    const { body, detail } = this.shell(active ? `Versions of ${active.path}` : "File versions")
    if (!active) { body.createEl("p", { text: "Open a file to view its versions." }); return }
    if (this.showMissingHistoryConfiguration(body)) return
    body.createEl("p", { text: "Loading versions…", cls: "github-sync-center__muted" })
    try {
      const fileId = await this.plugin.v4Runtime.fileIdForPath(active.path)
      if (!this.isCurrent(generation)) return
      if (!fileId) { body.empty(); body.createEl("p", { text: "This file has not been synced yet." }); return }
      const service = await this.ensureService()
      if (!this.isCurrent(generation)) return
      const versions = await service.getFileVersions(fileId, 20, () => this.isCurrent(generation))
      if (!this.isCurrent(generation)) return
      body.empty()
      this.appendHistoryRefresh(body.createDiv({ cls: "github-sync-center__pager" }), generation, listGeneration)
      this.newerNote = body.createDiv({ cls: "github-sync-center__muted" })
      for (const version of [...versions].reverse()) {
        const row = body.createEl("button", { cls: "github-sync-center__row" })
        row.createDiv({ text: formatLocalTime(version.commit.authoredAt) ?? version.commit.sha.slice(0, 8), cls: "github-sync-center__row-title" })
        row.createDiv({ text: `${CHANGE_LABELS[version.change.kind]} · ${version.change.path}`, cls: "github-sync-center__muted" })
        row.onclick = () => {
          this.openDetail(row)
          void this.renderPreview(version.commit, version.change, detail)
        }
      }
      if (versions.length === 0) body.createEl("p", { text: "No versions found in the loaded history." })
    } catch (error) {
      if (this.isCurrent(generation)) {
        this.renderError(body, error)
        this.appendHistoryRefresh(body, generation, listGeneration, true)
      }
    }
  }

  private async renderPreview(commit: V4HistoryCommit, change: V4HistoryChange, container: HTMLElement): Promise<void> {
    const generation = this.beginRender()
    if (!generation) return
    this.releaseObjectUrl()
    container.empty()
    container.createEl("h4", { text: change.path })
    container.createEl("p", { text: "Loading preview…", cls: "github-sync-center__muted" })
    try {
      const service = await this.ensureService()
      if (!this.isCurrent(generation)) return
      const preview = await service.previewChange(commit, change)
      if (!this.isCurrent(generation)) return
      container.empty()
      container.createEl("h4", { text: change.path })
      this.appendPreview(container, preview, generation, commit, change)
    } catch (error) {
      if (!this.isCurrent(generation)) return
      if (!(error instanceof V4HistoryPreviewLimitError)) {
        this.renderError(container, error)
        return
      }
      container.empty()
      container.createEl("h4", { text: change.path })
      container.createEl("p", { text: "This version is too large to show here. The limit is 5 MiB. You can save it as a copy.", cls: "github-sync-center__muted" })
      this.appendSaveCopy(container.createDiv({ cls: "github-sync-center__actions" }), generation, commit, change)
    }
  }

  /** A link to a file that was moved or deleted meanwhile would create an empty note. */
  private async openSavedFile(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path)
    if (!(file instanceof TFile)) throw new Error("The saved file is not there any more.")
    await this.app.workspace.getLeaf("tab").openFile(file)
  }

  /** Saving continues when the user looks at something else, so its result is also a notice. */
  private appendSaveCopy(actions: HTMLElement, generation: V4ViewRenderGeneration, commit: V4HistoryCommit, change: V4HistoryChange): void {
    if (!change.after && !change.before) return
    const { v4Runtime: runtime } = this.plugin
    const save = actions.createEl("button", { text: "Save this version as a copy" })
    const status = actions.createEl("span", { cls: "github-sync-center__muted", attr: { role: "status" } })
    save.onclick = () => {
      if (save.disabled || !this.isCurrent(generation)) return
      save.disabled = true
      status.setText("Saving…")
      const controller = new AbortController()
      const cancel = actions.createEl("button", { text: "Cancel" })
      cancel.onclick = () => controller.abort()
      void (async () => {
        try {
          const service = await this.ensureService()
          const path = await runtime.saveHistoryVersion(service, commit, change, {
            signal: controller.signal,
            onProgress: (done, total) => status.setText(`Saving ${formatStorageSize(done)} of ${formatStorageSize(total)}`),
          })
          status.setText(`Saved as ${path}`)
          new Notice(`Sync Center: Saved as ${path}. The current file was not changed.`)
          actions.createEl("button", { text: "Open copy" }).onclick = () => {
            void this.openSavedFile(path).catch(() => new Notice(`Sync Center: Could not open ${path}. Look for it in the main folder of your vault.`))
          }
        } catch (error) {
          if (this.plugin.unloaded) return
          save.disabled = false
          // Other errors can contain text from the server.
          const message = controller.signal.aborted ? "Cancelled. Nothing was saved."
            : v4HistorySaveProblem(error)
              ?? `Could not save this version. Your files were not changed. Check the connection to ${remoteName(this.plugin.settings)} and try again.`
          status.setText(message)
          if (!controller.signal.aborted) new Notice(`Sync Center: ${message}`)
        } finally { cancel.remove() }
      })()
    }
  }

  private appendPreview(container: HTMLElement, preview: V4VersionPreview, generation: V4ViewRenderGeneration, commit: V4HistoryCommit, change: V4HistoryChange): void {
    this.releaseObjectUrl()
    if (preview.kind === "text") {
      const actions = container.createDiv({ cls: "github-sync-center__actions" })
      const copy = actions.createEl("button", { text: "Copy version text" })
      copy.onclick = () => {
        if (!this.isCurrent(generation)) return
        void (async () => {
          try {
            if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
              throw new Error("Clipboard is unavailable.")
            }
            await navigator.clipboard.writeText(preview.text)
            if (this.isCurrent(generation)) new Notice("Sync Center: Version text copied.")
          } catch {
            if (this.isCurrent(generation)) {
              new Notice("Sync Center: Could not copy version text. Select the preview text manually.")
            }
          }
        })()
      }
      if (/\.md$/iu.test(change.path)) {
        const restore = actions.createEl("button", { text: "Restore as new note" })
        let attempted = false
        restore.onclick = () => {
          if (attempted || !this.isCurrent(generation)) return
          attempted = true
          restore.disabled = true
          void (async () => {
            try {
              const path = await createV4HistoricalMarkdownCopy(this.app.vault, change.path, commit.sha, preview.bytes)
              if (this.isCurrent(generation)) {
                new Notice(`Sync Center: Recovered note saved as ${path}. Original note untouched.`)
                const open = actions.createEl("button", { text: "Open recovered note" })
                let opening = false
                open.onclick = () => {
                  if (opening || !this.isCurrent(generation)) return
                  opening = true
                  open.disabled = true
                  void (async () => {
                    try {
                      await this.openSavedFile(path)
                    } catch {
                      if (this.isCurrent(generation)) {
                        opening = false
                        open.disabled = false
                        new Notice("Sync Center: Could not open recovered note. Find the saved file in the Vault file explorer.")
                      }
                    }
                  })()
                }
              }
            } catch {
              if (this.isCurrent(generation)) {
                new Notice("Sync Center: Could not confirm recovery. Check the Vault for a recovered note before reopening the preview to retry.")
              }
            }
          })()
        }
      } else this.appendSaveCopy(actions, generation, commit, change)
      container.createEl("pre", { text: preview.text, cls: "github-sync-center__text-preview" })
      return
    }
    if (preview.kind === "image") {
      this.appendSaveCopy(container.createDiv({ cls: "github-sync-center__actions" }), generation, commit, change)
      this.objectUrl = URL.createObjectURL(new Blob([preview.bytes as BlobPart], { type: preview.mime }))
      container.createEl("img", { attr: { src: this.objectUrl, alt: "Historical version preview" } })
      return
    }
    if (/\.md$/iu.test(change.path)) {
      container.createEl("p", {
        text: "This Markdown version is not readable as UTF-8, so its text cannot be shown or copied.",
        cls: "github-sync-center__muted",
      })
    } else container.createEl("p", { text: `No preview for this file type · ${formatStorageSize(preview.bytes.byteLength)}` })
    this.appendSaveCopy(container.createDiv({ cls: "github-sync-center__actions" }), generation, commit, change)
  }

  private showMissingHistoryConfiguration(container: HTMLElement): boolean {
    const missing = missingGitHubSyncConfigFields(this.plugin.settings)
    if (missing.length === 0) return false
    const objectStorage = this.plugin.settings.storageProvider === "s3"
    container.empty()
    container.createEl("p", {
      // Use fixed policy field labels only. Never display credentials or unsaved drafts.
      text: `Sync is not configured. Open Obsidian Settings → Encrypted GitHub Sync (Multi-Platform), correct ${missing.join(", ")}, then Save changes. Sync Center will check the saved ${objectStorage ? "storage" : "branch"}.`,
      cls: "github-sync-center__muted",
    })
    return true
  }

  private releaseObjectUrl(): void { if (this.objectUrl) URL.revokeObjectURL(this.objectUrl); this.objectUrl = undefined }
  private renderError(container: HTMLElement, error: unknown): void {
    if (error instanceof V4ReencryptionSyncFencedError) {
      container.empty()
      container.createEl("p", {
        text: "Current file history is unavailable while the migration Index or local route cannot be verified. Keep the recovery files and both keys. Review Re-encryption Recovery before retrying; do not Force Sync to repair history.",
        cls: "github-sync-center__muted",
      })
      return
    }
    if (error instanceof V4HistoryNotInitializedError) {
      container.empty()
      container.createEl("p", {
        text: this.plugin.settings.storageProvider === "s3"
          ? "Nothing was synced to this storage folder yet. Select Sync now to start."
          : "No V4 Sync history on this branch yet. If this is a new empty branch, select Sync now to initialize it. If this branch already has existing files or unrelated history, use a new empty branch in Settings.",
        cls: "github-sync-center__muted",
      })
      return
    }
    // External history adapters can throw arbitrary values or credential-bearing errors.
    const message = `Could not load history. Check the ${this.plugin.settings.storageProvider === "s3" ? "storage" : "GitHub"} connection and retry using Commits or Current file.`
    container.empty()
    container.createEl("p", { text: message, cls: "github-sync-center__error" })
    new Notice(`Sync Center: ${message}`)
  }
}

function describeCommit(commit: V4HistoryCommit): { title: string; note: string } {
  const time = formatLocalTime(commit.authoredAt) ?? commit.sha.slice(0, 8)
  const message = commit.message.split("\n", 1)[0] ?? ""
  // The plugin's own message only holds an internal ID.
  return message.startsWith("obsidian-sync-v4:")
    ? { title: time, note: "Sync" }
    : { title: message, note: `${commit.source === "plugin" ? "Sync" : "Made outside this plugin"} · ${time}` }
}
