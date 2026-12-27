import assert from "node:assert/strict"
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { sha256Hex } from "../../src/lib/bytes"
import { createV4WholeBufferContentSource } from "../../src/lib/v4/content-source"
import type { V4LocalIo } from "../../src/lib/v4/local-io"
import { createV4PlatformIo } from "../../src/lib/v4/platform-io"
import { applyV4RecoveryLocalMutations, createV4RecoveryStore, discardV4RecoveryStages, recoverV4PendingState } from "../../src/lib/v4/recovery-store"
import type { V4RecoveryPayload } from "../../src/lib/v4/recovery-types"
import type { V4StageRef } from "../../src/lib/v4/staging-store"

const enc = (value: string): Uint8Array => new TextEncoder().encode(value)
const dec = (value: Uint8Array): string => new TextDecoder().decode(value)
type Plan = { path: string; before?: string; after?: string }

/** A vault whose process can die before any chosen write. Everything after that point fails, like a kill. */
abstract class Fixture {
  operations = 0
  dieBefore = Infinity
  journalBytes = 0
  journalWrites = 0
  readonly stages = new Map<string, V4StageRef>()
  abstract readonly io: V4LocalIo
  abstract seedFile(file: string, value: string): Promise<{ size: number; mtime: number }>
  abstract seedStage(stage: V4StageRef, bytes: Uint8Array): Promise<void>
  abstract files(): Promise<Record<string, string>>
  abstract leftovers(): string[]
  abstract readJournal(file: string): Promise<string | null>
  abstract writeJournal(file: string, value: string): Promise<void>

  /** Counts one durable operation. */
  tick(): void {
    this.operations++
    if (this.operations >= this.dieBefore) throw new Error("process killed")
  }
  reopen(): void { this.operations = 0; this.dieBefore = Infinity }

  get store() {
    return createV4RecoveryStore({
      root: "wal", repoId: "owner/repo#main",
      adapter: {
        exists: async file => await this.readJournal(file) !== null,
        read: async file => (await this.readJournal(file))!,
        mkdir: async () => undefined,
        write: async (file, value) => { this.tick(); this.journalWrites++; this.journalBytes += value.length; await this.writeJournal(file, value) },
      },
    })
  }

  async prepare(plans: readonly Plan[]): Promise<void> {
    const mutations: V4RecoveryPayload["mutations"] = []
    for (const [index, plan] of plans.entries()) {
      const seeded = plan.before === undefined ? undefined : await this.seedFile(plan.path, plan.before)
      const precondition = seeded
        ? { path: plan.path, exists: true as const, ...seeded, hash: await sha256Hex(enc(plan.before!)) }
        : { path: plan.path, exists: false as const }
      if (plan.after === undefined) { mutations.push({ id: `m${index}`, kind: "trash", path: plan.path, precondition }); continue }
      const bytes = enc(plan.after)
      const stage = { stageId: `stage-${index}`, size: bytes.byteLength, hash: await sha256Hex(bytes), mtime: 20 }
      this.stages.set(stage.stageId, stage)
      await this.seedStage(stage, bytes)
      mutations.push({ id: `m${index}`, kind: "stage-write", path: plan.path, stage, precondition })
    }
    await this.store.save({ runId: "run", phase: "remote-verified", expectedRemoteHead: "old", verifiedRemoteHead: "new", payload: { mutations, completedMutationIds: [] } })
    this.operations = this.journalBytes = this.journalWrites = 0
  }

  async apply() { return applyV4RecoveryLocalMutations({ store: this.store, snapshot: (await this.store.load())!, io: this.io }) }
  /** What the runtime does on the next sync: replay, then clean up every stage before planning again. */
  async recover() {
    this.reopen()
    const result = await recoverV4PendingState({ store: this.store, snapshot: (await this.store.load())!, io: this.io, currentRemoteHead: "new" })
    await discardV4RecoveryStages(result.snapshot, this.io)
    return result
  }
}

