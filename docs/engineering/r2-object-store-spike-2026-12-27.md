# S3 object-store spike (Supabase, R2) — 2026-12-27

**Status:** selectable in the plugin as **S3-compatible storage**, next to GitHub, on this branch only. The sync runtime passed on real Supabase Storage (Windows, Node) and in two real Obsidian desktop installs, both against a simulated server and against real Supabase. It has **not yet run on a physical phone or against R2**. The user can review and start a storage cleanup from Settings.

## Why

- Encrypted files change completely on every edit, so Git cannot delta-compress their history.
- GitHub asks clients to space mutations by one second and limits content creation (80/min, 500/h). D14 measured an encrypted first push of 1,000 notes at about 282 s; an earlier run spent about 253 s on pacing alone.
- Repository size itself is not the main cause of slow sync here, because the plugin uses REST and never clones.

## Design

```
<prefix>/config/<n>      KDF parameters + random data key wrapped by the passphrase key
<prefix>/heads/<n>       encrypted; generation n of the snapshot
<prefix>/objects/<id>    unique random key; a content pack or an index segment
```

No object is ever overwritten. The only atomic primitive is **create-if-absent** (`If-None-Match: *`).

- **Why not If-Match:** the first version compare-and-swapped a single `head`. Supabase Storage's `PutObject` handler does not read `If-Match`, so two devices could overwrite each other. Numbered heads work on Supabase, R2 and S3 alike, need no ETag, and avoid R2's limit of one write per second to the same key.
- **Commit:** upload content packs and one delta index segment in parallel, then create head `n+1`. Exactly one device can create it. Readers see the old snapshot or the new one, never a mix.
- **Finding the newest:** keys contain an inverted number, so a listing limited to one key returns the newest. A no-op probes only `n+1` (one request).
- **Conflicts:** a losing device refreshes. Changes to other paths are rebased without re-uploading content. Changes to the same path raise `SnapshotPathConflictError` with nothing published; the existing planner and conflict UI would resolve it.
- **Lost response:** the client re-reads the heads. Recent commit IDs show whether the write was applied. This replaces the Git ancestry reconciler for this provider.
- **Tampering:** the generation is authenticated, so an old head cannot be replayed as a new one. Recent commit IDs also expose a fork created after a published head was deleted.
- **Index:** one base segment plus at most 32 deltas, then compaction. A small edit is three writes.
- **Packs:** at most 8 MiB. Every chunk (4 MiB maximum) is encrypted separately, so one note is a range request.
- **Chunks are cut by content** (`chunker.ts`, 256 KiB to 4 MiB, about 1.2 MiB on average) and identified by the SHA-256 of their plaintext, which exists only inside the encrypted index. A chunk that the newest snapshot or a recent upload of this device already has is not sent again, so a small edit in a large file, a copy or a move costs little. A receiving device takes unchanged chunks from its own older copy of the file after checking their hash. The cutting table is derived from the repository key, so chunk sizes do not reveal known files.
- **Which stored chunks may be reused** is limited so that cleanup can never remove them first: chunks of a snapshot that was confirmed as newest within 6 hours, or uploaded by this device within 6 hours. The second rule also lets an interrupted upload continue in the same session.
- **Format version 2** introduced this. Version 1 existed only in tests and is refused.
- **Passphrase change:** creates a new config and deletes the old one. It does not protect data if the old config or data key was already copied; that still needs full re-encryption.
- **Provider gate:** `assertAtomicCreate` must pass before a repository is created. It checks a sequential overwrite and five concurrent creates.

Code: `src/lib/object-store/`, tests: `tests/object-store/`, benchmark: `poc/r2-spike/`.

## Integration with the sync runtime

`ObjectStoreRemote` (`src/lib/object-store/object-store-remote.ts`) answers the same commit/tree/blob/ref calls as `GitHubClient`; both satisfy `V4RemoteClient`. The planner, conflicts, recovery journal, history view and force operations are therefore the same code for both providers.

