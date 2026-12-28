import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Notice, Platform, TFile } from "obsidian"
import { type Device, withServer } from "./runtime-device"

const STAGES = ".obsidian/plugins/object-store-test/github-sync-v4-stage"

/** A vault with real files, which receives files the way desktops do: by renaming. */
class DiskVault {
  mtime = Date.now()
  readonly adapter: Record<string, unknown>

  constructor(readonly root: string) {
    const at = this.at
    const parent = (file: string): string => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); return at(file) }
    this.adapter = {
      getFullPath: at,
      read: async (file: string) => fs.readFileSync(at(file), "utf8"),
      write: async (file: string, value: string) => fs.writeFileSync(parent(file), value),
      exists: async (file: string) => fs.existsSync(at(file)),
      stat: async (file: string) => fs.statSync(at(file), { throwIfNoEntry: false }) ?? null,
      mkdir: async (file: string) => { fs.mkdirSync(at(file), { recursive: true }) },
      list: async (folder: string) => ({ files: fs.readdirSync(at(folder)).map(name => `${folder}/${name}`), folders: [] }),
      copy: async (from: string, to: string) => fs.copyFileSync(at(from), at(to), fs.constants.COPYFILE_EXCL),
      remove: async (file: string) => fs.rmSync(at(file), { force: true }),
    }
  }

  readonly at = (file: string): string => path.join(this.root, file)
  private file(name: string): TFile {
    const { size, mtimeMs } = fs.statSync(this.at(name))
    return Object.assign(Object.create(TFile.prototype) as TFile, { path: name, name, stat: { size, ctime: 0, mtime: Math.round(mtimeMs) } })
  }
  get names(): string[] { return fs.readdirSync(this.root).filter(name => name !== ".obsidian").sort() }
  getFiles(): TFile[] { return this.names.map(name => this.file(name)) }
  getAbstractFileByPath(name: string): TFile | null { return fs.existsSync(this.at(name)) ? this.file(name) : null }
  async readBinary(file: TFile): Promise<Uint8Array> { return new Uint8Array(fs.readFileSync(this.at(file.path))) }
  async createFolder(): Promise<void> {}
  set(name: string, bytes: Uint8Array): void { fs.writeFileSync(this.at(name), bytes) }
  delete(name: string): void { fs.rmSync(this.at(name)) }
  get text(): Record<string, string> { return Object.fromEntries(this.names.map(name => [name, fs.readFileSync(this.at(name), "utf8")])) }
}

/** Like losing power after `count` changes of vault files. */
async function losingPowerAfter<T>(count: number, task: () => Promise<T>): Promise<T> {
  const { renameSync, rmSync } = fs
  const step = (): void => { if (count-- <= 0) throw new Error("power lost") }
  fs.renameSync = (from, to) => { step(); renameSync(from, to) }
  fs.rmSync = (file, options) => { step(); rmSync(file, options) }
  syncBuiltinESMExports()
  try { return await task() } finally {
    Object.assign(fs, { renameSync, rmSync })
    syncBuiltinESMExports()
  }
}

async function withDisk(run: (disk: (device: Device) => DiskVault) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "replaced-storage-"))
  const platform = Platform as { isDesktopApp: boolean }
  const before = platform.isDesktopApp
  platform.isDesktopApp = true
  try {
    await run(device => {
      const vault = new DiskVault(path.join(root, device.name))
      fs.mkdirSync(vault.root)
      ;(device as unknown as { vault: DiskVault }).vault = vault
      device.restart()
      return vault
    })
  } finally {
    platform.isDesktopApp = before
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// One rename moves the user's note aside, the next one puts the received note in its place.
for (const [steps, operation, expected, said] of [
  [1, "manualSync", { "note.md": "first" }, /Restored: note\.md\./u],
  [1, "forcePush", { "note.md": "first" }, /Restored: note\.md\./u],
  [2, "manualSync", { "note.md": "second, by b" }, /Kept as copies to compare: note\.conflict-local-\w+\.md\./u],
] as const) {
  test(`${operation} keeps the user's file when storage was emptied after ${steps} of 2 steps of replacing it`, () => withDisk(disk => withServer(async (server, device) => {
    const a = device("a")
    const b = device("b")
    const vault = disk(a)
    a.write("note.md", "first")
    await a.mustSync()
    const other = disk(b)
    await b.mustSync()
    b.write("note.md", "second, by b")
    await b.mustSync()

    assert.equal(await losingPowerAfter(steps, () => a.sync()), "failed")
    a.restart()
    const backups = fs.readdirSync(vault.at(STAGES)).filter(name => name.endsWith(".target-backup"))
    assert.equal(backups.length, 1)
    server.objects.clear()
    Notice.messages.length = 0
    await a.mustSync(operation)
    const { "note.md": note, ...copies } = vault.text
    assert.deepEqual({ "note.md": note }, expected)
    assert.deepEqual(Object.values(copies), steps === 2 ? ["first"] : [])
    assert.match(Notice.messages.join("\n"), said)
    assert.equal(fs.readFileSync(vault.at(`${STAGES}/${backups[0]}`), "utf8"), "first")

    await b.mustSync()
    await a.mustSync()
    await b.mustSync()
    assert.deepEqual(other.text, vault.text)
    assert.ok(Object.values(other.text).includes("first"))
  })))
}

test("a copy that was cut off by a power failure is made again", () => withDisk(disk => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  const vault = disk(a)
  a.write("note.md", "first")
  await a.mustSync()
  await b.mustSync()
  b.write("note.md", "second, by b")
  await b.mustSync()
  assert.equal(await losingPowerAfter(2, () => a.sync()), "failed")
  a.restart()
  server.objects.clear()
  const { copy } = vault.adapter
  vault.adapter["copy"] = async (_from: string, to: string) => {
    fs.writeFileSync(vault.at(to), "fi")
    throw new Error("power lost")
  }
  assert.equal(await a.sync(), "failed")
  Object.assign(vault.adapter, { copy })
  a.restart()
  Notice.messages.length = 0
  await a.mustSync()
  assert.deepEqual(Object.values(vault.text).sort(), ["fi", "first", "second, by b"])
  const complete = Object.entries(vault.text).find(([, text]) => text === "first")![0]
  assert.ok(Notice.messages.some(message => message.includes(complete)))
})))
