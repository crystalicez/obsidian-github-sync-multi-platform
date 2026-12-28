import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import test from "node:test"
import { modalButtons, Notice, resetModalTestState, setRequestUrlHandler } from "obsidian"
import { DATA_PATH, PluginHost, SettingsPage, speedUpTimers } from "../helpers/plugin-host"
import { waitForCondition } from "../helpers/wait-for"
import { type Device, onPublish, withServer } from "./runtime-device"

/** A phone with the same storage, and a computer whose whole plugin runs with nothing done by hand. */
async function withHost(settings: Record<string, unknown>, run: (host: PluginHost, phone: Device, objects: Map<string, { bytes: Uint8Array }>) => Promise<void>): Promise<void> {
  const restore = speedUpTimers()
  try {
    await withServer(async (server, device) => {
      const phone = device("phone")
      phone.write("start.md", "start")
      phone.write("Old/a.md", "a")
      phone.write("Old/Sub/b.md", "b")
      await phone.mustSync("forcePush")
      const host = PluginHost.storage(server.endpoint, settings)
      try {
        await host.start()
        await run(host, phone, server.objects)
      } finally { host.stop() }
    })
  } finally {
    restore()
    setRequestUrlHandler(null)
  }
}

const synced = (host: PluginHost) => waitForCondition(
  () => ["success", "no-change"].includes(host.status) && host.plugin.v4Runtime.pendingCount === 0, "the sync",
).catch(error => { throw new Error(`${(error as Error).message} (${host.status}: ${host.error})`) })

/** Waits until what happens in the vault has reached the storage. */
async function sends(host: PluginHost, phone: Device, act: () => void): Promise<Record<string, string>> {
  act()
  assert.ok(host.plugin.v4Runtime.pendingCount > 0, "the vault event was not queued")
  await synced(host)
  await phone.mustSync()
  return phone.text
}

test("F7 startup sync downloads, and every kind of edit is sent without a click", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    assert.deepEqual(host.vault.text, { "Old/Sub/b.md": "b", "Old/a.md": "a", "start.md": "start" })
    assert.equal(host.plugin.v4Runtime.pendingCount, 0, "downloads must not come back as edits")

    assert.equal((await sends(host, phone, () => host.vault.write("new.md", "created")))["new.md"], "created")
    assert.equal((await sends(host, phone, () => host.vault.write("new.md", "changed")))["new.md"], "changed")
    const renamed = await sends(host, phone, () => host.vault.rename("new.md", "moved.md"))
    assert.deepEqual([renamed["new.md"], renamed["moved.md"]], [undefined, "changed"])
    assert.equal((await sends(host, phone, () => host.vault.remove("moved.md")))["moved.md"], undefined)
    assert.deepEqual(await sends(host, phone, () => host.vault.renameFolder("Old", "New")), { "New/Sub/b.md": "b", "New/a.md": "a", "start.md": "start" })
  })
})

test("F1 a renamed folder keeps the history of its notes", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    const result = await sends(host, phone, () => {
      host.vault.renameFolder("Old", "New")
      host.vault.rename("New/a.md", "New/c.md")
    })
    assert.deepEqual(result, { "New/Sub/b.md": "b", "New/c.md": "a", "start.md": "start" })
    const history = await phone.runtime.createHistoryService()
    const { items } = await history.listCommits()
    const changes = await history.getCommitChanges(items[0]!)
    assert.deepEqual(changes.map(change => [change.kind, change.previousPath, change.path]).sort(), [
      ["rename", "Old/Sub/b.md", "New/Sub/b.md"], ["rename", "Old/a.md", "New/c.md"],
    ])
  })
})

