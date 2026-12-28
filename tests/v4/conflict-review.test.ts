import assert from "node:assert/strict";
import test from "node:test";
import { buildV4ConflictReview, canPrepareV4ConflictReviewPair, decodeV4ReviewText, V4_REVIEW_MAX_BYTES, type V4ReviewSection } from "../../src/lib/v4/conflict-review";

/** Whatever the comparison shows, each side read on its own must be the whole original text. */
const side = (sections: V4ReviewSection[], which: "local" | "remote"): string => sections
  .flatMap(section => section.kind === "common" ? section.lines : which === "local" ? section.localLines : section.remoteLines).join("\n");
const differences = (sections: V4ReviewSection[]) => sections.filter(section => section.kind === "difference");

test("separate edits stay separate differences between the unchanged lines", async () => {
  const local = "A\nlocal first\nB\nlocal second\nC\n";
  const remote = "A\nremote first\nB\nremote second\nC\n";
  assert.deepEqual(await buildV4ConflictReview(local, remote), [
    { kind: "common", lines: ["A"] },
    { kind: "difference", localLines: ["local first"], remoteLines: ["remote first"] },
    { kind: "common", lines: ["B"] },
    { kind: "difference", localLines: ["local second"], remoteLines: ["remote second"] },
    { kind: "common", lines: ["C", ""] },
  ]);
});

test("manual review correctly handles insertions, deletions, Unicode and no-difference", async () => {
  for (const [local, remote] of [
    ["A\nnew\nB", "A\nB"],
    ["A\nB", "A\nremote\nB"],
    ["🤖\nlocal\n", "🤖\nremote\n"],
    ["", "new"],
    ["x\n", "x"],
  ]) {
    const sections = await buildV4ConflictReview(local, remote);
    assert.equal(side(sections, "local"), local);
    assert.equal(side(sections, "remote"), remote);
  }
  assert.deepEqual(await buildV4ConflictReview("same", "same"), [{ kind: "common", lines: ["same"] }]);
});

test("line-density working-set budget rejects pathological tiny-line input before splitting into huge arrays", () => {
  const dense = "\n".repeat(1_100_000);
  assert.equal(canPrepareV4ConflictReviewPair(dense, dense + "changed"), false);
  const manageable = Array.from({ length: 100000 }, (_, i) => `paragraph ${i}`).join("\n");
  assert.equal(canPrepareV4ConflictReviewPair(manageable, manageable + "\nchanged"), true);
  assert.equal(canPrepareV4ConflictReviewPair("one\ntwo", "one\nthree"), true);
});

test("binary, invalid UTF-8 and oversized input have no editable review", () => {
  assert.equal(decodeV4ReviewText(new Uint8Array([0xff])), null);
  assert.equal(decodeV4ReviewText(new Uint8Array([0])), null);
  assert.equal(decodeV4ReviewText(new Uint8Array(V4_REVIEW_MAX_BYTES + 1)), null);
  assert.equal(decodeV4ReviewText(new TextEncoder().encode("ok")), "ok");
});

test("diff finds separated edits across 20,000 context lines rather than collapsing entire file", async () => {
  const context = Array.from({ length: 20000 }, (_, i) => `Stable shared paragraph ${i} unique`);
  const local = context.slice(); const remote = context.slice();
  local[200] = "local first"; remote[200] = "remote first";
  local[19800] = "local last"; remote[19800] = "remote last";
  const sections = await buildV4ConflictReview(local.join("\n"), remote.join("\n"));
  assert.equal(differences(sections).length, 2);
  assert.equal(sections.filter(section => section.kind === "common")
    .reduce((n, section) => n + section.lines.length, 0), 19998);
  assert.equal(differences(sections)
    .reduce((n, section) => n + section.localLines.length + section.remoteLines.length, 0), 4);
  assert.equal(side(sections, "local"), local.join("\n"));
  assert.equal(side(sections, "remote"), remote.join("\n"));
});

test("long totally different text remains comparable without quadratic matrix", async () => {
  const local = Array.from({ length: 30000 }, (_, i) => `unique local line ${i}`).join("\n");
  const remote = Array.from({ length: 30000 }, (_, i) => `unique remote line ${i}`).join("\n");
  const sections = await buildV4ConflictReview(local, remote);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].kind, "difference");
  assert.equal(sections[0].localLines.length, 30000);
  assert.equal(sections[0].remoteLines.length, 30000);
  assert.equal(side(sections, "remote"), remote);
});

test("16 MiB UTF-8 notes can be decoded for a comparison but binary cannot", () => {
  assert.equal(decodeV4ReviewText(new TextEncoder().encode("🎵".repeat(350000))), "🎵".repeat(350000));
  const upper = new Uint8Array(V4_REVIEW_MAX_BYTES).fill(0x61);
  assert.equal(decodeV4ReviewText(upper)?.length, V4_REVIEW_MAX_BYTES);
  assert.equal(decodeV4ReviewText(new Uint8Array(V4_REVIEW_MAX_BYTES + 1)), null);
  assert.equal(decodeV4ReviewText(new Uint8Array([0xff, 0xfe])), null);
});

test("250,000 lines of common context round-trip without argument-spread overflow", async () => {
  const source = Array.from({ length: 250000 }, (_, i) => `paragraph:${i}`);
  const left = source.slice(); const right = source.slice();
  left[3] = "edited local"; right[3] = "edited remote";
  const sections = await buildV4ConflictReview(left.join("\n"), right.join("\n"));
  assert.equal(differences(sections).length, 1);
  assert.equal(side(sections, "local"), left.join("\n"));
  assert.equal(side(sections, "remote"), right.join("\n"));
});

test("random small text pairs preserve both sides after comparison", async () => {
  let state = 1234567;
  const random = (n: number) => ((state = (state * 16807) % 2147483647) % n);
  for (let iteration = 0; iteration < 40; iteration++) {
    const make = () => Array.from({ length: random(35) }, () => `line-${random(20)}`).join("\n");
    const left = make(), right = make();
    const sections = await buildV4ConflictReview(left, right);
    assert.equal(side(sections, "local"), left);
    assert.equal(side(sections, "remote"), right);
  }
});

test("a comparison in progress stops when it is cancelled", async () => {
  const shared = Array.from({ length: 18000 }, (_, i) => `shared line ${i}`);
  const left = shared.slice(), right = shared.slice();
  left[200] = "local"; right[200] = "remote";
  left[17200] = "local last"; right[17200] = "remote last";
  assert.equal(differences(await buildV4ConflictReview(left.join("\n"), right.join("\n"))).length, 2);
  const abort = new AbortController();
  const running = buildV4ConflictReview(left.join("\n"), right.join("\n"), abort.signal);
  abort.abort();
  await assert.rejects(running, /cancelled/u);
});

test("large line matrices remain bounded and produce one all-or-nothing hunk", async () => {
  const left = [...Array(700)].map((_, i) => `local ${i}`).join("\n");
  const right = [...Array(700)].map((_, i) => `remote ${i}`).join("\n");
  const sections = await buildV4ConflictReview(left, right);
  assert.equal(sections.length, 1);
  assert.equal(side(sections, "remote"), right);
});
