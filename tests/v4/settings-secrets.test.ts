import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Modal, modalButtons, Notice, resetModalTestState, settingSliderControls, TFile, WorkspaceLeaf } from "obsidian";

import { DEFAULT_SETTINGS, SettingTab } from "../../src/setting";
import FastSync from "../../src/main";
import { V4SyncCenterView, V4_SYNC_CENTER_VIEW } from "../../src/views/sync-center";
import { createIdleV4Progress, V4ProgressStore } from "../../src/lib/v4/progress";
import { V4_SYNC_PAUSED_GUIDANCE } from "../../src/lib/v4/status";
import type { GitHubCreateTreeEntry } from "../../src/lib/github-git-types";
import { deriveV4Keyring } from "../../src/lib/v4/crypto";
import { publishV4TreeChanges } from "../../src/lib/v4/git-tree-writer";
import { migrateV4Secrets, sanitizeV4SettingsForPersistence, storeV4Secrets } from "../../src/lib/v4/secrets";
import { selectV4RuntimeConfig, V4PluginRuntime } from "../../src/lib/v4/runtime";
import { V4ManualRecoveryRequiredError } from "../../src/lib/v4/platform-io";
import type { V4SyncCoordinator, V4SyncRequest, V4QueuedChange } from "../../src/lib/v4/sync-coordinator";
import { buildV4RemoteMetadata } from "../../src/lib/v4/remote-index";
import { V4StorageCodec } from "../../src/lib/v4/storage-codec";
import { computeV4GitBlobSha1 } from "../../src/lib/v4/git-blob-identity";
import { V4_CONFIG_PATH, V4_FORMAT_VERSION, V4_HEAD_PATH, V4_ROOT, type V4PathLayout, type V4RemoteConfig, type V4RemoteHead } from "../../src/lib/v4/protocol-types";
import { loadV4LocalIndex, type V4IndexFileRecord, type V4LocalIndex, type V4LocalIndexAdapter } from "../../src/lib/v4/local-index";
import type { V4SyncProgressSnapshot } from "../../src/lib/v4/progress";
import { waitForCondition } from "../helpers/wait-for";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(fulfill => { resolve = fulfill; });
  return { promise, resolve };
}

test("D226 installed startup never rewrites legacy secrets or plugin data under a migration fence", async () => {
  const root = ".obsidian/plugins/test/github-sync-v4-rekey-sync-fence";
  const routeRoot = ".obsidian/plugins/test/github-sync-v4-rekey-runtime-route";
  const scenarios = [
    { name: "clear startup migrates", paths: [], inaccessible: false, allowed: true },
    { name: "orphan route root without fence", paths: [routeRoot], inaccessible: false },
    { name: "orphan route marker without fence", paths: [routeRoot + "/intent.json"], inaccessible: false },
    { name: "orphan route root and marker without fence", paths: [routeRoot, routeRoot + "/intent.json"], inaccessible: false },
    { name: "root only", paths: [root], inaccessible: false },
    { name: "marker only", paths: [root + "/active.json"], inaccessible: false },
    { name: "root and marker", paths: [root, root + "/active.json"], inaccessible: false },
    { name: "modern backed secrets under fence", paths: [root], inaccessible: false, modern: true },
    { name: "fence storage unreadable", paths: [], inaccessible: true },
  ];
  for (const scenario of scenarios) {
    const stored = new Map<string, string>([
      ["github-token-original", "original-token"],
      ["encryption-passphrase-original", "original-passphrase"],
    ]);
    const original = { ...DEFAULT_SETTINGS, githubTokenSecretId: "github-token-original",
      encryptionPassphraseSecretId: "encryption-passphrase-original",
      githubToken: scenario.modern ? "" : "legacy-stale-token",
      encryptionPassphrase: scenario.modern ? "" : "legacy-stale-passphrase" };
    const writes: unknown[] = [];
    const secretWrites: string[] = [];
    const paths = new Set(scenario.paths);
    const plugin = new FastSync() as FastSync & Record<string, any>;
    plugin.app = {
      secretStorage: {
        getSecret(id: string) { return stored.get(id) ?? null; },
        setSecret(id: string, value: string) { secretWrites.push(id); stored.set(id, value); },
      },
      vault: {
        configDir: ".obsidian",
        adapter: {
          async exists(path: string) {
            if (scenario.inaccessible) throw new Error("fence disk unreadable");
            return paths.has(path);
          },
          async read() { throw new Error("unneeded"); },
          async write() { throw new Error("unneeded"); },
        },
        getFiles: () => [], on: () => ({}),
      },
      workspace: { onLayoutReady: (callback: () => void) => callback(), on: () => ({}) },
    } as never;
    plugin.manifest = { id: "test" } as never;
    plugin.loadData = async () => ({ settings: original });
    plugin.saveData = async (value: unknown) => { writes.push(value); };
    plugin.initGitHubClient = () => {};
    plugin.registerScheduledSync = () => {};
    plugin.updateRibbonIcon = () => {};
    plugin.addSettingTab = () => {};
    plugin.registerView = () => {};
    plugin.addCommand = () => {};
    plugin.registerEvent = () => {};
    plugin.register = () => {};
    plugin.addRibbonIcon = () => ({}) as never;
    plugin.createV4Runtime = () => ({
      subscribeProgress: () => () => {}, dispose() {},
    }) as never;
    try {
      await plugin.onload();
      if (scenario.allowed) {
        assert.equal(plugin.secretsMigrated, true, scenario.name);
        assert.equal(writes.length, 1, scenario.name + ": normal migration still persists");
        assert.equal(stored.get("encryption-passphrase-original"), "legacy-stale-passphrase", scenario.name);
        continue;
      }
      assert.equal(plugin.secretsMigrated, false, scenario.name);
      assert.deepEqual(writes, [], scenario.name + ": no startup config write");
      assert.deepEqual(secretWrites, [], scenario.name + ": no SecretStorage write");
      assert.equal(stored.get("github-token-original"), "original-token", scenario.name);
      assert.equal(stored.get("encryption-passphrase-original"), "original-passphrase", scenario.name);
      assert.equal(plugin.settings.githubToken, "original-token", scenario.name);
      assert.equal(plugin.settings.encryptionPassphrase, "original-passphrase",
        scenario.name + ": existing SecretStorage ID takes priority over stale legacy plaintext");
    } finally {
      plugin.onunload();
    }
  }
});

test("D442 fresh installations get different Device IDs while existing installations keep theirs", async () => {
  const launch = async (persisted: unknown) => {
    const plugin = new FastSync()
    const writes: unknown[] = []
    plugin.app = {
      vault: {},
      secretStorage: {
        getSecret: () => null,
        setSecret: () => { throw new Error("startup must not mutate secrets") },
      },
    } as never
    plugin.loadData = async () => persisted
    plugin.saveData = async value => { writes.push(value) }
    await plugin.loadSettings()
    return { settings: plugin.settings, writes }
  }

  const first = await launch(null)
  const second = await launch(undefined)
  assert.match(first.settings.vault, /^device-[a-f0-9]{32}$/u)
  assert.match(second.settings.vault, /^device-[a-f0-9]{32}$/u)
  assert.notEqual(first.settings.vault, second.settings.vault,
    "fresh devices must not share the old static defaultVault identity")
  assert.deepEqual(first.writes, [], "new device ID must not write plugin data until an explicit Save")
  assert.deepEqual(second.writes, [])

  const saved = await launch({ settings: { ...first.settings } })
  assert.equal(saved.settings.vault, first.settings.vault, "saved generated ID must survive restart")
  const legacy = await launch({ settings: { ...DEFAULT_SETTINGS, vault: "defaultVault" } })
  assert.equal(legacy.settings.vault, "defaultVault", "existing defaultVault IDs must not change")
  const custom = await launch({ settings: { ...DEFAULT_SETTINGS, vault: "phone-vault" } })
  assert.equal(custom.settings.vault, "phone-vault")
  const partial = await launch({ githubOwner: "old-owner", githubRepo: "old-repo" })
  assert.equal(partial.settings.vault, DEFAULT_SETTINGS.vault,
    "legacy records missing a Device ID must retain their historical fallback")
  for (const existing of [saved, legacy, custom, partial]) assert.deepEqual(existing.writes, [])
})

test("v4 settings defaults keep sensitive scopes and modification guard disabled", () => {
  assert.equal(DEFAULT_SETTINGS.syncObsidianConfig, false);
  assert.equal(DEFAULT_SETTINGS.syncBookmarks, false);
  assert.equal(DEFAULT_SETTINGS.syncPlugins, false);
  assert.equal(DEFAULT_SETTINGS.abortChangePercent, 0);
});

test("D63 configurable new encrypted repository KDF does not rekey existing repositories", () => {
  assert.equal(DEFAULT_SETTINGS.newVaultKdfIterations, 600_000);
  const created = selectV4RuntimeConfig(null, "encrypted", "o/r#main", 900_000);
  assert.equal(created.kdfParams?.iterations, 900_000);
  const newDefault = selectV4RuntimeConfig(null, "encrypted", "o/r#main");
  assert.equal(newDefault.kdfParams?.iterations, 600_000);
  const existing = { ...created, kdfParams: { iterations: 700_000, salt: "c2FsdA" } };
  assert.deepEqual(selectV4RuntimeConfig(existing, "encrypted", "o/r#main", 1_200_000).kdfParams,
    existing.kdfParams, "settings changes must never rewrite KDF params of an initialized remote");
  assert.throws(() => selectV4RuntimeConfig(null, "encrypted", "o/r#main", 1_200_001), /KDF|iterations|maximum/i);
});

test("D65 encrypted settings render a bounded KDF control and never promise automatic rekey", () => {
  settingSliderControls.length = 0;
  const tab = new SettingTab({} as never, {
    settings: { ...DEFAULT_SETTINGS, encryptionMode: "encrypted" },
    manifest: { version: "1.0.8" }, clipboardReadTip: "",
  } as never);
  tab.display();
  const text = tab.containerEl.flattenText();
  assert.match(text, /PBKDF2 iterations for new encrypted repositories/u);
  assert.match(text, /600,000 by default; maximum 1,200,000/u);
  assert.match(text, /Existing encrypted repositories always use their remote KDF settings/u);
  assert.match(text, /does NOT re-encrypt or migrate existing data/u);
  assert.equal(settingSliderControls.length, 1);
  const slider = settingSliderControls[0]!;
  assert.deepEqual([slider.min, slider.max, slider.step, slider.value], [600_000, 1_200_000, 100_000, 600_000]);
  slider.change?.(900_000);
  assert.equal(tab.tempSettings?.newVaultKdfIterations, 900_000);
  assert.equal(tab.isDirty(), true);
});

test("D65 Settings Save must not publish draft KDF settings until persistence completes", () => {
  settingSliderControls.length = 0;
  modalButtons.length = 0;
  const original = { ...DEFAULT_SETTINGS, encryptionMode: "encrypted" as const };
  let releaseSave: (() => void) | undefined;
  const saveBarrier = new Promise<void>(resolve => { releaseSave = resolve; });
  let saveCalls = 0;
  const plugin = {
    settings: original,
    manifest: { version: "1.0.8" },
    clipboardReadTip: "",
    saveSettings: async (_next?: unknown) => { saveCalls++; await saveBarrier; },
    updateStatusBar() {},
    initGitHubClient() {},
  };
  const tab = new SettingTab({} as never, plugin as never);
  tab.display();
  settingSliderControls[0]?.change?.(900_000);
  const save = modalButtons.find(b => b.text === "Save changes");
  assert.ok(save, "Settings must expose Save changes after a KDF edit");
  save.click();
  save.click();
  try {
    assert.equal(saveCalls, 1, "double Save click must not enqueue a second persistence attempt");
    assert.equal(plugin.settings.newVaultKdfIterations, 600_000,
      "a pending disk write cannot publish an uncommitted KDF configuration");
  } finally {
    releaseSave?.();
  }
});

test("D65 core settings save never exposes a draft or new key before durable storage succeeds", async () => {
  const plugin = new FastSync();
  const previous = { ...DEFAULT_SETTINGS, encryptionMode: "encrypted" as const, encryptionPassphrase: "old-pass", githubToken: "old-token",
    githubTokenSecretId: "github-token-existing", encryptionPassphraseSecretId: "encryption-passphrase-existing" };
  plugin.settings = previous;
  const stored = new Map<string, string>([
    [previous.githubTokenSecretId, previous.githubToken],
    [previous.encryptionPassphraseSecretId, previous.encryptionPassphrase],
  ]);
  plugin.app = { secretStorage: {
    getSecret(id: string) { return stored.get(id) ?? null; },
    setSecret(id: string, secret: string) { stored.set(id, secret); },
  } } as never;
  let invalidations = 0;
  plugin.v4Runtime = { credentialsChanged() { invalidations++; } } as never;
  plugin.initGitHubClient = () => {};
  plugin.registerScheduledSync = () => {};
  plugin.updateRibbonIcon = () => {};
  let finishWrite: (() => void) | undefined;
  const barrier = new Promise<void>(resolve => { finishWrite = resolve; });
  let written: unknown;
  (plugin as unknown as { saveData(data: unknown): Promise<void> }).saveData = async data => {
    written = data;
    await barrier;
  };
  plugin.loadData = async () => written;
  const draft = { ...previous, encryptionPassphrase: "new-pass", newVaultKdfIterations: 900_000 };
  assert.equal(plugin.settingsSaveGeneration, 0, "no Settings save has started yet");
  const running = plugin.saveSettings(draft);
  assert.equal(plugin.settingsSaveGeneration, 1,
    "starting even a pending Settings save must immediately invalidate old read-only evidence");
  await assert.rejects(
    () => plugin.saveSettings({ ...draft, newVaultKdfIterations: 1_200_000 }),
    /already in progress/u,
  );
  assert.equal(plugin.settingsSaveGeneration, 1,
    "a rejected duplicate save is not a new accepted Settings write");
  assert.equal(plugin.settings.encryptionPassphrase, "old-pass", "new passphrase must not appear before durable settings write");
  assert.equal(stored.get(previous.encryptionPassphraseSecretId), "old-pass", "never overwrite the active secret ID");
  assert.equal(invalidations, 0, "do not invalidate the running keyring before durable save");
  finishWrite?.();
  await running;
  assert.equal(plugin.settings.encryptionPassphrase, "new-pass");
  assert.equal(plugin.settings.newVaultKdfIterations, 900_000);
  assert.notEqual(plugin.settings.encryptionPassphraseSecretId, previous.encryptionPassphraseSecretId);
  assert.equal(stored.get(plugin.settings.encryptionPassphraseSecretId), "new-pass");
  assert.deepEqual((written as { settings: { newVaultKdfIterations: number } }).settings.newVaultKdfIterations, 900_000);
  assert.equal(invalidations, 1);
  assert.equal(plugin.settingsSaveGeneration, 1,
    "the generation remains advanced after a successful Settings save");
});

test("D65 failed settings persistence keeps previous settings and active credentials", async () => {
  const plugin = new FastSync();
  const previous = { ...DEFAULT_SETTINGS, githubToken: "old-token", encryptionPassphrase: "old-pass",
    githubTokenSecretId: "github-token-existing", encryptionPassphraseSecretId: "encryption-passphrase-existing" };
  plugin.settings = previous;
  const stored = new Map<string, string>([
    [previous.githubTokenSecretId, previous.githubToken],
    [previous.encryptionPassphraseSecretId, previous.encryptionPassphrase],
  ]);
  plugin.app = { secretStorage: {
    getSecret(id: string) { return stored.get(id) ?? null; },
    setSecret(id: string, secret: string) { stored.set(id, secret); },
  } } as never;
  let invalidations = 0;
  plugin.v4Runtime = { credentialsChanged() { invalidations++; } } as never;
  plugin.initGitHubClient = () => {};
  plugin.registerScheduledSync = () => {};
  plugin.updateRibbonIcon = () => {};
  (plugin as unknown as { saveData(data: unknown): Promise<void> }).saveData = async () => {
    throw new Error("synthetic disk failure");
  };
  await assert.rejects(() => plugin.saveSettings({
    ...previous, githubToken: "rotated-token", encryptionPassphrase: "rotated-pass",
  }), /synthetic disk failure/u);
  assert.equal(plugin.settingsSaveGeneration, 1,
    "a failed or ambiguous save must still invalidate earlier parity evidence");
  assert.deepEqual(plugin.settings, previous);
  assert.equal(stored.get(previous.githubTokenSecretId), "old-token");
  assert.equal(stored.get(previous.encryptionPassphraseSecretId), "old-pass");
  assert.equal(invalidations, 0);
  assert.ok([...stored.values()].includes("rotated-pass"),
    "an ambiguous rejected write must preserve a candidate secret that could already be referenced on disk");
});

