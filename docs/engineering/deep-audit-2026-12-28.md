# Deep audit, 2026-12-28

Six reviewers examined commit `529dadb` separately: security, sync engine, S3 storage, performance and architecture, UI/UX, and lifecycle/release/tests. No code was changed.

**Result: do not use this version with a real vault yet.** Group A loses notes in ordinary use.

**Evidence.** Reproductions ran the real sync runtime on real Windows files or an in-memory vault, against the simulated S3 server. **R** = rerun, or read in the code, a second time by the coordinating session. Items without R come from one reviewer. The scripts are in `.tmp/audit/` on the owner's computer only (git-ignored); turn each into a regression test with its fix.

"Lost everywhere" means moved to Obsidian's trash on every device, or permanently deleted if that is the trash setting. S3 history keeps old versions, but the UI can restore only Markdown (E1).

## A. Notes lost or damaged: fix first

| | What the user does | What happens | Where | Fix |
|---|---|---|---|---|
| A1 R | Changes only upper/lower case in a note's name | The receiver trashes the note, then deletes it everywhere. Folder renames fail similarly | `recovery-store.ts` `perform` | Real rename when names differ only by case or Unicode form |
| A2 R | Removes an ignore rule | Files missing here are deleted everywhere; old copies here overwrite newer edits | `sync-session.ts:753` | Records that were out of scope at the last sync are not a base |
| A3 R | Deletes a note and gives an identical copy its name | Lost everywhere, 5 of 8 | `sync-session.ts:1893` | Order changes within a batch; never trash a path that the batch writes |
| A4 R | Deletes a file on a new device before its first completed sync | The remote file is deleted, although this device never had it | `sync-session.ts:687` | Honour queued deletions only after a completed sync with this repository |
| A5 R | Keeps the vault in OneDrive, Syncthing or similar | The index arrives on another computer before the notes: new notes are deleted, new text is replaced by old | `runtime.ts:2530` | Bind the index to an installation ID outside the vault; otherwise start without a base |
| A6 R | Receives a rename while the note is open or locked, then uses Force Pull | Sync stops permanently; Force Pull loses the note everywhere | `sync-session.ts:2021` | Adopt the remote identity of a file renamed onto that path |
| A7 R | Uses the "merge" conflict policy (not the default) | Lines inserted directly above lines that another device replaced are lost, and the replaced lines come back | `conflicts.ts:44` | Apply the replacement before the insertion |
| A8 R | Many files are missing at startup | Deleted everywhere without a question. The guard is off by default and offers no "allow once" | `setting.tsx:145` | Ask before large deletions by default; on desktop check the disk |
| A9 R | Windows: anyone who can push to a plaintext GitHub repository adds `.Obsidian/plugins/…` | Plugin code is written although config sync is off, so it can run at the next start. Encrypted remotes need the passphrase first (not run). `OBSIDI~1` works on some drives | `scope.ts:32`, `platform-io.ts` | Compare protected folders case-insensitively, and compare the real path before writing |

## B. Sync stops or needs help in normal use

| | Problem | Where | Fix |
|---|---|---|---|
| B1 R | One failure, such as one offline moment, stops automatic sync until a manual sync or restart. The notice does not say so | `sync-coordinator.ts:286, 383` | Retry with increasing delay when nothing was published; keep the pause for other errors |
| B2 R | A changes a note that B once received, B edits another: B's sync fails every first time (10 of 10), then B1 applies. Older than the 2026-12-27 fixes | `sync-session.ts:1601` | Use `verifiedStat` there |
| B3 R | Swapping two names, or renaming a note and reusing its old name, stops the receiver permanently | as A3 | as A3 |
| B4 R | One name over 255 UTF-8 bytes (about 84 Thai characters) stops the whole vault; an ignore rule does not help | `paths.ts:7`, `scope.ts:33` | Apply ignore rules first; skip and list such names |
| B5 R | A folder replaced by a file of the same name stops the receiver | `platform-io.ts` | Remove the emptied folder first |
| B6 | One locked file (`EBUSY`) stops everything after it. A linked folder stops all sync | `platform-io.ts` | Retry briefly, then skip and report |
| B7 R | Edits made while "sync on local change" is off can be missed until a sync with an empty queue or a restart | `sync-coordinator.ts` | Queue a rescan when it is turned on |

## C. Storage copy missing or broken

