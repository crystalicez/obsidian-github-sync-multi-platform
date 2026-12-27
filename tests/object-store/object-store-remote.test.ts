import assert from "node:assert/strict"
import test from "node:test"
import { ObjectStoreRemote } from "../../src/lib/object-store/object-store-remote"
import { V4TransportMetrics } from "../../src/lib/v4/transport-metrics"
import { enc, withServer } from "./runtime-device"

const file = (path: string, sha: string) => ({ path, mode: "100644" as const, type: "blob" as const, sha })

test("devices that create a repository together all continue in the one that won", () => withServer(async (_server, device) => {
  const remotes = ["a", "b", "c"].map(name => new ObjectStoreRemote(device(name).store(), { passphrase: "same", metrics: new V4TransportMetrics(), kdfIterations: 1_000 }))
  const passphrases = await Promise.all(remotes.map(remote => remote.v4Passphrase()))
  assert.equal(new Set(passphrases).size, 1)
}))

test("uploads and commits of an unfinished run cannot be published by the next one", () => withServer(async (_server, device) => {
  const { remote } = device("a")
  const blob = await remote.createGitBlob(enc("one"))
  const tree = await remote.createGitTree([file("one", blob)])
  remote.setV4AbortSignal(undefined)
  await assert.rejects(remote.createGitTree([file("one", blob)]), /unknown content/u)
  await assert.rejects(remote.createGitCommit("late", tree, []), /does not match/u)
  await assert.rejects(remote.createGitRef(tree), /not ready/u)
  assert.equal(await remote.getGitRefOrNull(), null)
}))

test("an aborted run starts no further transfers", () => withServer(async (server, device) => {
  const { remote } = device("a")
  const commit = await remote.createGitTree([file("one", await remote.createGitBlob(enc("one")))])
  await remote.createGitCommit("first", commit, [])
  await remote.createGitRef(commit)
  const controller = new AbortController()
  remote.setV4AbortSignal(controller.signal)
  controller.abort()
  const before = server.log.length
  await assert.rejects(remote.getFileBytes("one", commit))
  await assert.rejects(remote.createGitBlob(enc("two")))
  await assert.rejects(remote.prefetchFiles(["one"], commit))
  assert.equal(server.log.length, before)
}))
