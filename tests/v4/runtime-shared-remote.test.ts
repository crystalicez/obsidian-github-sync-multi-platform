import assert from "node:assert/strict"
import test from "node:test"
import { Device, enc, withServer, type DeviceOptions } from "../object-store/runtime-device"
import { V4_HEAD_PATH } from "../../src/lib/v4/protocol-types"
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

const journalsAt = (github: MemoryGitHub, sha = github.ref!.sha): string[] =>
  [...github.trees.get(github.commits.get(sha)!.treeSha)!.keys()].filter(path => path.includes("/journals/"))

for (const mode of ["plaintext", "encrypted"] as const) {
  test(`a branch carries only its latest history journal and all history stays readable (${mode})`, () => withGitHub(async (github, device) => {
    const devices = [device("a"), device("b")]
    for (let i = 0; i < 6; i++) {
      const writer = devices[i % 2]!
      await writer.mustSync()
      writer.write(`${i}.md`, `note ${i}`)
      await writer.mustSync()
      if (i === 3) writer.restart()
      assert.equal(journalsAt(github).length, 1)
    }
    let sha: string | undefined = github.ref!.sha
    const log: Array<{ sha: string; message: string; authorName: string; authoredAt: string; parentShas: string[] }> = []
    while (sha) {
      const { message, parents }: { message: string; parents: string[] } = github.commits.get(sha)!
      log.push({ sha, message, authorName: "A", authoredAt: new Date(0).toISOString(), parentShas: parents })
      sha = parents[0]
    }
    Object.assign(github, { listCommits: async () => log })
    const history = await devices[0]!.runtime.createHistoryService()
    const { items } = await history.listCommits()
    const changed: string[] = []
    for (const commit of items) if (commit.source === "plugin") changed.push(...(await history.getCommitChanges(commit)).map(change => change.path))
    assert.deepEqual(changed.sort(), ["0.md", "1.md", "2.md", "3.md", "4.md", "5.md"])

    // Force Push replaces the content but goes through the same path.
    devices[0]!.write("6.md", "note 6")
    await devices[0]!.mustSync("forcePush")
    assert.ok(journalsAt(github).length <= 1)
    await devices[1]!.mustSync()
    devices[1]!.write("7.md", "note 7")
    await devices[1]!.mustSync()
    assert.equal(journalsAt(github).length, 1)
  }, mode))
}

for (const folders of [true, false]) for (const known of [true, false]) {
  test(`journals left by earlier versions are removed (${folders ? "listed by folder" : "listed at once"}, ${known ? "known" : "new"} base)`, () => withGitHub(async (github, device) => {
    const a = device("a")
    a.write("one.md", "1")
    await a.mustSync()
    // An earlier version has no page count in the head and keeps every journal.
    const tree = github.trees.get(github.commits.get(github.ref!.sha)!.treeSha)!
    const { journalPages: _pages, ...head } = JSON.parse(new TextDecoder().decode(tree.get(V4_HEAD_PATH)!))
    tree.set(V4_HEAD_PATH, enc(JSON.stringify(head)))
    const root = journalsAt(github)[0]!.split("/journals/")[0]!
    for (let i = 0; i < 2_500; i++) tree.set(`${root}/journals/old-${i}/0.json`, enc("{}"))
    github.files = new Map(tree)
    if (folders) Object.assign(github, { getTreeAt: folderListing(github) })
    const writer = known ? a : device("b")
    if (!known) await writer.mustSync()
    const left: number[] = []
    for (let i = 0; i < 3; i++) {
      writer.write("two.md", `2 ${i}`)
      await writer.mustSync()
      left.push(journalsAt(github).length)
    }
    assert.deepEqual(left, [502, 1, 1])
    assert.deepEqual([...github.trees.get(github.commits.get(github.ref!.sha)!.treeSha)!.keys()].filter(path => path.endsWith(".md")), ["one.md", "two.md"])
  }))
}

for (const operation of ["manualSync", "forcePush"] as const) {
  test(`journals deleted on github.com do not block later syncs (${operation})`, () => withGitHub(async (github, device) => {
    const a = device("a")
    for (const text of ["1", "2"]) {
      a.write("one.md", text)
      await a.mustSync()
    }
    const parent = github.ref!.sha
    const tree = journalsAt(github).map(path => ({ path, mode: "100644" as const, type: "blob" as const, sha: null }))
    assert.equal(tree.length, 1)
    await github.createGitRef(await github.createGitCommit("Delete journals", await github.createGitTree(tree, github.commits.get(parent)!.treeSha), [parent]))
    if (operation === "manualSync") {
      await a.mustSync() // Nothing to do, but it makes the outside commit this device's base.
      await a.mustSync()
    }
    a.write("one.md", "3")
    await a.mustSync(operation)
    a.write("one.md", "4")
    await a.mustSync()
    assert.equal(journalsAt(github).length, 1)
    const b = device("b")
    await b.mustSync()
    assert.deepEqual(b.text, { "one.md": "4" })
  }))
}

