import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import test from "node:test"
import { clickNotice, DesktopDevice, dialogText, lastDialog, noticeMessages, PLUGIN_FOLDER, pressInDialog, withDesktops } from "./desktop-device"
import { fetchTransport } from "./fake-s3"

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5))
/** Waits for a dialog that was not there before. */
async function dialogOpens(): Promise<void> {
  const before = openedDialog
  while (lastDialog() === before) await settle()
  openedDialog = lastDialog()
}
let openedDialog: unknown

/** Syncs until nothing is left to exchange; every run must succeed. */
async function exchange(...devices: DesktopDevice[]): Promise<void> {
  for (let round = 0; round < 3; round++) for (const device of devices) await device.mustSync()
  for (const device of devices) assert.deepEqual(device.text, devices[0]!.text)
}

/** `a` and `b` start with the same files; then `act` changes `a`, and both must end with `expected`. */
function received(name: string, before: Record<string, string>, act: (a: DesktopDevice) => void, expected: Record<string, string>, trashed?: string[]): void {
  test(name, () => withDesktops(async device => {
    const a = device("a")
    const b = device("b")
    for (const [at, value] of Object.entries(before)) a.write(at, value)
    await exchange(a, b)
    act(a)
    await a.mustSync()
    await b.mustSync()
    assert.deepEqual(b.text, expected)
    await exchange(a, b)
    assert.deepEqual(a.text, expected)
    if (trashed) assert.deepEqual(b.trashed.map(([, text]) => text).sort(), trashed)
  }))
}

// A1, A3, B3, B5: applying received names.
received("a new spelling of a name keeps the file", { "note.md": "hello", "n.md": "n" }, a => a.rename("note.md", "Note.md"), { "Note.md": "hello", "n.md": "n" })
received("a new spelling together with an edit keeps the new text", { "note.md": "hello" }, a => {
  a.rename("note.md", "Note.md")
  a.write("Note.md", "edited")
}, { "Note.md": "edited" })
received("a new spelling of a folder keeps its files", { "dir/1.md": "1", "dir/2.md": "2", "dir/sub/3.md": "3" }, a => a.renameFolder("dir", "Dir"), { "Dir/1.md": "1", "Dir/2.md": "2", "Dir/sub/3.md": "3" })
received("two notes swap their names", { "x.md": "X", "y.md": "Y" }, a => {
  a.rename("x.md", "t.md")
  a.rename("y.md", "x.md")
  a.rename("t.md", "y.md")
}, { "x.md": "Y", "y.md": "X" })
received("each note takes the name of the next", { "1.md": "one", "2.md": "two", "3.md": "three" }, a => {
  a.rename("3.md", "4.md")
  a.rename("2.md", "3.md")
  a.rename("1.md", "2.md")
}, { "2.md": "one", "3.md": "two", "4.md": "three" })
for (const to of ["Alpha.md", "Zebra.md"]) {
  received(`a new note under the old name of ${to} replaces nothing`, { "Meeting.md": "first" }, a => {
    a.rename("Meeting.md", to)
    a.write("Meeting.md", "second")
  }, { "Meeting.md": "second", [to]: "first" })
}
received("a deleted note whose name was taken goes to the trash", { "1.md": "one", "2.md": "two" }, a => {
  a.remove("2.md")
  a.rename("1.md", "2.md")
}, { "2.md": "one" }, ["one", "two"])
received("identical copies survive when one takes the other's name", { "n.md": "same", "n 1.md": "same" }, a => {
  a.remove("n.md")
  a.rename("n 1.md", "n.md")
}, { "n.md": "same" })
received("a file becomes a folder", { foo: "file", "n.md": "n" }, a => {
  a.remove("foo")
  a.write("foo/bar.md", "bar")
}, { "foo/bar.md": "bar", "n.md": "n" }, ["file"])
received("a folder becomes a file", { "foo/deep/bar.md": "bar", "n.md": "n" }, a => {
  a.removeFolder("foo")
  a.write("foo", "file")
}, { foo: "file", "n.md": "n" }, ["bar"])

