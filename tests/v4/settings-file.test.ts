import assert from "node:assert/strict"
import test from "node:test"
import { type ElementStub, Notice, Platform } from "obsidian"
import { DATA_PATH, PluginHost, SettingsPage, type HostVault } from "../helpers/plugin-host"

const OFF = { syncOnStartup: false, syncOnLocalChange: false }
const storage = (settings: Record<string, unknown> = {}) => PluginHost.storage("https://s3.example.com", { ...OFF, ...settings })
const file = (host: PluginHost) => host.vault.data.get(DATA_PATH) as string

/** Starts, runs and stops hosts, and returns the notices. */
async function noticesOf(run: () => Promise<void>): Promise<string> {
  const before = Notice.messages.length
  await run()
  return Notice.messages.slice(before).join("\n")
}

async function using(hosts: PluginHost[], run: () => Promise<void>): Promise<void> {
  try { await run() } finally { for (const host of hosts) host.stop() }
}

test("D1 a damaged settings file is never overwritten, and the next start uses it again", async () => {
  for (const damaged of ["", "{\"settings\": {\"vault\"", "[]", "{\"settings\": 5}"]) {
    const host = storage()
    await using([host], async () => {
      await host.start()
      const good = file(host)
      const { vault } = host.plugin.settings
      host.vault.data.set(DATA_PATH, damaged)
      const notices = await noticesOf(() => host.restart())
      assert.match(notices, /saved settings could not be read, so sync is off\. Your notes are safe/u)
      assert.equal(file(host), damaged, "starting must not write")
      assert.ok(host.settingTab)
      assert.equal(host.plugin.githubClient, undefined)
      assert.match(await noticesOf(async () => host.plugin.runManualSyncFromUi()), /could not be read/u)
      assert.equal(host.plugin.settings.vault, vault, "this device is still known")

      host.vault.data.set(DATA_PATH, good)
      await assert.rejects(host.plugin.saveSettings({ ...host.plugin.settings, s3Bucket: "other" }), /can be read again, so nothing was saved/u)
      assert.equal(file(host), good)
      await host.restart()
      assert.equal(host.plugin.settings.s3Bucket, "vault")
      assert.equal(host.plugin.settings.s3EncryptionPassphrase, "correct horse")
    })
  }
})

test("D1 new settings replace a damaged file only after a copy of it exists", async () => {
  const host = storage()
  await using([host], async () => {
    host.vault.data.set(DATA_PATH, "{damaged")
    await host.start()
    const { copy } = host.vault.adapter as unknown as { copy(from: string, to: string): Promise<void> }
    Object.assign(host.vault.adapter, { copy: async () => { throw new Error("EIO") } })
    const next = { ...host.plugin.settings, githubOwner: "o", githubRepo: "r" }
    await assert.rejects(host.plugin.saveSettings(next), /damaged settings file could not be copied first/u)
    assert.equal(file(host), "{damaged")

    Object.assign(host.vault.adapter, { copy })
    assert.match(await noticesOf(() => host.plugin.saveSettings(next)), /was kept as \.obsidian\/plugins\/.*data\.damaged-[0-9a-f]+\.json/u)
    const kept = [...host.vault.data.entries()].filter(([path]) => path.includes(".damaged-"))
    assert.deepEqual(kept.map(([, value]) => value), ["{damaged"])
    assert.equal(host.data.settings["githubOwner"], "o")
    await host.restart()
    assert.equal(host.plugin.settings.githubRepo, "r")
  })
})

test("D1 a file that can be read a moment later is used, and a missing one is a new installation", async () => {
  const host = storage()
  await using([host], async () => {
    const good = file(host)
    host.vault.data.set(DATA_PATH, "{half written")
    setTimeout(() => host.vault.data.set(DATA_PATH, good), 100)
    assert.doesNotMatch(await noticesOf(() => host.start()), /could not be read/u)
    assert.equal(host.plugin.settings.s3Bucket, "vault")
  })
  const fresh = new PluginHost()
  await using([fresh], async () => {
    assert.equal(await noticesOf(() => fresh.start()), "")
    assert.match(fresh.plugin.settings.vault, /^device-/u)
  })
})

