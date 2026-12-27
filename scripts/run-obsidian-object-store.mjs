#!/usr/bin/env node
// Real installed Obsidian, two disposable vaults and profiles, syncing through a simulated S3 server on
// this computer. Proves the native Settings page, SecretStorage, requestUrl and desktop file handling.
// With --provider, the storage named in .env.r2-spike is used through a local proxy that holds its keys.
// Run `pnpm build` first.
// Usage: node scripts/run-obsidian-object-store.mjs [--provider] [--notes=300] [--large=50] [--screenshot=<file.png>] [--cleanup-screenshot=<file.png>]
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { sanitizeOfflineFastChildEnvironment } from "./fast-offline-qualification-plan.mjs"
import { buildNativePluginReadyExpression } from "./native-obsidian-plugin-ready.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pluginId = "encrypted-github-sync-multi-platform"
const exe = "C:\\Program Files\\Obsidian\\Obsidian.exe"
const option = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const notes = Number(option("notes") ?? 300)
const largeMiB = Number(option("large") ?? 50)
const passphrase = "synthetic passphrase", secret = "synthetic-storage-secret"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let port = 30000 + (process.pid % 24000)
let child, socket, requestId = 0
const pending = new Map()

const send = (method, params = {}, timeoutMs = 120_000) => new Promise((resolve, reject) => {
  const id = ++requestId
  const timer = setTimeout(() => { pending.delete(id); reject(Error(`Renderer did not answer ${method}.`)) }, timeoutMs)
  pending.set(id, packet => { clearTimeout(timer); packet.error ? reject(Error(packet.error.message)) : resolve(packet.result) })
  socket.send(JSON.stringify({ id, method, params }))
})
async function evaluate(expression) {
  const data = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (data.exceptionDetails) throw Error(data.exceptionDetails.exception?.description ?? data.exceptionDetails.text)
  return data.result?.value
}
/** Runs a function in Obsidian with the plugin and a small page helper. */
const inApp = (run, ...args) => evaluate(`(${run.toString()})(app.plugins.plugins[${JSON.stringify(pluginId)}], {
  until: async (check, what) => { for (let n = 0; n < 400; n++) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 100)) } throw Error("Timed out: " + what) },
}, ${args.map(value => JSON.stringify(value)).join(",")})`)

async function launch({ profile, vault }) {
  port++
  child = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], {
    detached: true, windowsHide: true, stdio: "ignore", env: sanitizeOfflineFastChildEnvironment(process.env),
  })
  child.unref()
  let target
  for (let n = 0; n < 150 && !target; n++) {
    await sleep(350)
    const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then(response => response.json()).catch(() => [])
    target = list.find(entry => entry.type === "page" && entry.url === "app://obsidian.md/index.html" && entry.webSocketDebuggerUrl)
  }
  assert.ok(target, "Obsidian window did not start")
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }) })
  socket.addEventListener("message", event => { const packet = JSON.parse(String(event.data)); pending.get(packet.id)?.(packet); pending.delete(packet.id) })
  // Never touch a vault other than the disposable one.
  let base
  for (let n = 0; n < 100 && !base; n++) { await sleep(200); base = await evaluate("typeof app === 'undefined' ? null : app.vault?.adapter?.getBasePath?.()") }
  assert.equal(base?.toLowerCase(), vault.toLowerCase())
  for (let n = 0; n < 100 && !await evaluate("!!app.plugins?.enabledPlugins?.has"); n++) await sleep(200)
  assert.equal(await evaluate(buildNativePluginReadyExpression(pluginId)), true, "Plugin did not start")
  await inApp(async (plugin, page) => { await page.until(() => app.plugins.plugins["encrypted-github-sync-multi-platform"]?.settingTab, "plugin load") })
}
async function stop() {
  // Close like a user does: Obsidian writes SecretStorage to disk with a delay, so killing it loses secrets.
  if (socket?.readyState === WebSocket.OPEN) await send("Browser.close", {}, 5_000).catch(() => {})
  for (let n = 0; n < 50 && child && child.exitCode === null; n++) await sleep(200)
  try { socket?.close() } catch {}
  if (child?.pid && child.exitCode === null) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 16000 })
  child = socket = undefined
  await sleep(900)
}