test("D65 ambiguous persisted-save acknowledgement keeps the authenticated replacement secret", async () => {
  const plugin = new FastSync();
  const original = { ...DEFAULT_SETTINGS, encryptionMode: "encrypted" as const,
    encryptionPassphrase: "original", encryptionPassphraseSecretId: "encryption-passphrase-original",
    githubTokenSecretId: "github-token-original" };
  plugin.settings = original;
  const stored = new Map<string, string>([[original.encryptionPassphraseSecretId, "original"]]);
  plugin.app = { secretStorage: {
    getSecret(id: string) { return stored.get(id) ?? null; },
    setSecret(id: string, value: string) { stored.set(id, value); },
  } } as never;
  plugin.v4Runtime = { credentialsChanged() {} } as never;
  plugin.initGitHubClient = () => {};
  plugin.registerScheduledSync = () => {};
  plugin.updateRibbonIcon = () => {};
  let durableSettings: unknown;
  (plugin as unknown as { saveData(value: unknown): Promise<void> }).saveData = async value => {
    durableSettings = structuredClone(value);
    throw new Error("synthetic lost write acknowledgement");
  };
  (plugin as unknown as { loadData(): Promise<unknown> }).loadData = async () => durableSettings;
  await plugin.saveSettings({ ...original, encryptionPassphrase: "replacement" });
  assert.equal(plugin.settings.encryptionPassphrase, "replacement");
  assert.notEqual(plugin.settings.encryptionPassphraseSecretId, original.encryptionPassphraseSecretId);
  assert.equal(stored.get(plugin.settings.encryptionPassphraseSecretId), "replacement",
    "committed replacement secret must survive even when saveData rejects");
});

test("D65 failed UI save reports failure and retains its unsaved KDF draft", async () => {
  settingSliderControls.length = 0;
  modalButtons.length = 0;
  const previous = { ...DEFAULT_SETTINGS, encryptionMode: "encrypted" as const };
  const plugin = {
    settings: previous, manifest: { version: "1.0.8" }, clipboardReadTip: "",
    saveSettings: async () => { throw new Error("synthetic inaccessible settings storage"); },
    updateStatusBar() {},
  };
  const tab = new SettingTab({} as never, plugin as never);
  tab.display();
  settingSliderControls[0]?.change?.(900_000);
  const noticeOffset = Notice.messages.length;
  const save = modalButtons.find(b => b.text === "Save changes");
  assert.ok(save);
  save.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(plugin.settings.newVaultKdfIterations, 600_000);
  assert.equal(tab.tempSettings?.newVaultKdfIterations, 900_000);
  assert.equal(tab.isDirty(), true);
  assert.ok(Notice.messages.slice(noticeOffset).some(s => s.includes("Settings not saved")));
});

test("D65 native acceptance harness stages settings instead of mutating live connection before save", async () => {
  for (const filename of ["scripts/run-obsidian-live-github-ui.mjs", "scripts/obsidian-live-ui-peer.mjs"]) {
    const source = await readFile(filename, "utf8");
    assert.doesNotMatch(source, /p\.settings\s*=\s*\{\.\.\.p\.settings/u, filename);
    assert.match(source, /await p\.saveSettings\(nextSettings\)/u, filename);
  }
});

test("v4 encrypted-mode settings copy promises stable opaque paths without readable folders", async () => {
  const source = await readFile("src/setting.tsx", "utf8");
  assert.match(source, /hides directory names, filenames, extensions, and content behind stable opaque objects/iu);
  assert.doesNotMatch(source, /Folder paths remain readable/iu);
});

test("v4 secret migration stores legacy values and returns runtime-only secrets", () => {
  const stored = new Map<string, string>();
  const storage = {
    setSecret(id: string, value: string) { stored.set(id, value); },
    getSecret(id: string) { return stored.get(id) ?? null; },
  };
  let next = 0;
  const migrated = migrateV4Secrets({
    githubToken: "legacy-token",
    encryptionPassphrase: "legacy-pass",
    githubTokenSecretId: "",
    encryptionPassphraseSecretId: "",
  }, storage, prefix => `${prefix}-${++next}`);

  assert.equal(migrated.settings.githubToken, "legacy-token");
  assert.equal(migrated.settings.encryptionPassphrase, "legacy-pass");
  assert.equal(stored.get(migrated.settings.githubTokenSecretId), "legacy-token");
  assert.equal(stored.get(migrated.settings.encryptionPassphraseSecretId), "legacy-pass");
  assert.equal(migrated.migrated, true);

  const persisted = sanitizeV4SettingsForPersistence(migrated.settings);
  assert.equal("githubToken" in persisted, false);
  assert.equal("encryptionPassphrase" in persisted, false);
  assert.equal(persisted.githubTokenSecretId, migrated.settings.githubTokenSecretId);
});

test("aliased token and passphrase secret IDs fail before any secret write", () => {
  const writes: Array<{ id: string; value: string }> = [];
  const storage = {
    getSecret: (_id: string) => null,
    setSecret: (id: string, value: string) => { writes.push({ id, value }); },
  };
  const aliased = {
    githubToken: "token-one", encryptionPassphrase: "pass-two",
    githubTokenSecretId: "same-secret-id", encryptionPassphraseSecretId: "same-secret-id",
  };
  assert.throws(() => migrateV4Secrets(aliased, storage, prefix => `${prefix}-new`), /secret IDs must be distinct/iu);
  assert.throws(() => storeV4Secrets(aliased, storage), /secret IDs must be distinct/iu);
  assert.deepEqual(writes, [], "an unsafe secret ID collision must not overwrite either value");
  const missing = { ...aliased, githubTokenSecretId: "", encryptionPassphraseSecretId: "" };
  assert.throws(() => migrateV4Secrets(missing, storage, () => "generated-alias"), /secret IDs must be distinct/iu);
  assert.deepEqual(writes, [], "duplicate generated IDs must fail before writes");
});

test("D414 silent legacy SecretStorage write loss fails migration before plaintext is removed", () => {
  const saved = new Map<string, string>([["github-token", "original-token"], ["encryption-passphrase", "original-pass"]]);
  const storage = {
    getSecret: (id: string) => saved.get(id) ?? null,
    setSecret: (id: string, value: string) => {
      if (id === "encryption-passphrase" && value === "replacement-pass") return;
      saved.set(id, value);
    },
  };
  assert.throws(() => migrateV4Secrets({
    githubToken: "replacement-token", encryptionPassphrase: "replacement-pass",
    githubTokenSecretId: "github-token", encryptionPassphraseSecretId: "encryption-passphrase",
  }, storage, prefix => prefix), /SecretStorage.*readback|secret.*verify|secret.*retain/iu);
  assert.equal(saved.get("github-token"), "original-token", "migration must roll back a verified first write");
  assert.equal(saved.get("encryption-passphrase"), "original-pass", "a silently skipped second write must never count as migrated");
});

test("D414 silent SecretStorage loss blocks Settings commit and retains active credentials", async () => {
  const plugin = new FastSync();
  const previous = { ...DEFAULT_SETTINGS, githubToken: "old-token", encryptionPassphrase: "old-pass",
    githubTokenSecretId: "github-token-existing", encryptionPassphraseSecretId: "encryption-passphrase-existing" };
  plugin.settings = previous;
  const saved = new Map<string, string>([
    [previous.githubTokenSecretId, previous.githubToken],
    [previous.encryptionPassphraseSecretId, previous.encryptionPassphrase],
  ]);
  plugin.app = { secretStorage: {
    getSecret(id: string) { return saved.get(id) ?? null; },
    setSecret(id: string, value: string) {
      if (id.startsWith("encryption-passphrase-") && id !== previous.encryptionPassphraseSecretId
        && value !== "") return;
      saved.set(id, value);
    },
  } } as never;
  let persisted = 0;
  let invalidations = 0;
  (plugin as unknown as { saveData(value: unknown): Promise<void> }).saveData = async () => { persisted++; };
  plugin.v4Runtime = { credentialsChanged() { invalidations++; } } as never;
  plugin.initGitHubClient = () => {};
  plugin.registerScheduledSync = () => {};
  plugin.updateRibbonIcon = () => {};
  await assert.rejects(
    () => plugin.saveSettings({ ...previous, encryptionPassphrase: "new-pass" }),
    /SecretStorage.*readback|secret.*verify|secret.*retain/iu,
  );
  assert.equal(persisted, 0, "never persist a secret reference that cannot be read back");
  assert.equal(invalidations, 0, "a rejected Settings save must not activate a new key");
  assert.equal(plugin.settings, previous, "retain the active connection and in-memory passphrase");
  assert.equal(saved.get(previous.encryptionPassphraseSecretId), "old-pass");
  assert.equal(saved.get(previous.githubTokenSecretId), "old-token");
});

test("D414 deliberately empty credentials remain optional when SecretStorage reports no value", () => {
  const writes: Array<[string, string]> = [];
  const storage = {
    getSecret: (_id: string) => null,
    setSecret: (id: string, value: string) => { writes.push([id, value]); },
  };
  assert.doesNotThrow(() => storeV4Secrets({
    githubTokenSecretId: "new-empty-token", githubToken: "",
    encryptionPassphraseSecretId: "new-empty-passphrase", encryptionPassphrase: "",
  }, storage));
  assert.deepEqual(writes, [["new-empty-token", ""], ["new-empty-passphrase", ""]]);
});

test("partial legacy secret migration write failure rolls back the first saved secret", () => {
  const saved = new Map<string, string>([["github-token", "old-token"], ["encryption-passphrase", "old-pass"]]);
  let failOnce = true;
  const writes: string[] = [];
  const storage = {
    getSecret: (id: string) => saved.get(id) ?? null,
    setSecret: (id: string, value: string) => {
      writes.push(id);
      if (id === "encryption-passphrase" && failOnce) { failOnce = false; throw new Error("second secret unavailable"); }
      saved.set(id, value);
    },
  };
  assert.throws(() => migrateV4Secrets({
    githubToken: "replacement-token", encryptionPassphrase: "replacement-pass",
    githubTokenSecretId: "github-token", encryptionPassphraseSecretId: "encryption-passphrase",
  }, storage, prefix => prefix), /second secret unavailable/iu);
  assert.equal(saved.get("github-token"), "old-token", "first write must be rolled back");
  assert.equal(saved.get("encryption-passphrase"), "old-pass", "second secret remains original");
  assert.ok(writes.length >= 3, "failed migration attempted rollback");
});

test("v4 runtime selects explicit layouts and preserves encrypted KDF parameters for migration", () => {
  const legacy: V4RemoteConfig = {
    formatVersion: V4_FORMAT_VERSION,
    mode: "encrypted",
    repoId: "o/r#main",
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 321_000, salt: "bGVnYWN5LXNhbHQ" },
  };

  const selected = selectV4RuntimeConfig(legacy, "encrypted", "o/r#main");

  assert.equal(selected.pathLayout, "opaque-stable-v1");
  assert.deepEqual(selected.kdfParams, legacy.kdfParams);
  assert.equal(selectV4RuntimeConfig(null, "plaintext", "o/r#main").pathLayout, "plaintext-v1");
});

class RuntimeMemoryGitHub {
  ref: { ref: string; sha: string; type: string } | null = null;
  files = new Map<string, Uint8Array>();
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, Uint8Array>>();
  commits = new Map<string, { treeSha: string; parents: string[]; message: string }>();
  readPaths: string[] = [];
  updateFailuresRemaining = 0;
  updateFailureDelayMs = 0;
  onUpdateFailure?: () => void | Promise<void>;
  blobFailuresRemaining = 0;
  blobAttempts = 0;
  createBlobOverride?: (bytes: Uint8Array, attempt: number) => Promise<string>;
  refReadBarrier?: Promise<void>;
  refReads = 0;
  returnStaleRefAfterNextUpdate = false;
  staleRefReads = 0;
  staleRef: { ref: string; sha: string; type: string } | null = null;
  async getFileBytes(path: string, ref?: string) { this.readPaths.push(path); const commit = ref ? this.commits.get(ref) : undefined; const value = commit ? this.trees.get(commit.treeSha)?.get(path) : this.files.get(path); return value ? { bytes: new Uint8Array(value), sha: computeV4GitBlobSha1(value) } : null; }
  async getGitRefOrNull() {
    this.refReads++;
    await this.refReadBarrier;
    if (this.staleRefReads > 0) {
      this.staleRefReads--;
      return this.staleRef;
    }
    return this.ref;
  }
  async ensureGitRepositoryInitialized() { return null; }
  async getGitCommit(sha: string) { const value = this.commits.get(sha)!; return { sha, treeSha: value.treeSha, parentShas: value.parents, message: value.message }; }
  async getTreeAt(treeSha: string) { const tree = this.trees.get(treeSha) ?? new Map(); return { sha: treeSha, url: "", truncated: false, tree: [...tree.entries()].map(([path, bytes], index) => ({ path, mode: "100644", type: "blob" as const, sha: computeV4GitBlobSha1(bytes), size: bytes.byteLength, url: "" })) }; }
  async createGitBlob(bytes: Uint8Array) { const attempt = ++this.blobAttempts; if (this.createBlobOverride) return this.createBlobOverride(bytes, attempt); if (this.blobFailuresRemaining-- > 0) throw new Error("simulated upload failure"); const sha = `blob-${this.blobs.size + 1}`; this.blobs.set(sha, new Uint8Array(bytes)); return sha; }
  async createGitTree(entries: GitHubCreateTreeEntry[], baseTree?: string) { const tree = new Map(baseTree ? this.trees.get(baseTree) : undefined); for (const entry of entries) entry.sha === null ? tree.delete(entry.path) : tree.set(entry.path, new Uint8Array(this.blobs.get(entry.sha)!)); const sha = `tree-${this.trees.size + 1}`; this.trees.set(sha, tree); return sha; }
  async createGitCommit(message: string, treeSha: string, parents: string[]) { const sha = `commit-${this.commits.size + 1}`; this.commits.set(sha, { treeSha, parents, message }); return sha; }
  async createGitRef(sha: string) { this.ref = { ref: "refs/heads/main", sha, type: "commit" }; this.files = new Map(this.trees.get(this.commits.get(sha)!.treeSha)); }
  async updateGitRef(sha: string, expected?: string) {
    if (this.updateFailuresRemaining > 0) {
      this.updateFailuresRemaining--;
      const beforeFailureHead = this.ref?.sha;
      await this.onUpdateFailure?.();
      if (this.ref?.sha === beforeFailureHead) {
        const current = this.ref;
        if (!current) throw new Error("Cannot simulate a publication race without a current ref.");
        const currentCommit = this.commits.get(current.sha);
        if (!currentCommit) throw new Error(`Missing commit ${current.sha}`);
        const winnerSha = `winner-${this.commits.size + 1}`;
        this.commits.set(winnerSha, {
          treeSha: currentCommit.treeSha,
          parents: [current.sha],
          message: "external winner",
        });
        this.ref = { ...current, sha: winnerSha };
        this.files = new Map(this.trees.get(currentCommit.treeSha));
      }
      if (this.updateFailureDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.updateFailureDelayMs));
      throw Object.assign(new Error("CAS rejected"), { status: 422 });
    }
    if (expected && this.ref?.sha !== expected) throw Object.assign(new Error("CAS rejected"), { status: 422 });
    const previous = this.ref;
    await this.createGitRef(sha);
    if (this.returnStaleRefAfterNextUpdate) {
      this.returnStaleRefAfterNextUpdate = false;
      this.staleRef = previous;
      this.staleRefReads = 1;
    }
  }
}

function plaintextRuntimeFixture(pathInput: string | string[] = "secret.md", github = new RuntimeMemoryGitHub(), deviceId = "device") {
  const paths = Array.isArray(pathInput) ? pathInput : [pathInput];
  const contents = new Map(paths.map(path => [path, new TextEncoder().encode("body")]));
  const vaultFiles = paths.map(path => {
    const file = new TFile(path, contents.get(path));
    file.stat = { size: 4, mtime: 1 };
    return file;
  });
  const vaultFile = vaultFiles[0];
  const indexFiles = new Map<string, string>();
  const binaryFiles = new Map<string, Uint8Array>();
  const indexAdapter: V4LocalIndexAdapter & {
    readBinary(path: string): Promise<ArrayBuffer>;
    writeBinary(path: string, data: ArrayBuffer): Promise<void>;
    remove(path: string): Promise<void>;
  } = {
    async read(indexPath: string) { const value = indexFiles.get(indexPath); if (value === undefined) throw new Error(`missing ${indexPath}`); return value; },
    async write(indexPath: string, value: string) { indexFiles.set(indexPath, value); },
    async exists(indexPath: string) { return indexFiles.has(indexPath) || binaryFiles.has(indexPath); },
    async mkdir() {},
    async readBinary(path: string) { const value = binaryFiles.get(path); if (!value) throw new Error(`missing binary ${path}`); return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength); },
    async writeBinary(path: string, data: ArrayBuffer) { binaryFiles.set(path, new Uint8Array(data.slice(0))); },
    async remove(path: string) { binaryFiles.delete(path); },
  };
  const plugin = {
    app: { vault: {
      configDir: ".obsidian",
      adapter: indexAdapter,
      getFiles() { return vaultFiles; },
      getAbstractFileByPath(candidate: string) { return vaultFiles.find(file => file.path === candidate) ?? null; },
      async readBinary(file: TFile) { return contents.get(file.path)!.buffer; },
      async createBinary(path: string, buffer: ArrayBuffer) {
        const bytes = new Uint8Array(buffer.slice(0));
        contents.set(path, bytes);
        const file = new TFile(path, bytes);
        vaultFiles.push(file);
        return file;
      },
      async modifyBinary(file: TFile, buffer: ArrayBuffer) {
        const bytes = new Uint8Array(buffer.slice(0));
        contents.set(file.path, bytes);
        file.stat = { size: bytes.byteLength, mtime: Date.now() };
      },
      async delete(file: TFile) {
        contents.delete(file.path);
        const index = vaultFiles.indexOf(file);
        if (index >= 0) vaultFiles.splice(index, 1);
      },
      async createFolder() {},
    } },
    manifest: { id: "test" },
    githubClient: github,
    settings: { githubOwner: "o", githubRepo: "r", githubBranch: "main", githubToken: "fixture-token", vault: deviceId, encryptionMode: "plaintext", encryptionPassphrase: "", conflictPolicy: "copy", abortChangePercent: 0, ignorePathRegex: "", syncObsidianConfig: false, syncBookmarks: false, syncPlugins: false, syncEnabled: true, syncOnLocalChange: true },
    ignoredFiles: new Set<string>(), isWatchEnabled: true, isSyncInProgress: false,
    enableWatch() { this.isWatchEnabled = true; }, updateStatusBar() {}, addIgnoredFile() {}, removeIgnoredFile() {},
  };
  return { runtime: new V4PluginRuntime(plugin as never), plugin, github, contents, vaultFile, vaultFiles, indexFiles, indexAdapter };
}