test("D2 a write that Obsidian only claims to have made keeps the old settings and credentials", async () => {
  const host = storage()
  await using([host], async () => {
    await host.start()
    const before = file(host)
    host.failWrites = true
    await assert.rejects(host.plugin.saveSettings({ ...host.plugin.settings, s3SecretAccessKey: "new", s3EncryptionPassphrase: "new phrase" }),
      /settings file could not be written\. Check free space/u)
    assert.equal(host.plugin.settings.s3EncryptionPassphrase, "correct horse")
    assert.equal(file(host), before)
    await host.restart()
    assert.deepEqual([host.plugin.settings.s3SecretAccessKey, host.plugin.settings.s3EncryptionPassphrase], ["test", "correct horse"])

    host.failWrites = false
    await host.plugin.saveSettings({ ...host.plugin.settings, s3EncryptionPassphrase: "new phrase" })
    await host.restart()
    assert.equal(host.plugin.settings.s3EncryptionPassphrase, "new phrase")
    assert.equal(host.secrets.get("storage-passphrase-1"), "", "the replaced one is cleared once the file is written")
  })
})

test("D4 one invalid saved field keeps the Settings page and every other setting", async () => {
  const host = storage({ syncOnStartup: true, ignorePathRegex: "^Private/(", s3HistoryDays: "many" })
  await using([host], async () => {
    const before = file(host)
    const notices = await noticesOf(() => host.start())
    assert.match(notices, /settings are damaged: Keep old versions, Regex of path to ignore\..*Sync is off until then/u)
    assert.ok(host.settingTab)
    assert.equal(file(host), before, "the file keeps the original values until the user saves")
    assert.equal(host.plugin.settings.ignorePathRegex, "^Private/(", "the text can be corrected")
    assert.equal(host.plugin.settings.s3Bucket, "vault")
    assert.equal(host.plugin.githubClient, undefined, "private files must not be sent without the rule")
    assert.match(await noticesOf(async () => host.plugin.runManualSyncFromUi()), /Configure a valid regex of paths to ignore/u)

    await host.plugin.saveSettings({ ...host.plugin.settings, ignorePathRegex: "^Private/" })
    assert.ok(host.plugin.githubClient)
    assert.equal(await noticesOf(() => host.restart()), "")
    assert.deepEqual([host.plugin.settings.ignorePathRegex, host.plugin.settings.s3HistoryDays], ["^Private/", 30])
  })
})

/** A second computer that receives the vault folder with data.json, but not what Obsidian keeps outside it. */
const sharing = (vault: HostVault) => new PluginHost({ vault })

test("D5 computers that share data.json keep their own device ID and credentials", async () => {
  const a = storage()
  const b = sharing(a.vault)
  await using([a, b], async () => {
    await a.start()
    assert.match(await noticesOf(() => b.start()), /credentials are unavailable.*Re-enter them/u)
    assert.notEqual(b.plugin.settings.vault, "host")
    await b.plugin.saveSettings({ ...b.plugin.settings, s3SecretAccessKey: "test", s3EncryptionPassphrase: "correct horse" })
    const { vault } = b.plugin.settings

    for (let round = 0; round < 2; round++) {
      for (const [host, id] of [[a, "host"], [b, vault]] as const) {
        assert.equal(await noticesOf(() => host.restart()), "")
        assert.deepEqual([host.plugin.settings.vault, host.plugin.settings.s3SecretAccessKey, host.plugin.settings.s3EncryptionPassphrase], [id, "test", "correct horse"])
        await host.plugin.saveSettings({ ...host.plugin.settings, s3HistoryDays: 40 + round, s3EncryptionPassphrase: "correct horse" })
      }
    }
    await a.plugin.saveSettings({ ...a.plugin.settings, s3EncryptionPassphrase: "rotated" })
    await b.restart()
    await a.restart()
    assert.deepEqual([a.plugin.settings.s3EncryptionPassphrase, b.plugin.settings.s3EncryptionPassphrase], ["rotated", "correct horse"])
    assert.equal(b.plugin.settings.s3HistoryDays, 41, "all other settings stay shared")
  })
})

