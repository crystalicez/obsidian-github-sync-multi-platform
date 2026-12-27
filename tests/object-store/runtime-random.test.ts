import assert from "node:assert/strict"
import test from "node:test"
import { openRepositoryKeys } from "../../src/lib/object-store/envelope"
import { applyCleanup, planCleanup } from "../../src/lib/object-store/retention"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
import { SnapshotRepository } from "../../src/lib/object-store/snapshot-repository"
import { fetchTransport } from "./fake-s3"
import { onPublish, withServer, type Device } from "./runtime-device"

test("everyday syncs need few requests", () => withServer(async (server, device) => {
  const a = device("a")
  const b = device("b")
  for (let index = 0; index < 300; index++) a.write(`${index}.md`, `${index}`)
  const count = async (run: () => Promise<void>): Promise<number> => {
    const before = server.log.length
    await run()
    return server.log.length - before
  }
  const first = await count(() => a.mustSync())
  const join = await count(() => b.mustSync())
  a.write("1.md", "x")
  const edit = await count(() => a.mustSync())
  const receive = await count(() => b.mustSync())
  const noop = await count(() => a.mustSync())
  for (let index = 0; index < 20; index++) { a.write(`${index + 100}.md`, "y"); await a.mustSync() }
  const catchUp = await count(() => b.mustSync())
  assert.deepEqual(b.text, a.text)
  assert.ok(first <= 40 && join <= 20 && edit <= 10 && receive <= 10 && noop <= 3 && catchUp <= 80,
    JSON.stringify({ first, join, edit, receive, noop, catchUp }))
}))

test("random edits, crashes, races and cleanups on three devices always converge without losing an edit", async () => {
  let time = Date.UTC(2026, 0, 1)
  let seed = 20261228
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
    return Math.floor(seed / 0x7fffffff * limit) % limit
  }
  await withServer(async (_server, device) => {
    const flaky: HttpTransport = onPublish(async send => {
      const fate = random(10)
      if (fate === 0) throw new Error("lost before")
      const response = await send()
      if (fate === 1) throw new Error("lost after")
      return response
    })
    const devices = ["a", "b", "c"].map(name => device(name, { transport: flaky }))
    /** Syncs like a user who renames their own note when sync reports two different notes with one name. */
    const syncResolving = async (item: Device): Promise<string> => {
      const status = await item.sync()
      const path = /path collision across local\/remote state: .+ vs (.+)$/u.exec(item.error)?.[1]
      if (status === "completed" || !path) return status
      item.rename(path, path.replace(".md", ` ${item.name}${++renames}.md`))
      return item.sync()
    }
    let renames = 0
    /** Every value ever written that no device later overwrote or deleted while seeing it. */
    const live = new Set<string>()
    for (let step = 0; step < 60; step++) {
      const item = devices[random(3)]!
      const path = `${random(6)}.md`
      const seen = item.text[path]
      if (seen !== undefined) live.delete(seen)
      if (seen !== undefined && random(5) === 0) item.remove(path)
      else {
        item.write(path, `${item.name}-${step}`)
        live.add(`${item.name}-${step}`)
      }
      time += random(12) * 60 * 60 * 1000
      if (random(3) === 0) await Promise.all(devices.map(syncResolving))
      else await syncResolving(item)
      if (random(8) === 0) item.restart()
      if (step % 20 === 19) {
        const store = devices[0]!.store(fetchTransport)
        const cleaner = new SnapshotRepository(store, await openRepositoryKeys(store, "correct horse"), { now: () => time })
        await applyCleanup(store, await planCleanup(store, cleaner, { historyDays: 2 }))
      }
    }
    for (let round = 0; round < 4; round++) for (const item of devices) {
      for (let attempt = 0; await syncResolving(item) !== "completed"; attempt++) if (attempt === 5) throw new Error(item.error)
    }
    for (const item of devices) assert.deepEqual(item.text, devices[0]!.text)
    const values = new Set(Object.values(devices[0]!.text))
    assert.deepEqual([...live].filter(value => !values.has(value)), [])
  }, () => time)
})
