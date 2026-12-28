import { randomBytes, toHex, utf8ToBytes } from "../bytes"
import { boundedMap } from "../v4/bounded-map"
import { HEAD_FOLDER, numberedKey, parseNumberedKey } from "./numbered"
import { applySegment, CLEANUP_GRACE_MS, OBJECT_FOLDER, SnapshotDamagedError, type SnapshotRecord, type SnapshotRepository } from "./snapshot-repository"
import { ObjectStoreHttpError, type ObjectStore } from "./types"

const DAY = 24 * 60 * 60 * 1000
const DELETE_CONCURRENCY = 6
/** Repacking copies the live part, so it must free clearly more than it moves. */
const REPACK_DEAD_SHARE = 0.5
/** A single run downloads and uploads at most this much; the next cleanup continues. */
const MAX_REPACK_BYTES = 512 * 1024 * 1024

export interface RetentionPolicy {
  /** Every snapshot that was current at some moment in this period stays restorable. Minimum 1. */
  historyDays: number
}

export interface CleanupPlan {
  newestGeneration: number
  oldestRetainedGeneration: number
  expiredGenerations: number[]
  /** Unreferenced content and index objects past the grace period. */
  objectKeys: string[]
  storedBytes: number
  deletableBytes: number
  /** Unreferenced but too new to remove; may belong to an upload in progress. */
  waitingBytes: number
  /** Dead ranges inside packs that still hold live chunks. Repacking reclaims most of them. */
  fragmentedBytes: number
  /** Mostly dead packs whose current files should be rewritten. */
  repackObjects: string[]
  repackBytes: number
  /** Becomes removable `historyDays` after repacking, when no kept snapshot needs the old packs. */
  repackReclaimableBytes: number
}

/**
 * Object timestamps come from the server, so "now" must too: a device clock that runs ahead would
 * otherwise expire history and uploads early. Undefined when storage takes no new objects, for example
 * because it is full.
 */
async function serverNow(store: ObjectStore): Promise<number | undefined> {
  const key = `clock/${toHex(randomBytes(16))}`
  try {
    await store.put(key, utf8ToBytes("now"))
  } catch (error) {
    if (error instanceof ObjectStoreHttpError) return undefined
    throw error
  }
  try {
    const time = (await store.list(key, 1)).find(entry => entry.key === key)?.lastModified
    if (time === undefined || !Number.isFinite(time)) throw new Error("Object store did not report a usable time.")
    return time
  } finally {
    await store.delete(key).catch(() => undefined)
  }
}

/**
 * Read-only apart from one temporary clock object. Any unreadable retained index aborts the plan.
 *
 * Why the result is safe to apply later and while other devices sync: an object that is unreferenced
 * and older than the grace period can never become referenced again, because writers only reference
 * content of the newest snapshot or content they uploaded within the last few hours.
 */
