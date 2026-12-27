import assert from "node:assert/strict";
import test from "node:test";
import { MemoryGitHub } from "./runtime-memory-github";
import { createRuntimeMemoryIndexAdapter } from "./runtime-memory-index-adapter";
import { TFile } from "obsidian";

import { GitHubTransportUnconfirmedError } from "../../src/lib/github-api";
import { V4PluginRuntime } from "../../src/lib/v4/runtime";

class MemoryObsidianVault {
  configDir = ".obsidian";
  readonly adapter = createRuntimeMemoryIndexAdapter();
  readonly bytes = new Map<string, Uint8Array>();
  readonly files = new Map<string, TFile>();

  set(path: string, bytes: Uint8Array, mtime: number): void {
    this.bytes.set(path, new Uint8Array(bytes));
    let file = this.files.get(path);
    if (!file) {
      file = new TFile(path, bytes);
      this.files.set(path, file);
    }
    file.stat = { size: bytes.byteLength, mtime };
  }

  getFiles() { return [...this.files.values()]; }
  getAbstractFileByPath(path: string) { return this.files.get(path) ?? null; }
  async readBinary(file: TFile) { return new Uint8Array(this.bytes.get(file.path) ?? new Uint8Array()).buffer; }
  async modifyBinary(file: TFile, buffer: ArrayBuffer) { this.set(file.path, new Uint8Array(buffer), Date.now()); }
  async createBinary(path: string, buffer: ArrayBuffer) { this.set(path, new Uint8Array(buffer), Date.now()); return this.files.get(path)!; }
  async createFolder(_path: string) {}
}

function pluginFixture() {
  const githubClient = new MemoryGitHub();
  const vault = new MemoryObsidianVault();
  const ignoredFiles = new Set<string>();
  const plugin = {
    settings: {
      syncEnabled: true,
      syncOnLocalChange: true,
      githubOwner: "o",
      githubRepo: "r",
      githubBranch: "main",
      encryptionMode: "plaintext",
      encryptionPassphrase: "",
      ignorePathRegex: "",
      syncObsidianConfig: false,
      syncBookmarks: false,
      syncPlugins: false,
      conflictPolicy: "copy",
      abortChangePercent: 0,
      vault: "runtime-retry-device",
      consoleLoggingEnabled: false,
    },
    manifest: { id: "runtime-retry-test" },
    app: {
      vault,
      fileManager: {
        async trashFile(file: TFile) {
          vault.bytes.delete(file.path);
          vault.files.delete(file.path);
        },
      },
    },
    githubClient,
    ignoredFiles,
    isWatchEnabled: true,
    isSyncInProgress: false,
    addIgnoredFile(path: string) { ignoredFiles.add(path); },
    removeIgnoredFile(path: string) { ignoredFiles.delete(path); },
    enableWatch() { this.isWatchEnabled = true; },
  };
  return { plugin, githubClient, vault };
}

test("one manual sync automatically retries a recoverable stale-ref publication race", async () => {
  const { plugin, githubClient, vault } = pluginFixture();
  vault.set("note.md", new TextEncoder().encode("base\n"), 1);
  const runtime = new V4PluginRuntime(plugin as never);

  const initialized = await runtime.forcePush();
  assert.equal((initialized as { status?: string }).status, "completed");
  assert.ok(githubClient.ref?.sha);

  vault.set("note.md", new TextEncoder().encode("local-after-race\n"), 2);
  githubClient.raceArmed = true;
  const observedAttempts: number[] = [];
  const unsubscribe = runtime.subscribeProgress(snapshot => observedAttempts.push(snapshot.attempt));

  const result = await runtime.manualSync();
  unsubscribe();

  assert.equal((result as { status?: string }).status, "completed");
  assert.equal(githubClient.raceFired, true);
  assert.equal(githubClient.updateAttempts >= 2, true);
  assert.equal(Math.max(...observedAttempts), 2);
  assert.equal(runtime.progressSnapshot.lifecycle, "success");
  assert.equal(runtime.progressSnapshot.attempt, 2);
  assert.equal([...vault.files.keys()].some(path => path.includes(".conflict-remote-")), false);

  runtime.dispose();
});

