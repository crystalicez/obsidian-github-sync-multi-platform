import assert from "node:assert/strict"
import test from "node:test"
import { pathIdForV4Path } from "../../src/lib/v4/paths"

test("F4 one key is imported once for any number of paths, and failures are not remembered", async () => {
  const { subtle } = globalThis.crypto
  const original = subtle.importKey
  let imports = 0
  let fail = false
  subtle.importKey = ((...args: Parameters<typeof original>) => {
    imports++
    return fail ? Promise.reject(new Error("import failed")) : original.apply(subtle, args)
  }) as typeof original
  try {
    const key = new Uint8Array(32).fill(1)
    const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => pathIdForV4Path(key, `${i}.md`)))
    assert.equal(imports, 1)
    assert.equal(new Set(ids).size, 50)
    assert.equal(await pathIdForV4Path(key.slice(), "0.md"), ids[0])
    assert.notEqual(await pathIdForV4Path(new Uint8Array(32).fill(2), "0.md"), ids[0])

    const other = new Uint8Array(32).fill(3)
    fail = true
    await assert.rejects(pathIdForV4Path(other, "0.md"), /import failed/u)
    fail = false
    await pathIdForV4Path(other, "0.md")
  } finally {
    subtle.importKey = original
  }
})