async function device(runRoot, name) {
  const vault = path.join(runRoot, name), profile = path.join(runRoot, `${name}-profile`)
  const plugin = path.join(vault, ".obsidian", "plugins", pluginId)
  await mkdir(plugin, { recursive: true })
  await mkdir(profile)
  for (const file of ["main.js", "manifest.json", "styles.css"]) await copyFile(path.join(root, file), path.join(plugin, file))
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([pluginId]))
  await writeFile(path.join(profile, "obsidian.json"), JSON.stringify({ vaults: { [name]: { path: vault, ts: Date.now(), open: true } } }))
  return { vault, profile, data: path.join(plugin, "data.json") }
}
async function contents(vault) {
  const files = (await readdir(vault, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).filter(file => !path.relative(vault, file).startsWith(".")).sort()
  return new Map(await Promise.all(files.map(async file => [path.relative(vault, file).replaceAll("\\", "/"), createHash("sha256").update(await readFile(file)).digest("hex")])))
}

/** Fills in the real Settings page, runs the storage check and saves. */
const configure = server => inApp(async (plugin, page, values) => {
  app.setting.open()
  app.setting.openTabById("encrypted-github-sync-multi-platform")
  const tab = plugin.settingTab.containerEl
  const row = name => [...tab.querySelectorAll(".setting-item")].find(item => item.querySelector(".setting-item-name")?.textContent.trim() === name)
  const button = text => [...tab.querySelectorAll("button")].find(item => item.textContent.trim() === text)
  const provider = await page.until(() => row("Sync storage")?.querySelector("select"), "storage choice")
  provider.value = "s3"
  provider.dispatchEvent(new Event("change", { bubbles: true }))
  await page.until(() => row("Endpoint"), "storage fields")
  if (row("GitHub owner")) throw Error("GitHub fields are still shown")
  for (const [name, value] of Object.entries(values)) {
    const input = row(name).querySelector("input")
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  }
  button("Test storage").click()
  const result = await page.until(() => [...tab.querySelectorAll("p")].map(item => item.textContent)
    .find(text => /^(Storage (works|check failed|denied|rejected)|Bucket not found)/u.test(text)), "storage check")
  row("Sync storage").scrollIntoView()
  return result
}, { Endpoint: server.endpoint, Bucket: "vault", Folder: server.prefix ?? "notes", "Access key ID": "test-id", "Secret access key": secret, "Encryption passphrase": passphrase })
/** Newer Obsidian versions show Settings in a window of its own. */
async function screenshotSettings(file) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json())
  const page = list.find(entry => entry.type === "page" && entry.url !== "app://obsidian.md/index.html") ?? list.find(entry => entry.type === "page")
  const view = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise(resolve => view.addEventListener("open", resolve, { once: true }))
  const answer = new Promise(resolve => view.addEventListener("message", event => resolve(JSON.parse(String(event.data))), { once: true }))
  view.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot" }))
  await writeFile(file, Buffer.from((await answer).result.data, "base64"))
  view.close()
}
const countReads = () => inApp(async plugin => {
  const io = plugin.v4Runtime.platformIo
  window.syncReads = []
  for (const name of ["readWhole", "openBoundedSource"]) {
    const original = io[name]
    io[name] = (path, ...rest) => { window.syncReads.push(path); return original.call(io, path, ...rest) }
  }
})
const filesRead = () => inApp(async () => window.syncReads)
const save = () => inApp(async (plugin, page) => {
  // Every sync is started and timed below; an automatic one would get in the way.
  Object.assign(plugin.settingTab.tempSettings, { syncOnStartup: false, syncOnLocalChange: false, scheduledSyncEnabled: false })
  ;[...plugin.settingTab.containerEl.querySelectorAll("button")].find(item => item.textContent.trim() === "Save changes").click()
  await page.until(() => plugin.settings.storageProvider === "s3" && !plugin.settingTab.isDirty(), "settings save")
  app.setting.close()
})
/** Opens the real cleanup dialog from the Settings page and returns what it says. */
const openCleanup = () => inApp(async (plugin, page) => {
  app.setting.open()
  app.setting.openTabById("encrypted-github-sync-multi-platform")
  const button = await page.until(() => [...plugin.settingTab.containerEl.querySelectorAll("button")].find(item => item.textContent.trim() === "Review cleanup"), "cleanup button")
  button.scrollIntoView()
  button.click()
  // Settings and the dialog may each be in a window of their own.
  window.cleanupDialog = () => [...new Set([document, button.ownerDocument, window.activeDocument])].flatMap(item => [...item.querySelectorAll(".modal")])
    .find(item => item.querySelector(".modal-title")?.textContent === "Clean up storage")
  return page.until(() => { const text = window.cleanupDialog()?.querySelector(".modal-content").textContent; return /Storage in use|Cleanup stopped/u.test(text) && text }, "cleanup preview")
})
const confirmCleanup = () => inApp(async (_plugin, page) => {
  const dialog = window.cleanupDialog()
  ;[...dialog.querySelectorAll("button")].find(item => item.textContent === "Clean up").click()
  return page.until(() => { const text = dialog.querySelector(".modal-content").textContent; return /^(Done|Cleanup stopped)/u.test(text) && text }, "cleanup result")
})
const sync = async () => {
  const result = await inApp(async plugin => {
    await new Promise(resolve => app.workspace.onLayoutReady(resolve))
    const start = performance.now()
    // The file watcher may already have queued the next sync, so use this run's own result.
    const { status } = await plugin.v4Runtime.manualSync()
    return { status, ms: Math.round(performance.now() - start), error: plugin.v4Runtime.progressSnapshot.errorMessage }
  })
  assert.equal(result.status, "completed", result.error)
  return result.ms
}