/**
 * D225: FastSync Settings Save uses the actual V4 Runtime disk fence reader.
 * The two objects intentionally share one persistent Obsidian adapter/Secret
 * store. This exercises the installed boundary without a live user Vault.
 */
function d225SettingsAndRuntimeFixture() {
  const f = plaintextRuntimeFixture()
  const writer = new FastSync()
  const previous = {
    ...DEFAULT_SETTINGS, encryptionMode: "encrypted" as const,
    vault: "device", githubOwner: "o", githubRepo: "r", githubBranch: "main",
    githubToken: "old-token", githubTokenSecretId: "d225-old-token",
    encryptionPassphrase: "old-pass", encryptionPassphraseSecretId: "d225-old-pass",
  }
  writer.settings = previous
  const secrets = new Map<string, string>([
    [previous.githubTokenSecretId, previous.githubToken],
    [previous.encryptionPassphraseSecretId, previous.encryptionPassphrase],
  ])
  writer.app = {
    ...f.plugin.app,
    secretStorage: {
      getSecret(id: string) { return secrets.get(id) ?? null },
      setSecret(id: string, value: string) { secrets.set(id, value) },
    },
  } as never
  writer.v4Runtime = f.runtime
  writer.initGitHubClient = () => {}
  writer.registerScheduledSync = () => {}
  writer.updateRibbonIcon = () => {}
  Object.assign(f.plugin.settings, previous)
  Object.assign(f.plugin, {
    isSettingsSaveInProgress: () => writer.isSettingsSaveInProgress(),
    disableWatch() { f.plugin.isWatchEnabled = false },
  })
  let writes = 0
  let disk: unknown = null
  ;(writer as unknown as { saveData(data: unknown): Promise<void> }).saveData = async data => {
    writes++
    disk = data
  }
  writer.loadData = async () => disk
  return {
    f, writer, previous, secrets,
    root: ".obsidian/plugins/test/github-sync-v4-rekey-sync-fence",
    getWrites: () => writes,
    setSave: (save: (data: unknown) => Promise<void>) => {
      ;(writer as unknown as { saveData(data: unknown): Promise<void> }).saveData = async data => {
        writes++
        await save(data)
        disk = data
      }
    },
  }
}

test("D225 persisted Re-encryption fence blocks Settings Save across restarts without scrubbing old keys", async () => {
  for (const shape of ["directory", "marker", "both", "unreadable"] as const) {
    const h = d225SettingsAndRuntimeFixture()
    const exists = h.f.indexAdapter.exists
    if (shape === "directory" || shape === "both") h.f.indexFiles.set(h.root, "dir")
    if (shape === "marker" || shape === "both") h.f.indexFiles.set(h.root + "/active.json", "{torn")
    if (shape === "unreadable") {
      h.f.indexAdapter.exists = async path => {
        if (path === h.root) throw Error("simulated inaccessible Vault")
        return exists(path)
      }
    }
    const restarted = new V4PluginRuntime(h.f.plugin as never)
    h.writer.v4Runtime = restarted
    const before = new Map(h.secrets)
    await assert.rejects(() => h.writer.saveSettings({
      ...h.previous, encryptionPassphrase: "rotated-secret", githubBranch: "rekey/new",
    }), /Re-encryption is pending/i, shape)
    assert.equal(h.getWrites(), 0, shape)
    assert.equal(h.writer.settings, h.previous, shape)
    assert.deepEqual(h.secrets, before, shape)
    assert.equal(h.writer.isSettingsSaveInProgress(), false, shape)
    restarted.dispose()
    h.f.runtime.dispose()
  }
})

test("D225 missing or swapped Obsidian disk adapter never permits a Settings write", async () => {
  for (const cause of ["missing", "swapped-before-check", "swapped-during-check", "swapped-during-active-probe", "active-probe-unreadable", "active-probe-nonboolean"] as const) {
    const h = d225SettingsAndRuntimeFixture()
    if (cause === "missing") {
      Object.assign(h.f.plugin.app.vault, { adapter: undefined })
    } else {
      const adapter = h.f.indexAdapter
      const route = ".obsidian/plugins/test/github-sync-v4-rekey-runtime-route/active-destination.json"
      if (cause === "swapped-before-check") Object.assign(h.f.plugin.app.vault, { adapter: { ...adapter } })
      adapter.exists = async path => {
        if ((cause === "swapped-during-check" && path === h.root)
          || (cause === "swapped-during-active-probe" && path === route)) {
          Object.assign(h.f.plugin.app.vault, { adapter: { ...adapter } })
        }
        if (cause === "active-probe-unreadable" && path === route) throw Error("simulated inaccessible active route")
        if (cause === "active-probe-nonboolean" && path === route) return undefined as unknown as boolean
        return false
      }
    }
    const secrets = new Map(h.secrets)
    await assert.rejects(() => h.writer.saveSettings({
      ...h.previous, encryptionPassphrase: "rotated-secret",
    }), /Re-encryption is pending/i, cause)
    assert.equal(h.getWrites(), 0, cause)
    assert.deepEqual(h.secrets, secrets, cause)
    assert.equal(h.writer.settings, h.previous, cause)
    h.f.runtime.dispose()
  }
})

test("D225 a pending in-process migration fence stops Settings Save BEFORE disk root exists", async () => {
  const h = d225SettingsAndRuntimeFixture()
  const gate = deferred<void>()
  const entered = deferred<void>()
  h.f.indexAdapter.mkdir = async path => { h.f.indexFiles.set(path, "dir") }
  const arming = h.f.runtime.armReencryptionSyncFence({
    runId: "d225_fence_pending",
    destinationRepoId: "o/r#rekey/d225",
    assertExclusiveInitiatorLease: async () => {
      entered.resolve()
      await gate.promise
    },
  })
  await entered.promise
  assert.equal(h.f.indexFiles.has(h.root), false, "the fence is not yet written")
  const secretsBefore = new Map(h.secrets)
  await assert.rejects(() => h.writer.saveSettings({
    ...h.previous, encryptionPassphrase: "rotated-secret",
  }), /Re-encryption is pending/i)
  assert.deepEqual(h.secrets, secretsBefore)
  assert.equal(h.getWrites(), 0)
  gate.resolve()
  await arming
  assert.equal(h.f.indexFiles.has(h.root + "/active.json"), true)
  h.f.runtime.dispose()
})

test("D225 an in-flight Settings Save prevents starting a migration, until save settles", async () => {
  const h = d225SettingsAndRuntimeFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  h.setSave(async () => { entered.resolve(); await release.promise })
  const saving = h.writer.saveSettings({ ...h.previous, newVaultKdfIterations: 900_000 })
  await entered.promise
  assert.equal(h.writer.isSettingsSaveInProgress(), true)
  await assert.rejects(() => h.f.runtime.armReencryptionSyncFence({
    runId: "d225_block_by_save",
    destinationRepoId: "o/r#rekey/d225",
    assertExclusiveInitiatorLease: async () => { throw Error("never acquired") },
  }), /active|pending|staged|Settings/i)
  assert.equal(h.f.indexFiles.has(h.root), false)
  release.resolve()
  await saving
  assert.equal(h.writer.settings.newVaultKdfIterations, 900_000)
  assert.equal(h.writer.isSettingsSaveInProgress(), false)
  h.f.runtime.dispose()
})

test("D225 a fence appearing DURING Settings disk write retains both old and new keys for Manual Recovery", async () => {
  const h = d225SettingsAndRuntimeFixture()
  h.setSave(async () => { h.f.indexFiles.set(h.root, "dir") })
  const before = new Map(h.secrets)
  await assert.rejects(() => h.writer.saveSettings({
    ...h.previous, encryptionPassphrase: "rotated-secret",
  }), /Re-encryption is pending/i)
  assert.equal(h.getWrites(), 1, "ambiguous settings save may already have committed")
  assert.equal(h.writer.settings, h.previous, "never publish a new in-memory branch after the fence appears")
  assert.equal(h.secrets.get(h.previous.encryptionPassphraseSecretId), before.get(h.previous.encryptionPassphraseSecretId))
  assert.ok([...h.secrets.values()].includes("rotated-secret"),
    "the replacement key might be referenced by an already persisted Settings file")
  assert.equal(h.writer.isSettingsSaveInProgress(), false)
  h.f.runtime.dispose()
})

function runtimeRemoteIndexRecords(github: RuntimeMemoryGitHub): V4IndexFileRecord[] {
  return [...github.files]
    .filter(([path]) => path.startsWith(`${V4_ROOT}/index/`) && path.endsWith(".json"))
    .flatMap(([, bytes]) => Object.values((JSON.parse(new TextDecoder().decode(bytes)) as { records: Record<string, V4IndexFileRecord> }).records));
}

function assertNoProgressPersistence(value: unknown): void {
  const forbidden = new Set(["phase", "currentPath", "failurePath", "pull", "push", "timings", "totalElapsedMs"]);
  const visit = (candidate: unknown): void => {
    if (!candidate || typeof candidate !== "object") return;
    for (const [key, child] of Object.entries(candidate as Record<string, unknown>)) {
      assert.equal(forbidden.has(key), false, `persisted runtime progress field: ${key}`);
      visit(child);
    }
  };
  visit(value);
}

test("v4 runtime publishes loading, saving, and terminal lifecycle phases", async () => {
  const fixture = plaintextRuntimeFixture();
  const seen: V4SyncProgressSnapshot[] = [];
  const unsubscribe = fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  await fixture.runtime.forcePush();
  unsubscribe();

  const actual = seen.flatMap(snapshot => snapshot.phase ? [snapshot.phase] : []);
  let cursor = -1;
  for (const phase of ["checking-remote", "loading-index", "scanning-local", "planning", "uploading", "committing", "saving-index"]) {
    cursor = actual.indexOf(phase as never, cursor + 1);
    assert.notEqual(cursor, -1, `missing ordered phase ${phase}: ${actual.join(", ")}`);
  }
  assert.equal(seen.at(-1)?.lifecycle, "success");
  assert.equal(fixture.runtime.progressSnapshot.operation, "forcePush");
  assert.equal(fixture.runtime.progressSnapshot.trigger, "forcePush");
  fixture.runtime.dispose();
});

test("v4 runtime keeps the exact upload failure phase and logical path", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.github.blobFailuresRemaining = 1;

  await fixture.runtime.forcePush();

  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "failed");
  assert.equal(fixture.runtime.progressSnapshot.failurePhase, "uploading");
  assert.equal(fixture.runtime.progressSnapshot.failurePath, "secret.md");
  assert.match(fixture.runtime.progressSnapshot.errorMessage ?? "", /upload failure/iu);
  fixture.runtime.dispose();
});

test("D160 runtime records failed state for unusual adapter throws without reflecting opaque payloads", async () => {
  const unexpected = "Unexpected Sync failure.";
  for (const thrown of [
    null,
    "private-token: sensitive data in an arbitrary rejection",
    { secret: "private payload", path: "vault/private.md" },
    new Error(""),
    new Error("    "),
  ]) {
    const fixture = plaintextRuntimeFixture();
    fixture.github.createBlobOverride = async () => { throw thrown; };
    Notice.messages.length = 0;
    try {
      const result = await fixture.runtime.forcePush();
      assert.equal(result.status, "failed", "a handled GitHub upload failure remains a failed Sync result");
      assert.equal(fixture.runtime.progressSnapshot.lifecycle, "failed");
      assert.equal(fixture.runtime.progressSnapshot.failurePhase, "uploading");
      assert.equal(fixture.runtime.progressSnapshot.errorMessage, unexpected);
      assert.deepEqual(Notice.messages.filter(text => text.startsWith("GitHub Sync failed:")), [
        `GitHub Sync failed: ${unexpected} ${V4_SYNC_PAUSED_GUIDANCE}`,
      ]);
      assert.ok(fixture.github.blobAttempts > 0, "injected failure must be reached during real upload");
      assert.equal(fixture.github.ref, null, "failed upload must not publish a remote ref");
      assert.doesNotMatch(Notice.messages.join(" "), /private-token|sensitive data|private payload|vault\/private/u);
    } finally {
      fixture.runtime.dispose();
      Notice.messages.length = 0;
    }
  }
});

test("D160 genuine Error upload failure still retains actionable terminal phase and message", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.github.createBlobOverride = async () => { throw new Error("synthetic upstream rejection"); };
  Notice.messages.length = 0;
  try {
    await fixture.runtime.forcePush();
    assert.equal(fixture.runtime.progressSnapshot.lifecycle, "failed");
    assert.equal(fixture.runtime.progressSnapshot.failurePhase, "uploading");
    assert.equal(fixture.runtime.progressSnapshot.errorMessage, "synthetic upstream rejection");
    assert.ok(Notice.messages.includes(`GitHub Sync failed: synthetic upstream rejection. ${V4_SYNC_PAUSED_GUIDANCE}`));
    assert.ok(fixture.github.blobAttempts > 0);
    assert.equal(fixture.github.ref, null, "failed upload must not publish a remote ref");
  } finally {
    fixture.runtime.dispose();
    Notice.messages.length = 0;
  }
});

test("D431 credential-bearing GitHub Error is safe in Sync progress, Notice and opt-in Debug Console", async () => {
  for (const credential of ["githubToken", "encryptionPassphrase"] as const) {
    const fixture = plaintextRuntimeFixture();
    const secret = credential === "githubToken"
      ? "github_pat_D431-synthetic-token"
      : "D431-synthetic-encryption-passphrase";
    fixture.plugin.settings[credential] = secret;
    fixture.plugin.settings.consoleLoggingEnabled = true;
    fixture.github.createBlobOverride = async () => {
      throw new Error(`Upload failed for secret.md: ${credential}=${secret}; retry connection`);
    };
    const previousWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    Notice.messages.length = 0;
    try {
      await fixture.runtime.forcePush();
      const snapshot = fixture.runtime.progressSnapshot;
      assert.equal(snapshot.lifecycle, "failed");
      assert.equal(snapshot.failurePhase, "uploading");
      assert.match(snapshot.errorMessage ?? "", /Upload failed.*retry connection/u,
        "keep helpful failure context");
      assert.doesNotMatch(snapshot.errorMessage ?? "", new RegExp(secret, "u"));
      assert.ok(Notice.messages.some(message => message.startsWith("GitHub Sync failed:")));
      assert.doesNotMatch(Notice.messages.join(" "), new RegExp(secret, "u"));
      assert.ok(warnings.some(args => args[1] === "V4 sync failed"), "enabled Debug Console receives the failure");
      assert.doesNotMatch(JSON.stringify(warnings), new RegExp(secret, "u"));
      assert.equal(fixture.github.ref, null, "failed upload cannot publish a commit");
    } finally {
      fixture.runtime.dispose();
      console.warn = previousWarn;
      Notice.messages.length = 0;
    }
  }
});

test("D431 recovery review dialog does not expose a configured credential from a failed adapter", async () => {
  const fixture = plaintextRuntimeFixture();
  const secret = "github_pat_D431-recovery-dialog-secret";
  fixture.plugin.settings.githubToken = secret;
  fixture.github.createBlobOverride = async () => {
    throw new V4ManualRecoveryRequiredError("secret.md", `upload interrupted: ${secret}`);
  };
  try {
    await fixture.runtime.forcePush();
    const snapshot = fixture.runtime.progressSnapshot;
    assert.equal(snapshot.lifecycle, "failed");
    assert.doesNotMatch(snapshot.errorMessage ?? "", new RegExp(secret, "u"));
    const dialog = Modal.lastCreated;
    assert.ok(dialog, "Manual Recovery dialog must open instead of hiding the failure");
    assert.match(dialog.contentEl.flattenText(), /Automatic recovery has paused/u);
    assert.doesNotMatch(dialog.contentEl.flattenText(), new RegExp(secret, "u"));
    assert.match(dialog.contentEl.flattenText(), /upload interrupted/u);
    assert.equal(fixture.github.ref, null);
  } finally {
    fixture.runtime.dispose();
  }
});

test("v4 runtime emits a warning when verbose logging is enabled and sync fails", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.plugin.settings.consoleLoggingEnabled = true;
  fixture.github.blobFailuresRemaining = 1;
  const messages: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = ((...args: unknown[]) => { messages.push(args); }) as typeof console.warn;
  try {
    await fixture.runtime.forcePush();
  } finally {
    console.warn = originalWarn;
    fixture.runtime.dispose();
  }

  assert.equal(messages.some(args => args[0] === "[Encrypted GitHub Sync]" && args[1] === "V4 sync failed"), true);
});