test("F7 scheduled sync runs repeatedly and downloads what another device sent", async () => {
  await withHost({ syncOnStartup: false, scheduledSyncEnabled: true, scheduledSyncIntervalSeconds: 30 }, async (host, phone) => {
    await new Promise(resolve => setTimeout(resolve, 20_000))
    assert.equal(host.requests, 0, "the interval is in seconds")
    await waitForCondition(() => host.vault.text["start.md"] === "start", "the first scheduled sync", 10_000)
    phone.write("later.md", "later")
    await phone.mustSync()
    await waitForCondition(() => host.vault.text["later.md"] === "later", "the next scheduled sync", 10_000)
  })
})

test("B1 sync resumes by itself after the connection was lost", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    host.offline = true
    const notices = Notice.messages.length
    host.vault.write("offline.md", "written offline")
    await waitForCondition(() => host.status === "failed", "the failure")
    assert.match(host.error, /could not be reached/u)
    assert.equal(host.plugin.v4Runtime.progressSnapshot.willRetry, true)
    assert.deepEqual(Notice.messages.slice(notices), ["GitHub Sync failed: Object storage could not be reached. Your files are safe and changes stay queued. Sync tries again automatically, or select Sync now."])

    // Typing on must neither hide the state nor start a sync for each edit.
    const { requests } = host
    host.vault.write("offline.md", "still offline")
    await new Promise(resolve => setTimeout(resolve, 6_000))
    assert.deepEqual([host.status, host.requests], ["failed", requests])
    await waitForCondition(() => host.requests > requests, "a retry")
    await waitForCondition(() => host.status === "failed", "the second failure")
    assert.equal(Notice.messages.length, notices + 1, "the same problem is reported once")

    const before = host.requests
    const lost = Date.now()
    host.goOnline()
    await waitForCondition(() => host.requests > before, "the sync after the connection came back")
    assert.ok(Date.now() - lost < 1_000, "it waited for the next retry, 30 seconds after the last one")
    await synced(host)
    await phone.mustSync()
    assert.equal(phone.text["offline.md"], "still offline")
  })
})

test("sync resumes by itself after the clock was corrected", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    host.refusal = { status: 403, body: "<Error><Code>RequestTimeTooSkewed</Code></Error>" }
    host.vault.write("later.md", "later")
    await waitForCondition(() => host.status === "failed", "the failure")
    assert.match(host.error, /clock of this device is wrong/u)
    assert.equal(host.plugin.v4Runtime.progressSnapshot.willRetry, true)
    host.refusal = undefined
    await synced(host)
    await phone.mustSync()
    assert.equal(phone.text["later.md"], "later")
  })
})

test("a sync storage chosen on another device is not created by automatic sync here", async () => {
  await withHost({ syncOnStartup: true, scheduledSyncEnabled: true, scheduledSyncIntervalSeconds: 30 }, async (host, phone, objects) => {
    await synced(host)
    host.vault.data.set(DATA_PATH, JSON.stringify({ settings: { ...host.data.settings, s3Prefix: "moved" } }))
    await host.plugin.onExternalSettingsChange()
    assert.equal((await sends(host, phone, () => host.vault.write("a.md", "a")))["a.md"], "a", "the storage in use still gets edits")
    await host.restart()
    await synced(host)
    assert.equal((await sends(host, phone, () => host.vault.write("b.md", "b")))["b.md"], "b")
    assert.deepEqual([...objects.keys()].filter(key => key.startsWith("moved")), [])
  })
})

test("B1 a startup without a connection is repeated", async () => {
  const restore = speedUpTimers()
  try {
    await withServer(async (server, device) => {
      const phone = device("phone")
      phone.write("start.md", "start")
      await phone.mustSync("forcePush")
      const host = PluginHost.storage(server.endpoint, { syncOnStartup: true })
      host.offline = true
      try {
        await host.start()
        await waitForCondition(() => host.status === "failed", "the failure")
        host.offline = false
        await waitForCondition(() => host.vault.text["start.md"] === "start", "the retry")
      } finally { host.stop() }
    })
  } finally {
    restore()
    setRequestUrlHandler(null)
  }
})