- **IDs:** a commit ID is 12 hex digits of the repository ID, 12 of the generation and 16 random ones. State from another repository can never pass as a merge base, and any commit is found with one request.
- **Publishing** is strict: a commit names its parent and fails if another commit came first. The existing race handling then replans. Uploads of an unfinished run are never reused.
- **Emptied or recreated storage** makes the runtime start from an empty base, so local notes are uploaded again instead of being deleted.
- **Storage restored from an older backup** stops normal sync with an explanation until the user chooses a force operation. The last commit is in the local index, so this also works after a restart.
- **Merge base already cleaned up:** the conflict is kept as a copy.
- **Encryption is always on.** The V4 layer inside uses a random key derived from the repository's data key, so changing the passphrase later does not re-encrypt content.
- **File content** goes to the storage layer as plaintext through `putContent` / `readContent`, streamed for files above 4 MiB, and is encrypted there. Only V4's own small metadata is encrypted twice. GitHub keeps its packs and parts; `remoteEncryptsContent` tells the codec which kind it reads.
- **Requests:** within one run a remote state confirmed less than 30 seconds ago is not asked for again. Publishing still checks it atomically. An unchanged vault costs 1 request, one edited note 4 and receiving it 4 (before: 3, 10 and 7).
- **Secrets:** the secret access key lives only in Obsidian SecretStorage.
- **Settings:** `storageProvider` defaults to `github`; existing installations do not change. Re-encryption stays GitHub-only.

### Found while integrating, in code shared with GitHub

- **Fixed:** an empty file inside an encrypted pack could not be read, so other devices could never finish syncing. It needs one encrypted sync of 64 or more changed files that includes an empty one. Written data was always correct; existing repositories become readable with this fix.
- **Fixed afterwards, data risk:** if the GitHub branch disappeared, the next normal sync treated that as "everything was deleted" and trashed the local files. A device that has synced before now stops without changing anything. GitHub answers 404 both for a deleted branch and for a token that lost access, so the user decides: restore access, or Force Push to create the branch again.
- **Fixed afterwards (both providers):** a note created, or deleted and created again, at the same path on two devices is treated as one file. Equal contents need nothing; different contents follow the conflict policy, so both versions are kept by default. A rename or a case-only difference that meets another note still stops with `V4 path collision`.
- **Fixed afterwards (both providers):** edits made while Obsidian was closed, or files written by an unfinished run, were invisible to a sync that only looked at queued events. That sync could fail repeatedly with `V4 local target changed` until a restart. Everything is now compared until one run in the session has completed.
- **Fixed afterwards (both providers):** the recovery journal was rewritten completely after every received file, about 440 MB for 1,000 notes. Receipts are now saved per 50 files or 16 MiB. On desktop, an overwritten existing file still gets its own receipt, because its original is kept as a backup until then. After a crash, applied files without a receipt are recognised by content hash.

### Results through the real sync runtime

Supabase, Windows, Node, in-memory vault using the mobile file path, one run. No retries, cleanup confirmed, simultaneous conflicting edits kept both versions.

| Step | Total | Network | Requests |
|---|---:|---:|---:|
| First sync, 1,000 notes of 2 KiB | 5.5 s | 4.5 s | 23 |
| Second device: first sync | 28.5 s | 5.7 s | 22 |
| No-op | 1.0 s | 0.5 s | 3 |
| One edited note | 2.2 s | 1.5 s | 10 |
| Second device: receive that edit | 1.4 s | 1.1 s | 7 |
| 5 media files, 10 MiB | 3.0 s | 2.2 s | 11 |
| Second device: receive them | 4.2 s | 2.9 s | 12 |

After batching the journal receipts, the same run (one run, other tests were running on the computer) gave: first sync 6.9 s, second device 6.7 s of which 5.5 s network, no-op 0.6 s, one edit 2.0 s, receive 1.3 s. In the test harness the journal of 1,000 received notes shrank from about 440 MB to 8.9 MB.

Real Obsidian 1.14.4 on Windows, two disposable installs, simulated local server, 300 notes plus a 20 MiB file: first sync 3.0 s, second device 14.0 s, edit and delete 1.7 s, receive 1.1 s, no-op 0.4 s. With batched receipts, alternating old and new code on a busy computer gave 55 and 34 s (old) against 14 and 24 s (new) for the second device; the spread is too large for a precise figure. This proves the Settings page, SecretStorage across a restart, `requestUrl` signing and desktop file handling; it is not a provider measurement.