test("v4 normal sync retries without failing when immediate publication verification reads a stale branch head", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush();
  fixture.contents.set("secret.md", new TextEncoder().encode("changed"));
  fixture.vaultFile.stat = { size: 7, mtime: 2 };
  fixture.github.returnStaleRefAfterNextUpdate = true;

  await fixture.runtime.manualSync();

  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "no-change");
  assert.equal(fixture.runtime.progressSnapshot.attempt, 2);
  fixture.runtime.dispose();
});

test("v4 runtime terminal upload failure snapshot cannot mutate after delayed workers settle", async t => {
  const fixture = plaintextRuntimeFixture(["A.md", "B.md", "C.md", "D.md"]);
  t.after(() => fixture.runtime.dispose());
  const delayed = [deferred<string>(), deferred<string>(), deferred<string>()];
  fixture.github.createBlobOverride = async (_bytes, attempt) => {
    if (attempt === 1) throw new Error("simulated upload failure");
    if (attempt <= 4) return delayed[attempt - 2].promise;
    return `unexpected-blob-${attempt}`;
  };
  const seen: V4SyncProgressSnapshot[] = [];
  fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  const run = fixture.runtime.forcePush();
  await waitForCondition(() => fixture.github.blobAttempts >= 4, "four blob upload attempts");
  assert.equal(fixture.github.blobAttempts, 4, JSON.stringify(fixture.runtime.progressSnapshot));
  delayed.forEach((gate, index) => gate.resolve(`blob-${index + 2}`));
  await run;
  await new Promise<void>(resolve => setTimeout(resolve, 450));

  const terminalSnapshots = seen.filter(snapshot => snapshot.lifecycle === "failed");
  assert.ok(terminalSnapshots.length > 0);
  for (const snapshot of terminalSnapshots.slice(1)) assert.deepEqual(snapshot, terminalSnapshots[0]);
  assert.deepEqual(fixture.runtime.progressSnapshot, terminalSnapshots[0]);
  assert.equal(fixture.github.blobAttempts, 4);
});

test("v4 runtime publishes blocked with planned totals before the force override modal", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.plugin.settings.abortChangePercent = 1;
  resetModalTestState();

  const run = fixture.runtime.forcePush();
  await waitForCondition(() => modalButtons.length > 0, "force override modal");
  await waitForCondition(() => fixture.runtime.progressSnapshot.phase === "blocked", "blocked progress phase");

  assert.equal(fixture.runtime.progressSnapshot.phase, "blocked");
  assert.deepEqual(fixture.runtime.progressSnapshot.push, { completed: 0, total: 1 });
  const cancel = modalButtons.find(button => button.text === "Cancel");
  assert.ok(cancel);
  cancel.click();
  await run;
  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "failed");
  assert.equal(fixture.runtime.progressSnapshot.failurePhase, "blocked");
  fixture.runtime.dispose();
});

test("v4 runtime CAS retry resets attempt-local counters and aggregates checking remote", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush();
  fixture.contents.set("secret.md", new TextEncoder().encode("changed"));
  fixture.vaultFile.stat = { size: 7, mtime: 2 };
  fixture.github.updateFailuresRemaining = 1;
  const seen: V4SyncProgressSnapshot[] = [];
  const unsubscribe = fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  await fixture.runtime.manualSync();
  unsubscribe();

  const retry = seen.find(snapshot => snapshot.phase === "retrying");
  assert.ok(retry);
  assert.equal(retry.attempt, 2);
  assert.deepEqual(retry.pull, { completed: 0 });
  assert.deepEqual(retry.push, { completed: 0 });
  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "success");
  assert.equal(fixture.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 2);
  fixture.runtime.dispose();
});

test("v4 runtime CAS retry reuses one keep-local-copy-remote conflict copy", async t => {
  const github = new RuntimeMemoryGitHub();
  const local = plaintextRuntimeFixture("conflict.md", github, "local");
  const remote = plaintextRuntimeFixture([], github, "remote");
  t.after(() => {
    local.runtime.dispose();
    remote.runtime.dispose();
  });
  await local.runtime.forcePush();
  await remote.runtime.forcePull();

  const remoteFile = remote.vaultFiles.find(file => file.path === "conflict.md");
  assert.ok(remoteFile);
  remote.contents.set("conflict.md", new TextEncoder().encode("remote change"));
  remoteFile.stat = { size: 13, mtime: 2 };
  await remote.runtime.manualSync();

  local.contents.set("conflict.md", new TextEncoder().encode("local change"));
  local.vaultFile.stat = { size: 12, mtime: 3 };
  github.updateFailuresRemaining = 1;
  github.updateFailureDelayMs = 10;

  await local.runtime.manualSync();

  const localCopyPaths = [...local.contents.keys()].filter(path => path.includes(".conflict-remote-"));
  const remoteCopyPaths = [...github.files.keys()].filter(path => path.includes(".conflict-remote-"));
  const index = await loadV4LocalIndex(local.indexAdapter, ".obsidian/plugins/test/github-sync-v4-index");
  const indexCopyPaths = Object.values(index.shards)
    .flatMap(shard => Object.values(shard.records))
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"))
    .map(record => record.path);

  assert.equal(local.runtime.progressSnapshot.lifecycle, "success");
  assert.equal(localCopyPaths.length, 1, `local copies: ${localCopyPaths.join(", ")}`);
  assert.deepEqual(remoteCopyPaths, localCopyPaths, `remote copies: ${remoteCopyPaths.join(", ")}`);
  assert.deepEqual(indexCopyPaths, localCopyPaths, `index copies: ${indexCopyPaths.join(", ")}`);
  assert.deepEqual(local.runtime.progressSnapshot.pull, { completed: 1, total: 1 });
  assert.deepEqual(local.runtime.progressSnapshot.push, { completed: 2, total: 2 });
  assert.equal(local.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 2);
});

test("v4 incremental CAS retry abandons an uncommitted conflict copy when retry chooses use-local", async t => {
  const github = new RuntimeMemoryGitHub();
  const local = plaintextRuntimeFixture("conflict.md", github, "local");
  const remote = plaintextRuntimeFixture([], github, "remote");
  t.after(() => {
    local.runtime.dispose();
    remote.runtime.dispose();
  });
  await local.runtime.forcePush();
  await remote.runtime.forcePull();

  const remoteFile = remote.vaultFiles.find(file => file.path === "conflict.md");
  assert.ok(remoteFile);
  remote.contents.set("conflict.md", new TextEncoder().encode("remote change"));
  remoteFile.stat = { size: 13, mtime: 2 };
  await remote.runtime.manualSync();

  local.contents.set("conflict.md", new TextEncoder().encode("local change"));
  local.vaultFile.stat = { size: 12, mtime: 3 };
  github.updateFailuresRemaining = 1;
  github.onUpdateFailure = async () => {
    const beforeWinner = github.ref?.sha;
    await remote.runtime.forcePush();
    assert.notEqual(github.ref?.sha, beforeWinner, "remote runtime must publish the competing V4 head");
    local.plugin.settings.conflictPolicy = "newer";
    local.plugin.settings.ignorePathRegex = "\\.conflict-remote-";
  };
  local.runtime.enqueueModify("conflict.md", 3);

  await local.runtime.manualSync();

  const localCopyPaths = [...local.contents.keys()].filter(path => path.includes(".conflict-remote-"));
  const remoteCopyPaths = [...github.files.keys()].filter(path => path.includes(".conflict-remote-"));
  const index = await loadV4LocalIndex(local.indexAdapter, ".obsidian/plugins/test/github-sync-v4-index");
  const indexCopyRecords = Object.values(index.shards)
    .flatMap(shard => Object.values(shard.records))
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));
  const remoteCopyRecords = runtimeRemoteIndexRecords(github)
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));

  assert.equal(local.runtime.progressSnapshot.lifecycle, "success");
  assert.deepEqual(localCopyPaths, [], "the losing attempt must not materialize its uncommitted conflict copy");
  assert.deepEqual(remoteCopyPaths, []);
  assert.deepEqual(indexCopyRecords, []);
  assert.deepEqual(remoteCopyRecords, []);
  assert.equal(new TextDecoder().decode(github.files.get("conflict.md")), "local change");
  assert.deepEqual(local.runtime.progressSnapshot.pull, { completed: 0, total: 0 });
  assert.deepEqual(local.runtime.progressSnapshot.push, { completed: 1, total: 1 });
  assert.equal(local.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 2);
});

test("v4 direct keep-local-copy keeps an out-of-scope generated copy local only", async t => {
  const github = new RuntimeMemoryGitHub();
  const local = plaintextRuntimeFixture("conflict.md", github, "local");
  const remote = plaintextRuntimeFixture([], github, "remote");
  t.after(() => {
    local.runtime.dispose();
    remote.runtime.dispose();
  });
  await local.runtime.forcePush();
  await remote.runtime.forcePull();

  const remoteFile = remote.vaultFiles.find(file => file.path === "conflict.md");
  assert.ok(remoteFile);
  remote.contents.set("conflict.md", new TextEncoder().encode("remote change"));
  remoteFile.stat = { size: 13, mtime: 2 };
  await remote.runtime.manualSync();

  local.contents.set("conflict.md", new TextEncoder().encode("local change"));
  local.vaultFile.stat = { size: 12, mtime: 3 };
  local.plugin.settings.ignorePathRegex = "\\.conflict-remote-";

  await local.runtime.manualSync();

  const localCopyPaths = [...local.contents.keys()].filter(path => path.includes(".conflict-remote-"));
  const remoteCopyPaths = [...github.files.keys()].filter(path => path.includes(".conflict-remote-"));
  const index = await loadV4LocalIndex(local.indexAdapter, ".obsidian/plugins/test/github-sync-v4-index");
  const indexCopyRecords = Object.values(index.shards)
    .flatMap(shard => Object.values(shard.records))
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));
  const remoteCopyRecords = runtimeRemoteIndexRecords(github)
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));

  assert.equal(local.runtime.progressSnapshot.lifecycle, "success");
  assert.equal(localCopyPaths.length, 1, `local copies: ${localCopyPaths.join(", ")}`);
  assert.deepEqual(remoteCopyPaths, []);
  assert.deepEqual(remoteCopyRecords, []);
  assert.deepEqual(indexCopyRecords, []);
  assert.deepEqual(local.runtime.progressSnapshot.pull, { completed: 1, total: 1 });
  assert.deepEqual(local.runtime.progressSnapshot.push, { completed: 1, total: 1 });
});

test("v4 incremental CAS retry drops an uncommitted out-of-scope copy when policy changes", async t => {
  const github = new RuntimeMemoryGitHub();
  const local = plaintextRuntimeFixture("conflict.md", github, "local");
  const remote = plaintextRuntimeFixture([], github, "remote");
  t.after(() => {
    local.runtime.dispose();
    remote.runtime.dispose();
  });
  await local.runtime.forcePush();
  await remote.runtime.forcePull();

  const remoteFile = remote.vaultFiles.find(file => file.path === "conflict.md");
  assert.ok(remoteFile);
  remote.contents.set("conflict.md", new TextEncoder().encode("remote change"));
  remoteFile.stat = { size: 13, mtime: 2 };
  await remote.runtime.manualSync();

  local.contents.set("conflict.md", new TextEncoder().encode("local change"));
  local.vaultFile.stat = { size: 12, mtime: 3 };
  local.plugin.settings.ignorePathRegex = "\\.conflict-remote-";
  github.updateFailuresRemaining = 1;
  github.onUpdateFailure = async () => {
    const beforeWinner = github.ref?.sha;
    await remote.runtime.forcePush();
    assert.notEqual(github.ref?.sha, beforeWinner, "remote runtime must publish the competing V4 head");
    local.plugin.settings.conflictPolicy = "newer";
    local.plugin.settings.ignorePathRegex = "";
  };
  local.runtime.enqueueModify("conflict.md", 3);

  await local.runtime.manualSync();

  const localCopyPaths = [...local.contents.keys()].filter(path => path.includes(".conflict-remote-"));
  const remoteCopyPaths = [...github.files.keys()].filter(path => path.includes(".conflict-remote-"));
  const index = await loadV4LocalIndex(local.indexAdapter, ".obsidian/plugins/test/github-sync-v4-index");
  const indexCopyRecords = Object.values(index.shards)
    .flatMap(shard => Object.values(shard.records))
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));
  const remoteCopyRecords = runtimeRemoteIndexRecords(github)
    .filter(record => !record.deleted && record.path.includes(".conflict-remote-"));

  assert.equal(local.runtime.progressSnapshot.lifecycle, "success");
  assert.deepEqual(localCopyPaths, [], "the losing attempt must not leave an out-of-scope copy behind");
  assert.deepEqual(remoteCopyPaths, []);
  assert.deepEqual(remoteCopyRecords, []);
  assert.deepEqual(indexCopyRecords, []);
  assert.equal(new TextDecoder().decode(github.files.get("conflict.md")), "local change");
  assert.deepEqual(local.runtime.progressSnapshot.pull, { completed: 0, total: 0 });
  assert.deepEqual(local.runtime.progressSnapshot.push, { completed: 1, total: 1 });
  assert.equal(local.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 2);
});


test("D7 fail-first: one active sync keeps its GitHub client and repository/mode/scope settings despite a save", async t => {
  const fixture = plaintextRuntimeFixture()
  t.after(() => fixture.runtime.dispose())
  await fixture.runtime.forcePush()
  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "success")
  fixture.contents.set("secret.md", new TextEncoder().encode("changed"))
  fixture.vaultFile.stat = { size: 7, mtime: 3 }

  const originalAbortSignals: Array<AbortSignal | undefined> = []
  Object.assign(fixture.github, { setV4AbortSignal(signal?: AbortSignal) { originalAbortSignals.push(signal) } })
  const readBaseline = fixture.github.refReads
  const gate = deferred<void>()
  fixture.github.refReadBarrier = gate.promise
  const active = fixture.runtime.manualSync()
  await waitForCondition(() => fixture.github.refReads > readBaseline, "sync blocked on initial remote HEAD")

  const substitute = new RuntimeMemoryGitHub()
  const substituteAbortSignals: Array<AbortSignal | undefined> = []
  Object.assign(substitute, { setV4AbortSignal(signal?: AbortSignal) { substituteAbortSignals.push(signal) } })
  fixture.plugin.githubClient = substitute
  fixture.plugin.settings.githubOwner = "other"
  fixture.plugin.settings.githubRepo = "vault"
  fixture.plugin.settings.githubBranch = "experimental"
  fixture.plugin.settings.encryptionMode = "encrypted"
  fixture.plugin.settings.encryptionPassphrase = "changed-secret"
  fixture.plugin.settings.ignorePathRegex = "^secret\\.md$"
  fixture.plugin.settings.conflictPolicy = "remote" as never
  fixture.runtime.credentialsChanged() // Mimics the Settings save hook.
  gate.resolve()
  await active

  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "success", fixture.runtime.progressSnapshot.errorMessage)
  assert.equal(substitute.refReads, 0, "a different GitHub client must never join the in-flight transaction")
  assert.equal(originalAbortSignals.length, 2, "the pinned GitHub client must receive and clear its own abort signal")
  assert.ok(originalAbortSignals[0] instanceof AbortSignal)
  assert.equal(originalAbortSignals[1], undefined)
  assert.equal(substituteAbortSignals.length, 0, "never clear or mutate a new client that did not join this run")
  assert.equal(substitute.commits.size, 0)
  assert.ok(fixture.github.commits.size >= 2, "active sync must publish its change through the starting repository")
  assert.equal(fixture.github.ref?.sha, [...fixture.github.commits.keys()].at(-1))
})


test("D7: CAS retry keeps the starting connection and encryption identity after Settings change", async t => {
  const fixture = plaintextRuntimeFixture()
  t.after(() => fixture.runtime.dispose())
  await fixture.runtime.forcePush()
  fixture.contents.set("secret.md", new TextEncoder().encode("changed"))
  fixture.vaultFile.stat = { size: 7, mtime: 4 }

  const substitute = new RuntimeMemoryGitHub()
  fixture.github.updateFailuresRemaining = 1
  fixture.github.onUpdateFailure = () => {
    fixture.plugin.githubClient = substitute
    fixture.plugin.settings.githubOwner = "other"
    fixture.plugin.settings.githubRepo = "repo"
    fixture.plugin.settings.githubBranch = "new-branch"
    fixture.plugin.settings.encryptionMode = "encrypted"
    fixture.plugin.settings.encryptionPassphrase = "new-passphrase"
    fixture.runtime.credentialsChanged()
  }

  await fixture.runtime.manualSync()
  assert.equal(substitute.refReads, 0)
  assert.equal(substitute.commits.size, 0)
  assert.notEqual(fixture.runtime.progressSnapshot.lifecycle, "failed", fixture.runtime.progressSnapshot.errorMessage)
  assert.equal(fixture.runtime.progressSnapshot.attempt, 2)
  assert.equal(new TextDecoder().decode(fixture.github.files.get("secret.md")), "changed")
})

