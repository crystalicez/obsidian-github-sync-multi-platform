import assert from "node:assert/strict"
import test from "node:test"
import { Modal, Notice, resetModalTestState, modalButtons } from "../stubs/obsidian"
import { v4HistorySaveProblem } from "../../src/lib/v4/history-recovery"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
import { renderForceConfirm } from "../../src/views/force-confirm"
import type { Device } from "./runtime-device"
import { withServer } from "./runtime-device"
import { fetchTransport } from "./fake-s3"

// What a person can do from Sync Center and the dialogs, against the real runtime and a simulated server.

const lastModal = (): any => Modal.lastCreated
const until = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(ready(), "the expected state never came")
}

/** Both devices have the same notes and then edit all of them differently. */
async function diverged(device: (name: string, options?: any) => Device, paths: string[]): Promise<{ a: Device; b: Device }> {
  const a = device("a")
  const b = device("b", { conflictPolicy: "ask" })
  for (const path of paths) a.write(path, "one\ntwo\nthree\n")
  await a.mustSync()
  await b.mustSync()
  for (const path of paths) a.write(path, "one\ntwo from a\nthree\n")
  await a.mustSync()
  for (const path of paths) b.write(path, "one\ntwo from b\nthree\n")
  return { a, b }
}

test("a running sync can be stopped, keeps the changes and continues with Sync now", () => withServer(async (_server, device) => {
  let holding = false
  let held = false
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  const transport: HttpTransport = async request => {
    if (holding && request.method === "PUT") {
      held = true
      await released
    }
    return fetchTransport(request)
  }
  const a = device("a", { transport })
  const b = device("b")
  await a.mustSync()
  a.write("note.md", "first")
  holding = true
  const running = a.sync()
  await until(() => held)
  assert.equal(a.runtime.cancelSync(), true)
  holding = false
  release()

  assert.equal(await running, "cancelled")
  assert.equal(a.runtime.progressSnapshot.lifecycle, "stopped")
  assert.equal(a.runtime.progressSnapshot.errorMessage, undefined)
  assert.equal(a.runtime.cancelSync(), false, "nothing is running any more")
  assert.equal(await a.runtime.scheduledSync().then((result: any) => result.status), "skipped",
    "automatic sync must not start again what was just stopped")

  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(b.text, { "note.md": "first" })
}))

test("a conflict question tells both versions apart and can be answered for all files at once", () => withServer(async (_server, device) => {
  const { b } = await diverged(device, ["a.md", "b.md", "c.md"])
  resetModalTestState()
  const before = lastModal()
  const running = b.sync()
  await until(() => lastModal() !== before)
  const modal = lastModal()
  await until(() => /two from a/u.test(modal.contentEl.flattenText()))
  const text = modal.contentEl.flattenText()
  assert.match(text, /This device/u)
  assert.match(text, /Storage/u)
  assert.match(text, /21 B/u, "sizes of both versions are shown")
  assert.match(text, /two from b/u, "the comparison shows the local line")
  assert.doesNotMatch(text, /GitHub/u)

  const all = modal.contentEl.findByClass("github-sync-conflict__all")
  assert.ok(all, "the same answer can be given to the other two files")
  all.checked = true
  modalButtons.find(button => button.text === "Use storage version")!.click()
  assert.equal(await running, "completed")
  assert.equal(lastModal(), modal, "no second question")
  assert.deepEqual(b.text, { "a.md": "one\ntwo from a\nthree\n", "b.md": "one\ntwo from a\nthree\n", "c.md": "one\ntwo from a\nthree\n" })
}))

test("a long difference still shows both versions and says that it is shortened", () => withServer(async (_server, device) => {
  const { a, b } = await diverged(device, ["long.md"])
  const lines = (name: string): string => Array.from({ length: 1_000 }, (_, index) => `${name} line ${index}`).join("\n")
  a.write("long.md", lines("storage"))
  await a.mustSync()
  b.write("long.md", lines("device"))
  const before = lastModal()
  const running = b.sync()
  await until(() => lastModal() !== before && lastModal().contentEl.findByClass("github-sync-conflict__remote"))
  const modal = lastModal()
  assert.match(modal.contentEl.findByClass("github-sync-conflict__local").flattenText(), /^This device device line 0\n/u)
  assert.match(modal.contentEl.findByClass("github-sync-conflict__remote").flattenText(), /^Storage storage line 0\n/u)
  assert.match(modal.contentEl.flattenText(), /Shortened\. This device: 600 more changed lines\. Shortened\. Storage: 600 more changed lines\./u)
  modal.close()
  await running
  b.write("long.md", "x".repeat(200_000))
  const next = b.sync()
  await until(() => lastModal() !== modal && lastModal().contentEl.findByClass("github-sync-conflict__remote"))
  assert.match(lastModal().contentEl.flattenText(), /Shortened\. This device: 1 more changed line\./u)
  assert.ok(lastModal().contentEl.flattenText().length < 100_000, "one endless line does not fill the dialog")
  lastModal().close()
  await next
}))