class Mobile extends Fixture {
  readonly vault = new Map<string, { bytes: Uint8Array; mtime: number }>()
  readonly stageBytes = new Map<string, Uint8Array>()
  readonly journal = new Map<string, string>()
  // Case-insensitive like most device storage, so names that differ only in case are the same file.
  private key(file: string): string { return file.toLowerCase() }
  readonly io: V4LocalIo = {
    listFiles: async () => [],
    stat: async file => { const found = this.vault.get(this.key(file)); return found ? { path: file, size: found.bytes.byteLength, mtime: found.mtime } : null },
    read: async file => this.vault.get(this.key(file))!.bytes.slice(),
    write: async (file, bytes, mtime = 0) => { this.tick(); this.vault.set(this.key(file), { bytes: bytes.slice(), mtime }) },
    trash: async file => { this.tick(); this.vault.delete(this.key(file)) },
    staging: {
      beginStage: async () => { throw new Error("unused") },
      stageSource: async () => { throw new Error("unused") },
      open: async ref => {
        const bytes = this.stageBytes.get(ref.stageId)
        if (!bytes) throw new Error(`stage is gone: ${ref.stageId}`)
        return createV4WholeBufferContentSource(bytes)
      },
      remove: async ref => { this.tick(); this.stageBytes.delete(ref.stageId) },
    },
  }
  async seedFile(file: string, value: string) { this.vault.set(this.key(file), { bytes: enc(value), mtime: 10 }); return { size: enc(value).byteLength, mtime: 10 } }
  async seedStage(stage: V4StageRef, bytes: Uint8Array) { this.stageBytes.set(stage.stageId, bytes) }
  async files() { return Object.fromEntries([...this.vault].map(([file, { bytes }]) => [file, dec(bytes)] as const).sort()) }
  leftovers() { return [...this.stageBytes.keys()] }
  async readJournal(file: string) { return this.journal.get(file) ?? null }
  async writeJournal(file: string, value: string) { this.journal.set(file, value) }
}

/** Uses the real desktop rename, backup and rollback code on real files. */
class Desktop extends Fixture {
  constructor(private readonly root: string) { super() }
  private full = (file: string): string => path.join(this.root, file)
  private readonly platform = createV4PlatformIo({ platform: "desktop", desktopRootPath: this.root, resolveDesktopPath: this.full })
  private stagePath(id: string): string { return `stages/${id}.bin` }
  private options(input: { stage: V4StageRef; precondition: Parameters<NonNullable<V4LocalIo["commitStage"]>>[0]["precondition"] }) {
    return { expectedTarget: input.precondition, expectedStageSize: input.stage.size, expectedStageSha256: input.stage.hash }
  }
  readonly io: V4LocalIo = {
    preferStagedCommit: true,
    listFiles: async () => [],
    stat: async file => { const found = await this.platform.statFile(file); return found ? { path: file, ...found } : null },
    read: async file => this.platform.readWhole(file),
    write: async () => { throw new Error("desktop replaces files by rename") },
    trash: async file => { this.tick(); await rm(this.full(file)) },
    staging: {
      beginStage: async () => { throw new Error("unused") },
      stageSource: async () => { throw new Error("unused") },
      open: async () => { throw new Error("unused") },
      remove: async ref => { this.tick(); await this.platform.removeStage(this.stagePath(ref.stageId)) },
    },
    commitStage: async input => { this.tick(); await this.platform.commitStage(this.stagePath(input.stage.stageId), input.path, this.options(input)) },
    rollbackStage: async input => { this.tick(); await this.platform.rollbackStage(this.stagePath(input.stage.stageId), input.path, this.options(input)) },
    finalizeStage: async input => { this.tick(); await this.platform.finalizeStage(this.stagePath(input.stage.stageId), input.path, this.options(input)) },
  }
  async seedFile(file: string, value: string) {
    await mkdir(path.dirname(this.full(file)), { recursive: true })
    await writeFile(this.full(file), value)
    await utimes(this.full(file), new Date(10_000), new Date(10_000))
    return { size: enc(value).byteLength, mtime: Math.round(statSync(this.full(file)).mtimeMs) }
  }
  async seedStage(stage: V4StageRef, bytes: Uint8Array) { await mkdir(this.full("stages"), { recursive: true }); await writeFile(this.full(this.stagePath(stage.stageId)), bytes) }
  async files() {
    const names = readdirSync(this.root).filter(name => name.endsWith(".md")).sort()
    return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(this.full(name), "utf8")] as const)))
  }
  leftovers() { return existsSync(this.full("stages")) ? readdirSync(this.full("stages")) : [] }
  async readJournal(file: string) { return existsSync(this.full(file)) ? readFile(this.full(file), "utf8") : null }
  async writeJournal(file: string, value: string) { await mkdir(path.dirname(this.full(file)), { recursive: true }); await writeFile(this.full(file), value) }
}