test("D5 the only computer keeps its credentials without local storage, after it was cleared and after an older version", async () => {
  const host = storage()
  await using([host], async () => {
    const check = async (label: string, passphrase = "correct horse") => {
      assert.equal(await noticesOf(() => host.restart()), "", label)
      assert.deepEqual([host.plugin.settings.vault, host.plugin.settings.s3EncryptionPassphrase], ["host", passphrase], label)
    }
    host.localStorage = undefined
    await check("unavailable")
    await host.plugin.saveSettings({ ...host.plugin.settings, s3EncryptionPassphrase: "second" })
    await check("saved while unavailable", "second")

    host.localStorage = new Map()
    await check("empty", "second")
    assert.equal(host.localStorage.size, 1)
    host.localStorage.clear()
    await check("cleared", "second")

    // An older version saves new credentials and knows nothing of the record.
    host.secrets.set("storage-passphrase-9", "third").set(host.data.settings["s3EncryptionPassphraseSecretId"], "")
    host.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...host.data.settings, s3EncryptionPassphraseSecretId: "storage-passphrase-9", s3Prefix: "older" } }))
    await check("saved by an older version", "third")
    assert.equal(host.plugin.settings.s3Prefix, "older", "the credentials and their storage belong together")
    await check("again", "third")

    // A restored backup of data.json names a passphrase that was replaced since.
    const backup = file(host)
    await host.plugin.saveSettings({ ...host.plugin.settings, s3EncryptionPassphrase: "fourth" })
    host.vault.data.set(DATA_PATH, backup)
    await check("restored backup", "fourth")
  })
})

test("D5 credentials from before SecretStorage move there and are remembered for this device", async () => {
  const host = new PluginHost({ settings: { ...OFF, githubOwner: "o", githubRepo: "r", githubToken: "legacy-token", vault: "old" } })
  await using([host], async () => {
    await host.start()
    assert.equal("githubToken" in host.data.settings, false)
    assert.equal("s3EncryptionPassphraseSecretId" in host.data.settings, false, "GitHub users get no storage fields")
    await host.restart()
    assert.deepEqual([host.plugin.settings.githubToken, host.plugin.settings.vault], ["legacy-token", "old"])
  })
  const failing = new PluginHost({ settings: { ...OFF, githubOwner: "o", githubRepo: "r", githubToken: "legacy-token", vault: "old" } })
  await using([failing], async () => {
    failing.failWrites = true
    assert.match(await noticesOf(() => failing.start()), /Settings could not be written to disk/u)
    assert.equal(failing.plugin.settings.githubToken, "legacy-token")
    failing.failWrites = false
    await failing.restart()
    assert.equal(failing.plugin.settings.githubToken, "legacy-token")
  })
})

test("D1 a computer that cannot reach the settings file never takes this for a new installation", async () => {
  const host = storage({ ignorePathRegex: "^Private/" })
  const { adapter } = host.vault
  const { read, exists } = adapter
  Object.assign(Platform, { isDesktopApp: true })
  try {
    await using([host], async () => {
      await host.start()
      const good = file(host)
      // The whole folder is unavailable, so Obsidian reads nothing and also reports that the file does not exist.
      Object.assign(adapter, { exists: async () => false, read: async () => { throw new Error("EACCES") } })
      host.unreadable = true
      assert.match(await noticesOf(() => host.restart()), /saved settings could not be read, so sync is off/u)
      await assert.rejects(host.plugin.saveSettings({ ...host.plugin.settings, githubOwner: "o", githubRepo: "r" }), /damaged settings file could not be copied first/u)
      assert.equal(file(host), good)

      Object.assign(adapter, { exists, read })
      host.unreadable = false
      assert.equal(await noticesOf(() => host.restart()), "")
      assert.equal(host.plugin.settings.ignorePathRegex, "^Private/")
    })
  } finally { Object.assign(Platform, { isDesktopApp: false }) }
})

