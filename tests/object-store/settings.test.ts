import assert from "node:assert/strict"
import test from "node:test"
import { Modal, modalButtons, resetModalTestState, setRequestUrlHandler } from "obsidian"
import { syncConsoleLog } from "../../src/lib/debug"
import { checkObjectStorage, createObjectStoreRemote, defaultStorageFolder, inspectObjectStorage } from "../../src/lib/object-store/settings"
import { assertPluginSettingsSavable } from "../../src/lib/plugin-settings-validation"
import { hasGitHubSyncConfig, missingGitHubSyncConfigFields } from "../../src/lib/sync-policy"
import FastSync from "../../src/main"
import { describeCleanup, formatStorageSize, StorageCleanupModal } from "../../src/views/storage-cleanup"
import { DEFAULT_SETTINGS, SettingTab, type PluginSettings } from "../../src/setting"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"
import { withServer } from "./runtime-device"

const SECRET = "storage-secret-that-must-stay-private"
const settingsFor = (endpoint = "https://project.storage.supabase.co/storage/v1/s3"): PluginSettings => ({
  ...DEFAULT_SETTINGS, storageProvider: "s3", s3Endpoint: endpoint, s3Bucket: "vault", s3AccessKeyId: "key-id", s3SecretAccessKey: SECRET,
  s3EncryptionPassphrase: "correct horse", vault: "device-a", newVaultKdfIterations: 600_000,
})

/** Obsidian's requestUrl, answered by the simulated S3 server. */
async function withRequestUrl(run: (server: FakeS3) => Promise<void>): Promise<void> {
  const server = await startFakeS3({ credentials: { "key-id": SECRET } })
  setRequestUrlHandler(async options => {
    const { status, headers, body } = await fetchTransport(options as never)
    return { status, headers, arrayBuffer: body }
  })
  try { await run(server) } finally {
    setRequestUrlHandler(null)
    await server.close()
  }
}

function pluginWith(persisted?: unknown) {
  const secrets = new Map<string, string>()
  const disk = { value: persisted as Record<string, any> | undefined }
  const plugin = new FastSync() as FastSync & Record<string, any>
  plugin.app = { vault: {}, secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => { secrets.set(id, value) } } } as never
  plugin.loadData = async () => disk.value ? structuredClone(disk.value) : null
  plugin.saveData = async (value: unknown) => { disk.value = structuredClone(value) as Record<string, any> }
  plugin.registerScheduledSync = () => {}
  plugin.updateRibbonIcon = () => {}
  plugin.createV4Runtime = () => ({ subscribeProgress: () => () => {}, dispose() {}, settingsSaveStarted() {}, settingsSaveFinished() {} }) as never
  return { plugin, secrets, disk }
}

test("the storage check tells what the folder already holds", () => withRequestUrl(async server => {
  const settings = settingsFor(server.endpoint)
  assert.deepEqual((await inspectObjectStorage(settings)).vault, undefined)
  const remote = createObjectStoreRemote(settings, { concurrency: 2, kdfIterations: 600_000 })
  const entries = await Promise.all(["data/ab/1.enc", "data/ab/2.enc", "head"].map(async name => ({
    path: `.obsidian-github-sync-v4/${name}`, mode: "100644" as const, type: "blob" as const, sha: await remote.createGitBlob(new TextEncoder().encode(name)),
  })))
  await remote.createGitRef(await remote.createGitCommit("sync", await remote.createGitTree(entries), []))
  const before = Date.now()
  const { message, usable, vault } = await inspectObjectStorage(settings)
  assert.equal(usable, true)
  assert.equal(vault?.files, 2)
  assert.ok(Math.abs(vault!.lastSyncAt! - before) < 60_000)
  assert.match(message, /opens the existing encrypted vault: 2 files, last synced .+both vaults will be combined/u)
  const wrong = await inspectObjectStorage({ ...settings, s3EncryptionPassphrase: "wrong" })
  assert.deepEqual([wrong.usable, wrong.vault], [false, undefined])
  assert.match(wrong.message, /passphrase is incorrect/u)
}))

test("each vault gets a storage folder of its own", () => {
  assert.equal(defaultStorageFolder("notes"), "obsidian-sync/notes")
  const names = ["Work Notes", "work notes", "work-notes", "งาน", "บ้าน", "..", "", "a/b", "x".repeat(100)]
  const folders = names.map(defaultStorageFolder)
  assert.equal(new Set(folders).size, names.length)
  for (const folder of folders) {
    assert.match(folder, /^obsidian-sync\/[a-z0-9-]{1,49}$/u)
    assert.deepEqual(missingGitHubSyncConfigFields({ ...settingsFor(), s3Prefix: folder }), [])
  }
  // The same vault on another device, whose file system may store the name in another Unicode form.
  assert.equal(defaultStorageFolder("Caf\u00e9"), defaultStorageFolder("Cafe\u0301"))
})