test("force pull and force push keep files that only changed their spelling", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("dir/note.md", "hello")
  await exchange(a, b)
  a.renameFolder("dir", "Dir")
  a.rename("Dir/note.md", "Dir/Note.md")
  await a.mustSync()
  await b.mustSync("forcePull")
  assert.deepEqual(b.text, { "Dir/Note.md": "hello" })
  await b.mustSync("forcePush")
  await exchange(a, b)
  assert.deepEqual(a.text, { "Dir/Note.md": "hello" })
}))

test("notes created with the same name in another spelling are both kept", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  await exchange(a, b)
  a.write("Plan/c.md", "A")
  b.write("plan/C.md", "B")
  await a.mustSync()
  await exchange(b, a)
  assert.deepEqual(Object.values(a.text).sort(), ["A", "B"])
}))

test("a folder in two spellings gets one, and a file and a folder never share a name", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("dir/1.md", "1")
  await exchange(a, b)
  a.renameFolder("dir", "Dir")
  a.write("both", "a file")
  b.write("dir/2.md", "2")
  b.write("both/inside.md", "in a folder")
  await a.mustSync()
  await exchange(b, a)
  const paths = Object.keys(a.text)
  assert.deepEqual(paths.filter(at => /^dir\//iu.test(at)), ["Dir/1.md", "Dir/2.md"])
  assert.deepEqual(Object.values(a.text).sort(), ["1", "2", "a file", "in a folder"])
}))

test("a renamed note that meets a new note keeps both", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("x.md", "X")
  await exchange(a, b)
  a.write("c.md", "A")
  b.rename("x.md", "c.md")
  await a.mustSync()
  await exchange(b, a)
  assert.deepEqual(Object.values(a.text).sort(), ["A", "X"])
}))

// A2: ignore rules.
test("removing an ignore rule receives the files instead of deleting them everywhere", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b", { settings: { ignorePathRegex: "^big/" } })
  a.write("big/x.md", "x")
  a.write("n.md", "n")
  await exchange(a)
  await b.mustSync()
  assert.deepEqual(b.text, { "n.md": "n" })
  b.set({ ignorePathRegex: "" })
  await exchange(b, a)
  assert.deepEqual(b.text, { "big/x.md": "x", "n.md": "n" })
}))

test("a note that was moved to an ignored folder elsewhere and edited here becomes two notes", () => withDesktops(async device => {
  for (const operation of ["manualSync", "forcePush"] as const) {
    const a = device(`a-${operation}`)
    const b = device(`b-${operation}`)
    a.write("note.md", "1")
    a.write("same.md", "1")
    await a.mustSync("forcePush")
    await b.mustSync("forcePull")
    b.set({ ignorePathRegex: "^hidden/" })
    a.rename("note.md", "hidden/note.md")
    a.write("hidden/note.md", "moved")
    a.rename("same.md", "hidden/same.md")
    await a.mustSync()
    b.write("note.md", "edited")
    await b.mustSync(operation)
    await a.mustSync()
    const expected = { "hidden/note.md": "moved", "hidden/same.md": "1", "note.md": "edited" }
    assert.deepEqual(a.text, operation === "forcePush" ? { ...expected, "same.md": "1" } : expected)
  }
}))

test("a version from before an ignore rule does not replace a newer one", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("big/x.md", "old")
  await exchange(a, b)
  b.set({ ignorePathRegex: "^big/" })
  a.write("big/x.md", "new")
  await a.mustSync()
  await b.mustSync()
  b.set({ ignorePathRegex: "" })
  await exchange(b, a)
  assert.ok(Object.values(a.text).includes("new"))
}))

// A4, A5: starting without a base.
test("clearing out a vault before its first sync deletes nothing in the storage", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  for (const name of ["1", "2", "3"]) a.write(`Notes/${name}.md`, name)
  await a.mustSync()
  for (const name of ["1", "2", "3"]) b.put(`Notes/${name}.md`, "stale")
  b.removeFolder("Notes")
  await exchange(b, a)
  assert.deepEqual(b.text, { "Notes/1.md": "1", "Notes/2.md": "2", "Notes/3.md": "3" })
}))

