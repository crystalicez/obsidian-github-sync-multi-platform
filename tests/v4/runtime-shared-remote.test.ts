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
}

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
