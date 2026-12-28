import assert from "node:assert/strict"
import test from "node:test"
import { Modal, modalButtons } from "../stubs/obsidian"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
import type { Device, DeviceOptions } from "./runtime-device"
import { withServer } from "./runtime-device"
import { fetchTransport, type FakeS3 } from "./fake-s3"

// Stop at every step of a run: each request, each answer and each write on this device.

const lastModal = (): any => Modal.lastCreated
const click = (text: string): void => modalButtons.findLast(button => button.text === text)!.click()
const until = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(ready(), "the expected state never came")
}
const published = (server: FakeS3): number => [...server.objects.keys()].filter(key => key.includes("/heads/")).length

interface Stopped { status: string; stops: boolean[]; before: Record<string, string>; server: FakeS3; a: Device; b: Device; published: number }

/** Device b has work that was never synced, starts a run and is asked to stop at step number `at`. */
async function stopAt(at: number, operation: "manualSync" | "forcePush" | "forcePull", check: (state: Stopped) => Promise<void>): Promise<boolean> {
  let reached = false
  await withServer(async (server, device) => {
    let steps = -1
    const stops: boolean[] = []
    const step = (): void => {
      if (steps < 0) return
      if (steps++ === at) { reached = true; stops.push(b.runtime.cancelSync()) }
    }
    const transport: HttpTransport = async request => {
      step()
      const answer = await fetchTransport(request)
      step()
      return answer
    }
    const a = device("a")
    const b: Device = device("b", { transport })
    for (const name of ["one", "two", "three", "gone"]) a.write(`${name}.md`, `base ${name}`)
    await a.mustSync()
    await b.mustSync()
    for (const name of ["one", "two"]) a.write(`${name}.md`, `a ${name}`)
    a.write("from-a.md", "new on a")
    a.remove("gone.md")
    await a.mustSync()
    b.write("three.md", "only on b")
    b.write("from-b.md", "new on b")
    b.restart()

    const { adapter } = b.vault
    for (const name of ["write", "writeBinary", "appendBinary"] as const) {
      const original = adapter[name] as (...args: any[]) => Promise<void>
      ;(adapter as any)[name] = async (...args: any[]) => { step(); await original(...args); step() }
    }
    const set = b.vault.set.bind(b.vault)
    b.vault.set = (...args) => { set(...args); step() }
    const before = b.text
    const generations = published(server)
    steps = 0
    const status = await b.sync(operation)
    steps = -1
    await check({ status, stops, before, server, a, b, published: published(server) - generations })
  })
  return reached
}

const sweep = async (operation: "manualSync" | "forcePush" | "forcePull", check: (state: Stopped) => Promise<void>): Promise<void> => {
  const results = new Set<string>()
  const at = (step: number): Promise<boolean> => stopAt(step, operation, async state => {
    results.add(state.status)
    try { await check(state) } catch (error) { throw new Error(`Stop at step ${step} (${state.status}): ${(error as Error).message}`) }
  })
  for (let first = 0; ; first += 8) {
    if (!(await Promise.all(Array.from({ length: 8 }, (_, index) => at(first + index)))).every(Boolean)) break
  }
  assert.deepEqual([...results].sort(), ["cancelled", "completed"], "some steps come before and some after the point of no return")
}

const unsynced = { "three.md": "only on b", "from-b.md": "new on b" }
const stored = { "one.md": "a one", "two.md": "a two", "three.md": "base three", "from-a.md": "new on a" }

test("a stopped force pull changes nothing, then or later", () => sweep("forcePull", async ({ status, stops, before, b }) => {
  if (status === "completed") {
    assert.deepEqual(b.text, stored)
    assert.ok(stops.every(stopped => !stopped), "Stop must not be accepted when it has no effect")
    return
  }
  assert.deepEqual(b.text, before)
  b.restart()
  await b.runtime.startupSync()
  const { "three.md": three, "from-b.md": fromB } = b.text
  assert.deepEqual({ "three.md": three, "from-b.md": fromB }, unsynced)
}))

test("a stopped force push says whether storage was replaced", () => sweep("forcePush", async ({ status, stops, before, a, b, published }) => {
  assert.deepEqual(b.text, before)
  assert.equal(published, status === "completed" ? 1 : 0)
  if (status === "completed") {
    assert.ok(stops.every(stopped => !stopped), "Stop must not be accepted when it has no effect")
    await a.mustSync()
    a.write("one.md", "a later")
    await a.mustSync()
  }
  b.restart()
  await b.runtime.startupSync()
  assert.equal(b.text["three.md"], "only on b")
  assert.equal(b.text["from-b.md"], "new on b")
  assert.equal(b.text["one.md"], status === "completed" ? "a later" : "a one", "the next sync has the right base")
}))

test("a stopped normal sync has published nothing", () => sweep("manualSync", async ({ status, a, b, published }) => {
  if (status === "cancelled") {
    assert.equal(published, 0)
    assert.equal(b.runtime.progressSnapshot.lifecycle, "stopped")
  }
  b.restart()
  await b.runtime.startupSync()
  await a.mustSync()
  assert.deepEqual(b.text, { ...stored, ...unsynced })
  assert.deepEqual(a.text, b.text)
}))

test("the progress shows when a run can no longer be stopped", () => withServer(async (_server, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "stored")
  await a.mustSync()
  await b.mustSync()
  b.write("note.md", "local")
  const seen: Array<boolean | undefined> = []
  b.runtime.subscribeProgress(snapshot => { if (snapshot.lifecycle === "active") seen.push(snapshot.finishing) })
  await b.mustSync("forcePull")
  assert.equal(seen[0], undefined)
  assert.equal(seen.at(-1), true)
  seen.length = 0
  b.write("note.md", "local again")
  await b.mustSync()
  assert.equal(seen[0], undefined, "the next run can be stopped again")
}))

