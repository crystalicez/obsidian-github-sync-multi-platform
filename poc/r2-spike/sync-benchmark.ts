import { Device } from "../../tests/object-store/runtime-device"
import { expect, randomContent, withTestFolder, type BenchmarkInput, type BenchmarkStep } from "./benchmark"

/** The plugin's real sync runtime (planner, conflicts, recovery log, encryption) over an in-memory vault. */
export function runSyncBenchmark(input: BenchmarkInput): Promise<BenchmarkStep[]> {
  return withTestFolder(input, async ({ device, measure, passphrase }) => {
    const create = (name: string): Device => new Device({ endpoint: "" }, name, { passphrase, createStore: device })
    const [a, b] = [create("bench-a"), create("bench-b")]
    const step = (name: string, item: Device): Promise<void> => measure(name, item.connection, () => item.mustSync())
    const same = (): boolean => a.vault.bytes.size === b.vault.bytes.size
      && [...a.vault.bytes].every(([path, bytes]) => Buffer.from(bytes).equals(b.vault.bytes.get(path) ?? new Uint8Array(1)))
    try {
      for (let index = 0; index < input.notes; index++) a.vault.set(`Bulk/${index % 20}/Note ${index}.md`, randomContent(input.noteBytes))
      await step(`First sync, ${input.notes} notes`, a)
      await step("Second device: first sync", b)
      expect(same(), "second device content")
      await step("No-op sync", a)
      a.write("Bulk/0/Note 0.md", "edited")
      await step("Sync one edited note", a)
      await step("Second device: receive that edit", b)
      a.restart()
      await step("No-op sync after restart", a)
      if (input.media > 0) {
        for (let index = 0; index < input.media; index++) a.vault.set(`Media/${index}.bin`, randomContent(input.mediaBytes))
        await step(`Sync ${input.media} media files`, a)
        await step(`Second device: receive ${input.media} media files`, b)
      }
      a.write("Bulk/1/Note 1.md", "from a")
      b.write("Bulk/1/Note 1.md", "from b")
      const race = await Promise.all([a.sync(), b.sync()])
      expect(race.every(status => status === "completed"), "simultaneous sync")
      await a.mustSync()
      await b.mustSync()
      expect(same() && ["from a", "from b"].every(text => Object.values(a.text).includes(text)), "both conflicting versions kept")
    } finally {
      a.runtime.dispose()
      b.runtime.dispose()
    }
  })
}