async function eachPlatform(run: (create: () => Promise<Fixture>, name: string) => Promise<void>): Promise<void> {
  await run(async () => new Mobile(), "mobile")
  await mkdir(path.resolve(".tmp"), { recursive: true })
  const root = await mkdtemp(path.resolve(".tmp", "batched-receipts-"))
  let count = 0
  try {
    await run(async () => { const dir = path.join(root, String(count++)); await mkdir(dir); return new Desktop(dir) }, "desktop")
  } finally { await rm(root, { recursive: true, force: true }) }
}

const PLANS: readonly Plan[] = [
  { path: "new-1.md", after: "one" },
  { path: "changed-1.md", before: "old", after: "changed" },
  { path: "gone-1.md", before: "bye" },
  { path: "new-2.md", after: "two" },
  // Renamed in case only, then an unrelated note takes over a deleted name.
  { path: "case.md", before: "same" },
  { path: "Case.md", after: "same" },
  { path: "taken.md", before: "first" },
  { path: "taken.md", after: "second" },
  { path: "changed-2.md", before: "old 2", after: "changed 2" },
  { path: "gone-2.md", before: "bye 2" },
  { path: "new-3.md", after: "three" },
  // Desktop writes neighbouring new files at the same time.
  ...Array.from({ length: 11 }, (_, index) => ({ path: `together-${index}.md`, after: `together ${index}` })),
]
const lower = (files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).map(([file, value]) => [file.toLowerCase(), value] as const).sort())
const RESULT = { "case.md": "same", "changed-1.md": "changed", "changed-2.md": "changed 2", "new-1.md": "one", "new-2.md": "two", "new-3.md": "three", "taken.md": "second",
  ...Object.fromEntries(PLANS.filter(plan => plan.path.startsWith("together")).map(plan => [plan.path, plan.after!])) }

test("a kill before any single write is recovered completely", { timeout: 120_000 }, () => eachPlatform(async (create, name) => {
  const clean = await create()
  await clean.prepare(PLANS)
  assert.equal((await clean.apply()).replanRequired, false)
  assert.deepEqual(lower(await clean.files()), RESULT)
  assert.deepEqual(clean.leftovers(), [])
  assert.ok(clean.operations > PLANS.length)
  for (let point = 1; point <= clean.operations; point++) {
    const device = await create()
    await device.prepare(PLANS)
    device.dieBefore = point
    // Failing to remove a stage is ignored by design, so a late kill may not surface as an error.
    await device.apply().catch(() => undefined)
    device.reopen()
    const result = await device.apply()
    assert.equal(result.replanRequired, false, `${name} killed before operation ${point}`)
    assert.deepEqual(lower(await device.files()), RESULT, `${name} killed before operation ${point}`)
    assert.equal(result.snapshot.payload!.completedMutationIds.length, PLANS.length)
    await device.recover()
    assert.deepEqual(lower(await device.files()), RESULT)
    assert.deepEqual(device.leftovers(), [], `${name} killed before operation ${point}`)
  }
}))