test("B1 a wrong passphrase pauses automatic sync and says how to resume", async () => {
  await withHost({ syncOnStartup: false, syncOnLocalChange: true }, async host => {
    host.stop()
    host.secrets.set("storage-passphrase-1", "wrong")
    await host.start()
    const notices = Notice.messages.length
    host.vault.write("note.md", "note")
    await waitForCondition(() => host.status === "failed", "the failure")
    assert.match(Notice.messages.slice(notices).join(), /passphrase is incorrect.*Automatic sync is paused\. Select Sync now to continue/u)
    const { requests } = host
    host.vault.write("note.md", "more")
    await new Promise(resolve => setTimeout(resolve, 40_000))
    assert.equal(host.requests, requests)
  })
})

test("B1 a connection lost while publishing pauses automatic sync, and Sync now settles it", () => withServer(async (_server, device) => {
  let connection: "up" | "lost after publishing" | "down" = "up"
  const publish = onPublish(async send => {
    const response = await send()
    if (connection === "lost after publishing") connection = "down"
    return response
  })
  const a = device("a", { transport: async request => {
    const response = connection === "down" ? undefined : await publish(request)
    if (connection === "down" || !response) throw new Error("connection reset")
    return response
  } })
  a.write("note.md", "first")
  await a.mustSync()
  connection = "lost after publishing"
  a.write("note.md", "second")
  assert.equal(await a.sync(), "failed")
  assert.equal(connection, "down")
  assert.equal(a.runtime.progressSnapshot.willRetry, false, "it is unknown whether the storage has the edit")
  connection = "up"
  await a.mustSync()
  const b = device("b")
  await b.mustSync()
  assert.equal(b.text["note.md"], "second")
}))

test("B7 edits made while sync on change is off are sent after it is turned on", async () => {
  await withHost({ syncOnStartup: true, githubOwner: "o" }, async (host, phone) => {
    await synced(host)
    await host.plugin.saveSettings({ ...host.plugin.settings, syncOnLocalChange: false })
    host.vault.write("start.md", "edited while off")
    host.vault.rename("Old/a.md", "a.md")
    await host.plugin.saveSettings({ ...host.plugin.settings, syncOnLocalChange: true })
    const result = await sends(host, phone, () => host.vault.write("later.md", "later"))
    assert.deepEqual(result, { "Old/Sub/b.md": "b", "a.md": "a", "later.md": "later", "start.md": "edited while off" })
  })
})

test("a note with a name that sync refuses is sent once it has a usable name", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    host.vault.write("what?.md", "question")
    host.vault.rename("start.md", "start?.md")
    const result = await sends(host, phone, () => {
      host.vault.rename("what?.md", "what.md")
      host.vault.rename("start?.md", "begin.md")
    })
    assert.deepEqual(result, { "Old/Sub/b.md": "b", "Old/a.md": "a", "begin.md": "start", "what.md": "question" })
  })
})

test("damaged or unknown data is tried 3 times and then pauses, without a promise that all is well", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone, objects) => {
    await synced(host)
    phone.write("later.md", "later")
    const before = new Set(objects.keys())
    await phone.mustSync()
    for (const key of [...objects.keys()].filter(key => key.includes("/objects/") && !before.has(key))) objects.delete(key)
    const notices = Notice.messages.length
    host.vault.write("mine.md", "mine")
    let failures = 0
    let was = ""
    await waitForCondition(() => {
      const { status } = host
      if (status !== was && status === "failed") failures++
      was = status
      return host.plugin.v4Runtime.progressSnapshot.willRetry === false
    }, "the pause", 20_000)
    assert.equal(failures, 3)
    const shown = Notice.messages.slice(notices)
    assert.equal(shown.length, 2, shown.join("\n"))
    assert.match(shown[0]!, /is missing\. Sync tries up to 3 times in all and then pauses\./u)
    assert.match(shown[1]!, /is missing\. Automatic sync is paused\. Select Sync now/u)
    const { requests } = host
    host.goOnline()
    await new Promise(resolve => setTimeout(resolve, 40_000))
    assert.equal(host.requests, requests)
    assert.equal(host.plugin.v4Runtime.pendingCount, 1)
  })
})