export async function planCleanup(store: ObjectStore, repository: SnapshotRepository, policy: RetentionPolicy): Promise<CleanupPlan> {
  if (!(policy.historyDays >= 1)) throw new RangeError("History must be kept for at least one day.")
  const clock = await serverNow(store)
  const [headEntries, objects] = await Promise.all([store.list(`${HEAD_FOLDER}/`), store.list(`${OBJECT_FOLDER}/`)])
  // The newest stored object is never younger than now, so using its time can only keep more.
  const now = clock ?? [...headEntries, ...objects].reduce((latest, entry) => entry.lastModified > latest ? entry.lastModified : latest, 0)
  const heads = headEntries
    .map(entry => ({ generation: parseNumberedKey(HEAD_FOLDER, entry.key), size: entry.size, lastModified: entry.lastModified }))
    .sort((a, b) => b.generation - a.generation)
  const newest = heads[0]
  if (!newest) throw new Error("There is no snapshot to clean up.")

  // A snapshot stops being current when its successor appears, so that moment starts its retention.
  const cutoff = now - policy.historyDays * DAY
  let oldest = newest.generation
  for (let index = 1; index < heads.length; index++) {
    // Below a gap an interrupted cleanup already began removing history, even if the policy is longer now.
    if (heads[index]!.generation !== heads[index - 1]!.generation - 1) break
    const replacedAt = heads[index - 1]!.lastModified
    // `!(a < b)` also keeps a snapshot whose timestamp is unusable.
    if (!(replacedAt < cutoff)) oldest = heads[index]!.generation
  }

  const live = await collectLive(repository, newest.generation, oldest).catch((error: unknown) => {
    if (!(error instanceof SnapshotDamagedError)) throw error
    throw new Error(`Part of the kept history is missing or damaged, so it is unclear what can be removed. If other devices cannot sync, use Force Push first. Cleanup works again once that part is older than ${policy.historyDays} days.`)
  })
  const stored = new Set(objects.map(object => object.key))
  repository.noteMissing([...live.current.keys()].filter(id => !stored.has(`${OBJECT_FOLDER}/${id}`)))
  const candidates: Array<{ id: string; size: number; dead: number; current: number }> = []
  const plan: CleanupPlan = {
    newestGeneration: newest.generation, oldestRetainedGeneration: oldest,
    expiredGenerations: heads.filter(head => head.generation < oldest).map(head => head.generation).sort((a, b) => a - b),
    objectKeys: [], storedBytes: 0, deletableBytes: 0, waitingBytes: 0, fragmentedBytes: 0, repackObjects: [], repackBytes: 0, repackReclaimableBytes: 0,
  }
  for (const head of heads) {
    plan.storedBytes += head.size
    if (head.generation < oldest) plan.deletableBytes += head.size
  }
  for (const object of objects) {
    plan.storedBytes += object.size
    const id = object.key.slice(OBJECT_FOLDER.length + 1)
    if (live.segments.has(id)) continue
    const chunks = live.packs.get(id)
    if (chunks) {
      const dead = Math.max(0, object.size - total(chunks))
      plan.fragmentedBytes += dead
      const current = total(live.current.get(id))
      // A pack that only history needs disappears with that history. Full storage cannot take rewritten packs.
      if (current > 0 && dead >= object.size * REPACK_DEAD_SHARE && clock !== undefined) candidates.push({ id, size: object.size, dead, current })
    } else if (/^[0-9a-f]{32}$/u.test(id) && object.lastModified < now - CLEANUP_GRACE_MS) {
      plan.objectKeys.push(object.key)
      plan.deletableBytes += object.size
    } else {
      plan.waitingBytes += object.size
    }
  }
  for (const pack of candidates.sort((a, b) => a.current / a.size - b.current / b.size)) {
    if (plan.repackBytes + pack.current > MAX_REPACK_BYTES) continue
    plan.repackObjects.push(pack.id)
    plan.repackBytes += pack.current
    plan.repackReclaimableBytes += pack.size - pack.current
  }
  return plan
}

/**
 * Expired heads go first, so no remaining head ever refers to a deleted object. Stopping at any point
 * leaves a valid repository, and the next cleanup removes what is left.
 */
export async function applyCleanup(store: ObjectStore, plan: CleanupPlan, onProgress?: (done: number, total: number) => void): Promise<void> {
  const count = plan.expiredGenerations.length + plan.objectKeys.length
  let done = 0
  const remove = async (key: string): Promise<void> => {
    await store.delete(key)
    onProgress?.(++done, count)
  }
  await boundedMap(plan.expiredGenerations, DELETE_CONCURRENCY, generation => remove(numberedKey(HEAD_FOLDER, generation)))
  await boundedMap(plan.objectKeys, DELETE_CONCURRENCY, remove)
}

interface LiveObjects {
  segments: Set<string>
  /** Pack ID to its live chunks as offset -> length. */
  packs: Map<string, Map<number, number>>
  /** The same for the newest snapshot alone. */
  current: Map<string, Map<number, number>>
}

const total = (chunks: ReadonlyMap<number, number> | undefined): number => [...chunks?.values() ?? []].reduce((sum, length) => sum + length, 0)

/**
 * Marks exactly what generations `oldest..newest` need. Heads that share a base differ only in how many
 * deltas they list, so reading the last head of each run describes the whole run.
 */
async function collectLive(repository: SnapshotRepository, newest: number, oldest: number): Promise<LiveObjects> {
  const live: LiveObjects = { segments: new Set(), packs: new Map(), current: new Map() }
  const mark = (records: Iterable<SnapshotRecord>, packs = live.packs): void => {
    for (const record of records) for (const chunk of record.chunks) {
      const chunks = packs.get(chunk.object) ?? new Map<number, number>()
      chunks.set(chunk.offset, chunk.length)
      packs.set(chunk.object, chunks)
    }
  }
  for (let last = newest; last >= oldest;) {
    const head = await repository.loadHead(last)
    const first = head.base === null ? 1 : last - head.deltas.length
    if (first < 1 || (head.base === null && head.deltas.length !== last)) throw new Error("Snapshot index chain is inconsistent.")
    const ids = [...(head.base === null ? [] : [head.base]), ...head.deltas]
    for (const id of ids) live.segments.add(id)
    const files = new Map<string, SnapshotRecord>()
    const segments = await repository.loadSegments(ids)
    segments.forEach((segment, index) => {
      applySegment(files, segment)
      const generation = first + index
      if (generation === Math.max(first, oldest)) mark(files.values())
      else if (generation > oldest) mark(segment.puts)
    })
    if (last === newest) mark(files.values(), live.current)
    last = first - 1
  }
  return live
}
