import assert from "node:assert/strict"
import test from "node:test"
import { Modal, modalButtons, setRequestUrlHandler } from "obsidian"
import { GitHubClient } from "../../src/lib/github-api"
import { waitForCondition } from "../helpers/wait-for"
import { Device, type DeviceOptions } from "../object-store/runtime-device"
import { MemoryGitHub } from "./runtime-memory-github"

function repository(isPublic: boolean) {
  const github = Object.assign(new MemoryGitHub(), { checks: 0, async isPublicRepository() { github.checks++; return isPublic } })
  const device = (options: DeviceOptions = {}) => new Device({ endpoint: "http://127.0.0.1:1" }, "device", { github, encryptionMode: "plaintext", ...options })
  return { github, device }
}

/** Waits for the question, answers it and returns what it said. */
async function answer(button: string): Promise<string> {
  await waitForCondition(() => modalButtons.some(item => item.text === button), "the question")
  const text = Modal.lastCreated!.contentEl.flattenText()
  modalButtons.splice(0).find(item => item.text === button)!.click()
  return text
}

test("D6 nothing is sent to a public repository without encryption until the user agrees", async () => {
  const { github, device } = repository(true)
  const localStorage = new Map<string, unknown>()
  const a = device({ localStorage })
  a.write("note.md", "private")
  const declined = a.sync("forcePush")
  assert.match(await answer("Cancel"), /Anyone on the internet can read the notes you sync to o\/r/u)
  assert.equal(await declined, "failed")
  assert.match(a.error, /o\/r is public and encryption is off, so this sync sent nothing/u)
  assert.equal(a.runtime.progressSnapshot.willRetry, false)
  assert.equal(github.ref, null)
  assert.equal(github.blobs.size, 0)

  const accepted = a.sync("forcePush")
  await answer("Publish my notes")
  assert.equal(await accepted, "completed")
  a.write("note.md", "more")
  await a.mustSync()
  a.restart()
  await a.mustSync()
  assert.equal(modalButtons.length, 0, "the answer is remembered on this device")
  assert.equal(github.checks, 2)
  a.runtime.dispose()
})

test("D6 closing Obsidian leaves no open question and sends nothing", async () => {
  const { github, device } = repository(true)
  const a = device()
  a.write("note.md", "private")
  const running = a.sync("forcePush")
  await waitForCondition(() => modalButtons.length > 0, "the question")
  modalButtons.length = 0
  a.runtime.dispose()
  await running.catch(() => undefined)
  assert.equal(github.ref, null)
})

test("D6 private and encrypted repositories are not questioned", async () => {
  for (const [isPublic, encryptionMode] of [[false, "plaintext"], [true, "encrypted"]] as const) {
    const { github, device } = repository(isPublic)
    const a = device({ encryptionMode })
    a.write("note.md", "note")
    await a.mustSync("forcePush")
    await a.mustSync()
    assert.equal(modalButtons.length, 0)
    assert.equal(github.checks, encryptionMode === "plaintext" ? 1 : 0, "one request in a session")
    a.runtime.dispose()
  }
})

test("D6 only an explicit answer from GitHub counts as private", async () => {
  try {
    for (const [json, expected] of [[{ private: true }, false], [{ private: false }, true], [{}, true]] as const) {
      setRequestUrlHandler(async () => ({ status: 200, headers: {}, json, text: JSON.stringify(json), arrayBuffer: new ArrayBuffer(0) }))
      assert.equal(await new GitHubClient({ token: "t", owner: "o", repo: "r", branch: "main" }).isPublicRepository(), expected)
    }
    setRequestUrlHandler(async () => ({ status: 404, headers: {}, json: {}, text: "", arrayBuffer: new ArrayBuffer(0) }))
    await assert.rejects(new GitHubClient({ token: "t", owner: "o", repo: "r", branch: "main" }).isPublicRepository(), { status: 404 })
  } finally { setRequestUrlHandler(null) }
})