test("D174 live V4 Runtime reserves idle Sync synchronously before one-shot migration fence I/O", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret", githubTokenSecretId: "token-1",
  })
  Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
  f.indexAdapter.mkdir = async path => { f.indexFiles.set(path, "directory") }
  let entered!: () => void
  let resume!: () => void
  const awaitingLease = new Promise<void>(resolve => { resume = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const operation = f.runtime.armReencryptionSyncFence({
    runId: "d174_test_run_01", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => { entered(); await awaitingLease },
  })
  await started
  const refReads = f.github.refReads
  assert.deepEqual(await f.runtime.startupSync(), { status: "skipped", changedFiles: 0 })
  assert.deepEqual(await f.runtime.manualSync(), { status: "busy", changedFiles: 0 })
  assert.deepEqual(await f.runtime.forcePull(), { status: "busy", changedFiles: 0 })
  assert.deepEqual(await f.runtime.scheduledSync(), { status: "skipped", changedFiles: 0 })
  assert.equal(f.github.refReads, refReads)
  resume()
  assert.deepEqual(await operation, {
    status: "reencryption-sync-fence-armed-uncommitted",
    localCutoverAuthorized: false, resumeSyncAuthorized: false,
    rollbackAuthorized: false, oldPassphraseCleanupAuthorized: false,
  })
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), true)
  assert.equal(f.plugin.isWatchEnabled, false)
  f.runtime.enqueueModify("secret.md", 42)
  assert.equal(f.runtime.pendingCount, 0)
  assert.equal(f.github.refReads, 0)
  f.runtime.dispose()
})

test("D174 file change after fence write prevents migration proof and retains fence on disk", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
  f.indexAdapter.mkdir = async path => { f.indexFiles.set(path, "directory") }
  let leaseCalls = 0
  await assert.rejects(() => f.runtime.armReencryptionSyncFence({
    runId: "d174_test_run_04", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => {
      leaseCalls++
      if (leaseCalls === 3) {
        // This executes after the marker write but before its final readback.
        const coordinator = (f.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
        coordinator.enqueue({ type: "modify", path: "changed.md", mtime: 10 })
      }
    },
  }), /Manual Recovery/)
  assert.equal(leaseCalls, 3)
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), true)
  assert.equal(f.plugin.isWatchEnabled, false)
  assert.equal(f.runtime.pendingCount, 0)
  assert.deepEqual(await f.runtime.forcePush(), { status: "busy", changedFiles: 0 })
  assert.equal(f.github.refReads, 0)
  f.runtime.dispose()
})

test("D174 cannot arm migration fence on a missing persistent Obsidian storage adapter", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  Object.assign(f.plugin.app.vault, { adapter: undefined })
  await assert.rejects(() => f.runtime.armReencryptionSyncFence({
    runId: "d174_no_disk_05", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => { throw Error("must not acquire") },
  }), /configured encrypted Source/)
  assert.equal(f.github.refReads, 0)
  f.runtime.dispose()
})

test("D174 refuses idle reservation with pending edits and does not write a fence", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  f.runtime.enqueueModify("secret.md", 1)
  let leaseCalls = 0
  await assert.rejects(() => f.runtime.armReencryptionSyncFence({
    runId: "d174_test_run_02", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => { leaseCalls++ },
  }), /no active, pending or staged/)
  assert.equal(leaseCalls, 0)
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), false)
  f.runtime.dispose()
})

test("D174 swapping the Obsidian backing adapter during an awaited lease refuses publication", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
  const originalAdapter = f.plugin.app.vault.adapter
  await assert.rejects(() => f.runtime.armReencryptionSyncFence({
    runId: "d174_swap_adapter_06", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => {
      Object.assign(f.plugin.app.vault, { adapter: { ...originalAdapter } })
    },
  }), /Manual Recovery/)
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), false)
  assert.equal(f.plugin.isWatchEnabled, false)
  f.runtime.dispose()
})

test("D174 changed Source settings during awaited lease fail closed before fence publication", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
  f.indexAdapter.mkdir = async path => { f.indexFiles.set(path, "directory") }
  await assert.rejects(() => f.runtime.armReencryptionSyncFence({
    runId: "d174_test_run_03", destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => { f.plugin.settings.githubBranch = "other" },
  }), /Manual Recovery/)
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), false)
  assert.equal(f.plugin.isWatchEnabled, false)
  assert.deepEqual(await f.runtime.manualSync(), { status: "busy", changedFiles: 0 })
  f.runtime.dispose()
})

test("D181 mutable Re-encryption Run, Destination or lease callback cannot retarget an in-flight fence", async () => {
  for (const kind of ["run", "destination", "lease"] as const) {
    const f = plaintextRuntimeFixture()
    Object.assign(f.plugin.settings, {
      encryptionMode: "encrypted", encryptionPassphrase: "source-key",
      encryptionPassphraseSecretId: "old-secret",
    })
    Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
    f.indexAdapter.mkdir = async path => { f.indexFiles.set(path, "directory") }
    let calls = 0
    const input = {
      runId: "d181_mutable_001",
      destinationRepoId: "o/r#rekey/2026",
      assertExclusiveInitiatorLease: async () => {
        calls++
        if (kind === "run") input.runId = "d181_other_run"
        if (kind === "destination") input.destinationRepoId = "o/r#rekey/other"
        if (kind === "lease") {
          input.assertExclusiveInitiatorLease = async () => {
            throw Error("must not call a substituted initiator lease")
          }
        }
      },
    }
    await assert.rejects(() => f.runtime.armReencryptionSyncFence(input), /Manual Recovery/)
    assert.equal(calls, 1, kind)
    assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), false, kind)
    assert.equal(f.plugin.isWatchEnabled, false, kind)
    assert.deepEqual(await f.runtime.manualSync(), { status: "busy", changedFiles: 0 })
    assert.equal(f.github.refReads, 0, kind)
    f.runtime.dispose()
  }
})

test("D181 mutation after the fence marker write preserves it and never resumes Sync", async () => {
  const f = plaintextRuntimeFixture()
  Object.assign(f.plugin.settings, {
    encryptionMode: "encrypted", encryptionPassphrase: "source-key",
    encryptionPassphraseSecretId: "old-secret",
  })
  Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
  f.indexAdapter.mkdir = async path => { f.indexFiles.set(path, "directory") }
  let calls = 0
  const input = {
    runId: "d181_marker_written",
    destinationRepoId: "o/r#rekey/2026",
    assertExclusiveInitiatorLease: async () => {
      if (++calls === 3) input.runId = "d181_retargeted"
    },
  }
  await assert.rejects(() => f.runtime.armReencryptionSyncFence(input), /Manual Recovery/)
  assert.equal(calls, 3)
  assert.equal(f.indexFiles.has(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence/active.json"), true)
  assert.equal(f.plugin.isWatchEnabled, false)
  assert.deepEqual(await f.runtime.manualSync(), { status: "busy", changedFiles: 0 })
  assert.equal(f.github.refReads, 0)
  f.runtime.dispose()
})

test("D173 live V4 runtime pauses every Sync trigger and Force operation before GitHub I/O when a migration fence exists", async () => {
  const fixture = plaintextRuntimeFixture()
  assert.equal((await fixture.runtime.forcePush() as { status: string }).status, "completed")
  const githubCalls = fixture.github.refReads
  const blobCalls = fixture.github.blobAttempts
  const original = fixture.github.ref?.sha
  fixture.indexFiles.set(".obsidian/plugins/test/github-sync-v4-rekey-sync-fence", "directory-present")
  Object.assign(fixture.plugin, { disableWatch() { fixture.plugin.isWatchEnabled = false } })
  const operations = [
    [() => fixture.runtime.manualSync(), "failed"],
    [() => fixture.runtime.startupSync(), "skipped"],
    [() => fixture.runtime.forcePush(), "failed"],
    [() => fixture.runtime.forcePull(), "failed"],
  ] as const
  for (const [sync, expectedStatus] of operations) {
    const result = await sync() as { status: string; changedFiles: number }
    assert.deepEqual(result, { status: expectedStatus, changedFiles: 0 })
    assert.equal(fixture.runtime.progressSnapshot.lifecycle, "failed")
    assert.match(fixture.runtime.progressSnapshot.errorMessage ?? "", /Re-encryption is pending/)
    assert.equal(fixture.github.refReads, githubCalls)
    assert.equal(fixture.github.blobAttempts, blobCalls)
    assert.equal(fixture.github.ref?.sha, original)
  }
  assert.equal(fixture.plugin.isWatchEnabled, false)
  assert.deepEqual(await fixture.runtime.scheduledSync(), { status: "skipped", changedFiles: 0 })
  fixture.runtime.enqueueModify("secret.md", Date.now())
  assert.equal(fixture.runtime.pendingCount, 0)
  assert.equal(fixture.github.refReads, githubCalls)
  fixture.runtime.dispose()
})

test("D528 Sync refuses missing, replaced or unstable route adapter before mutation", async () => {
  for (const cause of ["missing", "swapped-before", "swapped-during-route", "swapped-during-fence", "unreadable-route", "nonboolean-route", "route-disappears", "route-appears", "route-appears-after-config"] as const) {
    const f = plaintextRuntimeFixture()
    Object.assign(f.plugin, { disableWatch() { f.plugin.isWatchEnabled = false } })
    const adapter = f.indexAdapter
    const route = ".obsidian/plugins/test/github-sync-v4-rekey-runtime-route/active-destination.json"
    const fence = ".obsidian/plugins/test/github-sync-v4-rekey-sync-fence"
    let routeReads = 0
    if (cause === "missing") Object.assign(f.plugin.app.vault, { adapter: undefined })
    if (cause === "swapped-before") Object.assign(f.plugin.app.vault, { adapter: { ...adapter } })
    adapter.exists = async path => {
      if (path === route) {
        routeReads++
        if (cause === "swapped-during-route") Object.assign(f.plugin.app.vault, { adapter: { ...adapter } })
        if (cause === "unreadable-route") throw Error("private adapter exception")
        if (cause === "nonboolean-route") return undefined as unknown as boolean
        if (cause === "route-disappears") return routeReads === 1
        if (cause === "route-appears") return routeReads >= 2
        if (cause === "route-appears-after-config") return routeReads >= 3
      }
      if (path === fence && cause === "swapped-during-fence") Object.assign(f.plugin.app.vault, { adapter: { ...adapter } })
      return false
    }
    const original = new Map(f.contents)
    const result = await f.runtime.manualSync()
    assert.deepEqual(result, { status: "failed", changedFiles: 0 }, cause)
    assert.match(f.runtime.progressSnapshot.errorMessage ?? "", /Re-encryption is pending/i, cause)
    if (cause === "route-appears-after-config") assert.ok(f.github.refReads > 0, cause)
    else assert.equal(f.github.refReads, 0, cause)
    assert.equal(f.github.blobAttempts, 0, cause)
    assert.deepEqual(f.contents, original, cause)
    assert.equal(f.indexFiles.size, 0, cause)
    assert.equal(f.plugin.isWatchEnabled, false, cause)
    assert.deepEqual(await f.runtime.scheduledSync(), { status: "skipped", changedFiles: 0 }, cause)
    f.runtime.dispose()
  }
})

test("D529 current file history never falls back to an uncertain migration Index", async () => {
  for (const cause of ["pending-fence", "missing-adapter", "swapped-adapter", "nonboolean-route", "route-appears-during-config", "route-appears-during-index"] as const) {
    const f = plaintextRuntimeFixture()
    try {
      await f.runtime.manualSync()
      assert.equal(f.runtime.progressSnapshot.lifecycle, "success")
      const id = await f.runtime.fileIdForPath("secret.md")
      assert.ok(id, cause)
      const adapter = f.indexAdapter
      const route = ".obsidian/plugins/test/github-sync-v4-rekey-runtime-route/active-destination.json"
      const fence = ".obsidian/plugins/test/github-sync-v4-rekey-sync-fence"
      const exists = adapter.exists
      const read = adapter.read
      const remote = f.github.getGitRefOrNull.bind(f.github)
      if (cause === "pending-fence") f.indexFiles.set(fence, "present")
      if (cause === "missing-adapter") Object.assign(f.plugin.app.vault, { adapter: undefined })
      if (cause === "swapped-adapter") Object.assign(f.plugin.app.vault, { adapter: { ...adapter } })
      if (cause === "nonboolean-route") adapter.exists = async path => path === route ? undefined as unknown as boolean : exists(path)
      if (cause === "route-appears-during-config") f.github.getGitRefOrNull = async () => {
        const result = await remote()
        f.indexFiles.set(route, "unverified")
        return result
      }
      if (cause === "route-appears-during-index") adapter.read = async path => {
        const result = await read(path)
        if (path.endsWith("/index.json")) f.indexFiles.set(route, "unverified")
        return result
      }
      const refReads = f.github.refReads
      const blobs = f.github.blobAttempts
      const original = new Map(f.contents)
      await assert.rejects(() => f.runtime.fileIdForPath("secret.md"), /Re-encryption is pending/i, cause)
      if (!cause.includes("during")) assert.equal(f.github.refReads, refReads, cause)
      assert.equal(f.github.blobAttempts, blobs, cause)
      assert.deepEqual(f.contents, original, cause)
      assert.equal(f.runtime.progressSnapshot.lifecycle, "success", "read-only History must not alter Sync status")
    } finally { f.runtime.dispose() }
  }
})

test("v4 runtime retains terminal timings until the next run begins", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush();
  const completed = structuredClone(fixture.runtime.progressSnapshot.timings);
  assert.equal(completed.length > 0, true);

  await Promise.resolve();
  assert.deepEqual(fixture.runtime.progressSnapshot.timings, completed);
  const nextRun = fixture.runtime.manualSync();
  assert.notDeepEqual(fixture.runtime.progressSnapshot.timings, completed);
  await nextRun;
  fixture.runtime.dispose();
});

test("v4 runtime reports every operation and automatic trigger without replacing terminal semantics", async () => {
  const fixture = plaintextRuntimeFixture();
  const cases = [
    [() => fixture.runtime.forcePush(), "forcePush", "forcePush", "success"],
    [() => fixture.runtime.manualSync(), "normal", "manual", "no-change"],
    [() => fixture.runtime.forcePull(), "forcePull", "forcePull", "no-change"],
    [() => fixture.runtime.startupSync(), "normal", "startup", "no-change"],
    [() => fixture.runtime.scheduledSync(), "normal", "scheduled", "no-change"],
  ] as const;

  for (const [run, operation, trigger, lifecycle] of cases) {
    await run();
    assert.equal(fixture.runtime.progressSnapshot.operation, operation);
    assert.equal(fixture.runtime.progressSnapshot.trigger, trigger);
    assert.equal(fixture.runtime.progressSnapshot.lifecycle, lifecycle);
  }
  fixture.runtime.dispose();
});

test("v4 runtime keeps the active snapshot when another user operation is rejected as busy", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush();
  let release!: () => void;
  fixture.github.refReadBarrier = new Promise<void>(resolve => { release = resolve; });

  const active = fixture.runtime.manualSync();
  const before = structuredClone(fixture.runtime.progressSnapshot);
  const repeated = await fixture.runtime.forcePull();

  assert.equal((repeated as { status: string }).status, "busy");
  assert.deepEqual(fixture.runtime.progressSnapshot, before);
  release();
  await active;
  fixture.runtime.dispose();
});

test("v4 runtime rejects a user operation synchronously re-entered by active progress", async () => {
  const fixture = plaintextRuntimeFixture();
  Notice.messages.length = 0;
  let vaultReads = 0;
  let activeVaultReads = 0;
  let maxConcurrentVaultReads = 0;
  const originalReadBinary = fixture.plugin.app.vault.readBinary.bind(fixture.plugin.app.vault);
  fixture.plugin.app.vault.readBinary = async file => {
    vaultReads++;
    activeVaultReads++;
    maxConcurrentVaultReads = Math.max(maxConcurrentVaultReads, activeVaultReads);
    try {
      await Promise.resolve();
      return await originalReadBinary(file);
    } finally {
      activeVaultReads--;
    }
  };
  let casWrites = 0;
  let activeCasWrites = 0;
  let maxConcurrentCasWrites = 0;
  const originalCreateGitRef = fixture.github.createGitRef.bind(fixture.github);
  fixture.github.createGitRef = async sha => {
    casWrites++;
    activeCasWrites++;
    maxConcurrentCasWrites = Math.max(maxConcurrentCasWrites, activeCasWrites);
    try {
      await Promise.resolve();
      await originalCreateGitRef(sha);
    } finally {
      activeCasWrites--;
    }
  };
  let reentered = false;
  let nested: Promise<unknown> | undefined;
  fixture.runtime.subscribeProgress(snapshot => {
    if (snapshot.lifecycle !== "active" || reentered) return;
    reentered = true;
    nested = fixture.runtime.manualSync();
  });

  const result = await fixture.runtime.forcePush();
  assert.ok(nested);
  const nestedResult = await nested;

  assert.equal((result as { status: string }).status, "completed");
  assert.equal((nestedResult as { status: string }).status, "busy");
  assert.deepEqual(Notice.messages, ["GitHub Sync: Sync already in progress"]);
  assert.equal(fixture.github.commits.size, 1);
  assert.equal(vaultReads, 1);
  assert.equal(maxConcurrentVaultReads, 1);
  assert.equal(casWrites, 1);
  assert.equal(maxConcurrentCasWrites, 1);
  fixture.runtime.dispose();
});

