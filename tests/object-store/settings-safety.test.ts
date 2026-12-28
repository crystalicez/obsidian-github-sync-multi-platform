import assert from "node:assert/strict"
import test from "node:test"
import { Modal, modalButtons, modalEvents, Notice, resetModalTestState, setRequestUrlHandler } from "obsidian"
import { createObjectStoreRemote } from "../../src/lib/object-store/settings"
import { DEFAULT_SETTINGS, SettingTab, type PluginSettings } from "../../src/setting"
import { waitForCondition } from "../helpers/wait-for"
import { recordSettingFields } from "../stubs/setting-fields"
import { fetchTransport, startFakeS3, type FakeS3 } from "./fake-s3"

const fields = recordSettingFields()

function openSettings(saved: Partial<PluginSettings>, save?: (next: PluginSettings) => Promise<void>) {
  resetModalTestState()
  Modal.lastCreated = undefined
  Notice.messages.length = 0
  const plugin = {
    settings: { ...DEFAULT_SETTINGS, vault: "device-a", ...saved }, manifest: { id: "sync", version: "1" }, clipboardReadTip: "", unloaded: false, updateStatusBar() {},
    saveSettings: async (next: PluginSettings) => { await save?.(next); plugin.settings = next },
  }
  const opened: string[] = []
  const app = { vault: { getName: () => "My notes" }, setting: { open: () => opened.push("settings"), openTabById: (id: string) => { opened.push(id); tab.display() } } }
  const tab = new SettingTab(app as never, plugin as never)
  tab.display()
  return {
    tab, plugin, opened,
    type: (name: string, value: string) => fields.get(name)!.type(value),
    text: () => tab.containerEl.flattenText(),
    async save() {
      const notices = Notice.messages.length
      ;(tab.containerEl as any).findByText("Save changes").onclick()
      await waitForCondition(() => Notice.messages.length > notices, "the result of saving")
      return Notice.messages.at(-1)!
    },
  }
}

async function withStorage(run: (server: FakeS3, connection: Partial<PluginSettings>) => Promise<void>): Promise<void> {
  const server = await startFakeS3()
  setRequestUrlHandler(async options => {
    const { status, headers, body } = await fetchTransport(options as never)
    return { status, headers, arrayBuffer: body }
  })
  try {
    await run(server, { storageProvider: "s3", s3Endpoint: server.endpoint, s3Bucket: "vault", s3AccessKeyId: "a", s3SecretAccessKey: "b", s3Prefix: "obsidian-sync/notes" })
  } finally {
    setRequestUrlHandler(null)
    await server.close()
  }
}

test("a new vault needs a long passphrase typed twice, an existing one opens with any", () => withStorage(async (server, connection) => {
  const settings = openSettings(connection)
  settings.type("Encryption passphrase", "short")
  settings.type("Repeat passphrase", "short")
  assert.match(await settings.save(), /not saved.*at least 12 characters/u)
  settings.type("Encryption passphrase", "long enough passphrase")
  assert.match(await settings.save(), /not saved.*both fields/u)
  assert.equal(settings.plugin.settings.s3EncryptionPassphrase, "")
  settings.type("Repeat passphrase", "long enough passphrase")
  assert.match(await settings.save(), /Settings saved/u)
  assert.equal(server.objects.size, 0, "saving creates no vault")

  // Another device joins a vault that was made with a short passphrase, without repeating it.
  await createObjectStoreRemote({ ...DEFAULT_SETTINGS, ...connection, s3Prefix: "old", s3EncryptionPassphrase: "short" } as never, { concurrency: 1, kdfIterations: 600_000 }).v4Passphrase()
  const joining = openSettings({ ...connection, s3Prefix: "old" })
  joining.type("Encryption passphrase", "shorT")
  assert.match(await joining.save(), /not saved.*passphrase is incorrect.*at least 12/u)
  joining.type("Encryption passphrase", "short")
  assert.match(await joining.save(), /Settings saved/u)
  // A device that already uses a short passphrase can change everything else.
  joining.type("Device ID (this Obsidian vault)", "laptop")
  setRequestUrlHandler(async () => { throw new Error("offline") })
  assert.match(await joining.save(), /Settings saved/u)
}))