test("the newer file does not replace another one while it is unknown which was synced", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b", { settings: { conflictPolicy: "newer" } })
  b.put("x.md", "mine")
  a.write("x.md", "theirs")
  await a.mustSync()
  await exchange(b, a)
  assert.deepEqual(Object.values(b.text).sort(), ["mine", "theirs"])
}))

/** What a cloud drive or a restored backup does: the whole vault, with the plugin's data, on another computer. */
function copyVault(from: DesktopDevice, to: DesktopDevice): void {
  fs.cpSync(from.vault.root, to.vault.root, { recursive: true, preserveTimestamps: true })
}

test("the index of another computer is not used to delete or replace anything", () => withDesktops(async device => {
  const a = device("a")
  const b = device("a")
  a.write("x.md", "1")
  a.write("y.md", "1")
  a.write("z.md", "1")
  await a.mustSync()
  copyVault(a, b)
  // The drive has not brought everything yet: one file is missing and one is old.
  a.write("z.md", "2")
  await a.mustSync()
  fs.cpSync(a.vault.full(PLUGIN_FOLDER), b.vault.full(PLUGIN_FOLDER), { recursive: true })
  fs.rmSync(b.vault.full("x.md"))
  b.restart()
  await exchange(b, a)
  assert.equal(b.text["x.md"], "1")
  assert.ok(Object.values(a.text).includes("2"))
  // Both keep their own index from now on, so an ordinary deletion still works on each of them.
  b.remove("x.md")
  await exchange(b, a)
  assert.equal(a.text["x.md"], undefined)
  a.remove("y.md")
  await exchange(a, b)
  assert.equal(b.text["y.md"], undefined)
}))

test("an index from an older version works without reading every file again and deletes nothing", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("x.md", "1")
  a.write("y.md", "1")
  await exchange(a, b)
  const header = b.vault.full(`${PLUGIN_FOLDER}/github-sync-v4-index/index.json`)
  const { installationId, ...older } = JSON.parse(fs.readFileSync(header, "utf8")) as Record<string, unknown>
  assert.equal(typeof installationId, "string")
  fs.writeFileSync(header, JSON.stringify(older))
  fs.rmSync(b.vault.full("x.md"))
  a.write("y.md", "2")
  await a.mustSync()
  b.restart()
  await exchange(b, a)
  assert.deepEqual(b.text, { "x.md": "1", "y.md": "2" })
}))

test("losing the ID of the installation costs a new start but no files", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("x.md", "1")
  a.write("y.md", "1")
  await exchange(a, b)
  b.localStorage.clear()
  fs.rmSync(b.vault.full("x.md"))
  b.restart()
  await exchange(b, a)
  assert.deepEqual(a.text, { "x.md": "1", "y.md": "1" })
  b.restart()
  b.remove("x.md")
  await exchange(b, a)
  assert.deepEqual(a.text, { "y.md": "1" })
}))

// A6: interrupted runs.
test("a received rename that was interrupted does not become a deletion", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("x.md", "1")
  a.write("q.md", "q")
  await exchange(a, b)
  a.rename("x.md", "y.md")
  await a.mustSync()
  b.openNote = "x.md"
  assert.equal(await b.sync(), "failed")
  b.openNote = undefined
  // Another device was faster, so the old plan no longer fits.
  a.write("q.md", "q2")
  await a.mustSync()
  b.restart()
  await exchange(b, a)
  assert.deepEqual(a.text, { "q.md": "q2", "y.md": "1" })
}))

test("a sent rename whose index was not saved does not become a deletion", () => withDesktops(async device => {
  let stop = false
  const a = device("a", {
    transport: async request => {
      const response = await fetchTransport(request)
      if (stop && request.method === "PUT" && request.url.includes("/heads/")) a.runtime.dispose()
      return response
    },
  })
  const b = device("b")
  a.write("x.md", "1")
  await exchange(a, b)
  a.rename("x.md", "y.md")
  stop = true
  await a.sync()
  stop = false
  a.restart()
  await exchange(a, b)
  assert.deepEqual(b.text, { "y.md": "1" })
}))

