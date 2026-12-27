# S3 object-store spike (Supabase, R2) — 2026-12-27

**Status:** isolated prototype. It is not wired into the plugin runtime, settings or release package. It has **not yet run against a real provider or on a physical phone**.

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
- **Packs:** at most 8 MiB. Every chunk (4 MiB maximum) is encrypted separately, so one note is a range request and large files need no special format.
- **Passphrase change:** creates a new config and deletes the old one. It does not protect data if the old config or data key was already copied; that still needs full re-encryption.
- **Provider gate:** `assertAtomicCreate` must pass before a repository is created. It checks a sequential overwrite and five concurrent creates.

Code: `src/lib/object-store/`, tests: `tests/object-store/`, benchmark: `poc/r2-spike/`.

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
R2_SPIKE_REGION=<project region, for example ap-southeast-1>
R2_SPIKE_BUCKET=<bucket>
R2_SPIKE_ACCESS_KEY_ID=<access key id>
R2_SPIKE_SECRET_ACCESS_KEY=<secret access key>
```

For R2 the endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and the region may be omitted.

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

## Not done

- Garbage collection and a user-controlled retention period. Old packs, segments and heads accumulate until this exists. A device must list heads, not only probe `n+1`, before publishing once old heads can be deleted; otherwise it could fork.
- Integration with the planner, recovery journal, local index, settings and history UI.
- Streaming of very large files; files are currently held in memory while sealed or read.
- Persisting the last seen generation and commit ID, which is needed to detect a rollback after restart. Withholding new heads cannot be detected by one device alone.
- Provider qualification beyond the automated probe, and independent cryptographic review.
