# R2/S3 object-store spike — 2026-12-27

**Status:** isolated prototype. It is not wired into the plugin runtime, settings or release package. It has **not yet run against real Cloudflare R2 or on a physical phone**.

## Why

- Encrypted files change completely on every edit, so Git cannot delta-compress their history.
- GitHub asks clients to space mutations by one second and limits content creation (80/min, 500/h). D14 measured an encrypted first push of 1,000 notes at about 282 s; an earlier run spent about 253 s on pacing alone.
- Repository size itself is not the main cause of slow sync here, because the plugin uses REST and never clones.

## Design

```
<prefix>/config.json     KDF parameters + random data key wrapped by the passphrase key
<prefix>/head            encrypted; the only object ever overwritten, always with If-Match
<prefix>/objects/<id>    immutable; unique random key; a content pack or an index segment
```

- **Commit:** upload content packs and one delta index segment in parallel, then compare-and-swap `head`. Readers see the old snapshot or the new one, never a mix.
- **Conflicts:** a losing device refreshes. Changes to other paths are rebased without re-uploading content. Changes to the same path raise `SnapshotPathConflictError` with nothing published; the existing planner and conflict UI would resolve it.
- **Lost response:** the client re-reads `head`. Recent commit IDs inside it show whether the write was applied. This replaces the Git ancestry reconciler for this provider.
- **Index:** one base segment plus at most 32 deltas, then compaction. A small edit is three writes; a no-op is one conditional GET.
- **Packs:** at most 8 MiB. Every chunk (4 MiB maximum) is encrypted separately, so one note is a range request and large files need no special format.
- **Passphrase change:** rewrites `config.json` only. It does not protect data if the old config or data key was already copied; that still needs full re-encryption.
- **Provider gate:** `assertConditionalWrites` must pass before a repository is created. "S3-compatible" providers that ignore the conditions would silently lose changes.
- R2 permits one write per second to the same key. Only `head` is affected; the client treats 429 as a definite rejection and waits at least one second.

Code: `src/lib/object-store/`, tests: `tests/object-store/`, benchmark: `poc/r2-spike/`.

## Simulated results (not R2)

Local server, 250 ms added to each request, unlimited bandwidth, 1,000 notes of 2 KiB. Real R2 time also depends on bandwidth, TLS and distance.

| Step | Time | Requests |
|---|---:|---:|
| First push, 1,000 notes | about 0.6–0.8 s | 3 |
| Second device: unlock and read index | about 1.0 s | 3 |
| Second device: download all notes | about 0.5 s | 1 |
| No-op | about 0.26 s | 1 |
| Push one edited note | about 0.5 s | 3 |

The first push once took 5.7 s and, before encryption was batched, 1.8–4.2 s in the same setup. The request count was unchanged and later traces did not reproduce it. The cause is not proven. The benchmark now reports network time separately so that a recurrence can be attributed.

This is not comparable one-to-one with the 282 s GitHub figure, which came from the full plugin inside Obsidian. The meaningful difference is structural: 3 requests instead of hundreds of paced mutations.

## Run it against R2

Create a **new, empty bucket used only for this test** and an R2 API token with **Object Read & Write limited to that bucket**. The benchmark uses synthetic files, writes below one random prefix and deletes only that prefix.

**Computer.** Create `.env.r2-spike` in the worktree root (git-ignored):

```
R2_SPIKE_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
R2_SPIKE_BUCKET=<bucket>
R2_SPIKE_ACCESS_KEY_ID=<access key id>
R2_SPIKE_SECRET_ACCESS_KEY=<secret access key>
```

```
node poc/r2-spike/run.mjs --target=r2
```

**Obsidian, including Android.** `node poc/r2-spike/run.mjs --build-plugin` writes `.tmp/r2-object-store-spike/`. Copy that folder into `.obsidian/plugins/` of a **test vault**, enable it and run the command **R2 Object Store Spike: Open benchmark**. Credentials are typed into the dialog and not saved.

## Decision gate

Continue only if all of these hold on real R2:

1. The provider safety check passes.
2. First push of 1,000 notes takes at most 30 s.
3. Pushing one edited note takes at most 2 s, on both Windows and Android.
4. No failed checks or incomplete cleanup.

## Not done

- Garbage collection and a user-controlled retention period. Old packs accumulate until this exists.
- Integration with the planner, recovery journal, local index, settings and history UI.
- Streaming of very large files; files are currently held in memory while sealed or read.
- Persisting the last seen `head`, which is needed to detect a rollback after restart.
- Provider qualification beyond the automated probe, and independent cryptographic review.