// B2: a second edit in the queue.
test("a received edit is applied while another edit waits", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("x.md", "1")
  a.write("y.md", "1")
  a.write("z.md", "1")
  await exchange(a, b)
  a.write("x.md", "2")
  a.remove("z.md")
  await a.mustSync()
  b.write("y.md", "b")
  await b.mustSync()
  assert.deepEqual(b.text, { "x.md": "2", "y.md": "b" })
}))

// A8: large deletions.
test("many deletions wait for the user, with a list, and nothing is deleted before", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  for (let index = 0; index < 12; index++) a.write(`Notes/${index}.md`, `${index}`)
  await exchange(a, b)

  a.removeFolder("Notes")
  a.restart() // Without a queued change the scheduled sync does not wait for more of them.
  assert.equal(await a.sync("scheduledSync"), "failed")
  assert.match(noticeMessages().at(-1)!, /waiting for you.*delete 12 files on your other devices.*Nothing has been changed/u)
  clickNotice()
  await dialogOpens()
  assert.match(dialogText(), /Notes\/0\.md.*Notes\/9\.md/u)
  pressInDialog("Cancel")
  await settle()
  assert.equal(a.runtime.isSyncing, false)
  await b.mustSync()
  assert.equal(Object.keys(b.text).length, 12)

  const pushing = a.sync()
  await dialogOpens()
  pressInDialog("Allow once")
  assert.equal(await pushing, "completed")

  const pulling = b.sync()
  await dialogOpens()
  assert.match(dialogText(), /delete 12 files on this device/u)
  pressInDialog("Cancel")
  assert.equal(await pulling, "failed")
  assert.equal(Object.keys(b.text).length, 12)
}))

test("a few deletions and a large move do not ask", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  for (let index = 0; index < 30; index++) a.write(`Notes/${index}.md`, `${index}`)
  await exchange(a, b)
  a.renameFolder("Notes", "Archive")
  await exchange(a, b)
  for (let index = 0; index < 5; index++) a.remove(`Archive/${index}.md`)
  await exchange(a, b)
  assert.equal(Object.keys(b.text).length, 25)
}))

test("the limit for changed files asks in a normal sync", () => withDesktops(async device => {
  const a = device("a", { settings: { abortChangePercent: 10 } })
  a.write("a.md", "1")
  const run = a.sync()
  await dialogOpens()
  assert.match(dialogText(), /more than the limit in the settings.*a\.md/u)
  pressInDialog("Allow once")
  assert.equal(await run, "completed")
}))

test("a file that Obsidian does not list but that is on disk is not deleted", () => withDesktops(async device => {
  const a = device("a")
  a.write("x.md", "1")
  a.write("y.md", "1")
  await a.mustSync()
  a.restart()
  a.vault.unnoticed.add("x.md")
  await a.mustSync()
  const b = device("b")
  await b.mustSync()
  assert.deepEqual(b.text, { "x.md": "1", "y.md": "1" })
}))

// A9: names that reach other files.
test("links inside the vault are left out, and the rest is synced", t => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("shared/1.md", "1")
  a.write("n.md", "n")
  await a.mustSync()
  const outside = fs.mkdtempSync(path.join(path.dirname(b.vault.root), "sync-outside-"))
  try {
    fs.writeFileSync(path.join(outside, "secret.md"), "secret")
    try { fs.symlinkSync(outside, b.vault.full("shared"), "junction") } catch { return t.skip("links are not available") }
    await b.mustSync()
    assert.equal(b.text["n.md"], "n")
    assert.deepEqual(fs.readdirSync(outside), ["secret.md"])
    assert.deepEqual(b.runtime.skippedFiles.map(file => file.path), ["shared"])
    await exchange(a)
    assert.deepEqual(a.text, { "n.md": "n", "shared/1.md": "1" })
    fs.rmSync(b.vault.full("shared"))
    await exchange(b, a)
    assert.equal(b.text["shared/1.md"], "1")
  } finally { fs.rmSync(outside, { recursive: true, force: true }) }
}))