test("D1 saving again and again keeps one copy of the same damaged file", async () => {
  const host = storage()
  await using([host], async () => {
    host.vault.data.set(DATA_PATH, "{damaged")
    await host.start()
    host.failWrites = true
    for (let i = 0; i < 3; i++) await assert.rejects(host.plugin.saveSettings({ ...host.plugin.settings, githubOwner: "o" }), /could not be written/u)
    assert.equal([...host.vault.data.keys()].filter(path => path.includes(".damaged-")).length, 1)
  })
})

test("D5 the access key ID stays with the secret key of the same device", async () => {
  const a = storage()
  const b = sharing(a.vault)
  await using([a, b], async () => {
    await a.start()
    await b.start()
    await b.plugin.saveSettings({ ...b.plugin.settings, s3AccessKeyId: "key-b", s3SecretAccessKey: "secret-b", s3EncryptionPassphrase: "correct horse" })
    const keys = (host: PluginHost) => [host.plugin.settings.s3AccessKeyId, host.plugin.settings.s3SecretAccessKey]
    await a.restart()
    assert.deepEqual(keys(a), ["test", "test"])
    await a.plugin.saveSettings({ ...a.plugin.settings, s3AccessKeyId: "key-a" })
    for (const host of [a, b]) await host.restart()
    assert.deepEqual([keys(a), keys(b)], [["key-a", "test"], ["key-b", "secret-b"]])

    // A record written before it contained the key ID.
    const { s3AccessKeyId: _, ...older } = JSON.parse(a.localStorage!.get("github-sync-device")!)
    a.localStorage!.set("github-sync-device", JSON.stringify(older))
    await a.restart()
    assert.deepEqual(keys(a), ["key-a", "test"])
    assert.equal(JSON.parse(a.localStorage!.get("github-sync-device")!).s3AccessKeyId, "key-a")
  })
})

test("D5 a second computer keeps its new ID from the first start, before any settings are saved there", async () => {
  const a = storage()
  const b = sharing(a.vault)
  await using([b], async () => {
    const shared = file(a)
    await b.start()
    const { vault } = b.plugin.settings
    assert.notEqual(vault, "host")
    assert.match(await noticesOf(() => b.restart()), /credentials are unavailable.*Re-enter them/u)
    assert.equal(b.plugin.settings.vault, vault)
    assert.equal(file(a), shared, "starting does not write the shared file")
  })
})

test("a device that saves one setting keeps what another device saved meanwhile, such as an ignore rule", async () => {
  const a = storage()
  const b = sharing(a.vault)
  await using([a, b], async () => {
    await a.start()
    await b.start()
    const page = new SettingsPage(a)
    try {
      page.enter("Keep old versions (days)", "60")
      await b.plugin.saveSettings({ ...b.plugin.settings, ignorePathRegex: "^Private/", conflictPolicy: "merge", s3HistoryDays: 90 })
      await a.plugin.onExternalSettingsChange()
      assert.equal(a.plugin.settings.ignorePathRegex, "^Private/", "the rule applies even if the page is closed without saving")
      assert.equal(a.plugin.settings.s3HistoryDays, 90)
      await b.plugin.saveSettings({ ...b.plugin.settings, abortChangePercent: 30 })
      await page.save()
      assert.equal(page.value("Regex of path to ignore"), "^Private/")
    } finally { page.close() }
    const { ignorePathRegex, conflictPolicy, s3HistoryDays, abortChangePercent, vault } = a.plugin.settings
    assert.deepEqual([ignorePathRegex, conflictPolicy, s3HistoryDays, abortChangePercent, vault], ["^Private/", "merge", 60, 30, "host"])
    assert.equal(a.data.settings["ignorePathRegex"], "^Private/")

    // Damaged values are not taken over, and a damaged file is kept as a copy.
    a.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...a.data.settings, ignorePathRegex: "(", abortChangePercent: 40 } }))
    await a.plugin.saveSettings({ ...a.plugin.settings, s3HistoryDays: 61 })
    assert.deepEqual([a.data.settings["ignorePathRegex"], a.data.settings["abortChangePercent"], a.data.settings["s3HistoryDays"]], ["^Private/", 40, 61])
    a.vault.data.set(DATA_PATH, "{half")
    assert.match(await noticesOf(() => a.plugin.saveSettings({ ...a.plugin.settings, s3HistoryDays: 62 })), /was kept as/u)
    assert.deepEqual([a.data.settings["ignorePathRegex"], a.data.settings["s3HistoryDays"]], ["^Private/", 62])
  })
})