test("closing a conflict question stops the sync, changes no file and asks again next time", () => withServer(async (_server, device) => {
  const { b } = await diverged(device, ["a.md"])
  Notice.messages.length = 0
  for (const close of [(modal: any) => modal.close(), () => { b.runtime.cancelSync() }]) {
    const before = lastModal()
    const running = b.sync()
    await until(() => lastModal() !== before)
    close(lastModal())
    assert.equal(await running, "cancelled")
    assert.equal(b.runtime.progressSnapshot.lifecycle, "stopped")
    assert.deepEqual(b.text, { "a.md": "one\ntwo from b\nthree\n" })
  }
  assert.ok(!Notice.messages.some(message => /failed/iu.test(message)), Notice.messages.join("\n"))

  const before = lastModal()
  const running = b.sync()
  await until(() => lastModal() !== before)
  modalButtons.filter(button => button.text === "Keep this device's version").at(-1)!.click()
  assert.equal(await running, "completed", "no restart is needed")
}))

test("an answer for all files is not used for a deleted file", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b", { conflictPolicy: "ask" })
  for (const path of ["edited.md", "gone.md"]) a.write(path, "base")
  await a.mustSync()
  await b.mustSync()
  a.write("edited.md", "from a")
  a.remove("gone.md")
  await a.mustSync()
  b.write("edited.md", "from b")
  b.write("gone.md", "still needed on b")
  resetModalTestState()
  const seen = new Set([lastModal()])
  const running = b.sync()
  const answered: string[] = []
  for (let question = 0; question < 2; question++) {
    await until(() => !seen.has(lastModal()))
    const modal = lastModal()
    seen.add(modal)
    const all = modal.contentEl.findByClass("github-sync-conflict__all")
    if (all) all.checked = true
    const text = modal.contentEl.flattenText()
    const deleted = /deleted/iu.test(text)
    answered.push(deleted ? "deleted" : "edited")
    modalButtons.filter(button => button.text === (deleted ? "Keep the file" : "Use storage version")).at(-1)!.click()
  }
  assert.equal(await running, "completed")
  assert.deepEqual(answered.sort(), ["deleted", "edited"])
  assert.deepEqual(b.text, { "edited.md": "from a", "gone.md": "still needed on b" })
}))

test("any old version in object storage can be saved as a new file", () => withServer(async (_server, device) => {
  const a = device("a")
  const old = Uint8Array.from({ length: 9 * 1024 * 1024 }, (_, index) => (index * 2654435761) >>> 24)
  a.vault.set("Files/book.pdf", old)
  a.runtime.enqueueModify("Files/book.pdf", a.vault.mtime)
  a.write("empty.canvas", "")
  await a.mustSync()
  a.remove("Files/book.pdf")
  a.write("empty.canvas", "{}")
  await a.mustSync()

  const service = await a.runtime.createHistoryService()
  const { items } = await service.listCommits()
  const deleted = (await service.getCommitChanges(items[0]!)).find(change => change.path === "Files/book.pdf")!
  assert.equal(deleted.kind, "delete")
  const progress: Array<[number, number]> = []
  const saved = await a.runtime.saveHistoryVersion(service, items[0]!, deleted, { onProgress: (done, total) => progress.push([done, total]) })
  assert.match(saved, /^Recovered-book-\w+\.pdf$/u)
  assert.ok(Buffer.from(old).equals(a.vault.bytes.get(saved)!))
  assert.ok(progress.length > 1, "large files report progress")
  assert.deepEqual(progress.at(-1), [old.byteLength, old.byteLength])

  const empty = (await service.getCommitChanges(items[1]!)).find(change => change.path === "empty.canvas")!
  assert.equal(a.vault.bytes.get(await a.runtime.saveHistoryVersion(service, items[1]!, empty))!.byteLength, 0)
}))