test("a failed sync that moved much data waits 15 minutes before it repeats it", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone, objects) => {
    await synced(host)
    for (let i = 0; i < 8; i++) phone.vault.set(`big${i}.bin`, new Uint8Array(randomBytes(8 << 20)))
    phone.runtime.enqueueRescan()
    const before = new Set(objects.keys())
    await phone.mustSync()
    objects.delete([...objects.keys()].filter(key => key.includes("/objects/") && !before.has(key) && objects.get(key)!.bytes.byteLength > 1 << 20).at(-3)!)
    host.vault.write("mine.md", "mine")
    await waitForCondition(() => host.status === "failed", "the failure", 20_000)
    // Transfers that were already running end by themselves.
    await new Promise(resolve => setTimeout(resolve, 10_000))
    const { requests } = host
    host.goOnline()
    await new Promise(resolve => setTimeout(resolve, 60_000))
    assert.equal(host.requests, requests)
  })
})

test("a change to a note that is open here waits for the note to be closed, with one notice", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    host.show("start.md")
    phone.write("start.md", "changed on the phone")
    await phone.mustSync()
    const notices = Notice.messages.length
    host.plugin.v4Runtime.enqueueRescan()
    await waitForCondition(() => host.status === "failed", "the failure")
    // One more attempt while it is still open.
    const { requests } = host
    await waitForCondition(() => host.requests > requests, "the fallback retry", 10_000)
    await waitForCondition(() => host.status === "failed", "the second failure")
    assert.equal(host.vault.text["start.md"], "start", "an open note is never overwritten")
    assert.deepEqual(Notice.messages.slice(notices), ["GitHub Sync: start.md was changed on another device, but it is open here. Close the note, and sync continues by itself."])

    // Obsidian saves the last edit when the note is closed.
    host.vault.write("start.md", "typed on the computer")
    const started = Date.now()
    host.show()
    await synced(host)
    assert.ok(Date.now() - started < 1_000, "closing the note did not start the sync")
    await phone.mustSync()
    const texts = Object.values(phone.text).sort()
    assert.deepEqual(texts, ["a", "b", "changed on the phone", "typed on the computer"])
    assert.deepEqual(Object.values(host.vault.text).sort(), texts)
  })
})

test("typing does not repeat the failure caused by a name that sync refuses", async () => {
  await withHost({ syncOnStartup: true }, async host => {
    await synced(host)
    host.vault.write("what?.md", "question")
    await waitForCondition(() => host.status === "failed", "the failure")
    const { requests } = host
    for (const path of ["start.md", "what?.md", "start.md"]) {
      host.vault.write(path, `more in ${path}`)
      // Longer than the pause in typing; the first retry comes after 15 seconds.
      await new Promise(resolve => setTimeout(resolve, path === "start.md" ? 1_000 : 6_000))
    }
    assert.equal(host.requests, requests)
  })
})

test("saving other settings keeps queued edits going, and turning automatic sync off ends the retries", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    const progress = () => host.plugin.v4Runtime.progressSnapshot
    const save = (settings: Record<string, unknown>) => host.plugin.saveSettings({ ...host.plugin.settings, ...settings })
    host.offline = true
    host.vault.write("offline.md", "offline")
    await waitForCondition(() => host.status === "failed", "the failure")
    await save({ s3HistoryDays: 44 })
    assert.equal(progress().willRetry, true)
    await save({ syncOnStartup: false, syncOnLocalChange: false })
    assert.deepEqual([progress().willRetry, progress().automaticSyncOff], [false, true])
    host.plugin.updateStatusBar()
    assert.doesNotMatch(`${host.plugin.statusBarItem?.flattenText()} ${host.plugin.statusBarItem?.attributes["title"]}`, /retry|paused/iu)
    const { requests } = host
    host.goOnline()
    await new Promise(resolve => setTimeout(resolve, 60_000))
    assert.equal(host.requests, requests)

    await save({ syncOnStartup: true, syncOnLocalChange: true })
    await synced(host)
    await phone.mustSync()
    assert.equal(phone.text["offline.md"], "offline")

    host.vault.write("start.md", "queued")
    await save({ s3HistoryDays: 45 })
    assert.equal(host.status, "waiting")
    await synced(host)
    host.vault.write("start.md", "for the old storage")
    await save({ s3Prefix: "other" })
    assert.match(host.error, /paused after Settings Save/u)
  })
})