test("connections of two devices are never mixed", async () => {
  const a = storage()
  const b = sharing(a.vault)
  await using([a, b], async () => {
    await a.start()
    await b.start()
    await b.plugin.saveSettings({ ...b.plugin.settings, s3Endpoint: "https://other.example.com", s3Bucket: "other", s3HistoryDays: 50 })
    await a.plugin.saveSettings({ ...a.plugin.settings, s3Prefix: "notes" })
    const { s3Endpoint, s3Bucket, s3Prefix, s3HistoryDays } = a.data.settings
    assert.deepEqual([s3Endpoint, s3Bucket, s3Prefix, s3HistoryDays], ["https://s3.example.com", "vault", "notes", 50])
  })
})

test("a running device adopts what a sync tool or another window wrote", async () => {
  const a = storage({ syncOnStartup: true })
  const b = sharing(a.vault)
  await using([a, b], async () => {
    await a.start()
    await b.start()
    const page = new SettingsPage(a)
    try {
      await b.plugin.saveSettings({ ...b.plugin.settings, ignorePathRegex: "^Private/", scheduledSyncEnabled: true })
      const { githubClient } = a.plugin
      const written = file(a)
      assert.match(await noticesOf(async () => a.plugin.onExternalSettingsChange()), /limited which files sync/u)
      assert.deepEqual([a.plugin.settings.ignorePathRegex, a.plugin.settings.vault, a.plugin.settings.s3SecretAccessKey], ["^Private/", "host", "test"])
      assert.ok(a.plugin.scheduledSyncTimer)
      assert.notEqual(a.plugin.githubClient, githubClient)
      assert.ok(a.plugin.startupSyncTimeout, "the startup sync still runs")
      assert.equal(page.value("Regex of path to ignore"), "^Private/", "an open page shows it")
      assert.equal(file(a), written, "adopting does not write, so devices cannot answer each other for ever")

      // An unfinished write is ignored.
      a.vault.data.set(DATA_PATH, "{half")
      await a.plugin.onExternalSettingsChange()
      assert.equal(a.plugin.settings.ignorePathRegex, "^Private/")
    } finally { page.close() }
  })
})

/** Two computers with their own copy of the vault, joined by a sync tool that copies data.json. */
async function twoComputers(settings: Record<string, unknown>, run: (a: PluginHost, b: PluginHost, copy: (from: PluginHost, to: PluginHost) => void) => Promise<void>): Promise<void> {
  const copy = (from: PluginHost, to: PluginHost) => { to.vault.data.set(DATA_PATH, file(from)) }
  const a = storage(settings)
  const b = new PluginHost()
  await using([a, b], async () => {
    copy(a, b)
    await a.start()
    await b.start()
    await b.plugin.saveSettings({ ...b.plugin.settings, s3SecretAccessKey: "test", s3EncryptionPassphrase: "correct horse" })
    await run(a, b, copy)
  })
}

const click = async (host: PluginHost, button: string) => {
  (host.plugin.settingTab.containerEl as unknown as ElementStub).findByText(button)!.onclick!()
  await new Promise(resolve => setTimeout(resolve, 20))
}

