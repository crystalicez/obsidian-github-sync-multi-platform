# Fixing the deep audit: handoff for the next session

Paused by the owner on 2026-12-28 at 16:06 +07:00. This page is enough to continue from another session or computer. Findings A1 to F7 are described in [deep-audit-2026-12-28.md](deep-audit-2026-12-28.md).

**The plugin must not be used with a real vault yet.** The main branch `spike/2026-12-27-r2-object-store` contains none of the fixes.

## What the owner ordered

- "Send each group to a sub agent to fix, and have another sub agent audit each group in depth." Repeat until the auditor finds nothing that matters, then merge, test everything, document and push.
- Goals: fast, light on resources, good UI/UX, full control for power users. S3-compatible storage (Supabase first) is the main provider and GitHub stays an option. There are many large files. Test on **desktop only**; Android and R2 are postponed.
- The owner writes Thai and wants plain answers in Thai.
- Resume only when the owner asks. Nothing runs by itself; no timer is set.

## State of each branch

All start at `cb053b3`. No branch has uncommitted changes.

| Branch | Group | State |
|---|---|---|
| `fix/2026-12-28-engine` at `6251e6f` | A1-A9, B2-B6, E5 (engine), F1 (receiving side) | Fixed by its author, final report missing. **Never audited** |
| `fix/2026-12-28-storage` at `67cae8d` | C2, C3, C5-C8, F5, storage side of C1 | `1b6d3ed` audited twice. The last commit is **unfinished and untested**; see below |
| `fix/2026-12-28-daily` at `54af04d` | B1, B7, D1-D6, F1 (sending side), F4, F7, plus the whole `ui` branch | Audited and accepted, both merged and tested together |
| `fix/2026-12-28-ui` at `09a2cb7` | E1-E10, D3, C5 (UI), F6 | Audited and accepted. Already contained in `daily` |

On the owner's computer the branches are checked out in `.worktrees/fix-<name>`, with dependencies installed.

## Next steps, in this order

1. **Finish `storage`.** Review and test `67cae8d`. Its three goals:
   - Slow uploads must not be taken for dead. At `1b6d3ed`, six parallel uploads can occupy all six connections that a desktop opens per server, so the small connection test waits behind them and everything is cut off (in simulation below about 2 Mbit/s with 48 MiB or more waiting). Each retry sent everything again: 172 MiB stored for a 64 MiB vault.
   - Required: a first sync of 64 MiB completes at 1 and at 0.5 Mbit/s without sending stored content again, and a dead connection ends within a few minutes. When that conflicts, prefer waiting, because the user can stop. At `1b6d3ed`, 3 of 4 tries at 1 Mbit/s failed even with five uploads; the cause was not found.
   - A half-written `.conflict-local-` copy is recognised by its hash (`replaced-storage.ts`), and damage found by an interrupted Force Push is reported.
   - Reproductions: `fix-storage/.tmp/reaudit/` `pool.ts`, `queue2.ts up 2`, `crash2.ts`, `reports.ts`; run with `node .tmp/reaudit/run.mjs <name>`.
2. **Audit `engine`** with a fresh agent, then fix and repeat. Questions that still need an answer:
   - Can a local file with the size and time of the remote record, but other content, be skipped (restore from backup, copy between computers)?
   - Is the storage group's change that ends recovery receipts of replaced storage (`replaced-storage.ts`, `runtime.ts`, `recovery-store.ts`) safe together with these changes?
   - Force Pull that failed half way, then Force Push or Sync now (`709e9b4`): reproductions `fix-ui/.tmp/reaudit/t14.ts` and `t10.ts`.
   - Run the V4 test files without a recorded result (see Evidence).
   - Rerun `reencryption-installed-rehearsal`. In the last run on a very busy computer D412 hit its 400 s limit and D414 failed with "GitHub transport request failed". Both passed earlier the same day; the cause is not established.
3. **Merge** `engine`, then `storage`, then `daily` into the spike branch. Conflicts are listed below.
4. **After the merge**
   - Use neutral wording: notices still start with "GitHub Sync:" for S3 users (`main.ts`, `runtime.ts`, `sync-coordinator.ts`, `sync-session.ts`). Remove the prefix from command names, because Obsidian already shows the plugin name. Keep re-encryption texts, which concern GitHub only.
   - Add a button for the full storage check: `runtime.checkStorage({ signal, onProgress })` exists in `storage`.
   - Pass "limits which files sync" and "stopped" texts through one review in real Obsidian.
5. **Large files, by a new fixer and a separate auditor:** C1 and C4 (upload and receive in steps, publish in between), F2 (journal batch size) and F3 (folder checks per scan). `storage` offers `remote.publishDue`. One file that needs more than 6 h still cannot finish.
6. **Full checks:** whole suite, all type checks, build, metadata, package, `reencryption-destination-exact-commit` in full (58 of 190 were seen on `daily`), real Obsidian on the simulated server and on Supabase, and `node poc/r2-spike/run.mjs --cleanup=simulate`.
7. Update this page, `deep-audit-2026-12-28.md`, README if needed and `HANDOFF-NEXT-SESSION.md`; push; then remove the four worktrees and branches.

Separately, when the owner says so ("ลบต่อ"): the second half of the real deletion test on Supabase, any time after 2026-12-29 01:08:28 +07:00. The command is in the HANDOFF. A folder started with the old code can be finished with the new code (simulated server only).

## Merge notes

Trial merges show these conflicts:

