import { ElementStub, setRequestUrlHandler, TFile, TFolder } from "obsidian"
import FastSync from "../../src/main"
import { DEFAULT_SETTINGS } from "../../src/setting"
import { fetchTransport } from "../object-store/fake-s3"
import { enc, MemoryVault } from "../object-store/runtime-device"

const ID = "github-sync-test"
export const DATA_PATH = `.obsidian/plugins/${ID}/data.json`

type VaultEvent = (file: TFile | TFolder, oldPath?: string) => void

/** A vault folder that reports changes in the order Obsidian does. Two hosts can share one. */
export class HostVault extends MemoryVault {
  private readonly listeners = new Map<string, Set<VaultEvent>>()

  constructor() {
    super()
    Object.assign(this.adapter, { copy: async (from: string, to: string) => { this.data.set(to, this.data.get(from)!) } })
  }

  on(name: string, listener: VaultEvent): () => void {
    const listeners = this.listeners.get(name) ?? new Set()
    this.listeners.set(name, listeners.add(listener))
    return () => { listeners.delete(listener) }
  }
  private emit(name: string, file: TFile | TFolder, oldPath?: string): void {
    for (const listener of this.listeners.get(name) ?? []) listener(file, oldPath)
  }

  write(path: string, text: string): void {
    const event = this.files.has(path) ? "modify" : "create"
    this.set(path, enc(text))
    this.emit(event, this.files.get(path)!)
  }
  remove(path: string): void {
    const file = this.files.get(path)!
    this.delete(path)
    this.emit("delete", file)
  }
  rename(from: string, to: string): void {
    this.move(from, to)
    this.emit("rename", this.files.get(to)!, from)
  }
  /** First the folder, then at once every folder and file inside it. */
  renameFolder(from: string, to: string): void {
    const inside = [...this.files.keys()].filter(path => path.startsWith(`${from}/`))
    for (const path of inside) this.move(path, to + path.slice(from.length))
    const folders = new Set<string>()
    for (const path of inside) {
      for (let end = path.lastIndexOf("/"); end > from.length; end = path.lastIndexOf("/", end - 1)) folders.add(path.slice(0, end))
    }
    this.emit("rename", new TFolder(to), from)
    for (const path of folders) this.emit("rename", new TFolder(to + path.slice(from.length)), path)
    for (const path of inside) this.emit("rename", this.files.get(to + path.slice(from.length))!, path)
  }
  private move(from: string, to: string): void {
    const file = this.files.get(from)!
    this.files.delete(from)
    this.bytes.set(to, this.bytes.get(from)!)
    this.bytes.delete(from)
    file.path = to
    this.files.set(to, file)
  }

  override async modifyBinary(file: TFile, value: ArrayBuffer): Promise<void> {
    await super.modifyBinary(file, value)
    this.emit("modify", file)
  }
  override async createBinary(path: string, value: ArrayBuffer): Promise<TFile> {
    const file = await super.createBinary(path, value)
    this.emit("create", file)
    return file
  }

  get text(): Record<string, string> {
    return Object.fromEntries([...this.bytes].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)] as const).sort(([a], [b]) => a < b ? -1 : 1))
  }
}

/** Stops waiting for real: the plugin's delays of seconds pass `factor` times faster until `restore`. */
export function speedUpTimers(factor = 20): () => void {
  const { setTimeout, setInterval } = globalThis
  const faster = (original: typeof setTimeout) => ((callback: () => void, delay = 0, ...rest: unknown[]) =>
    original(callback, delay / factor, ...rest as [])) as unknown as typeof setTimeout
  globalThis.setTimeout = Object.assign(faster(setTimeout), setTimeout)
  globalThis.setInterval = faster(setInterval as never) as never
  return () => { Object.assign(globalThis, { setTimeout, setInterval }) }
}

export interface HostOptions {
  vault?: HostVault
  settings?: Record<string, unknown>
}

/** One computer that runs the whole plugin, started by Obsidian's own calls. Its secrets and local storage stay on it. */
export class PluginHost {
  readonly vault: HostVault
  readonly secrets = new Map<string, string>()
  /** `undefined` models an Obsidian without this storage. */
  localStorage: Map<string, string> | undefined = new Map()
  /** Obsidian only logs a failed write and reports success. */
  failWrites = false
  offline = false
  requests = 0
  settingTab: unknown
  plugin!: FastSync & Record<string, any>
  private readonly domEvents = new Map<string, () => void>()
  private readonly workspaceEvents = new Map<string, () => void>()
  private openNote: string | undefined

