import { Modal, Platform, TFile } from "obsidian"
import { ObjectStoreRemote } from "../../src/lib/object-store/object-store-remote"
import { S3ObjectStore, type HttpTransport } from "../../src/lib/object-store/s3-store"
import { V4PluginRuntime } from "../../src/lib/v4/runtime"
import { V4TransportMetrics } from "../../src/lib/v4/transport-metrics"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

// The vault below only has the adapter calls of Obsidian mobile.
;(Platform as { isDesktopApp: boolean }).isDesktopApp = false

export const enc = (value: string): Uint8Array => new TextEncoder().encode(value)

// The test stub's constructor; Obsidian does not document one.
const newFile = (path: string, bytes: Uint8Array): TFile => new (TFile as unknown as new (path: string, bytes: Uint8Array) => TFile)(path, bytes)

/** In-memory Obsidian vault with the binary adapter calls that the mobile code path uses. */
class MemoryVault {
  configDir = ".obsidian"
  readonly bytes = new Map<string, Uint8Array>()
  readonly files = new Map<string, TFile>()
  readonly data = new Map<string, string | Uint8Array>()
  /** Notes whose content was read. */
  readonly reads: string[] = []
  mtime = 1

  readonly adapter = {
    read: async (path: string): Promise<string> => {
      const value = this.data.get(path)
      if (typeof value !== "string") throw new Error(`Missing ${path}`)
      return value
    },
    write: async (path: string, value: string): Promise<void> => { this.data.set(path, value) },
    exists: async (path: string): Promise<boolean> => this.data.has(path),
    mkdir: async (): Promise<void> => undefined,
    readBinary: async (path: string): Promise<ArrayBuffer> => {
      const value = this.data.get(path) ?? this.bytes.get(path)
      if (!(value instanceof Uint8Array)) throw new Error(`Missing ${path}`)
      if (this.bytes.has(path)) this.reads.push(path)
      return value.slice().buffer as ArrayBuffer
    },
    writeBinary: async (path: string, value: ArrayBuffer): Promise<void> => { this.data.set(path, new Uint8Array(value.slice(0))) },
    appendBinary: async (path: string, value: ArrayBuffer): Promise<void> => {
      this.data.set(path, new Uint8Array(Buffer.concat([this.data.get(path) as Uint8Array ?? new Uint8Array(), new Uint8Array(value)])))
    },
    remove: async (path: string): Promise<void> => { this.data.delete(path) },
  }

  set(path: string, bytes: Uint8Array): void {
    this.bytes.set(path, bytes.slice())
    const file = this.files.get(path) ?? newFile(path, bytes)
    file.stat = { size: bytes.byteLength, ctime: 0, mtime: ++this.mtime }
    this.files.set(path, file)
  }
  delete(path: string): void { this.bytes.delete(path); this.files.delete(path) }
  getFiles(): TFile[] { return [...this.files.values()] }
  getAbstractFileByPath(path: string): TFile | null { return this.files.get(path) ?? null }
  async readBinary(file: TFile): Promise<ArrayBuffer> { this.reads.push(file.path); return this.bytes.get(file.path)!.slice().buffer as ArrayBuffer }
  async modifyBinary(file: TFile, value: ArrayBuffer): Promise<void> { this.set(file.path, new Uint8Array(value)) }
  async createBinary(path: string, value: ArrayBuffer): Promise<TFile> { this.set(path, new Uint8Array(value)); return this.files.get(path)! }
  async createFolder(): Promise<void> {}
  /** Like Obsidian, this keeps the file object and its time. */
  async rename(file: TFile, to: string): Promise<void> {
    const bytes = this.bytes.get(file.path)!
    this.delete(file.path)
    file.path = to
    this.bytes.set(to, bytes)
    this.files.set(to, file)
  }
}

/** The user agrees to large deletions, which a manual sync asks about. */
export async function allowingDeletions(run: () => Promise<void>): Promise<void> {
  const { open } = Modal.prototype
  Modal.prototype.open = function () {
    const button = (this.contentEl as unknown as { findByText(text: string): { onclick(): void } | undefined }).findByText("Allow once")
    setTimeout(() => button?.onclick(), 0)
  }
  try { await run() } finally { Modal.prototype.open = open }
}

export interface DeviceOptions {
  passphrase?: string
  conflictPolicy?: "copy" | "merge" | "newer"
  now?: () => number
  transport?: HttpTransport
  /** Replaces the simulated server. */
  createStore?: () => S3ObjectStore
  /** Syncs with this GitHub client instead of object storage. */
  github?: object
  encryptionMode?: "plaintext" | "encrypted"
}

/** One device: the real plugin runtime over a real S3 client, with only Obsidian itself faked. */
export class Device {
  readonly vault = new MemoryVault()
  runtime!: V4PluginRuntime
  remote!: ObjectStoreRemote
  /** The store of the current session, for its request counters. */
  connection!: S3ObjectStore
  private plugin!: Record<string, any>

