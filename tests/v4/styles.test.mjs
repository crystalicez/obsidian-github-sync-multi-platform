import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");

// styles.css is the only stylesheet and is shipped as it is. A second source that
// nobody built once held the rules for the unsaved-changes banner.
test("every class of the Sync Center, its dialogs and Settings has a rule in the shipped styles.css", async () => {
  const styles = await readFile(path.join(root, "styles.css"), "utf8");
  const styled = new Set([...styles.matchAll(/\.(github-sync-[\w-]+)/gu)].map(match => match[1]));
  const files = (await readdir(path.join(root, "src/views"))).map(name => `src/views/${name}`).concat("src/setting.tsx");
  const missing = [];
  for (const file of files) {
    const source = await readFile(path.join(root, file), "utf8");
    for (const [, classes] of source.matchAll(/(?:cls: |createDiv\(|addClass\(|setClass\()["`]([^"`$]+)["`$]/gu)) {
      for (const name of classes.split(" ")) if (name.startsWith("github-sync-") && !styled.has(name)) missing.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("the plugin styles only its own screens, not notes", async () => {
  const styles = (await readFile(path.join(root, "styles.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//gu, "");
  const foreign = [...styles.matchAll(/(?:^|[{}])\s*([^{}@]+)\{/gu)].map(match => match[1].trim())
    .filter(selector => !/^(?:from|to|\d+%)$/u.test(selector))
    .flatMap(selector => selector.split(","))
    .filter(selector => !/\.(?:obsidian-github-sync-|github-sync-)/u.test(selector));
  assert.deepEqual(foreign, []);
});
