import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Modal, Notice, Platform, TFile, TFolder } from "obsidian"
import { ObjectStoreRemote } from "../../src/lib/object-store/object-store-remote"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { V4PluginRuntime } from "../../src/lib/v4/runtime"
import { V4TransportMetrics } from "../../src/lib/v4/transport-metrics"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

;(Platform as { isDesktopApp: boolean }).isDesktopApp = true

let lastWrite = Date.now() - 24 * 60 * 60 * 1000
const PLUGIN_ID = "desktop-test"
/** Where the runtime keeps its own files, inside the vault. */
export const PLUGIN_FOLDER = `.obsidian/plugins/${PLUGIN_ID}`

// The test stub's constructors; Obsidian does not document them.
const newFile = (at: string): TFile => new (TFile as unknown as new (at: string) => TFile)(at)
const newFolder = (at: string): TFolder => new (TFolder as unknown as new (at: string) => TFolder)(at)

/** A vault in a real folder. Obsidian's view of it is read from the disk again whenever it is asked for. */
export class DiskVault {
  configDir = ".obsidian"
  private readonly files = new Map<string, TFile>()
  /** Paths that Obsidian has not noticed yet. */
  readonly unnoticed = new Set<string>()

  constructor(readonly root: string) {}

  full(at: string): string { return path.join(this.root, at) }

  readonly adapter = {
    getFullPath: (at: string): string => this.full(at),
    read: async (at: string): Promise<string> => fs.readFileSync(this.full(at), "utf8"),
    write: async (at: string, value: string): Promise<void> => { fs.writeFileSync(this.full(at), value) },
    exists: async (at: string): Promise<boolean> => fs.existsSync(this.full(at)),
    mkdir: async (at: string): Promise<void> => { fs.mkdirSync(this.full(at), { recursive: true }) },
  }

  private list(folder: string): Array<TFile | TFolder> {
    return fs.readdirSync(this.full(folder), { withFileTypes: true }).filter(entry => !entry.name.startsWith(".")).flatMap(entry => {
      const at = folder ? `${folder}/${entry.name}` : entry.name
      const stat = fs.statSync(this.full(at), { throwIfNoEntry: false })
      if (!stat || this.unnoticed.has(at)) return []
      if (stat.isDirectory()) return [newFolder(at), ...this.list(at)]
      const file = this.files.get(at) ?? newFile(at)
      file.stat = { size: stat.size, ctime: 0, mtime: Math.round(stat.mtimeMs) }
      this.files.set(at, file)
      return [file]
    })
  }

  getFiles(): TFile[] { return this.list("").filter(entry => entry instanceof TFile) }
  getAbstractFileByPath(at: string): TFile | TFolder | null { return this.list("").find(entry => entry.path === at) ?? null }
}

export interface DesktopOptions {
  transport?: HttpTransport
  now?: () => number
  settings?: Record<string, unknown>
}

/** One computer: the real plugin runtime and its desktop file code on real files. */
export class DesktopDevice {
  readonly vault: DiskVault
  runtime!: V4PluginRuntime
  /** Path and text of everything that went to the trash. */
  readonly trashed: Array<[string, string]> = []
  beforeTrash?: (at: string) => void
  /** Path of a note that is open in the editor. */
  openNote?: string | undefined
  localStorage = new Map<string, unknown>()
  private plugin!: Record<string, any>
  private settings: Record<string, unknown>