  constructor(options: HostOptions = {}) {
    this.vault = options.vault ?? new HostVault()
    if (options.settings) this.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...DEFAULT_SETTINGS, ...options.settings } }))
  }

  /** Object storage that is already set up, with the credentials of this computer. */
  static storage(endpoint: string, settings: Record<string, unknown> = {}): PluginHost {
    const host = new PluginHost({ settings: {
      storageProvider: "s3", s3Endpoint: endpoint, s3Bucket: "vault", s3Prefix: "repo", s3AccessKeyId: "test", vault: "host",
      githubTokenSecretId: "github-token-1", encryptionPassphraseSecretId: "encryption-passphrase-1",
      s3SecretAccessKeySecretId: "storage-secret-1", s3EncryptionPassphraseSecretId: "storage-passphrase-1", ...settings,
    } })
    host.secrets.set("storage-secret-1", "test").set("storage-passphrase-1", "correct horse")
    return host
  }

  get data(): { settings: Record<string, any> } { return JSON.parse(this.vault.data.get(DATA_PATH) as string) }

  async start(): Promise<void> {
    setRequestUrlHandler(async options => {
      this.requests++
      if (this.offline) throw new Error("net::ERR_INTERNET_DISCONNECTED")
      const { body, ...response } = await fetchTransport(options as never)
      return { ...response, arrayBuffer: body }
    })
    const { vault } = this
    const registered: Array<() => void> = []
    this.plugin = new FastSync() as FastSync & Record<string, any>
    Object.assign(this.plugin, {
      manifest: { id: ID, dir: DATA_PATH.replace("/data.json", "") },
      app: {
        vault,
        workspace: {
          onLayoutReady: (callback: () => void) => callback(), getLeavesOfType: () => [],
          iterateAllLeaves: (callback: (leaf: unknown) => void) => { if (this.openNote) callback({ view: { file: { path: this.openNote } } }) },
          on: (name: string, callback: () => void) => {
            this.workspaceEvents.set(name, callback)
            return () => { this.workspaceEvents.delete(name) }
          },
        },
        fileManager: { trashFile: async (file: TFile) => vault.remove(file.path) },
        secretStorage: { getSecret: (id: string) => this.secrets.get(id) ?? null, setSecret: (id: string, value: string) => { this.secrets.set(id, value) } },
        loadLocalStorage: (key: string) => JSON.parse(this.localStorage!.get(key) ?? "null"),
        saveLocalStorage: (key: string, value: unknown) => {
          if (value === null) this.localStorage!.delete(key)
          else this.localStorage!.set(key, JSON.stringify(value))
        },
      },
      // Obsidian returns null for a missing file and undefined for one that it cannot read.
      loadData: async () => {
        const text = vault.data.get(DATA_PATH)
        if (text === undefined) return null
        try { return JSON.parse(text as string) } catch { return undefined }
      },
      saveData: async (value: unknown) => {
        if (!this.failWrites) vault.data.set(DATA_PATH, JSON.stringify(value))
      },
      addSettingTab: (tab: unknown) => { this.settingTab = tab }, registerView() {}, addCommand() {},
      addRibbonIcon: () => new ElementStub(), addStatusBarItem: () => new ElementStub(),
      register: (callback: () => void) => { registered.push(callback) },
      registerEvent: (callback: () => void) => { registered.push(callback) },
      registerDomEvent: (_target: unknown, name: string, callback: () => void) => { this.domEvents.set(name, callback) },
    })
    this.stop = () => {
      this.plugin.onunload()
      for (const callback of registered.splice(0)) callback()
    }
    await this.plugin.onload()
  }

  stop: () => void = () => {}
  async restart(): Promise<void> {
    this.stop()
    await this.start()
  }

  goOnline(): void {
    this.offline = false
    this.domEvents.get("online")!()
  }

  /** The tab shows this note now, or is closed. */
  show(path?: string): void {
    this.openNote = path
    this.workspaceEvents.get(path ? "file-open" : "layout-change")!()
  }

  get status(): string { return this.plugin.v4Runtime.progressSnapshot.lifecycle }
  get error(): string { return this.plugin.v4Runtime.progressSnapshot.errorMessage ?? "" }
}