test("a generated passphrase is shown, fills both fields and is not offered over a saved one", async () => {
  const settings = openSettings({ storageProvider: "s3" })
  ;(settings.tab.containerEl as any).findByText("Generate").onclick()
  const [first, second] = [fields.get("Encryption passphrase")!.inputEl, fields.get("Repeat passphrase")!.inputEl]
  assert.match(first.value, /^(?:[a-z2-9]{5}-){4}[a-z2-9]{5}$/u)
  assert.deepEqual([first.type, second.type, second.value], ["text", "text", first.value])
  assert.equal(settings.tab.tempSettings!.s3EncryptionPassphrase, first.value)
  assert.match(settings.text(), /password manager/u)
  assert.equal((openSettings({ storageProvider: "s3", s3EncryptionPassphrase: "saved" }).tab.containerEl as any).findByText("Generate"), undefined)
})

test("a generated passphrase can be read and copied until it is stored somewhere else", async () => {
  const copied: string[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (text: string) => { copied.push(text) } } } })
  try {
    const settings = openSettings({ storageProvider: "s3", s3Endpoint: "https://x.example", s3Bucket: "vault", s3AccessKeyId: "a", s3SecretAccessKey: "b" })
    const press = (text: string): void => (settings.tab.containerEl as any).findByText(text).onclick()
    const input = () => fields.get("Encryption passphrase")!.inputEl
    press("Generate")
    const generated = input().value
    // Another choice draws the whole page again.
    settings.type("Sync storage", "github")
    settings.type("Sync storage", "s3")
    assert.deepEqual([input().type, input().value, fields.get("Repeat passphrase")!.inputEl.value], ["text", generated, generated])
    assert.match(settings.text(), /generated for you.*password manager/u)
    press("Hide")
    assert.equal(input().type, "password")
    press("Show")
    assert.equal(input().type, "text")
    press("Copy")
    await waitForCondition(() => /copied/u.test(Notice.messages.at(-1) ?? ""), "the result of copying")
    assert.deepEqual(copied, [generated])

    setRequestUrlHandler(async () => ({ status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0) }))
    assert.match(await settings.save(), /Settings saved/u)
    assert.ok(Notice.messages.some(message => /Store your new encryption passphrase now/u.test(message)))
    assert.ok(!Notice.messages.some(message => message.includes(generated)), "a passphrase never appears in a notice")
    assert.match(settings.text(), /generated for you/u, "it is still shown after saving")
    settings.tab.hide()
    settings.tab.display()
    assert.equal(input().type, "password")
    assert.doesNotMatch(settings.text(), /generated for you/u)
  } finally {
    setRequestUrlHandler(null)
    if (original) Object.defineProperty(globalThis, "navigator", original)
    else delete (globalThis as any).navigator
  }
})

test("a passphrase that was saved while GitHub was in use still has to be repeated", () => withStorage(async (_server, connection) => {
  const settings = openSettings({ ...connection, storageProvider: "github", githubOwner: "me", githubRepo: "notes" })
  settings.type("Sync storage", "s3")
  settings.type("Encryption passphrase", "a mistyped passphrse")
  settings.type("Sync storage", "github")
  assert.match(await settings.save(), /Settings saved/u)
  settings.type("Sync storage", "s3")
  assert.match(await settings.save(), /not saved.*both fields/u)
  settings.type("Repeat passphrase", "a mistyped passphrse")
  assert.match(await settings.save(), /Settings saved/u)
}))

test("looking at the other storage and back is not a change", () => {
  const settings = openSettings({ githubOwner: "me", githubRepo: "notes" })
  settings.type("Sync storage", "s3")
  assert.equal(settings.tab.isDirty(), true)
  settings.type("Sync storage", "github")
  assert.equal(settings.tab.isDirty(), false)
  settings.type("Sync storage", "s3")
  settings.type("Bucket", "vault")
  const folder = settings.tab.tempSettings!.s3Prefix
  settings.type("Sync storage", "github")
  settings.type("Sync storage", "s3")
  assert.equal(settings.tab.tempSettings!.s3Prefix, folder, "a started setup keeps its own folder")
})

test("the storage check appears in place, names the stored vault and warns about combining", () => withStorage(async (_server, connection) => {
  const settings = openSettings({ ...connection, s3EncryptionPassphrase: "correct horse battery" })
  const page = settings.tab.containerEl as any
  const check = async (): Promise<string> => {
    const field = fields.get("Endpoint")
    page.findByText("Test storage").onclick()
    await waitForCondition(() => !/Checking storage/u.test(settings.text()), "the check")
    assert.equal(fields.get("Endpoint"), field, "the page must not be drawn again: that scrolls the result out of view")
    return page.findByClass("github-sync-settings-check").text
  }
  assert.match(await check(), /works and is empty/u)
  await createObjectStoreRemote({ ...settings.plugin.settings }, { concurrency: 1, kdfIterations: 600_000 }).v4Passphrase()
  assert.match(await check(), /existing encrypted vault: 0 files.*choose another folder, or both vaults will be combined/u)
}))