```
node poc/r2-spike/run.mjs --sync --target=s3
pnpm build && node scripts/run-obsidian-object-store.mjs
```

## History retention and cleanup

`planCleanup` is a preview and `applyCleanup` deletes what it listed (`src/lib/object-store/retention.ts`).

- **Policy:** `historyDays` (minimum 1, `Infinity` keeps everything). Every snapshot that was current at some moment in that period stays fully restorable. The newest snapshot is always kept.
- **Never locks other devices.** Safety comes from time limits instead:

| Rule | Limit |
|---|---:|
| Unreferenced objects are deletable only after | 24 h |
| Prepared uploads must be published within | 6 h |
| A device that has not confirmed the newest head must list heads before a sync or publish | after 6 h |

  The last rule matters: without it a device offline past the retention period would see its next generation missing, recreate it and fork the history.
- **Clock:** object age is measured with the server's clock through a temporary object, never the device clock.
- **Order:** expired heads are deleted before objects, so no remaining head refers to deleted data. An interrupted run is safe and the next one finishes it. History below a gap is treated as expired.
- **Fails closed:** any unreadable retained index aborts the plan. Unknown names under `objects/` are never deleted.
- **Repacking:** a pack cannot be deleted while any chunk in it is needed. Packs of which at least half is dead, counting all kept history, are rewritten: the chunks of the newest snapshot move to new packs, still encrypted but checked first, and a new generation with identical files is published. The old packs become removable once the history that needs them expires, so this frees space only at a later cleanup. At most 512 MiB per run. If another device publishes first, repacking is skipped. These generations are hidden from the history view.
- **User interface:** Settings → *Keep old versions (days)* (default 30) and *Clean up storage*, which shows sizes and what becomes unrestorable before anything is deleted. Nothing is cleaned up automatically.

Eight rules (the three time limits, server clock, deletion order, history gap, and two parts of live-object marking) were each removed in a temporary copy, and at least one test failed every time. Failing closed and ignoring unknown names have direct tests but were not checked that way. On real Supabase only the preview was exercised, because nothing there is 24 hours old; deletion after the grace period is proven against the simulated server.

## Real Obsidian on Windows with real Supabase — 2026-12-27

Two disposable installs (Obsidian showed version 1.16.2 after the last run), 300 notes, a 20 MiB image and a 50 MiB file. Obsidian talked to a local proxy that re-signs requests, so it never held the owner's keys; the proxy adds a little time. One run each, no failed requests, contents identical, test folder emptied.

| Step | Before this work | One-pass path checks | Chunks and fewer requests |
|---|---:|---:|---:|
| First sync | 36.4 s (no 50 MiB file) | 10.1 s | 7.2 s |
| Second device: first sync | 55.6 s (no 50 MiB file) | 25.3 s | 11.7 s |
| One edited and one deleted note | 4.1 s | 5.2 s | 1.7 s |
| Small change inside the 50 MiB file | – | 7.5 s, 52 MB sent | 2.6 s, 2.1 MB sent |
| Receive all of that | 2.2 s (no large file) | 12.1 s | 5.3 s |
| No-op | 0.6 s | 0.9 s | 0.6 s |

- **Path checks:** before writing a file, every folder on its path is checked for links that leave the vault. That took over a hundred separate file calls per file, and each awaited call costs milliseconds in Obsidian's window. The same checks now run in one synchronous pass (both providers).
- **Hashing:** desktop uses Node's native SHA-256 for streamed files instead of the portable JavaScript one (both providers). With a 400 MiB file on the simulated server, receiving a small change took 7.3 s instead of 25.6 s; the slower run shared the computer with other tests.

Storage engine alone on Supabase (one run): 500 bytes inserted into a 20 MiB file sent 1.1 MiB in 0.6 s, and rewriting all packs compactly passed. Deleting data after the 24-hour grace period is still proven only against the simulated server. There the real dialog in Obsidian was also confirmed with the server clock moved 40 days ahead: two old syncs were removed, small packs were rewritten, and both vaults still had identical contents afterwards.

```
node scripts/run-obsidian-object-store.mjs --provider --large=50
```