test("existing installations stay on GitHub", async () => {
  const { storageProvider: _provider, s3Region: _region, ...older } = { ...DEFAULT_SETTINGS, githubOwner: "o", githubRepo: "r", githubTokenSecretId: "t", encryptionPassphraseSecretId: "p" }
  const { plugin } = pluginWith({ settings: older })
  await plugin.loadSettings()
  assert.equal(plugin.settings.storageProvider, "github")
  assert.equal(missingGitHubSyncConfigFields(plugin.settings).includes("access key ID"), false)
})

test("the storage secret goes to secure storage, survives a restart and is replaced and cleared there", async () => {
  const { plugin, secrets, disk } = pluginWith()
  await plugin.loadSettings()
  await plugin.saveSettings({ ...settingsFor(), vault: plugin.settings.vault })
  const firstId = plugin.settings.s3SecretAccessKeySecretId
  assert.equal(secrets.get(firstId), SECRET)
  assert.doesNotMatch(JSON.stringify(disk.value), new RegExp(`${SECRET}|correct horse`, "u"))

  const next = pluginWith(disk.value)
  for (const [id, value] of secrets) next.secrets.set(id, value)
  await next.plugin.loadSettings()
  assert.equal(next.plugin.settings.s3SecretAccessKey, SECRET)
  assert.equal(hasGitHubSyncConfig(next.plugin.settings), true)

  await next.plugin.saveSettings({ ...next.plugin.settings, s3SecretAccessKey: "replacement" })
  const secondId = next.plugin.settings.s3SecretAccessKeySecretId
  assert.notEqual(secondId, firstId)
  assert.deepEqual([next.secrets.get(firstId), next.secrets.get(secondId)], ["", "replacement"])
  await next.plugin.saveSettings({ ...next.plugin.settings, s3SecretAccessKey: "" })
  assert.deepEqual([next.plugin.settings.s3SecretAccessKeySecretId, next.secrets.get(secondId)], ["", ""])
  assert.equal(hasGitHubSyncConfig(next.plugin.settings), false)
})

test("incomplete or unsafe object storage settings cannot sync", () => {
  assert.deepEqual(missingGitHubSyncConfigFields(settingsFor()), [])
  for (const [change, field] of [
    [{ s3Endpoint: "http://storage.example.com" }, "storage endpoint, bucket and folder"],
    [{ s3Bucket: "Not Valid" }, "storage endpoint, bucket and folder"],
    [{ s3Prefix: "../other" }, "storage endpoint, bucket and folder"],
    [{ s3AccessKeyId: " " }, "access key ID"],
    [{ s3SecretAccessKey: "" }, "secret access key"],
    [{ s3EncryptionPassphrase: "" }, "encryption passphrase"],
  ] as Array<[Partial<PluginSettings>, string]>) assert.deepEqual(missingGitHubSyncConfigFields({ ...settingsFor(), ...change }), [field])
  assert.doesNotThrow(() => assertPluginSettingsSavable(settingsFor()))
  // The mode of a GitHub repository, which object storage does not use.
  assert.deepEqual(missingGitHubSyncConfigFields({ ...settingsFor(), encryptionMode: "encrypted" }), [])
  assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), s3Endpoint: "nonsense" }), /endpoint/u)
  assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), storageProvider: "ftp" as never }), /storageProvider/u)
})

test("the settings page shows only the chosen provider's fields", () => {
  const tab = new SettingTab({} as never, { settings: settingsFor(), clipboardReadTip: "" } as never)
  tab.display()
  const text = (): string => tab.containerEl.flattenText()
  assert.match(text(), /Endpoint.*Bucket.*Folder.*Secret access key.*Encryption passphrase.*Test storage.*Keep old versions.*Review cleanup/su)
  assert.doesNotMatch(text(), /Repository owner|GitHub Connection Settings|Re-encrypt/u)
  tab.tempSettings!.storageProvider = "github"
  tab.display()
  assert.match(text(), /GitHub Connection Settings/u)
  assert.doesNotMatch(text(), /Test storage/u)
})