test("v4 runtime reveals a pending debounce after the active sync completes", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush();
  let release!: () => void;
  fixture.github.refReadBarrier = new Promise<void>(resolve => { release = resolve; });
  const active = fixture.runtime.manualSync();
  const activeSnapshot = structuredClone(fixture.runtime.progressSnapshot);

  fixture.runtime.enqueueModify("secret.md", 2);
  assert.deepEqual(fixture.runtime.progressSnapshot, activeSnapshot);
  release();
  await active;

  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "waiting");
  assert.equal(fixture.runtime.progressSnapshot.phase, "debouncing");
  fixture.runtime.dispose();
});

test("v4 runtime starts one waiting ledger per debounce cycle and disposes subscriptions safely", () => {
  const fixture = plaintextRuntimeFixture();
  const seen: V4SyncProgressSnapshot[] = [];
  fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  fixture.runtime.enqueueModify("secret.md", 2);
  const first = fixture.runtime.progressSnapshot;
  fixture.runtime.enqueueModify("secret.md", 3);
  const second = fixture.runtime.progressSnapshot;

  assert.equal(first.lifecycle, "waiting");
  assert.equal(first.phase, "debouncing");
  assert.equal(first.timings.find(item => item.phase === "debouncing")?.occurrences, 1);
  assert.equal(second.timings.find(item => item.phase === "debouncing")?.occurrences, 1);
  fixture.runtime.dispose();
  fixture.runtime.dispose();
  const countAfterDispose = seen.length;
  fixture.runtime.enqueueModify("secret.md", 4);
  assert.equal(seen.length, countAfterDispose);
});

test("v4 runtime progress subscribers are observational", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.runtime.subscribeProgress(() => { throw new Error("render failed"); });

  await fixture.runtime.forcePush();

  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "success");
  fixture.runtime.dispose();
});

test("v4 runtime hands a synchronously reentrant terminal subscriber to one waiting ledger", async () => {
  const fixture = plaintextRuntimeFixture();
  const seen: V4SyncProgressSnapshot[] = [];
  let queued = false;
  fixture.runtime.subscribeProgress(snapshot => {
    seen.push(structuredClone(snapshot));
    if (snapshot.lifecycle === "success" && !queued) {
      queued = true;
      fixture.runtime.enqueueModify("secret.md", 2);
    }
  });

  await fixture.runtime.forcePush();

  const waiting = seen.filter(snapshot => snapshot.lifecycle === "waiting" && snapshot.phase === "debouncing");
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].push.total, 1);
  assert.equal(fixture.runtime.pendingCount, 1);
  assert.equal(fixture.runtime.progressSnapshot.lifecycle, "waiting");
  assert.equal(fixture.runtime.progressSnapshot.timings.find(item => item.phase === "debouncing")?.occurrences, 1);
  fixture.runtime.dispose();
});

test("v4 runtime skips every sync entry point after disposal without I/O", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.runtime.dispose();
  const before = {
    refReads: fixture.github.refReads,
    readPaths: fixture.github.readPaths.length,
    indexFiles: fixture.indexFiles.size,
  };

  const results = await Promise.all([
    fixture.runtime.manualSync(),
    fixture.runtime.startupSync(),
    fixture.runtime.scheduledSync(),
    fixture.runtime.forcePush(),
    fixture.runtime.forcePull(),
  ]);

  assert.deepEqual(results.map(result => (result as { status: string }).status), ["skipped", "skipped", "skipped", "skipped", "skipped"]);
  assert.deepEqual({
    refReads: fixture.github.refReads,
    readPaths: fixture.github.readPaths.length,
    indexFiles: fixture.indexFiles.size,
  }, before);
  assert.equal(fixture.plugin.isSyncInProgress, false);
});

test("v4 runtime rejects history I/O after disposal before touching GitHub", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.runtime.dispose();

  await assert.rejects(() => fixture.runtime.createHistoryService(), /disposed/iu);
  await assert.rejects(() => fixture.runtime.fileIdForPath("secret.md"), /disposed/iu);

  assert.equal(fixture.github.refReads, 0);
  assert.deepEqual(fixture.github.readPaths, []);
});

test("v4 guard confirmation counts each checking entry as a displayed attempt", async () => {
  const fixture = plaintextRuntimeFixture();
  fixture.plugin.settings.abortChangePercent = 1;
  resetModalTestState();
  const seen: V4SyncProgressSnapshot[] = [];
  fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  const run = fixture.runtime.forcePush();
  await waitForCondition(() => modalButtons.some(button => button.text === "Override and force push"), "force push override button");
  const confirm = modalButtons.find(button => button.text === "Override and force push");
  assert.ok(confirm);
  confirm.click();
  await run;

  const checks = seen.filter(snapshot => snapshot.phase === "checking-remote");
  assert.deepEqual([...new Set(checks.map(snapshot => snapshot.attempt))], [1, 2]);
  assert.equal(fixture.runtime.progressSnapshot.attempt, 2);
  assert.equal(fixture.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 2);
  fixture.runtime.dispose();
});

test("v4 guard confirmation plus CAS retry keeps displayed attempts and occurrences aligned", async () => {
  const fixture = plaintextRuntimeFixture();
  await fixture.runtime.forcePush(true);
  fixture.contents.set("secret.md", new TextEncoder().encode("changed"));
  fixture.vaultFile.stat = { size: 7, mtime: 2 };
  fixture.plugin.settings.abortChangePercent = 1;
  fixture.github.updateFailuresRemaining = 1;
  resetModalTestState();
  const seen: V4SyncProgressSnapshot[] = [];
  fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));

  const run = fixture.runtime.forcePush();
  await waitForCondition(() => modalButtons.some(button => button.text === "Override and force push"), "force push override button");
  const confirm = modalButtons.find(button => button.text === "Override and force push");
  assert.ok(confirm);
  confirm.click();
  await run;

  assert.equal(seen.find(snapshot => snapshot.phase === "retrying")?.attempt, 3);
  assert.equal(fixture.runtime.progressSnapshot.attempt, 3);
  assert.equal(fixture.runtime.progressSnapshot.timings.find(item => item.phase === "checking-remote")?.occurrences, 3);
  fixture.runtime.dispose();
});

test("v4 runtime progress stays out of plugin data, local index files, and the retired main field", async () => {
  const fixture = plaintextRuntimeFixture();
  const seen: V4SyncProgressSnapshot[] = [];
  fixture.runtime.subscribeProgress(snapshot => seen.push(structuredClone(snapshot)));
  await fixture.runtime.forcePush();
  assert.equal(seen.some(snapshot => snapshot.currentPath === "secret.md"), true);
  const recoveryProgressFields = new Set(["currentPath", "failurePath", "pull", "push", "timings", "totalElapsedMs"]);
  for (const [path, serialized] of fixture.indexFiles) {
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    if (path.includes("github-sync-v4-recovery")) {
      for (const key of Object.keys(parsed)) assert.equal(recoveryProgressFields.has(key), false, `persisted recovery progress field: ${key}`);
      continue;
    }
    assertNoProgressPersistence(parsed);
  }

  const persisted = {
    settings: sanitizeV4SettingsForPersistence({ ...DEFAULT_SETTINGS, githubToken: "token", encryptionPassphrase: "passphrase" }),
  };
  assertNoProgressPersistence(persisted);

  const mainSource = await readFile("src/main.ts", "utf8");
  assert.doesNotMatch(mainSource, /\bsyncProgress\b/u);
  assert.match(mainSource, /v4Runtime\?\.progressSnapshot\s*\?\?\s*createIdleV4Progress/u);
  assert.match(mainSource, /async persistData\([^)]*\)[\s\S]*?saveData\(\{[\s\S]*?settings:\s*sanitizeV4SettingsForPersistence\(settings\)/u);
  assert.match(mainSource, /startupSyncTimeout:\s*number\s*\|\s*null/u);
  assert.match(mainSource, /if \(this\.startupSyncTimeout !== null\) window\.clearTimeout\(this\.startupSyncTimeout\)/u);
  assert.match(mainSource, /onunload\(\)[\s\S]*?clearTimeout\(this\.startupSyncTimeout\)/u);
  assert.match(mainSource, /const runtime = this\.v4Runtime;?[\s\S]*?if \(runtime && !runtime\.isSyncing\)/u);
  fixture.runtime.dispose();
});

async function encryptedToPlaintextRuntimeFixture(savedPassphrase: string) {
  const github = new RuntimeMemoryGitHub();
  const repoId = "o/r#main";
  const remoteConfig: V4RemoteConfig = { formatVersion: 4, mode: "encrypted", repoId, pathLayout: "opaque-stable-v1", algorithm: "AES-GCM", kdf: "PBKDF2-SHA-256", kdfParams: { iterations: 10, salt: "c2FsdA" } };
  const keys = await deriveV4Keyring({ passphrase: "correct", repoId, salt: new TextEncoder().encode("salt"), iterations: 10 });
  const prepared = await new V4StorageCodec({ mode: "encrypted", pathLayout: "opaque-stable-v1", keyring: keys }).prepare("note.md", new TextEncoder().encode("plaintext body"), "old-v", 1, "stable-file");
  const record = { path: "note.md", ...prepared.record };
  const bucket = record.pathId.slice(0, 2);
  const head: V4RemoteHead = { formatVersion: 4, mode: "encrypted", epoch: 1, generation: 1, journalId: "old-v", shardHashes: { [bucket]: "old-hash" }, updatedAt: 1, deviceId: "old" };
  await publishV4TreeChanges(github, { message: "obsidian-sync-v4:old-v", files: [...prepared.files, ...await buildV4RemoteMetadata({ config: remoteConfig, head, records: [record], keyring: keys })] });
  const oldObjectPath = record.remotePath;
  const vaultFile = new TFile("note.md", new TextEncoder().encode("plaintext body"));
  vaultFile.stat = { size: 14, mtime: 1 };
  const indexFiles = new Map<string, string>();
  const plugin = {
    app: { vault: {
      configDir: ".obsidian",
      adapter: { async read(path: string) { return indexFiles.get(path)!; }, async write(path: string, value: string) { indexFiles.set(path, value); }, async exists(path: string) { return indexFiles.has(path); }, async mkdir() {} },
      getFiles() { return [vaultFile]; },
      getAbstractFileByPath(path: string) { return path === "note.md" ? vaultFile : null; },
      async readBinary() { return new TextEncoder().encode("plaintext body").buffer; },
    } },
    manifest: { id: "test" },
    githubClient: github,
    settings: { githubOwner: "o", githubRepo: "r", githubBranch: "main", vault: "device", encryptionMode: "plaintext", encryptionPassphrase: savedPassphrase, conflictPolicy: "copy", abortChangePercent: 0, ignorePathRegex: "", syncObsidianConfig: false, syncBookmarks: false, syncPlugins: false, syncEnabled: true, syncOnLocalChange: false },
    ignoredFiles: new Set<string>(), isWatchEnabled: false, isSyncInProgress: false,
    enableWatch() {}, updateStatusBar() {}, addIgnoredFile() {}, removeIgnoredFile() {},
  };
  return { runtime: new V4PluginRuntime(plugin as never), plugin, github, oldObjectPath };
}

test("v4 runtime authenticates encrypted remote before confirmed plaintext Force Push", async () => {
  const correct = await encryptedToPlaintextRuntimeFixture("correct");
  await correct.runtime.forcePush(true);
  assert.equal(correct.runtime.progressSnapshot.lifecycle, "success");
  assert.equal(JSON.parse(new TextDecoder().decode(correct.github.files.get(V4_CONFIG_PATH)!)).mode, "plaintext");
  assert.equal(new TextDecoder().decode(correct.github.files.get("note.md")!), "plaintext body");
  assert.equal(correct.github.files.has(correct.oldObjectPath), false);
  correct.runtime.dispose();

  const wrong = await encryptedToPlaintextRuntimeFixture("wrong");
  const before = { ref: wrong.github.ref!.sha, blobs: wrong.github.blobs.size, trees: wrong.github.trees.size, commits: wrong.github.commits.size };
  await wrong.runtime.forcePush(true);
  assert.equal(wrong.runtime.progressSnapshot.lifecycle, "failed");
  assert.match(wrong.runtime.progressSnapshot.errorMessage ?? "", /decrypt|passphrase|authentication/iu);
  assert.deepEqual({ ref: wrong.github.ref!.sha, blobs: wrong.github.blobs.size, trees: wrong.github.trees.size, commits: wrong.github.commits.size }, before);
  assert.equal(wrong.github.files.has(wrong.oldObjectPath), true);
  wrong.runtime.dispose();
});

test("v4 runtime recovers after a published commit whose second local shard save fails", async () => {
  const github = new RuntimeMemoryGitHub();
  const indexFiles = new Map<string, string>();
  const contents = new Map([["a.md", new TextEncoder().encode("old-a")], ["b.md", new TextEncoder().encode("old-b")]]);
  const files = [new TFile("a.md", contents.get("a.md")!), new TFile("b.md", contents.get("b.md")!)];
  files[0].stat = { size: 5, mtime: 1 };
  files[1].stat = { size: 5, mtime: 1 };
  let failShardWrite = 0;
  let shardWrites = 0;
  const plugin = {
    app: { vault: {
      configDir: ".obsidian",
      adapter: {
        async read(path: string) { const value = indexFiles.get(path); if (value === undefined) throw new Error(`missing ${path}`); return value; },
        async write(path: string, value: string) {
          if (path.includes("/shards/") && ++shardWrites === failShardWrite) throw new Error("simulated second shard persistence failure");
          indexFiles.set(path, value);
        },
        async exists(path: string) { return indexFiles.has(path); },
        async mkdir() {},
      },
      getFiles() { return files; },
      getAbstractFileByPath(path: string) { return files.find(file => file.path === path) ?? null; },
      async readBinary(file: TFile) { return contents.get(file.path)!.buffer; },
    } },
    manifest: { id: "test" },
    githubClient: github,
    settings: { githubOwner: "o", githubRepo: "r", githubBranch: "main", vault: "device", encryptionMode: "plaintext", encryptionPassphrase: "", conflictPolicy: "copy", abortChangePercent: 0, ignorePathRegex: "", syncObsidianConfig: false, syncBookmarks: false, syncPlugins: false, syncEnabled: true, syncOnLocalChange: false },
    ignoredFiles: new Set<string>(), isWatchEnabled: false, isSyncInProgress: false,
    enableWatch() {}, updateStatusBar() {}, addIgnoredFile() {}, removeIgnoredFile() {},
  };
  let runtime = new V4PluginRuntime(plugin as never);
  await runtime.forcePush(true);
  assert.equal(runtime.progressSnapshot.lifecycle, "success");
  const previousCommit = github.ref!.sha;
  contents.set("a.md", new TextEncoder().encode("new-a"));
  contents.set("b.md", new TextEncoder().encode("new-b"));
  files[0].stat = { size: 5, mtime: 2 };
  files[1].stat = { size: 5, mtime: 2 };
  shardWrites = 0;
  failShardWrite = 2;

  await runtime.manualSync();

  assert.equal(runtime.progressSnapshot.lifecycle, "failed");
  assert.match(runtime.progressSnapshot.errorMessage ?? "", /second shard persistence failure/iu);
  const publishedCommit = github.ref!.sha;
  assert.notEqual(publishedCommit, previousCommit);
  const commitsAfterPublish = github.commits.size;
  const persistedHeaderAfterFailure = JSON.parse(indexFiles.get(".obsidian/plugins/test/github-sync-v4-index/index.json")!);
  runtime.dispose();
  failShardWrite = 0;
  shardWrites = 0;
  github.readPaths.length = 0;
  runtime = new V4PluginRuntime(plugin as never);

  await runtime.manualSync();

  assert.equal(persistedHeaderAfterFailure.remoteCommitSha, previousCommit);
  assert.equal(runtime.progressSnapshot.lifecycle, "no-change");
  assert.equal(github.ref!.sha, publishedCommit);
  assert.equal(github.commits.size, commitsAfterPublish);
  assert.equal(github.readPaths.includes(V4_HEAD_PATH), true);
  assert.equal(github.readPaths.some(path => path.includes("/index/")), true);

  const recoveryHeaders = [...indexFiles.entries()]
    .filter(([path]) => path.includes("github-sync-v4-recovery") && path.endsWith(".json"))
    .map(([, value]) => JSON.parse(value) as { generation: number; phase: string });
  const latestRecovery = recoveryHeaders.sort((a, b) => b.generation - a.generation)[0];
  assert.equal(latestRecovery?.phase, "index-committed");

  const currentHeader = JSON.parse(indexFiles.get(".obsidian/plugins/test/github-sync-v4-index/index.json")!);
  const expectedIdentities = Object.fromEntries(Object.keys(currentHeader.shardHashes).flatMap(bucket => {
    const shard = JSON.parse(indexFiles.get(`.obsidian/plugins/test/github-sync-v4-index/shards/${bucket}.json`)!);
    return Object.values(shard.records as Record<string, { path: string; fileId: string }>).map(record => [record.path, record.fileId]);
  }));
  const missingBucket = Object.keys(currentHeader.shardHashes)[0];
  indexFiles.delete(`.obsidian/plugins/test/github-sync-v4-index/shards/${missingBucket}.json`);
  const commitsBeforeCacheRecovery = github.commits.size;
  runtime.dispose();
  github.readPaths.length = 0;
  runtime = new V4PluginRuntime(plugin as never);

  await runtime.manualSync();

  assert.equal(runtime.progressSnapshot.lifecycle, "no-change");
  assert.equal(github.commits.size, commitsBeforeCacheRecovery);
  assert.equal(github.readPaths.includes(V4_HEAD_PATH), true);
  assert.equal(github.readPaths.some(path => path.includes("/index/")), true);
  const repairedHeader = JSON.parse(indexFiles.get(".obsidian/plugins/test/github-sync-v4-index/index.json")!);
  const repairedIdentities = Object.fromEntries(Object.keys(repairedHeader.shardHashes).flatMap(bucket => {
    const shard = JSON.parse(indexFiles.get(`.obsidian/plugins/test/github-sync-v4-index/shards/${bucket}.json`)!);
    return Object.values(shard.records as Record<string, { path: string; fileId: string }>).map(record => [record.path, record.fileId]);
  }));
  assert.deepEqual(repairedIdentities, expectedIdentities);
  runtime.dispose();
});

function runtimeFixture(input: { remoteConfig: V4RemoteConfig; localIndexRepoId: string; localIndexPathLayout?: V4PathLayout; cachedShard?: boolean; localIndexDeviceId?: string }) {
  const files = new Map<string, string>();
  const indexPath = ".obsidian/plugins/test/github-sync-v4-index/index.json";
  const shardHashes = input.cachedShard ? { aa: "legacy-hash" } : {};
  files.set(indexPath, JSON.stringify({
    formatVersion: V4_FORMAT_VERSION,
    repoId: input.localIndexRepoId,
    deviceId: input.localIndexDeviceId ?? "device",
    mode: "encrypted",
    ...(input.localIndexPathLayout ? { pathLayout: input.localIndexPathLayout } : {}),
    remoteCommitSha: "remote",
    epoch: 1,
    generation: 1,
    shardHashes,
  }));
  const legacyPathId = "aa".padEnd(64, "0");
  if (input.cachedShard) {
    const records = {
      [legacyPathId]: { path: "Legacy/note.md", pathId: legacyPathId, fileId: "legacy-file", plaintextSha256: "legacy-sha", size: 1, mtime: 1, remoteVersion: "legacy-v", remotePath: ".obsidian-github-sync-v4/data/Legacy/token.enc", storage: "single" },
    };
    const contentDigest = createHash("sha256").update(`v4-local-shard:aa:${JSON.stringify(records)}`, "utf8").digest("hex");
    files.set(".obsidian/plugins/test/github-sync-v4-index/shards/aa.json", JSON.stringify({ bucket: "aa", hash: "legacy-hash", contentDigest, records }));
  }
  let vaultLists = 0;
  let indexWrites = 0;
  const plugin = {
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          async read(path: string) { const value = files.get(path); if (value === undefined) throw new Error(`missing ${path}`); return value; },
          async write(path: string, value: string) { indexWrites++; files.set(path, value); },
          async exists(path: string) { return files.has(path); },
          async mkdir(_path: string) {},
        },
        getFiles() { vaultLists++; return []; },
        getAbstractFileByPath() { return null; },
      },
    },
    manifest: { id: "test" },
    githubClient: {
      async getGitRefOrNull() { return { ref: "refs/heads/main", sha: "remote", type: "commit" }; },
      async getFileBytes(path: string) {
        return path.endsWith("/config.json")
          ? { bytes: new TextEncoder().encode(JSON.stringify(input.remoteConfig)), sha: "config" }
          : null;
      },
    },
    settings: {
      githubOwner: "b",
      githubRepo: "r",
      githubBranch: "main",
      vault: "device",
      encryptionMode: "encrypted",
      encryptionPassphrase: "pass",
      conflictPolicy: "copy",
      abortChangePercent: 0,
      ignorePathRegex: "",
      syncObsidianConfig: false,
      syncBookmarks: false,
      syncPlugins: false,
      syncEnabled: true,
      syncOnLocalChange: false,
    },
    ignoredFiles: new Set<string>(),
    isWatchEnabled: false,
    isSyncInProgress: false,
    enableWatch() {},
    updateStatusBar() {},
    addIgnoredFile() {},
    removeIgnoredFile() {},
  };
  return { runtime: new V4PluginRuntime(plugin as never), plugin, get vaultLists() { return vaultLists; }, get indexWrites() { return indexWrites; }, get storedDeviceId() { return (JSON.parse(files.get(indexPath)!) as { deviceId: string }).deviceId; } };
}