test("D470 a publication with an unknown outcome pauses automatic Sync and retains the user's edits", async () => {
  const { plugin, githubClient, vault } = pluginFixture();
  Object.assign(plugin.settings, { githubToken: "fixture-token" });
  vault.set("note.md", new TextEncoder().encode("before\n"), 1);
  const runtime = new V4PluginRuntime(plugin as never);
  try {
    assert.equal((await runtime.forcePush() as { status: string }).status, "completed");
    vault.set("note.md", new TextEncoder().encode("new edit\n"), 2);
    vault.set("during.md", new TextEncoder().encode("created during failure\n"), 3);
    runtime.enqueueModify("note.md", 2);
    const readRef = githubClient.getGitRefOrNull.bind(githubClient);
    const updateRef = githubClient.updateGitRef.bind(githubClient);
    let reads = 0;
    let fail = true;
    githubClient.getGitRefOrNull = async () => { reads++; return readRef(); };
    githubClient.updateGitRef = async (sha: string, expected?: string) => {
      if (fail) {
        runtime.enqueueModify("during.md", 3);
        throw Error("simulated unconfirmed GitHub HEAD");
      }
      return updateRef(sha, expected);
    };

    const failed = await runtime.manualSync() as { status: string; changedFiles: number };
    assert.equal(runtime.progressSnapshot.lifecycle, "failed", "the actual runtime reports the GitHub failure");
    assert.equal(failed.status, "failed", "a handled Runtime failure must not be reported as completed");
    assert.equal(runtime.pendingCount, 2, "uncertain Sync retains the original edit and another made during the failed attempt");
    vault.set("after.md", new TextEncoder().encode("while paused\\n"), 4);
    runtime.enqueueModify("after.md", 4);
    assert.equal(runtime.pendingCount, 3, "new edits while paused remain queued");
    assert.equal(runtime.progressSnapshot.lifecycle, "failed",
      "a new local edit must not replace the paused failure with a false debouncing state");
    const beforeAutomatic = reads;
    assert.deepEqual(await runtime.startupSync(), { status: "skipped", changedFiles: 0 });
    assert.equal(reads, beforeAutomatic, "startup must not repeat an uncertain GitHub read/write unattended");
    assert.equal(runtime.progressSnapshot.lifecycle, "failed", "skipped automatic Sync must not clear the failure");

    fail = false;
    assert.equal((await runtime.manualSync() as { status: string }).status, "completed");
    assert.equal(runtime.pendingCount, 0);
    assert.equal(runtime.progressSnapshot.lifecycle, "success");
    assert.equal((await runtime.startupSync() as { status: string }).status, "completed",
      "a successful explicit manual reconciliation re-enables automatic Sync");
  } finally {
    runtime.dispose();
  }
});

test("B1 a failure before anything was sent keeps automatic Sync, except when the user has to act", async () => {
  const failures: Array<[string, unknown, true | false | "limited"]> = [
    ["connection", new GitHubTransportUnconfirmedError(), true],
    ["unknown", Error("unexpected data"), "limited"],
    ["server", Object.assign(Error("bad gateway"), { status: 502 }), true],
    ["rate limit", Object.assign(Error("rate limit"), { status: 403, headers: { "retry-after": "120" } }), true],
    ["access", Object.assign(Error("denied"), { status: 403 }), false],
    ["token", Object.assign(Error("bad credentials"), { status: 401 }), false],
    ["repository", Object.assign(Error("not found"), { status: 404 }), false],
  ];
  for (const [name, error, expected] of failures) {
    const { plugin, githubClient, vault } = pluginFixture();
    Object.assign(plugin.settings, { githubToken: "fixture-token" });
    vault.set("note.md", new TextEncoder().encode("note\n"), 1);
    const runtime = new V4PluginRuntime(plugin as never);
    try {
      githubClient.getGitRefOrNull = async () => { throw error; };
      runtime.enqueueModify("note.md", 1);
      assert.equal((await runtime.manualSync() as { status: string }).status, "failed", name);
      assert.equal(runtime.pendingCount, 1, name);
      assert.equal(runtime.progressSnapshot.willRetry, expected, name);
      runtime.enqueueModify("note.md", 2);
      assert.equal(runtime.progressSnapshot.lifecycle, "failed", `${name}: an edit must not hide the failure`);
    } finally {
      runtime.dispose();
    }
  }
});