let runRoot, server, passed = false, serverAhead = 0
try {
  const base = path.join(root, ".tmp", "obsidian-object-store")
  await mkdir(base, { recursive: true })
  runRoot = await mkdtemp(path.join(base, "run-"))
  const provider = process.argv.includes("--provider")
  const outfile = path.join(runRoot, "server.mjs")
  await build({ entryPoints: [path.join(root, provider ? "poc/r2-spike/signing-proxy.ts" : "tests/object-store/fake-s3.ts")], outfile, bundle: true, platform: "node", format: "esm" })
  const module = await import(pathToFileURL(outfile).href)
  server = provider ? await module.startSigningProxy(module.targetFromEnv()) : await module.startFakeS3({ basePath: "/storage/v1/s3", credentials: { "test-id": secret }, now: () => Date.now() + serverAhead })

  const a = await device(runRoot, "a"), b = await device(runRoot, "b")
  await mkdir(path.join(a.vault, "Bulk"))
  for (let n = 0; n < notes; n++) await writeFile(path.join(a.vault, "Bulk", `Note ${n}.md`), randomBytes(1024).toString("hex"))
  await writeFile(path.join(a.vault, "รูป ภาพ.png"), randomBytes(20 * 1024 * 1024))
  const large = randomBytes(largeMiB * 1024 * 1024)
  await writeFile(path.join(a.vault, "large.pdf"), large)
  await writeFile(path.join(a.vault, "empty.md"), "")

  const timing = {}
  await launch(a)
  assert.match(await configure(server), /works and is empty/u)
  if (option("screenshot")) await screenshotSettings(option("screenshot"))
  await save()
  timing.firstSyncMs = await sync()
  assert.doesNotMatch(await readFile(a.data, "utf8"), new RegExp(`${secret}|${passphrase}`, "u"))
  await stop()

  await launch(b)
  assert.match(await configure(server), /opens the existing/u)
  await save()
  // People switch to another window while a first sync runs; Electron slows such windows down.
  await inApp(async () => { window.electronWindow.minimize() })
  await sleep(1000)
  timing.secondDeviceMs = await sync()
  assert.equal(await inApp(async () => window.electronWindow.webContents.getBackgroundThrottling()), true, "sync must restore the window's own setting")
  await inApp(async () => { window.electronWindow.restore() })
  await countReads()
  timing.receiverNoopMs = await sync()
  // Received files have other times than the synced records; they must not be read again for that.
  assert.deepEqual(await filesRead(), [])
  assert.deepEqual(await contents(b.vault), await contents(a.vault))
  await writeFile(path.join(b.vault, "Bulk", "Note 0.md"), "edited on b")
  await unlink(path.join(b.vault, "Bulk", "Note 1.md"))
  await sleep(1500) // Obsidian's file watcher
  timing.editMs = await sync()
  const sentBefore = server.traffic?.sent
  // Like annotating a PDF: a few bytes are inserted in the middle and some are appended.
  await writeFile(path.join(b.vault, "large.pdf"), Buffer.concat([large.subarray(0, large.length / 2), randomBytes(100), large.subarray(large.length / 2), randomBytes(5000)]))
  await sleep(1500)
  timing.largeEditMs = await sync()
  if (server.traffic) timing.largeEditSentBytes = server.traffic.sent - sentBefore
  await stop()

  // A restart must restore the credentials from SecretStorage.
  await launch(a)
  timing.receiveMs = await sync()
  timing.noopMs = await sync()
  assert.deepEqual(await contents(a.vault), await contents(b.vault))
  assert.equal(await readFile(path.join(a.vault, "Bulk", "Note 0.md"), "utf8"), "edited on b")
  if (provider) {
    // Everything was stored minutes ago, so there is nothing to remove yet.
    assert.match(await openCleanup(), /Storage in use: .+Nothing to clean up/u)
  } else {
    serverAhead = 40 * 24 * 60 * 60 * 1000
    const before = [...server.objects.keys()]
    timing.cleanupPreview = await openCleanup()
    assert.match(timing.cleanupPreview, /Freed now: .+Removes \d+ syncs from history, replaced more than 30 days ago/u)
    assert.ok(before.every(key => server.objects.has(key)), "the preview must not delete anything")
    if (option("cleanup-screenshot")) await screenshotSettings(option("cleanup-screenshot"))
    timing.cleanupResult = await confirmCleanup()
    assert.match(timing.cleanupResult, /^Done\. Freed/u)
    assert.ok(before.some(key => !server.objects.has(key)))
    await stop()
    await launch(b)
    await sync()
    assert.deepEqual(await contents(b.vault), await contents(a.vault))
  }
  passed = true
  console.log(JSON.stringify({ obsidianObjectStore: "PASS", storage: provider ? "provider" : "simulated", notes, largeMiB, ...timing, failedRequests: server.log.filter(entry => entry.status >= 400 && entry.status !== 404 && entry.status !== 412).length }))
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : error}`)
} finally {
  await stop()
  await server?.close().catch(error => { passed = false; console.error(`FAIL: ${error.message}`) })
  if (runRoot) await rm(runRoot, { recursive: true, force: true, maxRetries: 16, retryDelay: 260 })
  if (!passed) process.exitCode = 1
}