- `engine` with `storage`: `runtime.ts` (7 places) and `sync-session.ts` (1). Combine both sides. Keep `engine`'s recovery namespace `opened.owner ?? config.repoId`, and keep `previousShardStates` after the receipt is loaded.
- `daily` with `engine`: `paths.ts`, `runtime.ts`, `tests/v4/main-ui-sync-errors.test.ts`.
- `daily` with `storage`: `envelope.ts`, `object-store-remote.ts`, `s3-store.ts`, `settings.ts`, `remote-client.ts`, `runtime.ts`, `sync-session.ts`, `tests/object-store/s3-store.test.ts`. Take `storage`'s `settings.ts` and `describeVault`; keep one folder-name helper; keep `daily`'s `ObjectStoreUnreachableError` and its classification of errors.
- Keep `beginFinishing()` directly before the Force Pull recovery plan is saved and before `publish-intent`.
- A stopped sync (`cancelled`) must never repeat by itself.
- `engine` and `storage` belong together: `storage` alone lost an edit in 4 of 32 random runs with replaced storage, and none with `engine`. `ui` alone sometimes fails once with "local target changed"; `engine` fixes that.

## Evidence so far

| Branch | Checks |
|---|---|
| `engine` | At `6251e6f`: 200 seeds of three desktops with crashes and network errors (11-210) and 181 seeds of `runtime-random` (80, 100-219, 300-359) passed. Type checks, object-store, recovery, model and resource tests passed. Of the 152 V4 test files, sorted by name, 1-60 passed and 61-90 passed except the two re-encryption tests above. **91-152 have no recorded result.** `reencryption-destination-exact-commit`: 67 passed, none failed, then stopped |
| `storage` | At `1b6d3ed`: `storage-changes` 39/39, `s3-store` 15/15, `retention` and `chunking` with 4 seeds each, 33 kill points per kind of replaced storage. At `67cae8d`: type checks only |
| `daily` with `ui` | At `54af04d`: three type checks and the tests of all touched files. Real Obsidian only for `ui` before the merge |

The whole suite has not run on any fix branch, and nothing was tested on real Supabase or GitHub with these changes. Runtime seeds 123, 125, 149 and 159 failed at `cb053b3` because the simulated devices shared file times; `storage` fixes that test helper.

## Decisions made during the work

- **Force Pull:** Stop works until the first local file changes; then the run finishes. A failed one is not finished by Force Push or a normal sync. After a crash, the next start may finish it.
- **Force Push:** Stop works until just before the publish request. It checks stored objects by their listed sizes and reads only metadata and suspect objects. A full check is separate.
- **Automatic retry:** without limit for connection errors, 429/5xx, wrong clock, lost races and local changes. Anything else gets 3 attempts and then pauses. After 16 MiB or more was transferred, the wait is 15 minutes.
- **Settings changed on another device:** values that would send more files, or change the storage, are used only after the user agrees in Settings. Stricter values apply at once, with one notice.
- **New storage vaults:** the passphrase is typed twice. One that opens an existing vault is always accepted.
- **Storage format:** new repositories use config version 2 (compressed index); older plugin versions refuse them. Existing repositories keep the first format.

Known limits that were accepted: other files wait while a note that must be replaced stays open; an ignore rule added during a sync applies from the next one; on phones an unreachable settings file can look like a new installation (postponed with Android).

**Open owner decision, do not act on it:** removing the unreachable re-encryption code.

## Instructions for fixers and auditors

- One worktree and branch per fixer. Never edit another worktree, use `git stash`, or touch `reencryption-*` files. Never open `.env*` files or use real services; use the simulated server. The coordinator merges, writes documents and pushes.
- For each finding: first a test that fails, then the smallest correct fix. When unsure, keep the user's data and stop with a clear message.
- The auditor did not write the change, assumes that the tests share its blind spots, tries interruptions at every step, two or three devices, an older plugin version and damaged input, and labels findings CONFIRMED or SUSPECTED. The report starts with "mergeable" or "not mergeable".
- Rules that must survive: 24 h grace > 6 h prepared upload, and 6 h unconfirmed head; stored data stays readable; `localStats` stays outside `contentDigest` and counts only for the same hash; `journalPages` only when the base commit is the plugin's own; `ownsCommit` and `verifyAuthenticatedAdvance` stay; a missing remote is never "no files"; receipts are saved before stages are finalised or removed and before a path is reused; path and target are checked synchronously right before each rename; the open-editor guard runs before renames; saving settings adds no S3 fields for GitHub users.
- User-visible text is short English that says what happened, whether files are safe and what to do. It does not mention GitHub to S3 users.

**Tests:** `node scripts/run-tests.mjs --tier=fast --filter=<part of a file name>`, or `--tier=recovery`. **Never `--help`: it runs everything.** The whole suite fingerprints `src`, `scripts`, `tests` and `docs`, so commit first and edit nothing while it runs. Type checks: `npx tsc --noEmit -p .`, `npx tsc --noEmit -p tests/tsconfig.type-tests.json`, `pnpm -s typecheck:max-strict`. The computer often runs other projects: use at most 3 test processes, and repeat a test that failed under load before calling it a fault.

**Only on the owner's computer (ignored by Git):** original reproductions in `r2-spike/.tmp/audit/`, those of the auditors in `fix-*/.tmp/reaudit/`, seed runners in `fix-engine/.tmp/eng/` (`multi.mjs D|R <seeds> <parallel>`), screenshots in `fix-ui/.tmp/ui-after/`.
