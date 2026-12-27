import assert from "node:assert/strict"
import test from "node:test"
import { Device, enc, type DeviceOptions } from "../object-store/runtime-device"
import { MemoryGitHub } from "./runtime-memory-github"

/** Real plugin runtimes that share one simulated GitHub branch. */
async function withGitHub(run: (github: MemoryGitHub, device: (name: string, options?: DeviceOptions) => Device) => Promise<void>, encryptionMode: "plaintext" | "encrypted" = "plaintext"): Promise<void> {
  const github = new MemoryGitHub()
  const devices: Device[] = []
  try {
    await run(github, (name, options) => {
      const device = new Device({ endpoint: "http://127.0.0.1:1" }, name, { github, encryptionMode, ...options })
      devices.push(device)
      return device
    })
  } finally { for (const device of devices) device.runtime.dispose() }
}

for (const mode of ["plaintext", "encrypted"] as const) {
  test(`a missing GitHub branch stops sync instead of deleting local notes (${mode})`, () => withGitHub(async (github, device) => {
    const a = device("a")
    a.write("one.md", "1")
    a.write("two.md", "2")
    await a.mustSync() // A branch that never existed is still created by a normal sync.
    const notes = { "one.md": "1", "two.md": "2" }
    github.ref = null
    const commits = github.commits.size
    for (const restart of [false, true]) {
      if (restart) a.restart()
      assert.equal(await a.sync(), "failed")
      assert.match(a.error, /not found.*No files were changed.*Force Push/su)
      assert.deepEqual(a.text, notes)
      assert.deepEqual([github.commits.size, github.ref], [commits, null])
    }
    await a.mustSync("forcePush")
    await a.mustSync()
    const b = device("b")
    await b.mustSync()
    assert.deepEqual([a.text, b.text], [notes, notes])
  }, mode))

  test(`two synced devices can create the same path (${mode})`, () => withGitHub(async (github, device) => {
    const a = device("a")
    const b = device("b")
    a.write("base.md", "base")
    await a.mustSync()
    await b.mustSync()
    a.write("same.md", "same")
    b.write("same.md", "same")
    await a.mustSync()
    const commits = github.commits.size
    await b.mustSync()
    assert.equal(github.commits.size, commits, "identical notes need no commit")
    assert.deepEqual(b.text, { "base.md": "base", "same.md": "same" })

    a.write("daily.md", "from a")
    b.write("daily.md", "from b")
    await a.mustSync()
    await b.mustSync()
    await a.mustSync()
    assert.deepEqual(a.text, b.text)
    assert.equal(b.text["daily.md"], "from b", "the later device keeps its own note in place")
    assert.deepEqual(Object.values(a.text).sort(), ["base", "from a", "from b", "same"])
    // From now on it is one ordinary file.
    a.write("daily.md", "edited")
    await a.mustSync()
    await b.mustSync()
    assert.equal(b.text["daily.md"], "edited")
  }, mode))
}

for (const [aRecreates, bRecreates] of [[true, true], [true, false], [false, true]] as const) {
  test(`a note changed on both devices keeps both versions (${aRecreates ? "recreated" : "edited"} / ${bRecreates ? "recreated" : "edited"})`, () => withGitHub(async (_github, device) => {
    const a = device("a")
    const b = device("b")
    a.write("note.md", "old")
    await a.mustSync()
    await b.mustSync()
    if (aRecreates) a.remove("note.md")
    a.write("note.md", "new a")
    if (bRecreates) b.remove("note.md")
    b.write("note.md", "new b")
    await a.mustSync()
    await b.mustSync()
    await a.mustSync()
    assert.deepEqual(a.text, b.text)
    assert.deepEqual(Object.values(a.text).sort(), ["new a", "new b"])
  }))
}

test("a note recreated on one device reaches a device that did not change it", () => withGitHub(async (_github, device) => {
  const a = device("a")
  const b = device("b")
  a.write("note.md", "old")
  await a.mustSync()
  await b.mustSync()
  a.remove("note.md")
  a.write("note.md", "new")
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(b.text, { "note.md": "new" })
}))

for (const [name, act, notes] of [
  ["a case-only difference", (b: Device) => b.write("daily.md", "from b"), { "daily.md": "from b", "old.md": "old" }],
  ["a synced note renamed onto a new remote note", (b: Device) => b.rename("old.md", "Daily.md"), { "Daily.md": "old" }],
] as const) {
  test(`${name} still stops without touching either note`, () => withGitHub(async (github, device) => {
    const a = device("a")
    const b = device("b")
    a.write("old.md", "old")
    await a.mustSync()
    await b.mustSync()
    a.write("Daily.md", "from a")
    await a.mustSync()
    const ref = github.ref
    act(b)
    assert.equal(await b.sync(), "failed")
    assert.match(b.error, /path collision/u)
    assert.deepEqual(b.text, notes)
    assert.equal(github.ref, ref)
  }))
}

test("edits made while Obsidian was closed are found even when the first sync has other queued edits", () => withGitHub(async (_github, device) => {
  const a = device("a")
  const b = device("b")
  for (const path of ["1.md", "2.md", "3.md"]) a.write(path, path)
  await a.mustSync()
  await b.mustSync()
  b.write("1.md", "from b")
  await b.mustSync()
  a.vault.set("1.md", enc("closed 1"))
  a.vault.set("2.md", enc("closed 2"))
  a.restart()
  a.write("3.md", "open")
  await a.mustSync()
  await b.mustSync()
  assert.deepEqual(a.text, b.text)
  assert.deepEqual(Object.values(a.text).sort(), ["closed 1", "closed 2", "from b", "open"])
}))

for (const [name, tree] of [["emptied", {}], ["replaced by unrelated files", { "README.md": "hello" }]] as const) {
  test(`a GitHub branch ${name} does not delete local notes`, () => withGitHub(async (github, device) => {
    const a = device("a")
    a.write("one.md", "1")
    await a.mustSync()
    const entries = await Promise.all(Object.entries(tree).map(async ([path, value]) => ({ path, mode: "100644" as const, type: "blob" as const, sha: await github.createGitBlob(enc(value)) })))
    await github.createGitRef(await github.createGitCommit("replaced", await github.createGitTree(entries), []))
    const status = await a.sync()
    assert.equal(status, "failed", JSON.stringify(a.text))
    assert.deepEqual(a.text, { "one.md": "1" })
  }))
}