/** Both devices edited `paths`. Something else can happen right before b publishes. */
async function race(device: (name: string, options?: DeviceOptions) => Device, paths: string[]): Promise<{ a: Device; b: Device; beforePublish(action: () => Promise<void>): void }> {
  let action: (() => Promise<void>) | undefined
  const a = device("a")
  const b = device("b", { conflictPolicy: "ask", transport: async request => {
    if (action && request.method === "PUT" && request.url.includes("/heads/")) {
      const run = action
      action = undefined
      await run()
    }
    return fetchTransport(request)
  } })
  for (const path of [...paths, "other.md"]) a.write(path, "base")
  await a.mustSync()
  await b.mustSync()
  for (const path of paths) a.write(path, `a ${path}`)
  await a.mustSync()
  for (const path of paths) b.write(path, `b ${path}`)
  b.write("other.md", "only on b")
  return { a, b, beforePublish: next => { action = next } }
}

/** Gives the same answer to each question, for all counted files, and returns the questions. */
async function answerAll(b: Device, answer: string): Promise<string[]> {
  const questions: string[] = []
  let done = false
  const running = b.sync().finally(() => { done = true })
  let before = lastModal()
  for (;;) {
    await until(() => done || lastModal() !== before)
    if (done) break
    before = lastModal()
    questions.push(before.contentEl.flattenText())
    const all = before.contentEl.findByClass("github-sync-conflict__all")
    if (all) all.checked = true
    click(answer)
  }
  assert.equal(await running, "completed", b.error)
  return questions
}

test("an answer for all files is not used for a file that became a conflict later", () => withServer(async (_server, device) => {
  const { a, b, beforePublish } = await race(device, ["one.md", "two.md"])
  beforePublish(async () => { a.write("other.md", "a other"); await a.mustSync() })
  const questions = await answerAll(b, "Keep this device's version")
  assert.equal(questions.length, 2)
  assert.match(questions[0]!, /one\.md .*Do the same for 1 more file/u)
  assert.match(questions[1]!, /other\.md/u)
  assert.doesNotMatch(questions[1]!, /Do the same/u, "the answered files are not counted again")
  assert.deepEqual(b.text, { "one.md": "b one.md", "two.md": "b two.md", "other.md": "only on b" })
}))

test("an answer for all files is not used for a version that arrived later", () => withServer(async (_server, device) => {
  const { a, b, beforePublish } = await race(device, ["one.md", "two.md"])
  beforePublish(async () => { a.write("two.md", "a two again"); await a.mustSync() })
  const questions = await answerAll(b, "Keep this device's version")
  assert.equal(questions.length, 2)
  assert.match(questions[1]!, /two\.md/u)
}))

test("Stop closes the question about too many changes", () => withServer(async (server, device) => {
  const a = device("a")
  for (const name of ["one", "two", "three"]) a.write(`${name}.md`, name)
  await a.mustSync()
  a.use(a.remote, { abortChangePercent: 10 })
  const generations = published(server)
  for (const name of ["one", "two", "three"]) a.write(`${name}.md`, `${name} changed`)
  const before = lastModal()
  const running = a.sync("forcePush")
  await until(() => lastModal() !== before)
  assert.equal(a.runtime.cancelSync(), true)
  assert.equal(await Promise.race([running, new Promise(resolve => setTimeout(resolve, 1_000, "still open"))]), "cancelled")
  assert.equal(published(server), generations)
}))

test("a late Stop does not open the question about joining", () => withServer(async (_server, device) => {
  const a = device("a")
  a.write("work.md", "work")
  await a.mustSync()
  const b = device("b", { asksToJoin: true })
  b.write("home.md", "home")
  const describe = b.remote.describeVault.bind(b.remote)
  b.remote.describeVault = async () => {
    const vault = await describe()
    b.runtime.cancelSync()
    return vault
  }
  const before = lastModal()
  assert.equal(await Promise.race([b.sync(), new Promise(resolve => setTimeout(resolve, 1_000, "still open"))]), "cancelled")
  assert.equal(lastModal(), before)
}))

test("a changed device ID is not described as a vault that was never synced", () => withServer(async (_server, device) => {
  const a = device("a", { asksToJoin: true })
  a.write("note.md", "note")
  await a.mustSync()
  a.use(a.remote, { vault: "renamed" })
  const before = lastModal()
  const running = a.sync()
  await until(() => lastModal() !== before)
  const text = lastModal().contentEl.flattenText()
  assert.doesNotMatch(text, /has not been synced/u)
  assert.match(text, /was synced with this folder before/u)
  click("Combine and sync")
  assert.equal(await running, "completed")
}))

test("a saved old version is synced like any new file and does not outlive the plugin", () => withServer(async (_server, device) => {
  const a = device("a")
  a.write("photo.bin", "first")
  await a.mustSync()
  a.write("photo.bin", "second")
  await a.mustSync()
  const service = await a.runtime.createHistoryService()
  const { items } = await service.listCommits()
  const [change] = await service.getCommitChanges(items[1]!)
  const path = await a.runtime.saveHistoryVersion(service, items[1]!, change!)
  assert.equal(a.runtime.pendingCount, 1)
  await a.mustSync()
  const b = device("b")
  await b.mustSync()
  assert.equal(b.text[path], "first")

  const files = [...a.vault.files.keys()]
  await assert.rejects(a.runtime.saveHistoryVersion(service, items[1]!, change!, { onProgress: () => a.runtime.dispose() }))
  assert.deepEqual([...a.vault.files.keys()], files)
}))