  constructor(private readonly server: Pick<FakeS3, "endpoint">, readonly name: string, private readonly options: DeviceOptions = {}) { this.restart() }

  store(transport: HttpTransport = this.options.transport ?? fetchTransport): S3ObjectStore {
    return new S3ObjectStore({
      endpoint: this.server.endpoint, bucket: "vault", region: "auto", prefix: "repo", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    }, transport, { sleep: async () => undefined })
  }

  /** Like closing and reopening Obsidian: only the vault and plugin files survive. */
  restart(passphrase = this.options.passphrase ?? "correct horse"): void {
    this.runtime?.dispose()
    const { vault } = this
    this.connection = this.options.createStore?.() ?? this.store()
    this.remote = new ObjectStoreRemote(this.connection, {
      passphrase, metrics: new V4TransportMetrics(), kdfIterations: 1_000, ...(this.options.now ? { now: this.options.now } : {}),
    })
    const ignored = new Set<string>()
    this.plugin = {
      settings: {
        syncEnabled: true, syncOnLocalChange: true, storageProvider: this.options.github ? "github" : "s3", s3Bucket: "vault", s3Prefix: "repo", s3Endpoint: this.server.endpoint, s3AccessKeyId: "test", s3SecretAccessKey: "test",
        githubOwner: "o", githubRepo: "r", githubBranch: "main", githubToken: "test", encryptionMode: this.options.encryptionMode ?? "encrypted", encryptionPassphrase: passphrase, s3EncryptionPassphrase: passphrase, newVaultKdfIterations: 600_000,
        ignorePathRegex: "", syncObsidianConfig: false, syncBookmarks: false, syncPlugins: false, conflictPolicy: this.options.conflictPolicy ?? "copy",
        abortChangePercent: 0, vault: this.name, consoleLoggingEnabled: false,
      },
      manifest: { id: "object-store-test" },
      app: { vault, fileManager: { trashFile: async (file: TFile) => vault.delete(file.path) } },
      githubClient: this.options.github ?? this.remote, isWatchEnabled: true, isSyncInProgress: false, ignoredFiles: ignored,
      addIgnoredFile: (path: string) => { ignored.add(path) }, removeIgnoredFile: (path: string) => { ignored.delete(path) }, enableWatch() {}, disableWatch() {},
    }
    this.runtime = new V4PluginRuntime(this.plugin as never)
  }

  /** What saving other storage settings does: a new client and new settings in the running plugin. */
  use(client: object, settings: Record<string, unknown>): void {
    this.plugin.settings = { ...this.plugin.settings, ...settings }
    this.plugin.githubClient = client
    this.runtime.credentialsChanged()
  }

  get error(): string { return this.runtime.progressSnapshot.errorMessage ?? "" }

  async sync(operation: "manualSync" | "forcePush" | "forcePull" = "manualSync"): Promise<string> {
    return (await this.runtime[operation]() as { status: string }).status
  }

  /** Fails the test with the runtime's own message instead of a bare status. */
  async mustSync(operation: "manualSync" | "forcePush" | "forcePull" = "manualSync"): Promise<void> {
    if (await this.sync(operation) !== "completed") throw new Error(`${this.name}: ${this.error}`)
  }

  write(path: string, value: string): void { this.vault.set(path, enc(value)); this.runtime.enqueueModify(path, this.vault.mtime) }
  remove(path: string): void { this.vault.delete(path); this.runtime.enqueueDelete(path) }
  rename(from: string, to: string): void {
    const bytes = this.vault.bytes.get(from)!
    this.vault.delete(from)
    this.vault.set(to, bytes)
    this.runtime.enqueueRename(from, to)
  }

  get text(): Record<string, string> {
    return Object.fromEntries([...this.vault.bytes].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)] as const).sort(([a], [b]) => a < b ? -1 : 1))
  }
}

export async function withServer(run: (server: FakeS3, device: (name: string, options?: DeviceOptions) => Device) => Promise<void>, now?: () => number): Promise<void> {
  const server = await startFakeS3(now ? { now } : {})
  const devices: Device[] = []
  try {
    await run(server, (name, options) => {
      const device = new Device(server, name, { ...(now ? { now } : {}), ...options })
      devices.push(device)
      return device
    })
  } finally {
    for (const device of devices) device.runtime.dispose()
    await server.close()
  }
}

/** Lets a test act on the write that publishes a generation. */
export const onPublish = (action: (send: () => ReturnType<HttpTransport>) => ReturnType<HttpTransport>): HttpTransport => request =>
  request.method === "PUT" && request.url.includes("/heads/") ? action(() => fetchTransport(request)) : fetchTransport(request)