test("a file from a device without the newest ignore rule never removes the rule here", async () => {
  await twoComputers({}, async (a, b, copy) => {
    await a.plugin.saveSettings({ ...a.plugin.settings, ignorePathRegex: "^Private/\n^Diary/" })
    const stale = (changes: object) => {
      copy(b, a)
      a.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...a.data.settings, ignorePathRegex: "^Work/", syncObsidianConfig: true, syncBookmarks: false, ...changes } }))
    }
    stale({ s3HistoryDays: 40 })
    const notices = await noticesOf(async () => a.plugin.onExternalSettingsChange())
    assert.match(notices, /limited which files sync.*\nGitHub Sync: Another device changed "Regex of path to ignore" and "Sync \.obsidian configuration"\. This device keeps its own settings\. Open Settings to choose\.$/u)
    const kept = (settings: Record<string, unknown>) => [settings["ignorePathRegex"], settings["syncObsidianConfig"], settings["s3HistoryDays"]]
    const strict = "^Private/\n^Diary/\n^Work/"
    assert.deepEqual(kept(a.plugin.settings), [strict, false, 40], "a rule is added at once, but none is dropped")
    assert.equal(await noticesOf(async () => a.plugin.onExternalSettingsChange()), "", "the question is asked once")

    // The same file arrives while Obsidian is closed.
    assert.match(await noticesOf(() => a.restart()), /Another device changed "Regex/u)
    assert.deepEqual(kept(a.plugin.settings), [strict, false, 40])

    await a.plugin.saveSettings({ ...a.plugin.settings, s3HistoryDays: 41 })
    assert.deepEqual(kept(a.data.settings), [strict, false, 41], "an unrelated save does not write the wider values")
    const page = new SettingsPage(a)
    try {
      await click(a, "Keep this device's settings")
      assert.equal(a.plugin.outsideChange, "")

      // Saved by the other device without any event here.
      a.plugin.settingTab.hide()
      stale({ ignorePathRegex: "", syncBookmarks: true })
      assert.match(await noticesOf(() => a.plugin.saveSettings({ ...a.plugin.settings, s3HistoryDays: 42 })), /Another device changed/u)
      assert.deepEqual(kept(a.data.settings), [strict, false, 42])
      page.reopen()
      await click(a, "Use the other settings")
      assert.deepEqual(kept(a.plugin.settings), [strict, false, 42], "nothing changes before the user saves")
      await page.save()
      assert.deepEqual(kept(a.plugin.settings), ["", false, 42])
      assert.equal(a.plugin.settings.syncBookmarks, true)
      assert.equal(a.plugin.outsideChange, "")
    } finally { page.close() }
    assert.equal(await noticesOf(() => a.restart()), "")
    assert.deepEqual(kept(a.plugin.settings), ["", false, 42])
  })
})

test("a sync storage chosen on another device is used only after the user confirms it with its passphrase", async () => {
  await twoComputers({ scheduledSyncEnabled: true }, async (a, b, copy) => {
    await b.plugin.saveSettings({ ...b.plugin.settings, s3Prefix: "moved", s3EncryptionPassphrase: "another long phrase" })
    copy(b, a)
    const { settings, githubClient } = a.plugin
    const timer = a.plugin.scheduledSyncTimer
    assert.match(await noticesOf(async () => a.plugin.onExternalSettingsChange()), /Another device changed the sync storage to folder moved in bucket vault at https:\/\/s3\.example\.com\. This device keeps its own/u)
    assert.deepEqual([a.plugin.settings, a.plugin.githubClient, a.plugin.scheduledSyncTimer], [settings, githubClient, timer], "sync goes on as before")
    const connection = () => [a.plugin.settings.s3Prefix, a.plugin.settings.s3EncryptionPassphrase]
    assert.match(await noticesOf(() => a.restart()), /folder moved/u)
    assert.deepEqual(connection(), ["repo", "correct horse"])
    await a.plugin.saveSettings({ ...a.plugin.settings, s3HistoryDays: 41 })
    assert.equal(a.data.settings["s3Prefix"], "repo")

    const page = new SettingsPage(a)
    try {
      await click(a, "Use the other settings")
      assert.deepEqual([page.value("Folder"), page.value("Encryption passphrase"), page.value("Repeat passphrase")], ["moved", "", ""], "the old passphrase does not fit")
      page.enter("Encryption passphrase", "another long phrase")
      page.enter("Repeat passphrase", "another long phrase")
      await page.save()
    } finally { page.close() }
    assert.deepEqual(connection(), ["moved", "another long phrase"])
    assert.equal(await noticesOf(() => a.restart()), "")
    assert.deepEqual(connection(), ["moved", "another long phrase"])
  })
})

