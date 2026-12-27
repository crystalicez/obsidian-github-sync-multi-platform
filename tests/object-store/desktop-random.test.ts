import assert from "node:assert/strict"
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import test from "node:test"
import { Modal } from "obsidian"
import { dialogText, pressInDialog, withDesktops, type DesktopDevice } from "./desktop-device"
import { fetchTransport } from "./fake-s3"

/** To try other seeds: DESKTOP_SEEDS=100-300. */
const [FIRST_SEED = 1, LAST_SEED = FIRST_SEED] = (process.env.DESKTOP_SEEDS ?? "1-8").split("-").map(Number)
const STEPS = 40

/** A vault in this map dies: after that many more changes on disk, every further one fails until the restart. */
const dying = new Map<string, number>()

function useLife(at: unknown): void {
  for (const [root, left] of dying) {
    if (!String(at).startsWith(root + path.sep)) continue
    if (left <= 0) throw Object.assign(new Error("The program was stopped"), { code: "STOPPED" })
    dying.set(root, left - 1)
  }
}

type FileFunction = (at: unknown, ...rest: unknown[]) => unknown
function patch(target: object, names: readonly string[]): void {
  const functions = target as Record<string, FileFunction>
  for (const name of names) {
    const original = functions[name]!
    functions[name] = (at, ...rest) => {
      useLife(at)
      return original(at, ...rest)
    }
  }
}
patch(fs, ["renameSync", "rmSync", "rmdirSync", "unlinkSync", "mkdirSync", "writeFileSync"])
patch(fsPromises, ["writeFile", "appendFile", "rename", "rm", "unlink", "mkdir"])
syncBuiltinESMExports()

// The user agrees to every large deletion. If one of them is wrong, a note is missing at the end.
Modal.prototype.open = () => { setTimeout(() => { if (dialogText().includes("Allow once")) pressInDialog("Allow once") }, 0) }

type RandomNumbers = (limit: number) => number
function randomNumbers(seed: number): RandomNumbers {
  let state = Math.imul(seed, 7919)
  return limit => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((state ^ (state >>> 13)) >>> 0) % limit
  }
}

const NAMES = ["a.md", "b.md", "c.md", "dir", "dir/a.md", "dir/b.md", "dir/sub/c.md", "Other/a.md", "Other/dir/b.md"]
const IGNORE_RULES = ["", "^dir/", "^other/", "c\\.md$"]

