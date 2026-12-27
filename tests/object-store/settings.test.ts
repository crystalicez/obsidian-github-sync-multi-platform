import assert from "node:assert/strict"
import test from "node:test"
import { setRequestUrlHandler } from "obsidian"
import { syncConsoleLog } from "../../src/lib/debug"
import { checkObjectStorage, createObjectStoreRemote } from "../../src/lib/object-store/settings"
import { assertPluginSettingsSavable } from "../../src/lib/plugin-settings-validation"
import { hasGitHubSyncConfig, missingGitHubSyncConfigFields } from "../../src/lib/sync-policy"
import FastSync from "../../src/main"
import { DEFAULT_SETTINGS, SettingTab, type PluginSettings } from "../../src/setting"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

const SECRET = "storage-secret-that-must-stay-private"
const settingsFor = (endpoint = "https://project.storage.supabase.co/storage/v1/s3"): PluginSettings => ({
  ...DEFAULT_SETTINGS, storageProvider: "s3", s3Endpoint: endpoint, s3Bucket: "vault", s3AccessKeyId: "key-id", s3SecretAccessKey: SECRET,
  encryptionMode: "encrypted", encryptionPassphrase: "correct horse", vault: "device-a", newVaultKdfIterations: 600_000,
})

/** Obsidian's requestUrl, answered by the simulated S3 server. */
async function withRequestUrl(run: (server: FakeS3) => Promise<void>): Promise<void> {
  const server = await startFakeS3()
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
    [{ encryptionPassphrase: "" }, "encryption passphrase"],
    [{ encryptionMode: "plaintext" }, "encryption passphrase"],
  ] as Array<[Partial<PluginSettings>, string]>) assert.deepEqual(missingGitHubSyncConfigFields({ ...settingsFor(), ...change }), [field])
  assert.doesNotThrow(() => assertPluginSettingsSavable(settingsFor()))
  assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), encryptionMode: "plaintext" }), /requires encryption/u)
  assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), s3Endpoint: "nonsense" }), /endpoint/u)
  assert.throws(() => assertPluginSettingsSavable({ ...settingsFor(), storageProvider: "ftp" as never }), /storageProvider/u)
})

test("the settings page shows only the chosen provider's fields", () => {
  const tab = new SettingTab({} as never, { settings: settingsFor(), clipboardReadTip: "" } as never)
  tab.display()
  const text = (): string => tab.containerEl.flattenText()
  assert.match(text(), /Endpoint.*Bucket.*Folder.*Secret access key.*Encryption passphrase.*Test storage/su)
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
  assert.match(await checkObjectStorage({ ...settings, encryptionPassphrase: "wrong" }), /passphrase is incorrect/u)
  server.options.ignoreWriteConditions = true
  assert.match(await checkObjectStorage(settings), /Storage check failed/u)
  for (const [status, code, expected] of [[403, "SignatureDoesNotMatch", /secret access key/u], [403, "AccessDenied", /denied access/u], [404, "NoSuchBucket", /Bucket not found/u]] as const) {
    setRequestUrlHandler(async () => ({ status, headers: {}, arrayBuffer: new TextEncoder().encode(`<Error><Code>${code}</Code></Error>`).buffer }))
    assert.match(await checkObjectStorage(settings), expected)
  }
  setRequestUrlHandler(async () => { throw new Error(`net::ERR ${SECRET}`) })
  assert.equal(await checkObjectStorage(settings), "Storage check failed. Object storage could not be reached.")
}))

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