test("an unusable connection from outside is ignored as a whole and stops nothing", async () => {
  await twoComputers({ scheduledSyncEnabled: true }, async (a, _b) => {
    const { s3Endpoint, s3Prefix } = a.plugin.settings
    a.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...a.data.settings, s3Endpoint: "https://exa mple", s3Prefix: "moved", s3HistoryDays: 40 } }))
    assert.equal(await noticesOf(async () => a.plugin.onExternalSettingsChange()), "")
    await a.plugin.saveSettings({ ...a.plugin.settings, conflictPolicy: "merge" })
    assert.deepEqual([a.data.settings["s3Endpoint"], a.data.settings["s3Prefix"], a.data.settings["s3HistoryDays"]], [s3Endpoint, s3Prefix, 40])
  })
})

test("a device without credentials takes the connection that arrives later", async () => {
  const a = storage()
  const fresh = new PluginHost()
  await using([a, fresh], async () => {
    await a.start()
    await fresh.start()
    fresh.vault.data.set(DATA_PATH, file(a))
    assert.equal(await noticesOf(async () => fresh.plugin.onExternalSettingsChange()), "")
    assert.equal(fresh.plugin.settings.s3Bucket, "vault")
    await fresh.restart()
    assert.equal(fresh.plugin.settings.s3Bucket, "vault")
  })
})

test("a stricter value from another device applies at once and is announced once", async () => {
  await twoComputers({}, async (a, b, copy) => {
    await b.plugin.saveSettings({ ...b.plugin.settings, ignorePathRegex: "^Attachments/" })
    copy(b, a)
    const event = () => noticesOf(async () => a.plugin.onExternalSettingsChange())
    assert.equal(await event(), "GitHub Sync: Another device limited which files sync, and this device now does the same. To change it, open Settings: \"Regex of path to ignore\".")
    assert.equal(a.plugin.settings.ignorePathRegex, "^Attachments/")
    assert.equal(await event(), "")
    assert.equal(await noticesOf(() => a.restart()), "")

    // Arrives while Obsidian is closed.
    await b.plugin.saveSettings({ ...b.plugin.settings, ignorePathRegex: "# media\n^Attachments/", syncEnabled: false })
    copy(b, a)
    assert.match(await noticesOf(() => a.restart()), /^GitHub Sync: Another device turned sync off, and this device now does the same\. To change it, open Settings: "Enable synchronization"\.$/u)
    assert.equal(a.plugin.settings.syncEnabled, false)
    assert.equal(await noticesOf(() => a.restart()), "")
  })
})

test("two devices that keep different settings on purpose are asked once each", async () => {
  await twoComputers({}, async (a, b, copy) => {
    await a.plugin.saveSettings({ ...a.plugin.settings, ignorePathRegex: "^A/" })
    await b.plugin.saveSettings({ ...b.plugin.settings, s3Prefix: "moved" })
    const receive = (from: PluginHost, to: PluginHost) => {
      copy(from, to)
      return noticesOf(async () => to.plugin.onExternalSettingsChange())
    }
    const keep = async (host: PluginHost) => {
      const page = new SettingsPage(host)
      try { await click(host, "Keep this device's settings") } finally { page.close() }
      assert.equal(host.plugin.outsideChange, "")
    }
    assert.match(await receive(b, a), /folder moved .* and "Regex of path to ignore"/u)
    await keep(a)
    assert.match(await receive(a, b), /folder repo/u)
    await keep(b)
    for (let round = 0; round < 2; round++) {
      for (const [from, to] of [[b, a], [a, b]] as const) {
        assert.equal(await receive(from, to), "")
        assert.equal(await noticesOf(() => to.restart()), "")
        await to.plugin.saveSettings({ ...to.plugin.settings, s3HistoryDays: 40 + round })
      }
    }
    assert.deepEqual([a.plugin.settings.s3Prefix, b.plugin.settings.s3Prefix], ["repo", "moved"])
    await b.plugin.saveSettings({ ...b.plugin.settings, s3Prefix: "third" })
    assert.match(await receive(b, a), /folder third/u, "a different value is a new question")
  })
})