test("a name that Windows would send to the settings folder is not written", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("OBSIDI~1/plugins/evil/main.js", "evil")
  a.write("Meeting~1.md", "an ordinary name")
  a.write("n.md", "n")
  await a.mustSync()
  fs.mkdirSync(b.vault.full(".obsidian"), { recursive: true })
  // Where the drive does not create short names, a link stands in for it.
  const isLink = !fs.existsSync(b.vault.full("OBSIDI~1"))
  if (isLink) fs.symlinkSync(b.vault.full(".obsidian"), b.vault.full("OBSIDI~1"), "junction")
  await b.mustSync()
  assert.equal(fs.existsSync(b.vault.full(".obsidian/plugins/evil")), false)
  assert.equal(b.text["n.md"], "n")
  assert.equal(b.text["Meeting~1.md"], "an ordinary name")
  if (isLink) fs.rmSync(b.vault.full("OBSIDI~1"))
}))

test("a note changed on both sides is not decided while the other version has no place here", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "1")
  a.write("n.md", "1")
  await exchange(a, b)
  a.rename("note.md", "folder/note.md")
  a.write("folder/note.md", "from a")
  await a.mustSync()
  // On this device the folder is a link, so nothing can be written there.
  const outside = fs.mkdtempSync(path.join(path.dirname(b.vault.root), "sync-outside-"))
  try {
    fs.symlinkSync(outside, b.vault.full("folder"), "junction")
    b.write("note.md", "from b")
    await b.mustSync()
    await b.mustSync()
    await a.mustSync()
    assert.equal(a.text["folder/note.md"], "from a")
    fs.rmSync(b.vault.full("folder"))
    await exchange(b, a)
    assert.deepEqual(Object.values(a.text).sort(), ["1", "from a", "from b"])
  } finally { fs.rmSync(outside, { recursive: true, force: true }) }
}))

test("a received rename uses the content that is already here", () => withDesktops(async (device, server) => {
  const a = device("a")
  const b = device("b")
  const texts = Array.from({ length: 5 }, (_, index) => `${index}${randomBytes(300_000).toString("hex")}`)
  for (const [index, text] of texts.entries()) a.write(`folder/${index}.md`, text)
  await exchange(a, b)
  const uploads = server.log.filter(({ method }) => method === "PUT").map(({ key }) => key)
  a.renameFolder("folder", "other")
  await a.mustSync()
  const before = server.log.length
  await b.mustSync()
  assert.deepEqual(b.text, a.text)
  assert.deepEqual(server.log.slice(before).filter(({ key }) => uploads.includes(key)), [])
  assert.equal(b.trashed.length, 5)

  // Content that changed since the last look at the vault is downloaded.
  const { mtime } = fs.statSync(b.vault.full("other/1.md"))
  a.rename("other/1.md", "1.md")
  await a.mustSync()
  const own = "own".padEnd(texts[1]!.length)
  b.put("other/1.md", own)
  fs.utimesSync(b.vault.full("other/1.md"), mtime, mtime)
  await b.mustSync()
  await exchange(b, a)
  assert.deepEqual(Object.values(a.text).sort(), [...texts, own].sort())
}))

test("a full disk during a received rename is reported without downloading the content", () => withDesktops(async (device, server) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", randomBytes(300_000).toString("hex"))
  await exchange(a, b)
  const uploads = server.log.filter(({ method }) => method === "PUT").map(({ key }) => key)
  a.rename("note.md", "other.md")
  await a.mustSync()
  const before = server.log.length
  const { writeFile } = fsPromises
  fsPromises.writeFile = async (...args) => {
    if (String(args[0]).includes("github-sync-v4-stage")) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" })
    return writeFile(...args)
  }
  syncBuiltinESMExports()
  try {
    assert.equal(await b.sync(), "failed")
    assert.match(b.error, /no space left/u)
  } finally {
    fsPromises.writeFile = writeFile
    syncBuiltinESMExports()
  }
  assert.deepEqual(server.log.slice(before).filter(({ key }) => uploads.includes(key)), [])
  assert.deepEqual(Object.keys(b.text), ["note.md"])
  await exchange(b, a)
}))