test("who syncs only by hand is not told that automatic sync is paused", async () => {
  await withHost({ syncOnStartup: false, syncOnLocalChange: false }, async host => {
    host.offline = true
    const notices = Notice.messages.length
    await host.plugin.v4Runtime.manualSync()
    await host.plugin.v4Runtime.forcePush()
    host.failWrites = true
    await assert.rejects(host.plugin.saveSettings({ ...host.plugin.settings, s3HistoryDays: 9 }))
    const shown = Notice.messages.slice(notices)
    assert.equal(shown.length, 3)
    assert.doesNotMatch(shown.join(), /automatic|paused/iu)
    assert.match(shown[0]!, /could not be reached\. Select Sync now to try again\./u)
    host.plugin.updateStatusBar()
    assert.doesNotMatch(host.plugin.statusBarItem.flattenText(), /retry|paused/iu)
  })
})

test("F7 files that sync itself writes or deletes are not queued as edits", async () => {
  await withHost({ syncOnStartup: true }, async (host, phone) => {
    await synced(host)
    phone.write("later.md", "later")
    phone.write("start.md", "changed")
    phone.vault.delete("Old/a.md")
    phone.runtime.enqueueRescan()
    await phone.mustSync()
    await host.plugin.v4Runtime.scheduledSync()
    assert.deepEqual(host.vault.text, { "Old/Sub/b.md": "b", "later.md": "later", "start.md": "changed" })
    assert.equal(host.plugin.v4Runtime.pendingCount, 0)
    const { requests } = host
    await new Promise(resolve => setTimeout(resolve, 10_000))
    assert.equal(host.requests, requests)
  })
})

test("F7 the answer to a conflict decides which version every device gets", async () => {
  for (const [button, winner] of [["Keep this device's version", "computer"], ["Use storage version", "phone"]] as const) {
    await withHost({ syncOnStartup: true, conflictPolicy: "ask" }, async (host, phone) => {
      await synced(host)
      phone.write("start.md", "phone")
      await phone.mustSync()
      resetModalTestState()
      host.vault.write("start.md", "computer")
      await waitForCondition(() => modalButtons.length > 0, "the question")
      modalButtons.find(({ text }) => text === button)!.click()
      await synced(host)
      await phone.mustSync()
      assert.deepEqual([host.vault.text["start.md"], phone.text["start.md"]], [winner, winner], button)
    })
  }
})

test("F7 storage that is set up on the Settings page works", async () => {
  await withHost({}, async (configured, phone) => {
    const { s3Endpoint, s3Bucket, s3Prefix, s3AccessKeyId } = configured.plugin.settings
    const host = new PluginHost()
    try {
      await host.start()
      const page = new SettingsPage(host)
      try {
        page.enter("Sync storage", "s3")
        page.enter("Endpoint", s3Endpoint)
        page.enter("Bucket", s3Bucket)
        page.enter("Folder", s3Prefix)
        page.enter("Access key ID", s3AccessKeyId)
        page.enter("Secret access key", "test")
        page.enter("Encryption passphrase", "correct horse")
        page.enter("Keep old versions (days)", "77")
        await page.save()
      } finally { page.close() }
      await host.restart()
      assert.equal(host.plugin.settings.s3HistoryDays, 77)
      await synced(host)
      await phone.mustSync()
      assert.deepEqual(host.vault.text, phone.text)
    } finally { host.stop() }
  })
})
