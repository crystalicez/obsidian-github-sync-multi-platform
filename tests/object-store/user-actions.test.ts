import assert from "node:assert/strict"
import test from "node:test"
import { Modal, Notice, resetModalTestState, modalButtons } from "../stubs/obsidian"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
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