for (let seed = FIRST_SEED; seed <= LAST_SEED; seed++) test(`three desktops keep every note and end up equal (seed ${seed})`, async () => {
  const stepRandom = randomNumbers(seed)
  const log: string[] = []
  let written = 0
  /** Which devices removed or replaced a note with this text, and whether one removed its last copy. */
  const removed = new Map<string, { by: Set<DesktopDevice>; last: boolean }>()
  const texts = new Set<string>()
  let devices: DesktopDevice[] = []

  // Every text has another length, because files that arrive in the same millisecond also have the same time.
  const newText = (device: DesktopDevice): string => `${device.name}${++written}`.padEnd(written + 4, ".")

  /** Texts of files that a device still has, although its sync already tried to remove them. */
  const refused = new Map<DesktopDevice, Set<string>>()
  const remove = (device: DesktopDevice, before: Record<string, string>, paths: readonly string[]): void => {
    const rest = new Set(Object.entries(before).filter(([at]) => !paths.includes(at)).map(([, text]) => text))
    for (const text of refused.get(device) ?? []) rest.delete(text)
    for (const at of paths) {
      const entry = removed.get(before[at]!) ?? { by: new Set(), last: false }
      entry.by.add(device)
      entry.last ||= !rest.has(before[at]!)
      removed.set(before[at]!, entry)
    }
  }
  const swapCase = (name: string): string => name === name.toLowerCase() ? name.toUpperCase().replace(/MD$/u, "md") : name.toLowerCase()

  /** One thing that a user does. Obsidian refuses the impossible ones, so those are skipped. */
  const act = (device: DesktopDevice, random: RandomNumbers, when = ""): void => {
    if (dying.has(device.vault.root)) return
    const before = device.text
    const paths = Object.keys(before)
    const at = paths[random(paths.length || 1)]
    const exists = (name: string): boolean => fs.existsSync(device.vault.full(name))
    const note = (what: string): void => { log.push(`${when}${device.name} ${what}`) }
    const folder = at?.includes("/") ? at.slice(0, at.lastIndexOf("/")) : undefined
    const other = paths[random(paths.length || 1)]
    const free = NAMES[random(NAMES.length)]!
    try {
      switch (random(14)) {
        case 0:
          if (!at) return
          device.remove(at)
          remove(device, before, [at])
          return note(`removes ${at}`)
        case 1: case 2:
          if (!at || exists(free)) return
          device.rename(at, free)
          return note(`renames ${at} to ${free}`)
        case 3: {
          if (!at) return
          const slash = at.lastIndexOf("/") + 1
          device.rename(at, at.slice(0, slash) + swapCase(at.slice(slash)))
          return note(`respells ${at}`)
        }
        case 4: {
          if (!folder) return
          const slash = folder.lastIndexOf("/") + 1
          const to = random(2) ? folder.slice(0, slash) + swapCase(folder.slice(slash)) : `folder ${++written}`
          device.renameFolder(folder, to)
          return note(`renames folder ${folder} to ${to}`)
        }
        case 5:
          if (!folder || random(2)) return
          device.removeFolder(folder)
          remove(device, before, paths.filter(name => name.startsWith(`${folder}/`)))
          return note(`removes folder ${folder}`)
        case 6:
          if (!at || !other || at === other) return
          device.rename(at, "swap.md")
          device.rename(other, at)
          device.rename("swap.md", other)
          return note(`swaps ${at} and ${other}`)
        case 7:
          if (!at || exists(free)) return
          device.write(free, before[at]!)
          return note(`copies ${at} to ${free}`)
        case 8: {
          // Another program changes a file while Obsidian does not run.
          if (!at || when) return
          device.runtime.dispose()
          const text = newText(device)
          device.put(at, text)
          device.restart()
          remove(device, before, [at])
          texts.add(text)
          return note(`changes ${at} while closed: ${text}`)
        }
        case 9: {
          const ignorePathRegex = IGNORE_RULES[random(IGNORE_RULES.length)]!
          device.set({ ignorePathRegex })
          return note(`ignores ${ignorePathRegex}`)
        }
        default: {
          const name = at && random(2) ? at : free
          const known = before[name] !== undefined
          if (!known && exists(name)) return
          const text = newText(device)
          device.write(name, text)
          if (known) remove(device, before, [name])
          texts.add(text)
          return note(`writes ${name}: ${text}`)
        }
      }
    } catch (error) {
      if (!["ENOENT", "EEXIST", "EPERM", "EISDIR", "ENOTDIR", "ENOTEMPTY", "EACCES", "EBUSY", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }

  await withDesktops(async create => {
    let isCalm = false
    let step = 0
    let requests = 0
    devices = ["a", "b", "c"].map((name, index) => create(name, {
      transport: async request => {
        if (isCalm) return fetchTransport(request)
        // Depends only on the number of the request, because requests run at the same time in no fixed order.
        const random = randomNumbers(seed * 1_000_000 + step * 1_000 + requests++)
        random(1)
        if (random(12) === 0) act(devices[index]!, random, "  during a sync: ")
        if (random(30) === 0) throw new Error("offline before")
        const response = await fetchTransport(request)
        if (random(30) === 0) throw new Error("offline after")
        return response
      },
    }))
    for (; step < STEPS; step++) {
      requests = 0
      const random = stepRandom
      const device = devices[random(3)]!
      act(device, random)
      if (random(3) === 0) continue
      const trouble = random(10)
      if (trouble < 2) dying.set(device.vault.root, random(16))
      if (trouble === 2) device.beforeTrash = at => {
        refused.set(device, (refused.get(device) ?? new Set()).add(device.text[at]!))
        throw Object.assign(new Error("busy"), { code: "EBUSY" })
      }
      if (trouble === 3) device.openNote = Object.keys(device.text)[0]
      const status = await device.sync()
      device.beforeTrash = undefined
      device.openNote = undefined
      if (dying.delete(device.vault.root) || trouble === 4) device.restart()
      if (trouble === 5 && random(3) === 0) {
        device.localStorage.clear()
        device.restart()
      }
      log.push(`  sync ${device.name}, trouble ${trouble}: ${status} ${status === "completed" ? "" : device.error} ${JSON.stringify(device.text)}`)
    }

    isCalm = true
    for (const device of devices) device.set({ ignorePathRegex: "" })
    for (let round = 0; round < 4; round++) for (const device of devices) {
      let status = ""
      for (let attempt = 0; attempt < 5 && status !== "completed"; attempt++) status = await device.sync()
      log.push(`  last ${device.name}: ${status} ${JSON.stringify(device.text)}`)
      assert.equal(status, "completed", `${device.name} is stuck: ${device.error}\n${log.join("\n")}`)
      assert.deepEqual(device.runtime.skippedFiles, [], log.join("\n"))
    }
    for (const device of devices) assert.deepEqual(device.text, devices[0]!.text, log.join("\n"))
    const kept = new Set(Object.values(devices[0]!.text))
    const lost = [...texts].filter(text => {
      const entry = removed.get(text)
      return !kept.has(text) && !entry?.last && (entry?.by.size ?? 0) < 2
    })
    assert.deepEqual(lost, [], `Lost ${lost.join(", ")}\n${log.join("\n")}`)
  })
})