test("notes edited after a kill are never overwritten or removed", { timeout: 120_000 }, () => eachPlatform(async (create, name) => {
  const plans: Plan[] = [{ path: "new-1.md", after: "one" }, { path: "gone.md", before: "bye" }, { path: "new-2.md", after: "two" }, { path: "new-3.md", after: "three" }]
  const clean = await create()
  await clean.prepare(plans)
  await clean.apply()
  for (let point = 1; point <= clean.operations; point++) for (const { path: edited } of plans) {
    const device = await create()
    await device.prepare(plans)
    device.dieBefore = point
    await device.apply().catch(() => undefined)
    await device.seedFile(edited, "typed by the user")
    await device.recover()
    assert.equal((await device.files())[edited], "typed by the user", `${name} killed before operation ${point}, edited ${edited}`)
    assert.deepEqual(device.leftovers(), [])
  }
}))

test("editing a note that was just replaced does not block sync after a kill", () => eachPlatform(async create => {
  const device = await create()
  await device.prepare([{ path: "replaced.md", before: "old", after: "new" }, { path: "next.md", after: "next" }])
  await assert.rejects(applyV4RecoveryLocalMutations({
    store: device.store, snapshot: (await device.store.load())!, io: device.io,
    onApplied: () => { device.dieBefore = 0 },
  }))
  await device.seedFile("replaced.md", "typed by the user")
  await device.recover()
  assert.equal((await device.files())["replaced.md"], "typed by the user")
}))

test("a stopped run keeps the receipts of everything it applied", () => eachPlatform(async (create, name) => {
  for (const reason of ["cancelled", "changed", "failed"] as const) {
    const device = await create()
    await device.prepare(Array.from({ length: 8 }, (_, index) => ({ path: `${index}.md`, after: `${index}` })))
    const controller = new AbortController()
    const snapshot = (await device.store.load())!
    const run = applyV4RecoveryLocalMutations({
      store: device.store, snapshot, io: device.io, signal: controller.signal,
      onApplying: mutation => { if (reason === "failed" && mutation.id === "m5") throw new Error("disk problem") },
      onApplied: mutation => { if (reason === "cancelled" && mutation.id === "m4") controller.abort() },
    })
    if (reason === "changed") {
      await device.seedFile("5.md", "typed by the user")
      assert.equal((await run).replanRequired, true)
    } else await assert.rejects(run)
    const saved = (await device.store.load())!
    const written = Object.entries(await device.files()).flatMap(([file, value]) => file === `${value}.md` ? [`m${value}`] : [])
    assert.deepEqual(saved.payload!.completedMutationIds, written, reason)
    // The neighbours of the stopping file were already being written on desktop.
    assert.deepEqual(written, ["m0", "m1", "m2", "m3", "m4", ...name === "mobile" ? [] : reason === "cancelled" ? ["m5", "m6", "m7"] : ["m6", "m7"]], reason)
  }
}))

test("only independent files are written at the same time", async () => {
  await mkdir(path.resolve(".tmp"), { recursive: true })
  const root = await mkdtemp(path.resolve(".tmp", "independent-"))
  try {
    const device = new Desktop(root)
    await device.prepare(["one.md", "Same.md", "same.md", "folder", "folder/note.md"].map(file => ({ path: file, after: file })))
    const running = new Set<string>()
    let most = 0
    const commit = device.io.commitStage!.bind(device.io)
    device.io.commitStage = async input => {
      const key = input.path.toLowerCase()
      for (const other of running) assert.ok(other !== key && !other.startsWith(`${key}/`) && !key.startsWith(`${other}/`), `${other} and ${key}`)
      running.add(key)
      most = Math.max(most, running.size)
      try { return await commit(input) } finally { running.delete(key) }
    }
    // The second name of the same file finds the first one there and asks for a new plan.
    assert.equal((await device.apply()).replanRequired, true)
    assert.equal(most, 2)
    assert.equal(await readFile(path.join(root, "same.md"), "utf8"), "Same.md")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a problem with one file is reported even when another file next to it only changed", () => eachPlatform(async create => {
  const device = await create()
  await device.prepare(Array.from({ length: 4 }, (_, index) => ({ path: `${index}.md`, after: `${index}` })))
  await device.seedFile("2.md", "typed by the user")
  await assert.rejects(applyV4RecoveryLocalMutations({
    store: device.store, snapshot: (await device.store.load())!, io: device.io,
    onApplying: mutation => { if (mutation.id === (device instanceof Desktop ? "m3" : "m1")) throw new Error("disk problem") },
  }), /disk problem/u)
  assert.equal((await device.files())["2.md"], "typed by the user")
}))