| | Problem | Where | Fix |
|---|---|---|---|
| C1 R | An upload longer than 6 hours (about 27 GB at 10 Mbit/s) never completes; each attempt resends nearly everything and storage grows | `snapshot-repository.ts:38, 395` | Publish in steps of about 1 GB. Do not raise the limit |
| C2 R | Storage emptied or recreated while Obsidian is open is not noticed: "completed" is reported, then every device fails, Force Push too | `snapshot-repository.ts:202` | Probe with `list(heads/, 1)`; check `repoId` before publishing |
| C3 R | A lost pack cannot be repaired: Force Push reports success and new devices receive nothing | `snapshot-repository.ts:288` | Force Push lists objects once and does not trust missing packs |
| C4 R | An interrupted first download starts again from zero, and killing Obsidian leaves its temporary files forever (90-122 MB in the tests) | `sync-session.ts:1882` | Apply in batches; delete stages that no journal names, never backups |
| C5 | Two vaults with the default folder name merge silently (found by two reviewers) | `setting.tsx:127` | Default to the vault name; confirm before joining non-empty storage |
| C6 | Full storage blocks cleanup, because the preview first uploads a clock object | `retention.ts:44` | Fall back to the newest listed time |
| C7 | No request timeout: a request that never settles keeps sync busy | `object-store/settings.ts:24` | Timeout by size; a timed-out create stays "unknown" |
| C8 | Folder prefixes containing a space may fail on strict servers | `s3-store.ts:158` | Send `%20`, not `+` |

## D. Settings and secrets

| | Problem | Where | Fix |
|---|---|---|---|
| D1 R | One failed read of `data.json` replaces all settings with defaults. Obsidian returns `undefined` for an unreadable file and `null` for a missing one | `main.ts:607` | On `undefined` write nothing, stop sync, tell the user |
| D2 R | A failed settings write is reported as saved and the old secrets are cleared. Obsidian's `writeJson` never rejects | `main.ts:793` | Read back before clearing secrets |
| D3 | S3 accepts any passphrase, typed once, and no screen can change it | `setting.tsx` | Type twice, minimum length, offer a generated one. Do this before real vaults exist |
| D4 | One invalid saved field removes the Settings page | `main.ts` | Repair only that field and name it |
| D5 | Sharing `data.json` between devices makes them invalidate each other's credentials | `main.ts` | Keep secret IDs and device ID outside the vault |
| D6 | Plaintext GitHub sync does not warn that a repository is public | `github-api.ts:389` | Read `private`, warn and confirm |

## E. UI/UX

- **E1 R** Only Markdown up to 5 MiB can be restored, although Settings says versions "always stay restorable". Add "Save this version as a copy" for every type.
- **E2 R** The error text in Sync Center has the same colour as its background.
- **E3** Closing Settings discards unsaved fields without a warning; **Test storage** scrolls its own result out of view.
- **E4** Sync Center is not usable at sidebar width, and every automatic sync closes the open version.
- **E5 R (code)** The `.obsidian`, bookmarks and plugins switches do nothing: `vault.getFiles()` leaves out dot folders. Hidden files that arrive from GitHub are deleted from it after a restart. Hide the switches and exclude hidden paths until this is a real feature. Not yet confirmed in real Obsidian.
- **E6** Force Push/Pull cannot be used by keyboard, unlock with one click and do not show how many files change.
- **E7** No cancel or pause. "Always ask" conflicts show no dates, sizes or comparison; Cancel fails the whole sync.
- **E8** GitHub wording for S3 users, raw commit names and UTC times.
- **E9** `src/styles.scss` and `styles.css` have diverged; building the first would restyle images in users' notes.
- **E10** Power users miss: preview of pending changes, transfer limits, delay after an edit, search history by file including deleted files, setup transfer to a second device.

## F. Performance and structure

- **F1 R** Renaming a folder in Obsidian is sent as delete plus create for each file: Obsidian reports the folder, then each file, and the second event discards the identity. A 60 MB folder was downloaded again by the other device, and file history breaks. Drop renames that the folder event already implies (`sync-coordinator.ts:55`).
- **F2** Recovery journal: 266 MB written for 5,000 received files, 4.2 GB for 20,000. A batch of `max(50, count / 40)` gave 434 MB at 20,000. Needs the crash tests.
- **F3** A full desktop scan takes 5.4-9.6 s for 20,000 files; checking each folder once per pass took 1.4-1.6 s.
- **F4** Keeping the imported HMAC key saves about 1.3 s per edit at 20,000 files.
- **F5** Index growth on S3: about 45 KB per one-note edit at 1,500 notes, so frequent sync of a large vault can fill 1 GB within 30 days (estimate).
- **F6** Dead files: `conflict-review.ts`, `file-overview.ts`, `helps.ts` (341 lines, only tests use them).
- **F7** Tests: 7 of 9 deliberate faults in main, settings and runtime went unnoticed, for example ignored delete and rename events, because the stubs skip vault events and Settings fields. Most session tests also run without the recovery journal, which real use always has. Automatic S3 sync has no end-to-end test.

