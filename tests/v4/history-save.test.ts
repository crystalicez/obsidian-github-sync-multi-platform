import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { encryptV4Payload, deriveV4Keyring } from "../../src/lib/v4/crypto"
import { saveV4HistoryVersion, V4HistoryFileTooLargeError } from "../../src/lib/v4/history-recovery"
import { V4HistoryService, type V4HistoryChange, type V4HistoryCommit } from "../../src/lib/v4/history-service"
import { createV4PlatformIo } from "../../src/lib/v4/platform-io"
import { V4_FORMAT_VERSION } from "../../src/lib/v4/protocol-types"
import { createV4StagingStore } from "../../src/lib/v4/staging-store"

const MIB = 1024 * 1024
const PART = 8 * MIB
const commit: V4HistoryCommit = { sha: "abcdef1234567890", message: "", authorName: "", authoredAt: "", parentShas: ["older"], source: "plugin" }

/** An encrypted GitHub branch that holds one file in several parts, in the commit or only in its parent. */
async function history(file: string, content: Uint8Array, options: { deleted?: boolean } = {}) {
  const keyring = await deriveV4Keyring({ passphrase: "pass", repoId: "o/r#main", salt: new TextEncoder().encode("salt"), iterations: 10 })
  const blobs = new Map<string, Uint8Array>()
  for (let index = 0; index * PART < content.byteLength; index++) {
    blobs.set(`part-${index}`, await encryptV4Payload(keyring.contentKey, content.subarray(index * PART, (index + 1) * PART), { kind: "part", aad: `file-1:version-1:${index}` }))
  }
  const requested: string[] = []
  const service = new V4HistoryService({
    github: {
      async listCommits() { return [] },
      async getFileBytes() { return null },
      async getGitCommit(sha: string) { return { sha, treeSha: `tree of ${sha}`, parentShas: sha === commit.sha ? ["older"] : [] } },
      async getTreeAt(sha: string) {
        const present = !options.deleted || sha === "tree of older"
        return { sha, url: "", truncated: false, tree: present ? [...blobs].map(([name, bytes]) => ({ path: name, mode: "100644", type: "blob" as const, sha: name, size: bytes.byteLength, url: "" })) : [] }
      },
      async getBlob(sha: string) { requested.push(sha); return blobs.get(sha)! },
    },
    config: {
      formatVersion: V4_FORMAT_VERSION, mode: "encrypted", repoId: "o/r#main", pathLayout: "opaque-stable-v1",
      algorithm: "AES-GCM", kdf: "PBKDF2-SHA-256", kdfParams: { iterations: 10, salt: "c2FsdA" },
    },
    keyring,
  })
  const version = {
    storage: "chunked" as const, remotePath: "part-0", partPaths: [...blobs.keys()], sha: "", remoteVersion: "version-1",
    size: content.byteLength, plaintextSha256: createHash("sha256").update(content).digest("hex"),
  }
  const change: V4HistoryChange = { source: "plugin", fileId: "file-1", path: file, kind: options.deleted ? "delete" : "modify", ...(options.deleted ? { before: version } : { after: version }) }
  return { service, change, requested }
}

async function withVault(run: (root: string, io: Parameters<typeof saveV4HistoryVersion>[0]["io"], writes: number[]) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "history-save-"))
  try {
    const platform = createV4PlatformIo({ platform: "desktop", resolveDesktopPath: value => path.join(root, value), desktopRootPath: root })
    const writes: number[] = []
    const staging = createV4StagingStore({
      root: "stage", wholeBufferCeilingBytes: 32 * MIB,
      backend: {
        boundedAppend: true,
        write: (file, bytes) => { writes.push(bytes.byteLength); return platform.writeStage(file, bytes) },
        append: (file, bytes) => { writes.push(bytes.byteLength); return platform.appendStage(file, bytes) },
        remove: file => platform.removeStage(file),
        freeBytes: file => platform.freeBytes(file),
        openSource: (file, size) => platform.openBoundedSource(file, size),
      },
    })
    await run(root, {
      staging, preferStagedCommit: true,
      stat: async file => { const stat = await platform.statFile(file); return stat && { path: file, ...stat } },
      commitStage: ({ stage, path: file, precondition }) => platform.commitStage(staging.pathFor(stage.stageId), file, {
        expectedTarget: precondition, expectedStageSize: stage.size, expectedStageSha256: stage.hash,
      }),
    }, writes)
  } finally { await rm(root, { recursive: true, force: true }) }
}

const noCreate = async (): Promise<never> => { throw new Error("must not hold the whole file") }

test("a large binary version is written next to the existing files, part by part", () => withVault(async (root, io, writes) => {
  const content = new Uint8Array(34 * MIB).map((_, index) => index * 7 + (index >> 9))
  const { service, change } = await history("Media/lecture one.mp4", content)
  // Obsidian does not know this file yet, so only the disk can tell that the name is taken.
  await writeFile(path.join(root, "Recovered-lecture-one-abcdef12.mp4"), "mine")
  const progress: number[] = []
  const saved = await saveV4HistoryVersion({ io, service, commit, change, createBinary: noCreate, onProgress: done => progress.push(done) })
  assert.equal(saved, "Recovered-lecture-one-abcdef12-2.mp4")
  assert.ok(Buffer.from(content).equals(await readFile(path.join(root, saved))))
  assert.equal(await readFile(path.join(root, "Recovered-lecture-one-abcdef12.mp4"), "utf8"), "mine")
  assert.ok(Math.max(...writes) <= PART)
  assert.deepEqual([progress.length, progress.at(-1)], [5, content.byteLength])
  assert.deepEqual(await readdir(path.join(root, "stage")), [])
}))

test("the last version of a deleted file can be saved", () => withVault(async (root, io) => {
  const { service, change } = await history("photo.png", new Uint8Array([1, 2, 3]), { deleted: true })
  const saved = await saveV4HistoryVersion({ io, service, commit, change, createBinary: noCreate })
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, saved))), new Uint8Array([1, 2, 3]))
}))

test("cancelling a save leaves no file and stops the download", () => withVault(async (root, io) => {
  const { service, change, requested } = await history("video.mp4", new Uint8Array(34 * MIB))
  const controller = new AbortController()
  await assert.rejects(saveV4HistoryVersion({
    io, service, commit, change, createBinary: noCreate, signal: controller.signal, onProgress: () => controller.abort(new Error("stopped")),
  }), /stopped/u)
  assert.equal(requested.length, 1)
  assert.deepEqual(await readdir(root), ["stage"])
  assert.deepEqual(await readdir(path.join(root, "stage")), [])
}))

test("a phone creates the file in one step and refuses what it cannot hold", async () => {
  const created: Array<[string, number]> = []
  const io = { stat: async () => null, preferStagedCommit: false }
  const createBinary = async (file: string, bytes: Uint8Array): Promise<void> => { created.push([file, bytes.byteLength]) }
  const small = await history("scan.pdf", new Uint8Array(PART + 1))
  assert.equal(await saveV4HistoryVersion({ io, service: small.service, commit, change: small.change, createBinary }), "Recovered-scan-abcdef12.pdf")
  assert.deepEqual(created, [["Recovered-scan-abcdef12.pdf", PART + 1]])
  const large = await history("video.mp4", new Uint8Array(1))
  large.change.after!.size = 33 * MIB
  await assert.rejects(saveV4HistoryVersion({ io, service: large.service, commit, change: large.change, createBinary }), V4HistoryFileTooLargeError)
  assert.deepEqual(large.requested, [])
})