test("a note created while its new version is being written is kept", async () => {
  await mkdir(path.resolve(".tmp"), { recursive: true })
  const root = await mkdtemp(path.resolve(".tmp", "created-late-"))
  try {
    await writeFile(path.join(root, "stage.bin"), "received")
    const io = createV4PlatformIo({ platform: "desktop", desktopRootPath: root, resolveDesktopPath: file => path.join(root, file) })
    await assert.rejects(io.commitStage("stage.bin", "note.md", {
      expectedTarget: { exists: false }, expectedStageSize: 8, expectedStageSha256: await sha256Hex(enc("received")),
      assertNoOpenEditor: () => writeFileSync(path.join(root, "note.md"), "typed by the user"),
    }), /local target changed/u)
    assert.deepEqual([await readFile(path.join(root, "note.md"), "utf8"), await readFile(path.join(root, "stage.bin"), "utf8")], ["typed by the user", "received"])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a journal is read before the first save and again after a failed one", async () => {
  const device = new Mobile()
  await device.prepare([{ path: "a.md", after: "a" }])
  let reads = 0
  const read = device.readJournal.bind(device)
  device.readJournal = async file => { reads++; return read(file) }
  const { store } = device
  const { header, payload } = (await store.load())!
  const save = () => store.save({ runId: header.runId, phase: "local-committing", expectedRemoteHead: "old", verifiedRemoteHead: "new", payload })
  reads = 0
  assert.equal((await save()).header.generation, 2)
  assert.ok(reads > 0)
  reads = 0
  assert.equal((await save()).header.generation, 3)
  assert.equal(reads, 0)
  // The write may have reached the disk although it reported an error.
  const write = device.writeJournal.bind(device)
  device.writeJournal = async (file, value) => { await write(file, value); throw new Error("disk problem") }
  await assert.rejects(save(), /disk problem/u)
  device.writeJournal = write
  assert.equal((await save()).header.generation, 5)
  assert.equal((await device.store.load())!.header.generation, 5)
})

test("receiving many notes writes a small journal and frees stages as it goes", async () => {
  const device = new Mobile()
  await device.prepare(Array.from({ length: 1_000 }, (_, index) => ({ path: `folder/note-${index}.md`, after: `note ${index}` })))
  let mostStages = 0
  const remove = device.io.staging!.remove.bind(device.io.staging)
  let kept = 0
  device.io.staging!.remove = async ref => { kept--; await remove(ref) }
  const write = device.io.write.bind(device.io)
  device.io.write = async (...input) => { kept++; mostStages = Math.max(mostStages, kept); await write(...input) }
  await device.apply()
  assert.equal(device.journalWrites, 20)
  assert.equal(mostStages, 50)
  assert.ok(device.journalBytes < 12_000_000, `${device.journalBytes}`)
  assert.deepEqual(device.leftovers(), [])
})

test("large files get a receipt by size", async () => {
  const large = new Mobile()
  const value = "x".repeat(6 * 1024 * 1024)
  await large.prepare(Array.from({ length: 6 }, (_, index) => ({ path: `${index}.md`, after: value + index })))
  await large.apply()
  assert.equal(large.journalWrites, 2)
})