test("a version that cannot be saved because of storage or disk space says so", () => withServer(async (server, device) => {
  const a = device("a")
  // Small files are kept in memory together with their neighbors.
  a.write("photo.bin", "first".repeat(200_000))
  await a.mustSync()
  a.write("photo.bin", "second")
  await a.mustSync()
  let offline = false
  const b = device("b", { transport: async request => {
    if (offline) throw new Error("net::ERR_INTERNET_DISCONNECTED")
    return fetchTransport(request)
  } })
  await b.mustSync()
  const open = async (): Promise<() => Promise<string | undefined>> => {
    b.restart()
    const service = await b.runtime.createHistoryService()
    const { items } = await service.listCommits()
    const [change] = await service.getCommitChanges(items[1]!)
    return () => b.runtime.saveHistoryVersion(service, items[1]!, change!).then(() => "saved", v4HistorySaveProblem)
  }
  let problem = await open()

  const createBinary = b.vault.createBinary
  b.vault.createBinary = async () => { throw Object.assign(new Error("write failed"), { code: "ENOSPC" }) }
  assert.match((await problem())!, /not enough free space/u)
  b.vault.createBinary = createBinary
  problem = await open()

  const packs = [...server.objects].filter(([key]) => key.includes("/objects/"))
  for (const [, object] of packs) object.bytes = object.bytes.map((byte, index) => index > 20 ? byte ^ 1 : byte)
  assert.match((await problem())!, /damaged/u)
  for (const [key] of packs) server.objects.delete(key)
  assert.match((await problem())!, /no longer complete/u)
  offline = true
  assert.equal(await problem(), undefined, "a lost connection is not damage")
}))

test("the force dialog counts what changes while no other device has synced", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  for (const name of ["same", "edited", "gone", "removed"]) a.write(`${name}.md`, name)
  await a.mustSync()
  await b.mustSync()
  // A phone learns the times of received files at its next look at the vault.
  b.restart()
  await b.mustSync()
  assert.deepEqual(await b.runtime.forceImpact("forcePush"), { deleted: 0, replaced: 0, added: 0 })
  b.write("edited.md", "edited on b")
  b.write("new.md", "new")
  b.remove("gone.md")
  b.remove("removed.md")
  assert.deepEqual(await b.runtime.forceImpact("forcePush"), { deleted: 2, replaced: 1, added: 1 })
  assert.deepEqual(await b.runtime.forceImpact("forcePull"), { deleted: 1, replaced: 1, added: 2 })
  const modal = new Modal({} as never)
  renderForceConfirm(modal, {
    operation: "forcePush", target: [], remoteName: "storage", localFileCount: 3, impact: b.runtime.forceImpact("forcePush"), onCancel() {}, onConfirm() {},
  })
  assert.match(modal.contentEl.flattenText(), /not known until storage is contacted/u)
  await until(() => /In storage, 2 files will be deleted, up to 1 file replaced and 1 file added\./u.test(modal.contentEl.flattenText()))

  a.write("same.md", "changed by a")
  await a.mustSync()
  assert.equal(await b.runtime.forceImpact("forcePull"), undefined, "storage has changes that this device does not know")
}))

test("the first sync asks before it combines two vaults", () => withServer(async (server, device) => {
  const a = device("a", { asksToJoin: true })
  a.write("work.md", "work")
  resetModalTestState()
  Modal.lastCreated = undefined
  await a.mustSync()
  assert.equal(lastModal(), undefined, "an empty folder needs no question")

  const b = device("b", { asksToJoin: true })
  b.write("home.md", "home")
  const stored = new Map(server.objects)
  const declined = b.sync()
  await until(() => lastModal() !== undefined)
  assert.match(lastModal().contentEl.flattenText(), /folder “repo” already holds a vault with 1 file, last synced .+ This vault has 1 file /u)
  modalButtons.findLast(button => button.text === "Cancel")!.click()
  assert.equal(await declined, "cancelled")
  assert.deepEqual([...b.vault.files.keys()], ["home.md"])
  assert.deepEqual([...server.objects.keys()], [...stored.keys()])

  Modal.lastCreated = undefined
  const accepted = b.sync()
  await until(() => lastModal() !== undefined)
  modalButtons.findLast(button => button.text === "Combine and sync")!.click()
  assert.equal(await accepted, "completed")
  assert.deepEqual([...b.vault.files.keys()].sort(), ["home.md", "work.md"])

  // Neither the next sync nor a new device without files is asked.
  Modal.lastCreated = undefined
  b.write("more.md", "more")
  await b.mustSync()
  const c = device("c", { asksToJoin: true })
  await c.mustSync()
  assert.equal(c.vault.files.size, 3)
  assert.equal(lastModal(), undefined)
}))
