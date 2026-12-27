import assert from "node:assert/strict";
import test from "node:test";

import { isPathInV4SyncScope, type V4ScopeSettings } from "../../src/lib/v4/scope";

const base: V4ScopeSettings = {
  configDir: ".obsidian",
  pluginId: "encrypted-github-sync-multi-platform",
  ignorePathRegex: "",
  syncObsidianConfig: false,
  syncBookmarks: false,
  syncPlugins: false,
};

test("v4 scope syncs every ordinary vault file type", () => {
  assert.equal(isPathInV4SyncScope("Notes/a.md", base), true);
  assert.equal(isPathInV4SyncScope("Attachments/archive.zip", base), true);
  assert.equal(isPathInV4SyncScope("Media/movie.mp4", base), true);
});

test("v4 scope never includes hidden files or the settings folder, because Obsidian does not list them", () => {
  const everything = { ...base, syncObsidianConfig: true, syncBookmarks: true, syncPlugins: true };
  for (const path of [
    ".obsidian/app.json", ".obsidian/bookmarks.json", ".obsidian/plugins/example/main.js", ".obsidian/plugins/encrypted-github-sync-multi-platform/data.json",
    ".OBSIDIAN/app.json", ".ob\u017fidian/app.json", ".obsid\u200bian/app.json", ".obsidian-github-sync-v4/head", ".git/config", ".trash/a.md", "Notes/.hidden/a.md",
  ]) assert.equal(isPathInV4SyncScope(path, everything), false, path);
  assert.equal(isPathInV4SyncScope("Settings/app.json", { ...everything, configDir: "settings" }), false);
  for (const path of ["obsidian.md", "Notes/a.b.md", "Notes/OBSIDIAN/a.md"]) assert.equal(isPathInV4SyncScope(path, everything), true, path);
});

test("v4 scope applies ignore regex to normalized plaintext paths", () => {
  const settings = { ...base, ignorePathRegex: "^Archive/\n\\.tmp$" };
  assert.equal(isPathInV4SyncScope("Archive/a.md", settings), false);
  assert.equal(isPathInV4SyncScope("Notes/a.tmp", settings), false);
  assert.equal(isPathInV4SyncScope("Notes/a.md", settings), true);
});
