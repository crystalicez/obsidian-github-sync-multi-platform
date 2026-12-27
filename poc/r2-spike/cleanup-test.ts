import { createHash } from "node:crypto"
import { randomBytes, toHex } from "../../src/lib/bytes"
import { openRepositoryKeys } from "../../src/lib/object-store/envelope"
import type { CleanupPlan } from "../../src/lib/object-store/retention"
import { S3ObjectStore, type HttpTransport, type S3StoreConfig } from "../../src/lib/object-store/s3-store"
import { SnapshotRepository } from "../../src/lib/object-store/snapshot-repository"
import { boundedMap } from "../../src/lib/v4/bounded-map"
import { randomContent } from "./benchmark"
import { Device } from "../../tests/object-store/runtime-device"

const FOLDER = /^obsidian-sync-spike\/cleanup-[0-9a-f]{32}$/u
const PASSPHRASE = "synthetic cleanup test"
const MIB = 1024 * 1024

export interface CleanupTestInput {
  target: Omit<S3StoreConfig, "prefix">
  transport: HttpTransport
  now?: () => number
}

type Files = Map<string, Uint8Array>

function expect(condition: boolean, message: string): void { if (!condition) throw new Error(`Cleanup test failed: ${message}`) }

/** Depends only on the folder name, so the second half can run a day later without any saved state. */
function content(folder: string, name: string, size: number): Uint8Array {
  return new Uint8Array(createHash("shake256", { outputLength: size }).update(`${folder}|${name}`).digest())
}

/** What the vault contained after each of the three syncs of the first half. */
function versions(folder: string): Files[] {
  const first: Files = new Map()
  for (let index = 0; index < 40; index++) first.set(`Notes/${index}.md`, content(folder, `note ${index}`, 2_048))
  first.set("Media/kept.bin", content(folder, "kept", 4 * MIB))
  first.set("Media/replaced.bin", content(folder, "replaced 1", 6 * MIB))
  first.set("Media/deleted.bin", content(folder, "deleted", 12 * MIB))
  // Synced alone, so that its pack belongs to expired history only and must disappear completely.
  const second: Files = new Map(first).set("Media/temporary.bin", content(folder, "temporary", 8 * MIB))
  const third: Files = new Map(first)
  for (let index = 0; index < 5; index++) third.set(`Notes/${index}.md`, content(folder, `note ${index} edited`, 2_048))
  third.set("Media/replaced.bin", content(folder, "replaced 2", 6 * MIB))
  third.delete("Media/deleted.bin")
  return [first, second, third]
}

function assertFiles(actual: ReadonlyMap<string, Uint8Array>, expected: ReadonlyMap<string, Uint8Array>, what: string): void {
  // Files of the second half have their own names, so that it can be repeated.
  const paths = [...actual.keys()].filter(path => !path.startsWith("Later/"))
  expect(paths.length === expected.size, `${what}: ${paths.length} files instead of ${expected.size}`)
  for (const [path, bytes] of expected) expect(Buffer.from(bytes).equals(actual.get(path) ?? new Uint8Array(1)), `${what}: ${path}`)
}

function tools({ target, transport, now }: CleanupTestInput, folder: string) {
  if (!FOLDER.test(folder)) throw new Error("Not a folder of this test.")
  const store = (): S3ObjectStore => new S3ObjectStore({ ...target, prefix: folder }, transport, now ? { now } : {})
  const clock = now ? { now } : {}
  return {
    store,
    device: (name: string): Device => new Device({ endpoint: "" }, name, { passphrase: PASSPHRASE, createStore: store, ...clock }),
    repository: async (): Promise<SnapshotRepository> => {
      const repository = new SnapshotRepository(store(), await openRepositoryKeys(store(), PASSPHRASE), clock)
      await repository.refresh()
      return repository
    },
  }
}

const keysOf = async (store: S3ObjectStore, folder: "objects" | "heads"): Promise<string[]> => (await store.list(`${folder}/`)).map(entry => entry.key)

/** Uploads content that no snapshot will ever refer to, like a sync that was interrupted. Returns its keys. */
async function abandonUpload(repository: SnapshotRepository, store: S3ObjectStore, bytes: Uint8Array): Promise<string[]> {
  const before = new Set(await keysOf(store, "objects"))
  const prepared = await repository.prepare({ puts: [{ path: "Later/abandoned.bin", size: bytes.byteLength, mtime: 1, read: async () => bytes }] })
  await prepared.uploads
  const added = (await keysOf(store, "objects")).filter(key => !before.has(key))
  expect(added.length > 0, "abandoned upload is stored")
  return added
}

const isEmpty = (plan: CleanupPlan): boolean => plan.expiredGenerations.length === 0 && plan.objectKeys.length === 0