test("a new storage setup gets a folder of its own, a stored one keeps its folder", () => {
  const fresh = openSettings({})
  fresh.type("Sync storage", "s3")
  assert.match(fresh.tab.tempSettings!.s3Prefix, /^obsidian-sync\/my-notes-[0-9a-f]{8}$/u)
  assert.match(fresh.text(), /supabase\.co\/storage\/v1\/s3.*r2\.cloudflarestorage\.com/su)
  const stored = openSettings({ s3Bucket: "vault" })
  stored.type("Sync storage", "s3")
  assert.equal(stored.tab.tempSettings!.s3Prefix, "obsidian-sync")
})

test("the switches for hidden folders are gone, their stored values stay", async () => {
  const settings = openSettings({ syncPlugins: true })
  assert.doesNotMatch(settings.text(), /Sync \.obsidian configuration|Sync bookmarks|Sync installed plugins/u)
  assert.match(settings.text(), /Hidden folders are not synced/u)
  settings.type("GitHub owner", "me")
  await settings.save()
  assert.equal(settings.plugin.settings.syncPlugins, true)
})

test("closing Settings with unsaved changes asks, keeps them and never saves invalid ones", async () => {
  const settings = openSettings({ githubOwner: "me", githubRepo: "notes" })
  settings.tab.hide()
  assert.equal(Modal.lastCreated, undefined, "nothing changed, nothing to ask")
  settings.tab.display()

  settings.type("GitHub owner", "not/valid")
  const ask = async () => {
    settings.tab.hide()
    const modal = Modal.lastCreated!
    ;(modal as any).onOpen()
    assert.equal(modalEvents.at(-1), "open")
    const press = (text: string) => modalButtons.findLast(button => button.text === text)!.click()
    return { modal, press }
  }
  const first = await ask()
  assert.match(first.modal.contentEl.flattenText(), /previous settings/u)
  first.press("Save changes")
  await waitForCondition(() => /Check GitHub owner/u.test(first.modal.contentEl.flattenText()), "the reason")
  assert.equal(settings.plugin.settings.githubOwner, "me")
  first.press("Keep editing")
  assert.deepEqual(settings.opened, ["settings", "sync"])
  assert.equal(fields.get("GitHub owner")!.inputEl.value, "not/valid")

  settings.type("GitHub owner", "valid")
  const second = await ask()
  second.press("Save changes")
  await waitForCondition(() => settings.plugin.settings.githubOwner === "valid", "saved")
  await waitForCondition(() => settings.tab.tempSettings === null, "no draft is left")
  assert.equal(Notice.messages.some(message => /not saved/u.test(message)), false)

  settings.tab.display()
  settings.type("GitHub owner", "other")
  ;(await ask()).modal.close()
  assert.match(Notice.messages.at(-1)!, /not saved yet/u)
  settings.tab.display()
  assert.equal(fields.get("GitHub owner")!.inputEl.value, "other", "dismissing the question keeps the changes")
  ;(await ask()).press("Discard changes")
  assert.equal(settings.tab.tempSettings, null)
  assert.equal(settings.plugin.settings.githubOwner, "valid")

  settings.tab.display()
  settings.type("GitHub owner", "other")
  settings.plugin.unloaded = true
  Modal.lastCreated = undefined
  settings.tab.hide()
  assert.equal(Modal.lastCreated, undefined, "turning the plugin off asks nothing")
})

test("a save that fails after Settings was closed is not lost", async () => {
  let fail!: () => void
  const settings = openSettings({}, () => new Promise((_resolve, reject) => { fail = () => reject(new Error("disk")) }))
  settings.type("GitHub owner", "me")
  ;(settings.tab.containerEl as any).findByText("Save changes").onclick()
  settings.tab.hide()
  assert.equal(Modal.lastCreated, undefined, "the save is still running")
  fail()
  await waitForCondition(() => Modal.lastCreated !== undefined, "the question")
  assert.equal(settings.tab.tempSettings!.githubOwner, "me")
})

test("an unusable number of days is explained", async () => {
  const settings = openSettings({ storageProvider: "s3" })
  settings.type("Keep old versions (days)", "0")
  assert.match(await settings.save(), /Check Keep old versions: enter a whole number of days/u)
})
