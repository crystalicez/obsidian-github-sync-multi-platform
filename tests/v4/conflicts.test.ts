import assert from "node:assert/strict";
import test from "node:test";
import { resolveV4Conflict } from "../../src/lib/v4/conflicts";

const enc = (value: string) => new TextEncoder().encode(value);

test("v4 copy policy keeps local primary and requests a remote conflict copy", () => {
  assert.equal(resolveV4Conflict({ policy: "copy", path: "a.bin", localMtime: 2, remoteMtime: 3 }).action, "keep-local-copy-remote");
});

test("v4 newer policy is deterministic including tie fallback", () => {
  assert.equal(resolveV4Conflict({ policy: "newer", path: "a.bin", localMtime: 4, remoteMtime: 3 }).action, "use-local");
  assert.equal(resolveV4Conflict({ policy: "newer", path: "a.bin", localMtime: 2, remoteMtime: 3 }).action, "use-remote");
  assert.equal(resolveV4Conflict({ policy: "newer", path: "a.bin", localMtime: 3, remoteMtime: 3 }).action, "keep-local-copy-remote");
});

test("v4 merge keeps lines that were inserted right above or below lines that the other device replaced", () => {
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const base = "# T\none\ntwo\nend\n";
  const replaced = "# T\nONE\nTWO\nend\n";
  for (const [inserted, expected] of [
    ["# T\nnew 1\nnew 2\nnew 3\none\ntwo\nend\n", "# T\nnew 1\nnew 2\nnew 3\nONE\nTWO\nend\n"],
    ["# T\none\ntwo\nnew\nend\n", "# T\nONE\nTWO\nnew\nend\n"],
  ] as const) {
    for (const [local, remote] of [[inserted, replaced], [replaced, inserted]] as const) {
      const resolution = resolveV4Conflict({
        policy: "merge", path: "a.md", localMtime: 1, remoteMtime: 2, baseBytes: text(base), localBytes: text(local), remoteBytes: text(remote),
      });
      assert.equal(new TextDecoder().decode(resolution.mergedBytes), expected);
    }
  }
});

test("v4 merge combines non-overlapping text edits and falls back for overlap", () => {
  const clean = resolveV4Conflict({
    policy: "merge",
    path: "note.md",
    localMtime: 2,
    remoteMtime: 3,
    baseBytes: enc("one\ntwo\nthree"),
    localBytes: enc("ONE\ntwo\nthree"),
    remoteBytes: enc("one\ntwo\nTHREE"),
  });
  assert.equal(clean.action, "merged");
  assert.equal(new TextDecoder().decode(clean.mergedBytes), "ONE\ntwo\nTHREE");

  const overlap = resolveV4Conflict({
    policy: "merge",
    path: "note.md",
    localMtime: 2,
    remoteMtime: 3,
    baseBytes: enc("one\ntwo"),
    localBytes: enc("LOCAL\ntwo"),
    remoteBytes: enc("REMOTE\ntwo"),
  });
  assert.equal(overlap.action, "keep-local-copy-remote");
});
