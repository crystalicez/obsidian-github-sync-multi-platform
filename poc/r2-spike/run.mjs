// node poc/r2-spike/run.mjs [--sync] [--target=s3] [--latency-ms=100] [--notes=1000] [--media=10]
// node poc/r2-spike/run.mjs --build-plugin
// Real deletion takes two runs more than 24 hours apart; "simulate" does both on a local server:
// node poc/r2-spike/run.mjs --cleanup=simulate | --cleanup=start | --cleanup=<folder printed by start>
import { build } from "esbuild"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = path.resolve(here, "../../.tmp")
await mkdir(tmp, { recursive: true })
if (process.argv.includes("--build-plugin")) {
  const out = path.join(tmp, "r2-object-store-spike")
  await mkdir(out, { recursive: true })
  await build({ entryPoints: [path.join(here, "plugin.ts")], outfile: path.join(out, "main.js"), bundle: true, format: "cjs", platform: "browser", target: "es2020", external: ["obsidian"], minify: true })
  await copyFile(path.join(here, "manifest.json"), path.join(out, "manifest.json"))
  console.log(out)
} else {
  const out = await mkdtemp(path.join(tmp, "r2-spike-"))
  try {
    const outfile = path.join(out, "cli.mjs")
    await build({ entryPoints: [path.join(here, "cli.ts")], outfile, bundle: true, format: "esm", platform: "node", target: "node22", logLevel: "warning",
      alias: { obsidian: path.resolve(here, "../../tests/stubs/obsidian.ts") } })
    await import(pathToFileURL(outfile).href)
  } catch (error) {
    // Do not print the error object: transport errors can carry request metadata.
    console.error(error instanceof Error ? error.message : "Benchmark failed.")
    process.exitCode = 1
  } finally { await rm(out, { recursive: true, force: true }) }
}