/** GitHub lists one folder at a time unless asked for everything below it. */
function folderListing(github: MemoryGitHub) {
  const flat = github.getTreeAt.bind(github)
  return async (id: string, recursive = true) => {
    const [treeSha, folder = ""] = id.split(":")
    const listing = await flat(treeSha!)
    const nodes = new Map<string, Record<string, unknown>>()
    for (const node of listing.tree) {
      if (!node.path.startsWith(folder)) continue
      const path = node.path.slice(folder.length)
      const name = path.split("/")[0]!
      if (recursive || name === path) nodes.set(path, { ...node, path })
      else nodes.set(name, { path: name, mode: "040000", type: "tree", sha: `${treeSha}:${folder}${name}/`, url: "" })
    }
    return { ...listing, sha: id, tree: [...nodes.values()] }
  }
}

for (const mode of ["plaintext", "encrypted"] as const) {
  test(`received notes are read once at most, until they change (${mode})`, () => withGitHub(async (_github, device) => {
    const a = device("a")
    const b = device("b")
    for (let i = 0; i < 20; i++) a.write(`${i}.md`, `note ${i}`)
    await a.mustSync()
    await b.mustSync()
    const readsOf = async (act: () => void = () => {}): Promise<string[]> => {
      act()
      b.restart()
      b.vault.reads.length = 0
      await b.mustSync()
      return [...new Set(b.vault.reads)].sort()
    }
    await readsOf()
    assert.deepEqual(await readsOf(), [])
    assert.deepEqual(await readsOf(() => b.rename("3.md", "moved.md")).then(paths => paths.filter(path => path !== "moved.md")), [])
    // Same size, so only the time tells that it changed.
    assert.deepEqual(await readsOf(() => b.vault.set("4.md", enc("NOTE 4"))), ["4.md"])
    await a.mustSync()
    assert.equal(a.text["4.md"], "NOTE 4")
    a.write("5.md", "NOTE 5")
    await a.mustSync()
    await b.mustSync()
    assert.equal(b.text["5.md"], "NOTE 5")
    b.vault.set("5.md", enc("Note 5"))
    b.restart()
    await b.mustSync()
    await a.mustSync()
    assert.equal(a.text["5.md"], "Note 5")
    assert.deepEqual(a.text, b.text)
    // A time that was remembered for other content proves nothing about the synced content.
    b.vault.set("6.md", enc("NOTE 6"))
    for (const [path, value] of b.vault.data) {
      if (!path.includes("/shards/")) continue
      const shard = JSON.parse(value as string)
      for (const [pathId, record] of Object.entries<{ path: string }>(shard.records)) {
        if (record.path === "6.md") shard.localStats = { ...shard.localStats, [pathId]: [b.vault.files.get("6.md")!.stat.mtime, "f".repeat(16)] }
      }
      b.vault.data.set(path, JSON.stringify(shard))
    }
    b.restart()
    await b.mustSync()
    await a.mustSync()
    assert.equal(a.text["6.md"], "NOTE 6")
  }, mode))
}

for (const mode of ["plaintext", "encrypted"] as const) {
  test(`each storage keeps its own sync state (${mode})`, () => withServer(async (_server, device) => {
    const github = new MemoryGitHub()
    const other = new Device({ endpoint: "http://127.0.0.1:1" }, "other", { github, encryptionMode: mode, passphrase: "github passphrase" })
    try {
      const a = device("a")
      const storage = a.remote
      const toGitHub = () => a.use(github, { storageProvider: "github", encryptionMode: mode, encryptionPassphrase: "github passphrase" })
      const toStorage = () => a.use(storage, { storageProvider: "s3" })
      toGitHub()
      for (const name of ["edited.md", "deleted.md", "kept.md"]) a.write(name, "first")
      await a.mustSync()
      await other.mustSync()

      toStorage()
      await a.mustSync()
      a.write("edited.md", "second")
      a.remove("deleted.md")
      await a.mustSync()
      other.write("from-other.md", "other")
      await other.mustSync()

      const commits = github.commits.size
      toGitHub()
      a.write("late.md", "late") // A queued edit must not hide what changed under the other storage.
      await a.mustSync()
      const notes = { "edited.md": "second", "from-other.md": "other", "kept.md": "first", "late.md": "late" }
      assert.deepEqual(a.text, notes, "nothing comes back and there is no conflict copy")
      assert.equal(github.commits.size, commits + 1)
      await other.mustSync()
      assert.deepEqual(other.text, notes)

      toStorage()
      await a.mustSync()
      const b = device("b")
      await b.mustSync()
      assert.deepEqual(b.text, notes)
    } finally { other.runtime.dispose() }
  }))
}
