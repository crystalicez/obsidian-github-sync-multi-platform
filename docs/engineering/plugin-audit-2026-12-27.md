# Whole-plugin audit: redundant work and architecture — 2026-12-27

Two independent reviewers read the code at `63642c2`: one for repeated work at run time, one for structure. The review itself changed no code; the five "Fix first" items were fixed afterwards, see "Fixed". "Checked" says how each claim was confirmed afterwards; everything else is the reviewers' measurement or estimate.

## Fix first

| # | Problem | Evidence | Checked | Effort |
|---|---|---|---|---|
| 1 | Received files are read and hashed again on every full scan (startup, manual no-op, scheduled sync). The index stores the uploader's mtime (`sync-session.ts` `replaceIndex`), and the local file gets another one. | Real Obsidian, 1,003 received files: every no-op read all 1,003; the uploader read 1. | Real Obsidian | S–M |
| 2 | Every commit adds a history journal file that nothing deletes. A receiving device refuses a truncated recursive tree (`assertV4CompleteRecursiveGitTree`), and Force Push/Pull use the same check. | GitHub documents 100,000 entries / 7 MB. Estimated limit: roughly 12,000–13,000 syncs. On S3, 202 of 202 journals survived a cleanup in a simulation. | Code, GitHub docs | M |
| 3 | One local index and one passphrase slot serve both providers. Switching away and back resurrects deleted notes and makes conflict copies; saving another passphrase erases the old one. | Reproduced between two S3 folders in a simulation. | Code | S + M |
| 4 | Encrypted GitHub receive decrypts and parses a whole pack once per file in it (`storage-codec.ts` `read`). | 1,000 notes of 8 KB: 13.5 s encrypted, 0.7 s plaintext. | Code | S |
| 5 | Each vault event recounts the whole pending queue (`coordinator.pendingCount`). | UI thread: 1,000 events 0.7 s, 4,000 events 11.1 s. | Code | S |

## Fixed

1. **Received files.** A local index shard has an optional `localStats`: the file's time on this device plus the start of the content hash verified with it. It stays on the device and is outside `contentDigest`, because earlier versions would otherwise discard the index. On desktop the time comes from `commitStage`, read before its final hash check, so nothing is read again. On mobile a received file is read once more, by the next full scan. A stored time counts only for the same content hash.
2. **History journals.** A commit removes the journals before it; history reads each one at its own commit. `V4RemoteHead.journalPages` names the paths to delete without listing the tree. It is trusted only when the base commit is the plugin's own, because GitHub rejects deleting a missing path and somebody may have removed journals on github.com. Otherwise the folder is listed, and at most 2,000 are removed per commit. A tree that GitHub already truncates must first be synced from the device that synced last.
3. **Separate storages.** The index of the storage not in use is set aside under `github-sync-v4-index-other/<hash of the repository ID>`. Object storage has its own passphrase (`s3EncryptionPassphrase`); `encryptionMode` and `encryptionPassphrase` belong to GitHub, and `withActiveEncryption` picks the right ones. Preview installations keep their passphrase: a missing `s3EncryptionPassphraseSecretId` means it still has to be copied.
4. **Packs.** The codec keeps the last decoded pack.
5. **Pending count.** Edits and deletions are counted by path as they arrive. With renames or folder operations, a queue over 200 is recounted after growing 5%, so the number shown can briefly be that much too low; the queue itself is exact.

Real Obsidian, simulated server, 1,000 notes, one run before and one after: files read by the second device's no-op 1,003 -> 0, edit on that device 2.5 s -> 0.75 s, first sync of the second device unchanged (18.9 s and 18.3 s). That last step varied from 12 to 100 s between runs; the next section explains why. Not run: real GitHub, Android.

## First sync of a second device

Two causes, both on the device itself:

- **A minimised or covered Obsidian window.** Electron slows it down: an awaited file call took 0.12 ms in a visible window and 0.6-1.6 ms in a minimised one, `setTimeout(0)` 3 ms and 650 ms. Synchronous calls and calls started together were not affected. `pauseBackgroundThrottling` (`src/lib/v4/background-throttling.ts`) turns this off while a sync runs and then restores it. `electronWindow` is not documented by Obsidian; without it nothing changes.
- **Writing one file at a time with repeated checks.** Each file had about ten path checks that resolved every folder again. One synchronous check now resolves only the last existing component, and it still runs immediately before each rename. Desktop writes up to 8 independent new files together; replaced and deleted files, and names that overlap, stay one at a time and in order. The recovery journal is no longer read back before each save, and index shards are written 8 at a time with the header last.

Also fixed: a note created between the first check and the rename of a received file would have been replaced; the target is now checked again right before the rename.

Real Obsidian, simulated server, 1,000 notes, two runs each, alternating:

| Window | Before | After |
|---|---|---|
| Visible | 13.8 s, 13.5 s | 9.0 s, 8.9 s |
| Minimised | 11.9 s, 100.2 s | 10.6 s, 7.6 s |

Compare versions only with a fixed window state. Earlier timings in this and the storage document did not control it.

## Needs the owner's decision: re-encryption

109 of the source files and 26,297 of about 46,000 lines are `reencryption-*`. Nothing in `src` starts a migration; the callers are tests and two disposable-vault scripts. Users only see a preview wizard and four recovery commands. No released tag contains any of it. The reviewer measured 427 KB of the 862 KB bundle, and 396 KB in total with it removed except for the sync fence check. `docs/release-gates/reencryption-wizard.json` forbids a release without it, an explicit earlier owner decision. S3 does not need it to change a passphrase, though a new passphrase does not protect data whose key was already copied.

If removed: tag the current commit first, keep a check that stops sync when fence or route files exist, and change the release policy together with it.

## Later

- **GitHub first upload:** one blob request per file, one second apart: 1,255 requests, at least 21 minutes, for 1,000 plaintext notes. `Create a tree` accepts inline `content`; its size limit is not documented.
- **Recovery journal** still grows quadratically: about 300 MB written while receiving 6,000 files.
- **Current-file history** on S3: 1,266 requests for 71 commits, repeated after each sync while the panel is open, even one without changes.
- **Large received file on desktop** is read about nine times when it replaces an old one (read from code). The most delicate item; needs crash tests.
- **Every sync** reloads the whole index and re-imports the HMAC key per record: 1.0–1.5 s CPU at 5,000 files.
- **GitHub** re-reads the ref and config within a run and uploads an unchanged config.
- **GitHub rules inside the shared engine:** `V4SyncSession.sync()` is about 1,030 lines. Move ancestry checks and packing into a GitHub part without changing them.
- **GitHub wording** is shown to S3 users, and the 5-second delay after an edit is not configurable.
- **`HANDOFF-NEXT-SESSION.md`** is 1.7 MB, too large to read at every session start.

## Ruled out

- Received files starting a second automatic sync: not reproduced in one real Obsidian run (one run, nothing pending 12 seconds later).
- GitHub packs being downloaded once per file: the encrypted bytes are cached.

## Keep as is

S3 storage format, chunking and cleanup limits; the shared planner, conflict handling and recovery journal; `platform-io.ts`; path, open-editor and force-confirmation checks. Do not rewrite the engine around a new snapshot interface.