test("two conflicts with the same note in one sync keep every version", () => withDesktops(async device => {
  let act: (() => void) | undefined
  const a = device("a")
  const b = device("b", {
    transport: async request => {
      const response = await fetchTransport(request)
      if (act && request.method === "PUT" && request.url.includes("/heads/")) {
        const now = act
        act = undefined
        now()
      }
      return response
    },
  })
  a.write("note.md", "0")
  a.write("other.md", "0")
  await exchange(a, b)
  a.write("note.md", "from a")
  a.write("other.md", "other from a")
  await a.mustSync()
  b.write("note.md", "first from b")
  act = () => {
    // Its own upload is now the other version of the note, and the changed target needs a new plan.
    b.write("note.md", "second from b")
    b.write("other.md", "other from b")
  }
  await b.mustSync()
  await exchange(b, a)
  const texts = Object.values(a.text)
  for (const text of ["from a", "second from b", "other from a", "other from b"]) assert.ok(texts.includes(text), `${text} in ${JSON.stringify(a.text)}`)
}))

test("a changed file with the size and time of the synced one is not overwritten", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "old")
  await exchange(a, b)
  const { mtime } = fs.statSync(b.vault.full("note.md"))
  b.put("note.md", "own")
  fs.utimesSync(b.vault.full("note.md"), mtime, mtime)
  a.write("note.md", "new")
  await a.mustSync()
  await b.mustSync()
  await exchange(b, a)
  assert.deepEqual(Object.values(a.text).sort(), ["new", "own"])
}))

test("the time of the file on another device says nothing about the own file", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "one")
  await exchange(a, b)
  const { mtime } = fs.statSync(a.vault.full("note.md"))
  b.put("note.md", "two")
  fs.utimesSync(b.vault.full("note.md"), mtime, mtime)
  b.restart()
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, { "note.md": "two" })
}))

test("a change that is reported under an earlier spelling is not a deletion", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("Folder/note.md", "one")
  await exchange(a, b)
  b.put("Folder/note.md", "two")
  b.runtime.enqueueModify("folder/NOTE.md", Date.now())
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, { "Folder/note.md": "two" })
}))

// B4, B6: files that cannot be synced now.
test("a file that is in use is left out, reported and synced later", () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("keep.md", "1")
  a.write("gone.md", "1")
  a.write("other.md", "1")
  await exchange(a, b)
  a.remove("gone.md")
  a.rename("keep.md", "moved.md")
  a.write("other.md", "2")
  await a.mustSync()
  b.beforeTrash = () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }) }
  await b.mustSync()
  assert.equal(b.text["other.md"], "2")
  assert.deepEqual(b.runtime.skippedFiles.map(file => file.path).sort(), ["gone.md", "keep.md"])
  assert.match(noticeMessages().at(-1)!, /left out 2 files.*gone\.md: another program is using it/su)
  // It stays the other device's decision, also after a restart and more syncs.
  b.restart()
  await b.mustSync()
  await a.mustSync()
  assert.deepEqual(a.text, { "moved.md": "1", "other.md": "2" })
  b.beforeTrash = undefined
  await exchange(b, a)
  assert.deepEqual(b.text, { "moved.md": "1", "other.md": "2" })
  assert.deepEqual(b.runtime.skippedFiles, [])
}))