## Real Supabase results — 2026-12-27

Owner's Supabase project, home connection, Windows, Node `fetch`. Three runs with 1,000 notes of 2 KiB; one of them also moved 10 files of 2 MiB. Provider safety check passed, no retries, cleanup confirmed every time.

| Step | Time over three runs | Requests |
|---|---:|---:|
| First push, 1,000 notes | 0.78–1.24 s | 3 |
| Second device: unlock and read index | 0.92–1.38 s | 5 |
| Second device: download all notes | 0.36–0.86 s | 1 |
| No-op | 0.13–0.16 s | 1 |
| Push one edited note | 0.46–0.69 s | 3 |
| Second device: receive that edit | 0.61–0.71 s | 4 |
| Push 10 media files, 20 MiB (one run) | 1.58 s | 6 |
| Second device: receive them (one run) | 2.38 s | 7 |

These times cover storage, encryption and hashing only. They exclude reading and writing a vault, Obsidian events, planning and the recovery journal.

A signature failure in the first attempt came from a wrong region. Supabase accepts `auto` as well as the project's own region, so the region never has to be entered.

## Simulated results (not a provider measurement)

Local server, 250 ms added to each request, unlimited bandwidth, 1,000 notes of 2 KiB. Real time also depends on bandwidth, TLS and distance.

| Step | Time | Requests |
|---|---:|---:|
| First push, 1,000 notes | about 0.6–0.8 s | 3 |
| Second device: unlock and read index | about 1.4 s | 5 |
| Second device: download all notes | about 0.5 s | 1 |
| No-op | about 0.26 s | 1 |
| Push one edited note | about 0.5 s | 3 |

The first push once took 5.7 s and, before encryption was batched, 1.8–4.2 s in the same setup. The request count was unchanged and later traces did not reproduce it. The cause is not proven. The benchmark now reports network time separately so that a recurrence can be attributed.

This is not comparable one-to-one with the 282 s GitHub figure, which came from the full plugin inside Obsidian. The meaningful difference is structural: 3 requests instead of hundreds of paced mutations.

## Run it against a provider

The benchmark uses synthetic files, writes below one random prefix and deletes only that prefix.

- **Supabase:** use a **new project created only for this test**. Its S3 access keys can reach every bucket in the project and bypass RLS. Create one empty private bucket.
- **R2:** use a new empty bucket and a token with **Object Read & Write limited to that bucket**.

**Computer.** Create `.env.r2-spike` in the worktree root (git-ignored):

```
R2_SPIKE_ENDPOINT=https://<PROJECT_REF>.storage.supabase.co/storage/v1/s3
R2_SPIKE_BUCKET=<bucket>
R2_SPIKE_ACCESS_KEY_ID=<access key id>
R2_SPIKE_SECRET_ACCESS_KEY=<secret access key>
```

For R2 the endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`. Leave the region out for both providers; the default `auto` works.

```
node poc/r2-spike/run.mjs --target=s3
```

**Obsidian, including Android.** `node poc/r2-spike/run.mjs --build-plugin` writes `.tmp/r2-object-store-spike/`. Copy that folder into `.obsidian/plugins/` of a **test vault**, enable it and run the command **S3 Object Store Spike: Open benchmark**. Credentials are typed into the dialog and not saved.

## Decision gate

Continue only if all of these hold on the real provider:

1. The provider safety check passes.
2. First push of 1,000 notes takes at most 30 s.
3. Pushing one edited note takes at most 2 s, on both Windows and Android.
4. No failed checks or incomplete cleanup.

**Status:** met on Supabase from Windows at the storage layer. Through the full sync runtime the first push is within the limit, and one edit took 1.7 s in real Obsidian. Android is postponed by the owner.

## Not done

- Caching segments locally for cleanup. A plan reads every index segment of the retained history (one small request per commit), so months of busy history take minutes.
- Automatic cleanup, and restoring images or other non-Markdown files from history.
- A passphrase change in the settings UI; `changeRepositoryPassphrase` exists but nothing calls it.
- Continuing an interrupted upload after Obsidian was restarted; within one session it continues.
- Withholding new heads cannot be detected by one device alone.
- Provider qualification beyond the automated probe, and independent cryptographic review.
