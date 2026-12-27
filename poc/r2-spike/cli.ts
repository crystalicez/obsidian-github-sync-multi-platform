import { fetchTransport, startFakeS3 } from "../../tests/object-store/fake-s3"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
import { formatBenchmark, runBenchmark, type BenchmarkInput } from "./benchmark"
import { finishCleanupTest, startCleanupTest } from "./cleanup-test"
import { targetFromEnv } from "./signing-proxy"
import { runSyncBenchmark } from "./sync-benchmark"

function option(name: string, fallback: number): number {
  const prefix = `--${name}=`
  const raw = process.argv.find(value => value.startsWith(prefix))
  const value = raw === undefined ? fallback : Number(raw.slice(prefix.length))
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${prefix}`)
  return value
}

/** Node reports only "fetch failed"; the system code (ENOTFOUND, ECONNREFUSED) is what helps. */
const transport: HttpTransport = request => fetchTransport(request).catch((error: unknown) => {
  const code = ((error as { cause?: { code?: unknown } } | null)?.cause)?.code
  throw new Error(`Cannot reach the storage service${typeof code === "string" ? ` (${code})` : ""}.`)
})

const sizes = {
  transport,
  notes: option("notes", 1_000), noteBytes: option("note-bytes", 2_048),
  media: option("media", 10), mediaBytes: option("media-bytes", 2 * 1_024 * 1_024),
  onStep: (name: string) => console.error(`- ${name}`),
} satisfies Omit<BenchmarkInput, "target">

/** --sync measures the plugin's own sync runtime instead of the storage layer alone. */
const run = process.argv.includes("--sync") ? runSyncBenchmark : runBenchmark

const cleanup = process.argv.find(value => value.startsWith("--cleanup="))?.slice("--cleanup=".length)
if (cleanup === "simulate") {
  let time = Date.now()
  const server = await startFakeS3({ basePath: "/storage/v1/s3", now: () => time })
  try {
    const input = { transport, now: () => time, target: { endpoint: server.endpoint, bucket: "vault", region: "auto", credentials: { accessKeyId: "test", secretAccessKey: "test" } } }
    const { folder } = await startCleanupTest(input)
    time += 23 * 60 * 60 * 1000
    const before = [...server.objects.keys()]
    const early = await finishCleanupTest(input, folder).then(() => "deleted too early", (error: Error) => error.message)
    if (!early.includes("have expired") || before.some(key => !server.objects.has(key))) throw new Error(`After 23 hours: ${early}`)
    time += 2 * 60 * 60 * 1000
    console.log(JSON.stringify(await finishCleanupTest(input, folder)))
  } finally { await server.close() }
} else if (cleanup === "start") {
  console.log(JSON.stringify(await startCleanupTest({ transport, target: targetFromEnv() })))
} else if (cleanup?.startsWith("obsidian-sync-spike/")) {
  console.log(JSON.stringify(await finishCleanupTest({ transport, target: targetFromEnv() }, cleanup)))
} else if (process.argv.includes("--target=s3") || process.argv.includes("--target=r2")) {
  console.log(formatBenchmark(await run({ ...sizes, target: targetFromEnv() })))
} else {
  const latencyMs = option("latency-ms", 0)
  const server = await startFakeS3({ latencyMs, basePath: "/storage/v1/s3" })
  try {
    console.log(`Local simulated server, ${latencyMs} ms added per request, unlimited bandwidth. NOT a provider measurement.\n`)
    console.log(formatBenchmark(await run({
      ...sizes, target: { endpoint: server.endpoint, bucket: "vault", region: "auto", credentials: { accessKeyId: "test", secretAccessKey: "test" } },
    })))
  } finally { await server.close() }
}