// Other systems do not allow such a name either, but count its length in bytes and refuse to create it.
test("a name that is too long is left out without being deleted elsewhere", { skip: process.platform !== "win32" }, () => withDesktops(async device => {
  const a = device("a")
  const b = device("b")
  a.write("plan.md", "plan")
  a.write("n.md", "n")
  await exchange(a, b)
  const long = `${"ก".repeat(100)}.md`
  a.rename("plan.md", long)
  a.write("n.md", "n2")
  await a.mustSync()
  assert.match(a.runtime.skippedFiles[0]!.reason, /too long/u)
  await b.mustSync()
  assert.deepEqual(b.text, { "n.md": "n2", "plan.md": "plan" })
  a.restart()
  a.write(long, "edited meanwhile")
  await a.mustSync()
  await b.mustSync()
  assert.equal(b.text["plan.md"], "plan")
  a.rename(long, "plan b.md")
  await exchange(a, b)
  assert.equal(b.text["plan b.md"], "edited meanwhile")
}))

/** `b` has edits that nobody else has, and its Force Pull stops after the first note. */
async function interruptedForcePull(device: (name: string) => DesktopDevice, how: "open note" | "crash"): Promise<[DesktopDevice, DesktopDevice]> {
  const a = device("a")
  const b = device("b")
  for (const name of ["1", "2", "3"]) a.write(`${name}.md`, `base ${name}`)
  await exchange(a, b)
  a.write("1.md", "from a 1")
  a.write("2.md", "from a 2")
  await a.mustSync()
  b.write("3.md", "only on b 3")
  b.write("new.md", "only on b")
  let checks = 0
  Object.defineProperty(b, "openNote", {
    configurable: true,
    get: () => {
      if (b.text["1.md"] !== "from a 1") return undefined
      if (how === "crash" && checks++ === 0) b.runtime.dispose()
      return "2.md"
    },
  })
  const status = await b.sync("forcePull")
  Object.defineProperty(b, "openNote", { configurable: true, writable: true, value: undefined })
  assert.notEqual(status, "completed")
  assert.deepEqual(b.text, { "1.md": "from a 1", "2.md": "base 2", "3.md": "only on b 3", "new.md": "only on b" })
  if (how === "open note") assert.match(b.error, /not finished.*next sync treats them as your edits/u)
  return [a, b]
}

for (const how of ["open note", "open note and restart", "crash"] as const) {
  const start = async (device: (name: string) => DesktopDevice): Promise<[DesktopDevice, DesktopDevice]> => {
    const [a, b] = await interruptedForcePull(device, how === "crash" ? how : "open note")
    if (how !== "open note") b.restart()
    return [a, b]
  }

  test(`Force Push after an interrupted Force Pull publishes what is here (${how})`, () => withDesktops(async device => {
    const [a, b] = await start(device)
    await b.mustSync("forcePush")
    const expected = { "1.md": "from a 1", "2.md": "base 2", "3.md": "only on b 3", "new.md": "only on b" }
    assert.deepEqual(b.text, expected)
    await a.mustSync()
    assert.deepEqual(a.text, expected)
    await exchange(b, a)
  }))

  test(`a normal sync after an interrupted Force Pull keeps edits (${how})`, () => withDesktops(async device => {
    const [a, b] = await start(device)
    b.write("3.md", "edited later")
    b.write("later.md", "written later")
    noticeMessages().length = 0
    await b.mustSync()
    await exchange(a, b)
    assert.deepEqual(b.text, { "1.md": "from a 1", "2.md": "from a 2", "3.md": "edited later", "later.md": "written later", "new.md": "only on b" })
    // Only after a crash the Force Pull goes on, and then the user is told.
    assert.equal(noticeMessages().some(message => message.includes("continued a Force Pull")), how === "crash")
  }))

  test(`a second Force Pull finishes an interrupted one (${how})`, () => withDesktops(async device => {
    const [a, b] = await start(device)
    await b.mustSync("forcePull")
    assert.deepEqual(b.text, { "1.md": "from a 1", "2.md": "from a 2", "3.md": "base 3" })
    await exchange(b, a)
  }))
}

test("a Force Pull that a crash interrupted is finished when nothing changed since", () => withDesktops(async device => {
  const [a, b] = await interruptedForcePull(device, "crash")
  b.restart()
  await b.mustSync()
  await exchange(a, b)
  assert.deepEqual(b.text, { "1.md": "from a 1", "2.md": "from a 2", "3.md": "base 3" })
}))