test("v4 runtime reuses a local index only when repository, mode, and path layout all match", async () => {
  const remote: V4RemoteConfig = {
    formatVersion: V4_FORMAT_VERSION,
    mode: "encrypted",
    repoId: "b/r#main",
    pathLayout: "opaque-stable-v1",
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 10, salt: "c2FsdA" },
  };
  const desired = selectV4RuntimeConfig(remote, "encrypted", remote.repoId);
  const loadIndex = async (fixture: ReturnType<typeof runtimeFixture>) => (
    fixture.runtime as unknown as { loadIndex(config: V4RemoteConfig): Promise<V4LocalIndex> }
  ).loadIndex(desired);

  for (const localIndexPathLayout of [undefined, "plaintext-v1"] as const) {
    const fixture = runtimeFixture({ remoteConfig: remote, localIndexRepoId: remote.repoId, localIndexPathLayout, cachedShard: true });
    const rebuilt = await loadIndex(fixture);
    assert.equal(rebuilt.pathLayout, "opaque-stable-v1");
    assert.equal(rebuilt.remoteCommitSha, undefined);
    assert.equal(rebuilt.epoch, 0);
    assert.equal(rebuilt.generation, 0);
    assert.deepEqual(rebuilt.shardHashes, {});
    assert.deepEqual(rebuilt.shards, {});
    fixture.runtime.dispose();
  }

  const matching = runtimeFixture({ remoteConfig: remote, localIndexRepoId: remote.repoId, localIndexPathLayout: "opaque-stable-v1", cachedShard: true });
  const reused = await loadIndex(matching);
  assert.equal(reused.remoteCommitSha, "remote");
  assert.equal(reused.generation, 1);
  assert.equal(Object.values(reused.shards.aa.records)[0].fileId, "legacy-file");
  matching.runtime.dispose();
});

test("D443 cloned configured vault rebinds local index to changed Device ID without trusting source cache or writing", async () => {
  const remote: V4RemoteConfig = {
    formatVersion: V4_FORMAT_VERSION, mode: "encrypted",
    repoId: "b/r#main", pathLayout: "opaque-stable-v1",
    algorithm: "AES-GCM", kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 10, salt: "c2FsdA" },
  };
  const fixture = runtimeFixture({
    remoteConfig: remote,
    localIndexRepoId: remote.repoId,
    localIndexPathLayout: "opaque-stable-v1",
    localIndexDeviceId: "original-device",
    cachedShard: true,
  });
  const config = selectV4RuntimeConfig(remote, "encrypted", remote.repoId);
  const load = async () => (
    fixture.runtime as unknown as { loadIndex(config: V4RemoteConfig): Promise<V4LocalIndex> }
  ).loadIndex(config);

  try {
    fixture.plugin.settings.vault = "original-device";
    const original = await load();
    assert.equal(original.deviceId, "original-device");
    assert.equal(original.remoteCommitSha, "remote");
    assert.equal(original.generation, 1);
    assert.equal(Object.values(original.shards.aa.records)[0].fileId, "legacy-file");

    fixture.plugin.settings.vault = "cloned-device";
    const cloned = await load();
    assert.equal(cloned.deviceId, "cloned-device",
      "copied local index must not retain another device's sync identity");
    assert.equal(cloned.remoteCommitSha, undefined,
      "the previous device's committed state is not proof for this device");
    assert.equal(cloned.generation, 0);
    assert.deepEqual(cloned.shardHashes, {});
    assert.deepEqual(cloned.shards, {});
    assert.equal(fixture.indexWrites, 0, "index rebind is in-memory until an ordinary Sync succeeds");
    assert.equal(fixture.storedDeviceId, "original-device", "old local index stays untouched until Sync");
    assert.equal(fixture.vaultLists, 0, "rebind never scans or mutates personal notes");
  } finally {
    fixture.runtime.dispose();
  }
});

test("v4 runtime rejects a remote repo identity mismatch before vault access or A-scoped index reuse", async () => {
  const remote: V4RemoteConfig = {
    formatVersion: V4_FORMAT_VERSION,
    mode: "encrypted",
    repoId: "a/r#main",
    pathLayout: "opaque-stable-v1",
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 10, salt: "c2FsdA" },
  };
  const fixture = runtimeFixture({ remoteConfig: remote, localIndexRepoId: "a/r#main", localIndexPathLayout: "opaque-stable-v1" });

  assert.equal(selectV4RuntimeConfig(remote, "encrypted", "b/r#main").repoId, "b/r#main");
  await fixture.runtime.manualSync();

  assert.match(fixture.runtime.progressSnapshot.errorMessage ?? "", /repository identity mismatch/iu);
  assert.equal(fixture.vaultLists, 0);
  fixture.runtime.dispose();
});

test("v4 file-history lookup rejects legacy encrypted layout before returning not synced", async () => {
  const remote: V4RemoteConfig = {
    formatVersion: V4_FORMAT_VERSION,
    mode: "encrypted",
    repoId: "b/r#main",
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 10, salt: "c2FsdA" },
  };
  const fixture = runtimeFixture({ remoteConfig: remote, localIndexRepoId: "b/r#main" });

  await assert.rejects(() => fixture.runtime.fileIdForPath("note.md"), /Force Push/iu);
  assert.equal(fixture.vaultLists, 0);
  fixture.runtime.dispose();
});

test("v4 runtime keyring cache reuses one derived keyring until credential generation changes", async () => {
  const fixture = plaintextRuntimeFixture()
  const runtime = fixture.runtime as unknown as {
    keyringForConfig(config: V4RemoteConfig, passphrase: string, signal?: AbortSignal): Promise<unknown>
    credentialsChanged(): void
  }
  const config: V4RemoteConfig = {
    formatVersion: 4,
    mode: "encrypted",
    repoId: "o/r#main",
    pathLayout: "opaque-stable-v1",
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    kdfParams: { iterations: 10, salt: "c2FsdA" },
  }
  const first = await runtime.keyringForConfig(config, "pass")
  const second = await runtime.keyringForConfig(config, "pass")
  assert.equal(first, second)
  runtime.credentialsChanged()
  const third = await runtime.keyringForConfig(config, "pass")
  assert.notEqual(first, third)
  fixture.runtime.dispose()
})

test("D427 a durable Settings Save refreshes open Sync Center history only after commit", async () => {
  const plugin = new FastSync();
  const previous = { ...DEFAULT_SETTINGS, githubOwner: "owner", githubRepo: "notes-old",
    githubBranch: "scratch", githubToken: "synthetic-token", githubTokenSecretId: "token-old" };
  plugin.settings = previous;
  const stored = new Map([["token-old", "synthetic-token"]]);
  const leaves: Array<{ view: V4SyncCenterView }> = [];
  plugin.app = {
    secretStorage: {
      getSecret(id: string) { return stored.get(id) ?? null; },
      setSecret(id: string, value: string) { stored.set(id, value); },
    },
    workspace: {
      getActiveFile: () => ({ path: "Note.md" }),
      getLeavesOfType(type: string) {
        assert.equal(type, V4_SYNC_CENTER_VIEW);
        return leaves;
      },
    },
  } as never;
  plugin.githubClient = { id: "old" } as never;
  let created = 0;
  plugin.v4Runtime = {
    credentialsChanged() {},
    subscribeProgress() { return () => {}; },
    get progressSnapshot() { return createIdleV4Progress(); },
    async createHistoryService() {
      const repo = plugin.settings.githubRepo;
      created++;
      return {
        async listCommits() {
          return { items: [{ sha: "aaaaaaaa", message: `Repo ${repo} history`, authoredAt: "", source: "plugin" as const }], hasMore: false };
        },
        async getCommitChanges() { return []; },
        async getFileVersions() { return []; },
      };
    },
  } as never;
  plugin.initGitHubClient = () => { plugin.githubClient = { id: plugin.settings.githubRepo } as never; };
  plugin.registerScheduledSync = () => {};
  plugin.updateRibbonIcon = () => {};
  let writeStarted = false;
  let finishWrite!: () => void;
  const writeBarrier = new Promise<void>(resolve => { finishWrite = resolve; });
  let written: unknown = null;
  plugin.saveData = async data => {
    writeStarted = true;
    await writeBarrier;
    written = data;
  };
  plugin.loadData = async () => written;
  const view = new V4SyncCenterView(new WorkspaceLeaf(plugin.app), plugin);
  leaves.push({ view });
  try {
    await view.onOpen();
    assert.match(view.contentEl.flattenText(), /Repo notes-old history/u);
    assert.equal(created, 1);
    const saving = plugin.saveSettings({ ...previous, githubRepo: "notes-new" });
    await waitForCondition(() => writeStarted, "Settings persistence in progress");
    assert.match(view.contentEl.flattenText(), /Repo notes-old history/u,
      "pending Save must not display an uncommitted remote target");
    assert.equal(created, 1);
    finishWrite();
    await saving;
    await waitForCondition(() => view.contentEl.flattenText().includes("Repo notes-new history"),
      "committed Settings refresh live Sync Center");
    assert.doesNotMatch(view.contentEl.flattenText(), /Repo notes-old history/u);
    assert.equal(created, 2);
  } finally {
    finishWrite();
    await view.onClose();
  }
});

test("D494 peer recovery binds only the exact recovered conflict copy identity after an open-editor block", async () => {
  for (const edited of [false, true]) {
    const github = new RuntimeMemoryGitHub()
    const source = plaintextRuntimeFixture("UI-smoke.md", github, "source")
    const peer = plaintextRuntimeFixture([], github, "peer")
    let open = false
    Object.assign(peer.plugin.app, { workspace: { iterateAllLeaves(callback: (leaf: unknown) => void) {
      if (open) callback({ view: { file: { path: "UI-smoke.md" } } })
    } } })
    const modify = (f: typeof source, value: string, mtime: number) => {
      const file = f.vaultFiles.find(candidate => candidate.path === "UI-smoke.md")
      assert.ok(file)
      const bytes = new TextEncoder().encode(value)
      f.contents.set(file.path, bytes)
      file.stat = { size: bytes.byteLength, mtime }
    }
    try {
      await source.runtime.forcePush()
      await peer.runtime.forcePull()
      modify(peer, "peer conflicting revision", 2)
      assert.equal((await peer.runtime.manualSync() as { status: string }).status, "completed")
      modify(source, "source conflicting revision", 3)
      assert.equal((await source.runtime.manualSync() as { status: string }).status, "completed")
      const head = github.ref?.sha
      const expected = [...source.contents].sort(([a], [b]) => a.localeCompare(b))
      assert.equal(expected.length, 2)
      open = true
      assert.equal((await peer.runtime.manualSync() as { status: string }).status, "failed")
      assert.match(peer.runtime.progressSnapshot.errorMessage ?? "", /UI-smoke\.md was changed on another device, but it is open here/u)
      assert.equal(new TextDecoder().decode(peer.contents.get("UI-smoke.md")), "peer conflicting revision")
      assert.equal(github.ref?.sha, head)
      const copyPath = expected.find(([path]) => path !== "UI-smoke.md")![0]
      assert.ok(peer.contents.has(copyPath), "first attempt must have completed the conflict-copy pull")
      const editedBytes = new TextEncoder().encode("user changed the recovered copy")
      if (edited) {
        peer.contents.set(copyPath, editedBytes)
        const copyFile = peer.vaultFiles.find(file => file.path === copyPath)!
        copyFile.stat = { size: editedBytes.byteLength, mtime: 4 }
      }
      open = false
      const result = await peer.runtime.manualSync() as { status: string }
      if (edited) {
        assert.equal(result.status, "completed", peer.runtime.progressSnapshot.errorMessage)
        assert.deepEqual(peer.contents.get(copyPath), editedBytes, "the user's edit stays in place")
        for (const [, bytes] of expected) assert.ok([...peer.contents.values()].some(value => Buffer.compare(value, bytes) === 0), "every synced version is kept")
        assert.equal((await source.runtime.manualSync() as { status: string }).status, "completed")
        assert.deepEqual([...source.contents].sort(([a], [b]) => a.localeCompare(b)), [...peer.contents].sort(([a], [b]) => a.localeCompare(b)))
        continue
      }
      assert.equal(result.status, "completed", peer.runtime.progressSnapshot.errorMessage)
      assert.deepEqual([...peer.contents].sort(([a], [b]) => a.localeCompare(b)), expected)
      assert.equal(github.ref?.sha, head)
      await peer.runtime.manualSync()
      assert.equal(peer.runtime.progressSnapshot.lifecycle, "no-change")
      assert.equal(github.ref?.sha, head)
    } finally {
      source.runtime.dispose()
      peer.runtime.dispose()
    }
  }
})