  constructor(private readonly server: Pick<FakeS3, "endpoint">, readonly name: string, private readonly options: DesktopOptions = {}) {
    this.vault = new DiskVault(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sync-desktop-"))))
    this.settings = { ...options.settings }
    this.restart()
  }

  /** Like closing and opening Obsidian. */
  restart(): void {
    this.runtime?.dispose()
    const store = new S3ObjectStore({
      endpoint: this.server.endpoint, bucket: "vault", region: "auto", prefix: "repo", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    }, this.options.transport ?? fetchTransport, { sleep: async () => undefined })
    const remote = new ObjectStoreRemote(store, {
      passphrase: "correct horse", metrics: new V4TransportMetrics(), kdfIterations: 1_000, ...(this.options.now ? { now: this.options.now } : {}),
    })
    const ignored = new Set<string>()
    const { vault } = this
    this.plugin = {
      settings: {
        syncEnabled: true, syncOnLocalChange: true, storageProvider: "s3", s3Bucket: "vault", s3Prefix: "repo", s3Endpoint: this.server.endpoint, s3AccessKeyId: "test", s3SecretAccessKey: "test",
        githubOwner: "o", githubRepo: "r", githubBranch: "main", githubToken: "test", encryptionMode: "encrypted", encryptionPassphrase: "correct horse", s3EncryptionPassphrase: "correct horse", newVaultKdfIterations: 600_000,
        ignorePathRegex: "", syncObsidianConfig: false, syncBookmarks: false, syncPlugins: false, conflictPolicy: "copy", abortChangePercent: 0, vault: this.name, consoleLoggingEnabled: false,
        ...this.settings,
      },
      manifest: { id: PLUGIN_ID },
      app: {
        vault,
        fileManager: {
          trashFile: async (file: TFile) => {
            this.beforeTrash?.(file.path)
            this.trashed.push([file.path, fs.readFileSync(vault.full(file.path), "utf8")])
            fs.rmSync(vault.full(file.path))
          },
        },
        workspace: { iterateAllLeaves: (visit: (leaf: unknown) => void) => { if (this.openNote) visit({ view: { file: { path: this.openNote } } }) } },
        loadLocalStorage: (key: string): unknown => this.localStorage.get(key) ?? null,
        saveLocalStorage: (key: string, value: unknown): void => { this.localStorage.set(key, value) },
      },
      githubClient: remote, isWatchEnabled: true, isSyncInProgress: false, ignoredFiles: ignored,
      addIgnoredFile: (at: string) => { ignored.add(at) }, removeIgnoredFile: (at: string) => { ignored.delete(at) }, enableWatch() {}, disableWatch() {},
    }
    this.runtime = new V4PluginRuntime(this.plugin as never)
  }

  dispose(): void {
    this.runtime.dispose()
    fs.rmSync(this.vault.root, { recursive: true, force: true })
  }

  set(settings: Record<string, unknown>): void {
    Object.assign(this.settings, settings)
    this.plugin.settings = { ...this.plugin.settings, ...settings }
  }

  get error(): string { return this.runtime.progressSnapshot.errorMessage ?? "" }

  async sync(operation: "manualSync" | "scheduledSync" | "forcePush" | "forcePull" = "manualSync"): Promise<string> {
    // On a slow computer the timer can have started an automatic sync in the meantime.
    for (;;) {
      const { status } = await this.runtime[operation]() as { status: string }
      if (status !== "busy") return status
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  /** Fails the test with the runtime's own message instead of a bare status. */
  async mustSync(operation: "manualSync" | "forcePush" | "forcePull" = "manualSync"): Promise<void> {
    if (await this.sync(operation) !== "completed") throw new Error(`${this.name}: ${this.error}`)
  }

  /** Writes a file without telling the plugin, as another program does while Obsidian is closed. */
  put(at: string, value: string): void {
    fs.mkdirSync(path.dirname(this.vault.full(at)), { recursive: true })
    fs.writeFileSync(this.vault.full(at), value)
    // A test writes faster than a user. An edit in the same millisecond as the sync before it would go unnoticed.
    lastWrite++
    fs.utimesSync(this.vault.full(at), new Date(lastWrite), new Date(lastWrite))
  }

  write(at: string, value: string): void {
    this.put(at, value)
    this.runtime.enqueueModify(at, Date.now())
  }

  remove(at: string): void {
    fs.rmSync(this.vault.full(at))
    this.runtime.enqueueDelete(at)
  }

  rename(from: string, to: string): void {
    fs.mkdirSync(path.dirname(this.vault.full(to)), { recursive: true })
    fs.renameSync(this.vault.full(from), this.vault.full(to))
    this.runtime.enqueueRename(from, to)
  }

  /** Obsidian reports the folder and then every file in it. */
  renameFolder(from: string, to: string): void {
    const inside = Object.keys(this.text).filter(at => at.startsWith(`${from}/`))
    fs.mkdirSync(path.dirname(this.vault.full(to)), { recursive: true })
    fs.renameSync(this.vault.full(from), this.vault.full(to))
    this.runtime.enqueueFolderRename(from, to)
    for (const at of inside) this.runtime.enqueueRename(at, to + at.slice(from.length))
  }

  removeFolder(at: string): void {
    const inside = Object.keys(this.text).filter(file => file.startsWith(`${at}/`))
    fs.rmSync(this.vault.full(at), { recursive: true })
    for (const file of inside) this.runtime.enqueueDelete(file)
    this.runtime.enqueueFolderDelete(at)
  }

  /** Everything in the vault, with the spelling on disk. */
  get text(): Record<string, string> {
    return Object.fromEntries(this.vault.getFiles().map(file => [file.path, fs.readFileSync(this.vault.full(file.path), "utf8")] as const)
      .sort(([left], [right]) => left < right ? -1 : 1))
  }
}

export async function withDesktops(run: (device: (name: string, options?: DesktopOptions) => DesktopDevice, server: FakeS3) => Promise<void>): Promise<void> {
  const server = await startFakeS3()
  const devices: DesktopDevice[] = []
  try {
    await run((name, options) => {
      const device = new DesktopDevice(server, name, options)
      devices.push(device)
      return device
    }, server)
  } finally {
    for (const device of devices) device.dispose()
    await server.close()
  }
}

interface StubElement { flattenText(): string; findByText(text: string): { onclick?: () => void } | undefined; listeners: Map<string, () => void> }

/** The last dialog and the last notice, which the test stub of Obsidian records. */
export const lastDialog = (): { contentEl: StubElement } | undefined => (Modal as unknown as { lastCreated?: { contentEl: StubElement } }).lastCreated
export const dialogText = (): string => lastDialog()!.contentEl.flattenText()
export const pressInDialog = (button: string): void => {
  const found = lastDialog()!.contentEl.findByText(button)
  if (!found?.onclick) throw new Error(`No button ${button} in: ${dialogText()}`)
  found.onclick()
}
export const noticeMessages = (): string[] => (Notice as unknown as { messages: string[] }).messages
export const clickNotice = (): void => (Notice as unknown as { last: { messageEl: StubElement } }).last.messageEl.listeners.get("click")!()