test("the storage check explains each failure without exposing credentials", () => withRequestUrl(async server => {
  const settings = settingsFor(server.endpoint)
  assert.match(await checkObjectStorage(settings), /works and is empty/u)
  assert.equal(server.objects.size, 0)
  await createObjectStoreRemote(settings, { concurrency: 3, kdfIterations: 600_000 }).v4Passphrase()
  assert.match(await checkObjectStorage(settings), /opens the existing/u)
  assert.match(await checkObjectStorage({ ...settings, s3EncryptionPassphrase: "wrong" }), /passphrase is incorrect/u)
  server.options.ignoreWriteConditions = true
  assert.match(await checkObjectStorage(settings), /Storage check failed/u)
  for (const [status, code, expected] of [[403, "SignatureDoesNotMatch", /secret access key/u], [403, "AccessDenied", /denied access/u], [404, "NoSuchBucket", /Bucket not found/u]] as const) {
    setRequestUrlHandler(async () => ({ status, headers: {}, arrayBuffer: new TextEncoder().encode(`<Error><Code>${code}</Code></Error>`).buffer }))
    assert.match(await checkObjectStorage(settings), expected)
  }
  setRequestUrlHandler(async () => { throw new Error(`net::ERR ${SECRET}`) })
  assert.equal(await checkObjectStorage(settings), "Storage check failed. Object storage could not be reached.")
}))

test("the number of days to keep must be a whole number of at least one", () => {
  assert.equal(DEFAULT_SETTINGS.s3HistoryDays, 30)
  for (const s3HistoryDays of [0, -1, 1.5, Number.NaN, "7"]) {
    assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), s3HistoryDays: s3HistoryDays as number }), /at least 1/u)
  }
  assert.doesNotThrow(() => assertPluginSettingsSavable({ ...settingsFor(), s3HistoryDays: 1 }))
})

test("storage is cleaned up only after the preview was confirmed", async () => {
  let time = Date.UTC(2026, 0, 1)
  await withServer(async (server, device) => {
    const a = device("a")
    for (let index = 0; index < 30; index++) a.write(`n${index}.md`, `${index}-`.repeat(5_000))
    await a.mustSync()
    const open = async (): Promise<{ text: string }> => {
      resetModalTestState()
      const plugin = { app: {}, isSyncInProgress: false }
      const modal = new StorageCleanupModal(plugin as never, a.remote, 7)
      modal.onOpen()
      const view = Modal.lastCreated as unknown as { contentEl: { flattenText(): string } }
      while (/Checking/u.test(view.contentEl.flattenText())) await new Promise(resolve => setTimeout(resolve, 5))
      return { get text() { return view.contentEl.flattenText() } }
    }
    assert.match((await open()).text, /Storage in use: .+ Nothing to clean up\. No saved version is older than 7 days/u)
    assert.deepEqual(modalButtons, [])

    for (let index = 1; index < 30; index++) a.remove(`n${index}.md`)
    await a.mustSync()
    time += 10 * 24 * 60 * 60 * 1000
    const objects = [...server.objects.keys()].sort()
    const view = await open()
    assert.match(view.text, /Freed now: .+ Removes 1 sync from history, replaced more than 7 days ago\. They cannot be restored/u)
    assert.match(view.text, /current version of every file is kept/u)
    assert.deepEqual(modalButtons.map(button => button.text), ["Cancel", "Clean up"])
    assert.deepEqual([...server.objects.keys()].sort(), objects)
    modalButtons[1]!.click()
    while (!/^Done/u.test(view.text)) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(objects.some(key => !server.objects.has(key)))
    await a.mustSync()
    const b = device("b")
    await b.mustSync()
    assert.deepEqual(b.text, a.text)

    server.objects.clear()
    assert.match((await open()).text, /Cleanup stopped\..+current files are unaffected/u)
  }, () => time)
})

test("cleanup descriptions state sizes and consequences", () => {
  assert.deepEqual([0, 1023, 1536, 200 * 1024 ** 2, 3 * 1024 ** 3].map(formatStorageSize), ["0 B", "1023 B", "1.5 KB", "200 MB", "3.0 GB"])
  const lines = describeCleanup({
    newestGeneration: 9, oldestRetainedGeneration: 9, expiredGenerations: [], objectKeys: [], storedBytes: 5e6, deletableBytes: 0, waitingBytes: 0,
    fragmentedBytes: 3e6, repackObjects: ["x"], repackBytes: 1e6, repackReclaimableBytes: 3e6,
  }, 1).join("\n")
  assert.match(lines, /Another 2\.9 MB can be freed by a cleanup in 1 day\. To prepare that, 977 KB/u)
  assert.doesNotMatch(lines, /cannot be restored/u)
})

