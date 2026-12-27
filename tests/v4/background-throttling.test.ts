import assert from "node:assert/strict"
import test from "node:test"
import { pauseBackgroundThrottling } from "../../src/lib/v4/background-throttling"
import { withServer } from "../object-store/runtime-device"

function fakeWindow(allowed: boolean) {
  const state = { allowed, calls: [] as boolean[] }
  return { state, electronWindow: { webContents: {
    getBackgroundThrottling: () => state.allowed,
    setBackgroundThrottling: (value: boolean) => { state.calls.push(value); state.allowed = value },
  } } }
}

test("throttling is paused and restored, and left alone when it was already off", () => {
  const window = fakeWindow(true)
  const restore = pauseBackgroundThrottling(window)
  assert.equal(window.state.allowed, false)
  restore()
  assert.equal(window.state.allowed, true)

  const off = fakeWindow(false)
  pauseBackgroundThrottling(off)()
  assert.deepEqual(off.state.calls, [])
})

test("a missing or failing window API changes nothing", () => {
  const fail = () => { throw new Error("window is gone") }
  for (const host of [{}, { electronWindow: null }, { electronWindow: { webContents: {} } }, { electronWindow: { webContents: { setBackgroundThrottling: fail } } },
    { electronWindow: { webContents: { getBackgroundThrottling: fail, setBackgroundThrottling: fail } } }]) {
    assert.doesNotThrow(() => pauseBackgroundThrottling(host)())
  }
  let calls = 0
  const closing = pauseBackgroundThrottling({ electronWindow: { webContents: { getBackgroundThrottling: () => true, setBackgroundThrottling: () => { if (calls++) fail() } } } })
  assert.doesNotThrow(closing)
})

test("only a running sync pauses throttling, also when it fails", () => withServer(async (server, device) => {
  const window = fakeWindow(true)
  Object.assign(globalThis, { electronWindow: window.electronWindow })
  try {
    const a = device("a")
    a.write("note.md", "note")
    await a.mustSync()
    assert.deepEqual(window.state.calls, [false, true])
    a.restart("wrong passphrase")
    assert.equal(await a.sync(), "failed")
    assert.deepEqual(window.state.calls, [false, true, false, true])
    assert.ok(server)
  } finally { Reflect.deleteProperty(globalThis, "electronWindow") }
}))