## Checked and sound

- Storage providers and bucket-key holders cannot read or forge notes without the passphrase. They can see exact sizes of small notes.
- Secrets stay out of `data.json`, logs and errors. Remote text is not rendered as HTML.
- Cleanup's time limits and deletion order, a device returning after 70 days, two Obsidian windows on one vault, and reloading the plugin during a sync.
- The 2026-12-28 changes (grouped new files, journal cache, index order): no fault found.
- No idle timers; a sync without changes costs one request; startup cost is small.

**Not checked:** Android, macOS, iOS, real GitHub, R2, real OneDrive or Syncthing, real sleep and wake, screen readers, inside of the re-encryption code. The single failure of `files-11-of-12` is still unexplained.

## Order of work

1. **A1-A9**, together with B2, B3 and B5, which share the same code. Add a randomised three-device test with renames, case changes, folders, crashes and scope changes.
2. **B1, B4, B6, D1, D2.** Small changes with a large effect on daily use.
3. **C1 and C4** in one change (work in batches), then C2, C3 and the smaller C items, C5 and D3 before the first real vault is created.
4. **E1-E5**, then the rest of E and F.

The owner decision about the re-encryption code is unchanged and blocks none of this.

## Fix status when the owner paused the work (2026-12-28 03:10)

The owner ordered: one agent fixes each group, another agent audits each fix. Nothing is merged or pushed; `spike/2026-12-27-r2-object-store` still has none of the fixes. All branches start at `cb053b3` and exist only on the owner's computer, in `.worktrees/fix-<name>`. Shared instructions: `.tmp/audit/FIX-BRIEF.md` and `AUDIT-BRIEF.md` in the `r2-spike` worktree.

| Branch `fix/2026-12-28-…` | Findings | State |
|---|---|---|
| `engine` | A1-A9, B2-B6, E5 (engine) | First round nearly done at `004a9cc`, with uncommitted edits in `sync-session.ts` and `desktop-files.test.ts`. No report yet, not audited |
| `daily` | B1, B7, D1, D2, D4-D6, F1, F4, F7 | Audited: not mergeable. Second round at `b71947f`, with uncommitted edits in `main.ts` and `settings-file.test.ts` |
| `storage` | C2, C3, C5-C8, F5, storage side of C1 | First round done at `c490ac6`. Its audit was stopped without a report |
| `ui` | E1-E10, D3, C5 (UI), F6 | Audited: not mergeable. Second round committed up to `189ce4b`; no report yet |

**Audit of `daily`, first round** (reproductions in `fix-daily/.tmp/reaudit/`): every unclassified error was retried forever, downloading 125 MB each time when an object was missing; a remote edit to an open note still paused automatic sync; an unreadable `data.json` still counted as a new installation when `exists()` returned false; `s3AccessKeyId` was missing from the per-device values; a running device overwrote settings written by another, including an ignore rule; some deliberate faults still passed the tests.

**Audit of `ui`, first round** (reproductions in `fix-ui/.tmp/reaudit/`): stopping Force Pull only postponed it to the next start, which removed local notes; Stop during Force Push claimed that files were safe after storage was replaced; "do the same for all" was reused for files never shown; large commits, one-sided comparisons, and a generated passphrase that disappeared. Decision for Force Pull: Stop works only until the first local change.

**Open questions**
- `runtime-random.test.ts` with seeds 123, 125, 149 (sync keeps failing) and **159 (devices differ although every sync succeeded)** also fails on `cb053b3`. Cause unknown; given to `engine`.
- Force Push now downloads everything stored in order to verify it. Consider a cheaper check for large vaults.
- Receiving a renamed file downloads it again (second half of F1); given to `engine`.

**To continue**
1. Finish and commit `engine`, `daily` and `ui`. Check the uncommitted edits before trusting them.
2. Audit `engine` and `storage`, then the second rounds of `daily` and `ui`; fix and repeat until each is mergeable.
3. Merge in the order engine, storage, daily, ui. About ten files conflict. Keep one `describeVault` and one folder-name helper; `cancelled` must not trigger automatic retry; the UI fixer's `saveDraft()` must show `SettingsFileError`.
4. C1 and C4 (work in batches), F2 and F3, with their own audit.
5. Whole suite, real Obsidian, real Supabase.