/** First half: three syncs and one abandoned upload. Nothing may be removable yet. */
export async function startCleanupTest(input: CleanupTestInput, folder = `obsidian-sync-spike/cleanup-${toHex(randomBytes(16))}`) {
  const { store, device, repository } = tools(input, folder)
  const a = device("cleanup-a")
  try {
    let previous: Files = new Map()
    for (const files of versions(folder)) {
      for (const [path, bytes] of files) if (previous.get(path) !== bytes) {
        a.vault.set(path, bytes)
        a.runtime.enqueueModify(path, a.vault.mtime)
      }
      for (const path of previous.keys()) if (!files.has(path)) a.remove(path)
      await a.mustSync()
      previous = files
    }
    await abandonUpload(await repository(), store(), content(folder, "abandoned", 3 * MIB))
    const plan = await a.remote.planCleanup(1)
    expect(plan.newestGeneration === 3, "three snapshots")
    expect(isEmpty(plan) && plan.waitingBytes > 3 * MIB, "nothing is removable on the first day")
    const entries = await store().list("")
    return { folder, objects: entries.length, storedBytes: plan.storedBytes, newestAt: Math.max(...entries.map(entry => entry.lastModified)) }
  } finally { a.runtime.dispose() }
}

/**
 * Second half, more than 24 hours later: really deletes, then checks what is left. Every check of the plan
 * comes before the first deletion. The folder is emptied only after success, to keep evidence of a failure.
 */
export async function finishCleanupTest(input: CleanupTestInput, folder: string) {
  const { store, device, repository } = tools(input, folder)
  const [, , third] = versions(folder)
  const devices = [device("cleanup-b"), device("cleanup-c")] as const
  const [b, c] = devices
  const raw = store()
  try {
    await b.mustSync()
    assertFiles(b.vault.bytes, third!, "new device before cleanup")
    b.vault.set(`Later/${toHex(randomBytes(8))}.md`, randomBytes(2_048))
    b.runtime.enqueueModify([...b.vault.bytes.keys()].at(-1)!, b.vault.mtime)
    await b.mustSync()
    const fresh = await abandonUpload(await repository(), raw, randomContent(MIB))

    const plan = await b.remote.planCleanup(1)
    expect(plan.expiredGenerations.join() === "1,2", `snapshots 1 and 2 have expired, not "${plan.expiredGenerations.join()}"`)
    expect(plan.oldestRetainedGeneration === 3, "the snapshot replaced just now is kept")
    expect(plan.objectKeys.length > 1 && plan.deletableBytes > 11 * MIB, "expired history and the abandoned upload are removable")
    expect(fresh.every(key => !plan.objectKeys.includes(key)), "a new upload is not removable")
    const before = { objects: await keysOf(raw, "objects"), heads: await keysOf(raw, "heads") }

    const { repacked } = await b.remote.applyCleanup(plan)
    expect(repacked, "repacking")
    const after = { objects: await keysOf(raw, "objects"), heads: await keysOf(raw, "heads") }
    const removed = before.objects.filter(key => !after.objects.includes(key)).sort()
    expect(removed.join() === [...plan.objectKeys].sort().join(), "exactly the listed objects are gone")
    expect(before.heads.filter(key => !after.heads.includes(key)).length === 2, "exactly two snapshots are gone")
    // A listing may be right while an old copy is still served.
    const reads = await boundedMap(removed, 6, key => raw.get(key))
    expect(reads.every(result => result.status === "missing"), "deleted objects can no longer be read")

    await c.mustSync()
    assertFiles(c.vault.bytes, third!, "new device after cleanup")
    const reader = await repository()
    const kept = await reader.loadSnapshot(3)
    // Snapshots name files by a keyed hash, so compare contents. Media files are stored under data/ as well.
    const restored = new Set<string>()
    const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
    await reader.readFiles([...kept.keys()].filter(path => path.includes("/data/")), (_record, bytes) => { restored.add(digest(bytes)) }, kept)
    expect(restored.size === third!.size && [...third!.values()].every(bytes => restored.has(digest(bytes))), "the kept old snapshot is complete")
    expect(await reader.loadSnapshot(2).then(() => false, () => true), "an expired snapshot is refused")
    b.write("Later/after.md", toHex(randomBytes(8)))
    await b.mustSync()
    await c.mustSync()
    expect(Buffer.from(b.vault.bytes.get("Later/after.md")!).equals(c.vault.bytes.get("Later/after.md") ?? new Uint8Array(1)), "sync after cleanup")
    const again = await b.remote.planCleanup(1)
    expect(isEmpty(again), "nothing is left for a second cleanup")

    await boundedMap(await raw.list(""), 6, entry => raw.delete(entry.key))
    expect((await raw.list("")).length === 0, `empty the test folder ${folder}`)
    return {
      result: "PASS", folder, removedSnapshots: plan.expiredGenerations.length, removedObjects: removed.length, removedBytes: plan.deletableBytes,
      repackedPacks: plan.repackObjects.length, storedBytesBefore: plan.storedBytes, storedBytesAfter: again.storedBytes, testFolderEmptied: true,
    }
  } finally { for (const item of devices) item.runtime.dispose() }
}
