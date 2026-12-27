import { randomBytes, toHex } from "../../src/lib/bytes"
import { createRepositoryKeys, openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { assertAtomicCreate } from "../../src/lib/object-store/probe"
import { planCleanup } from "../../src/lib/object-store/retention"
import { S3ObjectStore, type HttpTransport, type S3StoreConfig } from "../../src/lib/object-store/s3-store"
import { SnapshotRepository, type SnapshotPut } from "../../src/lib/object-store/snapshot-repository"
import { boundedMap } from "../../src/lib/v4/bounded-map"

export interface BenchmarkInput {
  target: Omit<S3StoreConfig, "prefix">
  transport: HttpTransport
  notes: number
  noteBytes: number
  media: number
  mediaBytes: number
  onStep?: (name: string) => void
}

export interface BenchmarkStep {
  name: string
  ms: number
  /** Wall time with at least one request in flight; the rest is local work or retry waiting. */
  networkMs: number
  requests: number
  writes: number
  retries: number
  sentBytes: number
  receivedBytes: number
}

export interface BenchmarkContext {
  /** One device: a separate client on the same test folder. */
  device(): S3ObjectStore
  measure<T>(name: string, store: S3ObjectStore, run: () => Promise<T>): Promise<T>
  passphrase: string
}

export const expect = (condition: boolean, message: string): void => { if (!condition) throw new Error(`Benchmark check failed: ${message}`) }

/**
 * Synthetic data only; never reads a vault. Every object lives below one new random prefix, and only
 * keys below that prefix are deleted at the end.
 */
export async function withTestFolder(input: BenchmarkInput, run: (context: BenchmarkContext) => Promise<void>): Promise<BenchmarkStep[]> {
  const prefix = `obsidian-sync-spike/${toHex(randomBytes(16))}`
  const passphrase = toHex(randomBytes(16))
  const steps: BenchmarkStep[] = []
  let inFlight = 0
  let busySince = 0
  let networkMs = 0
  const transport: HttpTransport = async request => {
    if (inFlight++ === 0) busySince = performance.now()
    try { return await input.transport(request) } finally {
      if (--inFlight === 0) networkMs += performance.now() - busySince
    }
  }
  const device = (): S3ObjectStore => new S3ObjectStore({ ...input.target, prefix }, transport)
  const measure = async <T>(name: string, store: S3ObjectStore, run: () => Promise<T>): Promise<T> => {
    input.onStep?.(name)
    const before = { ...store.metrics }
    const networkBefore = networkMs
    const start = performance.now()
    const result = await run()
    steps.push({
      name, ms: Math.round(performance.now() - start), networkMs: Math.round(networkMs - networkBefore),
      requests: store.metrics.requests - before.requests, writes: store.metrics.writes - before.writes, retries: store.metrics.retries - before.retries,
      sentBytes: store.metrics.bytesSent - before.bytesSent, receivedBytes: store.metrics.bytesReceived - before.bytesReceived,
    })
    return result
  }
  const message = (error: unknown): string => error instanceof Error ? error.message : "unknown error"
  const cleaner = device()
  let failure: { error: unknown } | undefined
  try {
    await run({ device, measure, passphrase })
  } catch (error) {
    failure = { error }
  }
  try {
    await measure("Clean up test objects", cleaner, async () => {
      const entries = await cleaner.list("")
      await boundedMap(entries, 6, entry => cleaner.delete(entry.key))
      expect((await cleaner.list("")).length === 0, "cleanup")
    })
  } catch (error) {
    // The prefix is random and not secret; the owner needs it to remove any leftovers.
    const cleanup = `could not confirm cleanup below ${prefix}: ${message(error)}`
    throw new Error(failure ? `${message(failure.error)} (also ${cleanup})` : `Benchmark ${cleanup}`)
  }
  if (failure) throw failure.error
  return steps
}

export function runBenchmark(input: BenchmarkInput): Promise<BenchmarkStep[]> {
  const synthetic = (path: string, size: number): SnapshotPut => ({ path, size, mtime: Date.now(), read: async () => randomContent(size) })
  return withTestFolder(input, async ({ device, measure, passphrase }) => {
    const storeA = device()
    await measure("Provider safety check", storeA, () => assertAtomicCreate(storeA))
    const keys = await measure("Create repository", storeA, () => createRepositoryKeys(storeA, passphrase))
    const a = new SnapshotRepository(storeA, keys)
    await measure(`First push, ${input.notes} notes`, storeA, () => a.commit({
      puts: Array.from({ length: input.notes }, (_, index) => synthetic(`Bulk/${index % 20}/Note ${index}.md`, input.noteBytes)),
    }))

    const storeB = device()
    const b = await measure("Second device: unlock and read index", storeB, async () => {
      const repository = new SnapshotRepository(storeB, await openRepositoryKeys(storeB, passphrase))
      await repository.refresh()
      return repository
    })
    let received = 0
    await measure("Second device: download all notes", storeB, () => b.readFiles([...b.records.keys()], () => { received++ }))
    expect(received === input.notes, "second device note count")

    await measure("No-op sync", storeA, () => a.refresh())
    await measure("Push one edited note", storeA, () => a.commit({ puts: [synthetic("Bulk/0/Note 0.md", input.noteBytes)] }))
    await measure("Second device: receive that edit", storeB, async () => {
      expect(await b.refresh(), "edit visible")
      await b.readFiles(["Bulk/0/Note 0.md"], () => undefined)
    })
    if (input.media > 0) {
      const media = Array.from({ length: input.media }, (_, index) => synthetic(`Media/${index}.bin`, input.mediaBytes))
      await measure(`Push ${input.media} media files`, storeA, () => a.commit({ puts: media }))
      await measure(`Second device: receive ${input.media} media files`, storeB, async () => {
        await b.refresh()
        await b.readFiles(media.map(item => item.path), () => undefined)
      })
    }
    // Everything is minutes old, so a correct plan based on the server clock selects nothing.
    const plan = await measure("Preview history cleanup", storeA, () => planCleanup(storeA, a, { historyDays: 1 }))
    expect(plan.objectKeys.length === 0 && plan.expiredGenerations.length === 0 && plan.oldestRetainedGeneration === 1, "cleanup keeps recent data")
    expect(plan.waitingBytes === 0 && plan.storedBytes > 0, "cleanup recognizes every live object")
    if (input.media === 0) return

    const large = randomContent(input.mediaBytes * 10)
    const edited = new Uint8Array(large.length + 500)
    edited.set(large.subarray(0, large.length / 2))
    edited.set(randomContent(500), large.length / 2)
    edited.set(large.subarray(large.length / 2), large.length / 2 + 500)
    const file = (bytes: Uint8Array) => ({ path: "Large.pdf", size: bytes.length, mtime: 1, read: async () => bytes })
    await measure("Push one large file", storeA, () => a.commit({ puts: [file(large)] }))
    await measure("Push a small change inside it", storeA, () => a.commit({ puts: [file(edited)] }))
    const objects = new Set([...a.records.values()].flatMap(record => record.chunks.map(chunk => chunk.object)))
    await measure("Store all files again compactly", storeA, async () => { await a.repack(objects, "0".repeat(32), "benchmark") })
    await measure("Second device: receive the large file after that", storeB, async () => {
      await b.refresh()
      const parts: Uint8Array[] = []
      for await (const part of b.readContent(b.records.get("Large.pdf")!)) parts.push(part)
      expect(Buffer.concat(parts).equals(Buffer.from(edited)), "large file content")
    })
  })
}

/** Random text is incompressible and therefore a conservative stand-in for notes and media. */
export function randomContent(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  for (let offset = 0; offset < size; offset += 65_536) crypto.getRandomValues(bytes.subarray(offset, offset + 65_536))
  return bytes
}

export function formatBenchmark(steps: readonly BenchmarkStep[]): string {
  const kib = (value: number): string => `${Math.round(value / 1_024)}`
  return [
    "| Step | ms | Network ms | Requests | Writes | Retries | Sent KiB | Received KiB |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    ...steps.map(step => `| ${step.name} | ${step.ms} | ${step.networkMs} | ${step.requests} | ${step.writes} | ${step.retries} | ${kib(step.sentBytes)} | ${kib(step.receivedBytes)} |`),
  ].join("\n")
}