test("D502 a confirmed publication with lost response and unavailable readback reuses only exact new local identity", async () => {
  for (const edited of [false, true]) {
    const github = new RuntimeMemoryGitHub()
    const source = plaintextRuntimeFixture("base.md", github, "writer")
    const peer = plaintextRuntimeFixture([], github, "reader")
    try {
      assert.equal((await source.runtime.forcePush() as { status: string }).status, "completed")
      const previous = github.ref?.sha
      const note = new TextEncoder().encode("new locally published file")
      const path = "publication.md"
      const file = await source.plugin.app.vault.createBinary(path, note.buffer)
      file.stat = { size: note.byteLength, mtime: 2 }
      const update = github.updateGitRef.bind(github)
      const read = github.getGitRefOrNull.bind(github)
      let unavailable = false
      let updates = 0
      github.updateGitRef = async (sha, expected) => {
        updates++
        await update(sha, expected)
        unavailable = true
        throw Error("simulated lost successful CAS response")
      }
      github.getGitRefOrNull = async () => {
        if (unavailable) throw Error("simulated unavailable ref readback")
        return read()
      }
      assert.equal((await source.runtime.manualSync() as { status: string }).status, "failed")
      const candidate = github.ref?.sha
      assert.notEqual(candidate, previous)
      assert.equal(updates, 1)
      unavailable = false
      github.updateGitRef = async (sha, expected) => { updates++; await update(sha, expected) }
      const replacement = new TextEncoder().encode("edited after publication")
      if (edited) {
        source.contents.set(path, replacement)
        file.stat = { size: replacement.byteLength, mtime: 3 }
      }
      const recovered = await source.runtime.manualSync() as { status: string }
      if (edited) {
        // The published version is unproven as a base, so both versions are kept.
        assert.equal(recovered.status, "completed", source.runtime.progressSnapshot.errorMessage)
        assert.deepEqual(source.contents.get(path), replacement)
        assert.ok([...source.contents.values()].some(value => Buffer.compare(value, note) === 0))
        assert.equal((await peer.runtime.forcePull() as { status: string }).status, "completed")
        assert.deepEqual([...peer.contents].sort(), [...source.contents].sort())
      } else {
        assert.equal(recovered.status, "completed", source.runtime.progressSnapshot.errorMessage)
        assert.deepEqual(source.contents.get(path), note)
        assert.equal((await peer.runtime.forcePull() as { status: string }).status, "completed")
        assert.deepEqual(peer.contents.get(path), note)
        await source.runtime.manualSync()
        assert.equal(source.runtime.progressSnapshot.lifecycle, "no-change")
        assert.equal(github.ref?.sha, candidate)
      }
      assert.equal(updates, edited ? 2 : 1)
    } finally {
      source.runtime.dispose()
      peer.runtime.dispose()
    }
  }
})

test("D511 advanced HEAD recovery reuses only unchanged published create with proven ancestry", async () => {
  for (const variant of ["unchanged", "local-edited", "remote-edited", "unrelated-history"] as const) {
    const github = new RuntimeMemoryGitHub()
    const source = plaintextRuntimeFixture("base.md", github, "writer")
    const peer = plaintextRuntimeFixture([], github, "reader")
    try {
      assert.equal((await source.runtime.forcePush() as { status: string }).status, "completed")
      const previous = github.ref!.sha
      const path = "publication.md"
      const note = new TextEncoder().encode("new locally published file")
      const file = await source.plugin.app.vault.createBinary(path, note.buffer)
      file.stat = { size: note.byteLength, mtime: 2 }
      const update = github.updateGitRef.bind(github)
      const read = github.getGitRefOrNull.bind(github)
      let unavailable = false
      let updates = 0
      github.updateGitRef = async (sha, expected) => {
        updates++
        await update(sha, expected)
        unavailable = true
        throw Error("simulated lost successful CAS response")
      }
      github.getGitRefOrNull = async () => {
        if (unavailable) throw Error("simulated unavailable ref readback")
        return read()
      }
      assert.equal((await source.runtime.manualSync() as { status: string }).status, "failed")
      const candidate = github.ref!.sha
      assert.notEqual(candidate, previous)
      assert.equal(updates, 1)
      unavailable = false
      github.updateGitRef = async (sha, expected) => { updates++; await update(sha, expected) }
      assert.equal((await peer.runtime.forcePull() as { status: string }).status, "completed")
      assert.deepEqual(peer.contents.get(path), note)
      const peerBytes = new TextEncoder().encode("peer new note")
      const peerFile = await peer.plugin.app.vault.createBinary("peer.md", peerBytes.buffer)
      peerFile.stat = { size: peerBytes.byteLength, mtime: 3 }
      const replacement = new TextEncoder().encode("changed after publication")
      if (variant === "remote-edited") {
        peer.contents.set(path, replacement)
        peer.vaultFiles.find(item => item.path === path)!.stat = { size: replacement.byteLength, mtime: 4 }
      }
      assert.equal((await peer.runtime.manualSync() as { status: string }).status, "completed")
      const advanced = github.ref!.sha
      assert.notEqual(advanced, candidate)
      assert.deepEqual(github.commits.get(advanced)!.parents, [candidate])
      if (variant === "unrelated-history") {
        // Same remote record and bytes are not proof of this candidate's publication.
        github.commits.get(advanced)!.parents = [previous]
      }
      if (variant === "local-edited") {
        source.contents.set(path, replacement)
        file.stat = { size: replacement.byteLength, mtime: 4 }
      }
      const beforeUpdates = updates
      const beforeCommits = github.commits.size
      const result = await source.runtime.manualSync() as { status: string }
      if (variant === "unchanged") {
        assert.equal(result.status, "completed", source.runtime.progressSnapshot.errorMessage)
        assert.deepEqual(source.contents.get(path), note)
        assert.deepEqual(source.contents.get("peer.md"), peerBytes)
        assert.deepEqual([...source.contents.keys()].sort(), [...peer.contents.keys()].sort())
        await source.runtime.manualSync()
        assert.equal(source.runtime.progressSnapshot.lifecycle, "no-change")
      } else {
        // Without proof of a shared base, equal content needs nothing and different content keeps both.
        assert.equal(result.status, "completed", `${variant}: ${source.runtime.progressSnapshot.errorMessage}`)
        assert.deepEqual(source.contents.get(path), variant === "local-edited" ? replacement : note)
        for (const bytes of variant === "unrelated-history" ? [note] : [note, replacement]) {
          assert.ok([...source.contents.values()].some(value => Buffer.compare(value, bytes) === 0), variant)
        }
      }
      // Rewritten history gets one metadata-only commit; equal content still makes no copy.
      if (variant === "unrelated-history") assert.deepEqual([...source.contents.keys()].sort(), ["base.md", "peer.md", path])
      const added = variant === "unchanged" ? 0 : 1
      assert.equal(updates, beforeUpdates + added, variant)
      assert.equal(github.commits.size, beforeCommits + added, variant)
      if (variant === "unchanged") assert.equal(github.ref?.sha, advanced, variant)
    } finally {
      source.runtime.dispose()
      peer.runtime.dispose()
    }
  }
})

test("D491 two Runtime devices converge after failed upload and a queued edit during recovery", async () => {
  const github = new RuntimeMemoryGitHub()
  const writer = plaintextRuntimeFixture(["first.md", "second.md"], github, "writer")
  const reader = plaintextRuntimeFixture([], github, "reader")
  const coordinator = (writer.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
  const timers = new Map<number, () => void>()
  let timerId = 0
  Object.assign(coordinator, {
    schedule(callback: () => void) { const id = ++timerId; timers.set(id, callback); return id },
    cancel(id: number) { timers.delete(id) },
  })
  const fire = () => {
    const latest = [...timers.entries()].at(-1)
    assert.ok(latest)
    timers.delete(latest[0])
    latest[1]()
  }
  const modify = (path: string, content: string, mtime: number) => {
    const file = writer.vaultFiles.find(candidate => candidate.path === path)
    assert.ok(file)
    const bytes = new TextEncoder().encode(content)
    writer.contents.set(path, bytes)
    file.stat = { size: bytes.byteLength, mtime }
    writer.runtime.enqueueModify(path, mtime)
  }
  const textAt = (files: Map<string, Uint8Array>, path: string) => {
    const bytes = files.get(path)
    assert.ok(bytes, "missing " + path)
    return new TextDecoder().decode(bytes)
  }
  const entered = deferred<void>()
  const release = deferred<void>()
  try {
    assert.equal((await writer.runtime.forcePush() as { status: string }).status, "completed")
    assert.equal((await reader.runtime.forcePull() as { status: string }).status, "completed")
    const initialHead = github.ref?.sha
    modify("first.md", "first recovered edit", 2)
    // Only the user can restore access, so this failure pauses automatic Sync.
    github.createBlobOverride = async () => {
      delete github.createBlobOverride
      throw Object.assign(new Error("simulated denied upload"), { status: 403 })
    }
    fire()
    await coordinator.whenIdle()
    assert.equal(writer.runtime.progressSnapshot.lifecycle, "failed")
    assert.equal(coordinator.isAutomaticSyncPaused, true)
    assert.equal(coordinator.pendingCount, 1)
    assert.equal(github.ref?.sha, initialHead, "failed upload must not advance HEAD")
    assert.equal(textAt(github.files, "first.md"), "body")
    assert.equal((await writer.runtime.scheduledSync() as { status: string }).status, "skipped")

    const update = github.updateGitRef.bind(github)
    github.updateGitRef = async (sha, expected) => {
      entered.resolve()
      await release.promise
      await update(sha, expected)
    }
    const recovering = writer.runtime.manualSync()
    await Promise.race([entered.promise, recovering.then(() => {
      throw new Error("recovery completed before publication barrier")
    })])
    modify("second.md", "second edit during recovery", 3)
    fire()
    assert.equal(coordinator.pendingCount, 1)
    assert.equal(coordinator.isAutomaticSyncPaused, true)
    assert.equal(github.ref?.sha, initialHead)
    release.resolve()
    assert.equal((await recovering as { status: string }).status, "completed", writer.runtime.progressSnapshot.errorMessage)
    github.updateGitRef = update
    assert.equal(coordinator.isAutomaticSyncPaused, false)
    assert.equal(coordinator.pendingCount, 1)
    assert.equal(writer.runtime.progressSnapshot.lifecycle, "waiting")
    assert.equal(timers.size, 1, "expired timer must be rearmed without another local edit")
    assert.equal(textAt(github.files, "first.md"), "first recovered edit")
    assert.equal(textAt(github.files, "second.md"), "body")
    fire()
    await coordinator.whenIdle()
    assert.equal(writer.runtime.progressSnapshot.lifecycle, "success", writer.runtime.progressSnapshot.errorMessage)
    assert.equal(coordinator.pendingCount, 0)
    assert.equal(timers.size, 0)
    assert.equal((await reader.runtime.manualSync() as { status: string }).status, "completed")
    for (const [path, expected] of [["first.md", "first recovered edit"], ["second.md", "second edit during recovery"]] as const) {
      assert.equal(textAt(writer.contents, path), expected)
      assert.equal(textAt(github.files, path), expected)
      assert.equal(textAt(reader.contents, path), expected)
    }
    const convergedHead = github.ref?.sha
    for (const device of [writer, reader]) {
      assert.equal((await device.runtime.manualSync() as { status: string }).status, "completed")
      assert.equal(device.runtime.progressSnapshot.lifecycle, "no-change", device.runtime.progressSnapshot.errorMessage)
    }
    assert.equal(github.ref?.sha, convergedHead, "converged devices must not create redundant commits")
  } finally {
    release.resolve()
    writer.runtime.dispose()
    reader.runtime.dispose()
  }
})

test("D487 queued edits report the final Settings Save outcome and recover after Manual Sync", async () => {
  for (const committed of [false, true]) {
    const f = plaintextRuntimeFixture()
    try {
      await f.runtime.forcePush()
      const coordinator = (f.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
      f.runtime.enqueueModify("secret.md", 2)
      assert.equal(f.runtime.progressSnapshot.lifecycle, "waiting")
      f.runtime.settingsSaveStarted()
      assert.match(f.runtime.progressSnapshot.errorMessage ?? "", /during Settings Save/u)
      if (committed) Object.assign(f.plugin.settings, { githubToken: "another-token" })
      f.runtime.settingsSaveFinished(committed)
      assert.equal(coordinator.isAutomaticSyncPaused, true)
      assert.equal(coordinator.pendingCount, 1)
      assert.equal(f.runtime.progressSnapshot.lifecycle, "failed")
      assert.match(f.runtime.progressSnapshot.errorMessage ?? "", committed
        ? /after Settings Save/u : /Settings save did not complete/u)
      // Repairing Settings (or another failed Save) before Manual Sync must
      // replace the previous Settings warning with the latest outcome.
      f.runtime.settingsSaveStarted()
      f.runtime.settingsSaveFinished(!committed)
      assert.equal(coordinator.isAutomaticSyncPaused, true)
      assert.equal(coordinator.pendingCount, 1)
      assert.match(f.runtime.progressSnapshot.errorMessage ?? "", committed
        ? /Settings save did not complete/u : /after Settings Save/u)
      assert.equal((await f.runtime.scheduledSync() as { status: string }).status, "skipped")
      assert.equal((await f.runtime.manualSync() as { status: string }).status, "completed")
      assert.equal(coordinator.isAutomaticSyncPaused, false)
      assert.equal(coordinator.pendingCount, 0)
      assert.notEqual(f.runtime.progressSnapshot.lifecycle, "failed")
      f.runtime.enqueueModify("secret.md", 3)
      assert.equal(f.runtime.progressSnapshot.lifecycle, "waiting")
    } finally {
      f.runtime.dispose()
    }
  }
})

test("D486 failed Settings Save without pending local changes publishes Auto-Sync paused status", async () => {
  const f = plaintextRuntimeFixture()
  try {
    const coordinator = (f.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
    assert.equal(f.runtime.progressSnapshot.lifecycle, "idle")
    assert.equal(coordinator.pendingCount, 0)
    f.runtime.settingsSaveStarted()
    f.runtime.settingsSaveFinished(false)
    assert.equal(coordinator.isAutomaticSyncPaused, true)
    assert.equal(f.runtime.progressSnapshot.lifecycle, "failed",
      "the status bar and Sync Center must not still show the previous idle/success after uncertain Save")
    assert.match(f.runtime.progressSnapshot.errorMessage ?? "", /Settings save|Automatic Sync paused/iu)
    assert.equal((await f.runtime.scheduledSync() as { status: string }).status, "skipped")
  } finally {
    f.runtime.dispose()
  }
})

test("D486 a pre-Save in-flight Sync finishing later cannot leave a green success while Auto-Sync is paused", async () => {
  const f = plaintextRuntimeFixture()
  const coordinator = (f.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  try {
    // Drive the real runtime progress store, while preventing any remote I/O.
    const progress = (f.runtime as unknown as { progressStore: V4ProgressStore }).progressStore
    const execute = (coordinator as unknown as {
      options: { execute: (request: V4SyncRequest, changes: V4QueuedChange[], signal: AbortSignal) => Promise<{ changedFiles: number }> }
    }).options
    execute.execute = async () => {
      progress.beginRun({ operation: "normal", trigger: "manual", phase: "checking-remote" })
      await gate
      progress.finish("success")
      return { changedFiles: 0 }
    }
    const oldRun = f.runtime.manualSync()
    assert.equal(coordinator.isSyncing, true)
    f.runtime.settingsSaveStarted()
    Object.assign(f.plugin.settings, { githubToken: "another-token" })
    f.runtime.settingsSaveFinished(true)
    assert.equal(coordinator.isAutomaticSyncPaused, true)
    release()
    await oldRun
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(coordinator.isAutomaticSyncPaused, true)
    assert.equal(f.runtime.progressSnapshot.lifecycle, "failed",
      "the pre-save run's success cannot mask a still-paused automatic synchronizer")
    assert.match(f.runtime.progressSnapshot.errorMessage ?? "", /Manual Sync|Settings Save/iu)
  } finally {
    release()
    f.runtime.dispose()
  }
})

test("D486 idle successful Save keeps Auto-Sync ready and earlier real Sync failures remain visible", () => {
  const clean = plaintextRuntimeFixture()
  const failed = plaintextRuntimeFixture()
  try {
    const cleanCoordinator = (clean.runtime as unknown as { coordinator: V4SyncCoordinator }).coordinator
    clean.runtime.settingsSaveStarted()
    clean.runtime.settingsSaveFinished(true)
    assert.equal(cleanCoordinator.isAutomaticSyncPaused, false)
    assert.equal(clean.runtime.progressSnapshot.lifecycle, "idle",
      "a clean committed Settings Save must not invent a failure")

    const progress = (failed.runtime as unknown as { progressStore: V4ProgressStore }).progressStore
    progress.beginRun({ operation: "normal", trigger: "manual", phase: "uploading" })
    progress.finish("failed", { errorMessage: "Prior remote publication outcome unknown" })
    failed.runtime.settingsSaveStarted()
    failed.runtime.settingsSaveFinished(false)
    assert.equal(failed.runtime.progressSnapshot.lifecycle, "failed")
    assert.equal(failed.runtime.progressSnapshot.errorMessage,
      "Prior remote publication outcome unknown",
      "a Settings warning must never erase evidence of the more serious previous Sync failure")
    assert.equal(failed.runtime.progressSnapshot.failurePhase, "uploading")
  } finally {
    clean.runtime.dispose()
    failed.runtime.dispose()
  }
})

test("main settings save invalidates the runtime credential generation before future sync work", async () => {
  const source = await readFile("src/main.ts", "utf8")
  assert.match(source, /async saveSettings\([^)]*\)[\s\S]*?v4Runtime\?\.credentialsChanged\(\)/u)
})