test("debug logging hides the storage credentials", () => {
  const lines: string[] = []
  const original = console.info
  console.info = (...values: unknown[]) => { lines.push(JSON.stringify(values)) }
  try {
    syncConsoleLog({ ...settingsFor(), consoleLoggingEnabled: true }, "info", `sent ${SECRET}`, { s3SecretAccessKey: SECRET, note: SECRET })
  } finally { console.info = original }
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0]!, new RegExp(SECRET, "u"))
})

test("GitHub and object storage keep separate passphrases, and switching changes neither", async () => {
  const { plugin, secrets, disk } = pluginWith()
  await plugin.loadSettings()
  const save = async (change: Partial<PluginSettings>): Promise<void> => {
    await plugin.saveSettings({ ...plugin.settings, ...change })
    await plugin.loadSettings()
  }
  await save({ githubOwner: "o", githubRepo: "r", githubToken: "token", encryptionMode: "plaintext", encryptionPassphrase: "for github" })
  const { vault: _vault, encryptionPassphrase: _none, encryptionMode: _mode, ...storage } = settingsFor()
  await save({ ...storage, githubOwner: "o", githubRepo: "r", githubToken: "token", githubTokenSecretId: plugin.settings.githubTokenSecretId, encryptionPassphraseSecretId: plugin.settings.encryptionPassphraseSecretId })
  assert.equal(hasGitHubSyncConfig(plugin.settings), true)
  await save({ s3EncryptionPassphrase: "another" })
  await save({ storageProvider: "github" })
  assert.deepEqual([plugin.settings.encryptionMode, plugin.settings.encryptionPassphrase, plugin.settings.s3EncryptionPassphrase], ["plaintext", "for github", "another"])
  assert.deepEqual([...secrets.values()].filter(Boolean).sort(), ["another", "for github", SECRET, "token"].sort())
  assert.doesNotMatch(JSON.stringify(disk.value), /for github|another/u)
})

test("saving GitHub settings of an earlier version adds nothing for object storage", async () => {
  const { s3EncryptionPassphrase: _new, ...older } = DEFAULT_SETTINGS
  const { plugin, disk } = pluginWith({ settings: { ...older, vault: "device-a", githubOwner: "o", githubRepo: "r", githubTokenSecretId: "t", encryptionPassphraseSecretId: "p" } })
  await plugin.loadSettings()
  await plugin.saveSettings({ ...plugin.settings, statusBarStatusEnabled: false })
  assert.equal("s3EncryptionPassphraseSecretId" in disk.value!["settings"], false)
  // Choosing object storage without a passphrase must not pick up the one of GitHub.
  await plugin.saveSettings({ ...plugin.settings, ...settingsFor(), encryptionPassphrase: "for github", s3EncryptionPassphrase: "", githubTokenSecretId: plugin.settings.githubTokenSecretId, encryptionPassphraseSecretId: plugin.settings.encryptionPassphraseSecretId })
  await plugin.loadSettings()
  assert.deepEqual([plugin.settings.encryptionPassphrase, plugin.settings.s3EncryptionPassphrase], ["for github", ""])
})

test("the passphrase of the first object storage preview is carried over and kept for GitHub", async () => {
  const { s3EncryptionPassphrase: _new, githubToken: _token, encryptionPassphrase: _old, s3SecretAccessKey: _key, ...older } = settingsFor()
  const { plugin, secrets, disk } = pluginWith({ settings: { ...older, encryptionMode: "encrypted", githubTokenSecretId: "t", encryptionPassphraseSecretId: "p", s3SecretAccessKeySecretId: "s" } })
  secrets.set("p", "preview passphrase").set("s", SECRET)
  for (const persisted of [false, true]) {
    await plugin.loadSettings()
    assert.equal(plugin.settings.s3EncryptionPassphrase, "preview passphrase")
    assert.equal(hasGitHubSyncConfig(plugin.settings), true)
    // Startup can store settings that were only loaded.
    if (!persisted) await plugin.persistData()
  }
  await plugin.saveSettings({ ...plugin.settings, s3HistoryDays: 7 })
  await plugin.loadSettings()
  assert.deepEqual([plugin.settings.s3EncryptionPassphrase, plugin.settings.encryptionPassphrase], ["preview passphrase", "preview passphrase"])
  assert.notEqual(plugin.settings.s3EncryptionPassphraseSecretId, "p")
  // Clearing it later must not bring the GitHub one back.
  await plugin.saveSettings({ ...plugin.settings, s3EncryptionPassphrase: "" })
  await plugin.loadSettings()
  assert.deepEqual([plugin.settings.s3EncryptionPassphrase, secrets.get("p")], ["", "preview passphrase"])
  assert.doesNotMatch(JSON.stringify(disk.value), /preview passphrase/u)
})
