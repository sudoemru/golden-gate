import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseTranscript, replayAll, replayTranscript, renderReplay, TRANSCRIPT_SCHEMA, type Transcript } from "./transcript-replay.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = join(ROOT, "docs", "tests", "transcripts");
const load = (): Transcript[] =>
  readdirSync(DIR).filter((f) => f.endsWith(".json")).sort().map((f) => parseTranscript(JSON.parse(readFileSync(join(DIR, f), "utf8"))));

const tiny = (over: Partial<Transcript> = {}): Transcript => ({
  schema: TRANSCRIPT_SCHEMA, id: "t", scope: "/w/proj",
  facts: [
    { key: "a", content: "The release script is scripts/release.sh and needs the --dry flag first" },
    { key: "b", content: "Nightly database dumps are copied to the archive host" },
  ],
  turns: [
    { role: "user", text: "ship it" },
    { role: "agent", recall: "how do I run the release script", needs: ["a"] },
    { role: "tool", finds: "a", text: "x".repeat(400) },
    { role: "tool", finds: "b", text: "y".repeat(800) },
  ],
  ...over,
});

test("replay: a needed fact is found, its exploration counts as avoidable, tokens are bytes/4", () => {
  const r = replayTranscript(tiny());
  assert.equal(r.recall.found, 1);
  assert.equal(r.recall.needed, 1);
  assert.equal(r.recall.fullHits, 1);
  // The start context (default budget) already carries both facts, so BOTH explorations were avoidable.
  assert.equal(r.contextHit.needed, 1);
  assert.equal(r.avoidableExplorationTokens, 100 + 200);
  assert.equal(r.netTokens, r.avoidableExplorationTokens - r.contextTokens - r.recall.tokens);
  assert.ok(r.contextTokens > 0 && r.recall.tokens > 0);
});

test("replay: a fact the brain does not hold for that query is a recorded miss, and exploration after it is not avoidable", () => {
  const t = tiny({
    context: { budget: 0 },
    turns: [
      { role: "agent", recall: "how do I run the release script", needs: ["a", "b"] },
      { role: "tool", finds: "b", text: "y".repeat(800) },
    ],
  });
  const r = replayTranscript(t);
  assert.deepEqual(r.recall.detail[0]!.found, ["a"]);
  assert.deepEqual(r.recall.detail[0]!.missed, ["b"]);
  assert.deepEqual(r.missed, ["t#0:b"]);
  assert.equal(r.recall.fullHits, 0);
  assert.equal(r.contextHit.found, 0, "a zero budget context carries no fact");
  assert.equal(r.avoidableExplorationTokens, 0);
});

test("replay: deterministic, and leaves no state behind", () => {
  const a = JSON.stringify(replayAll(load()));
  const b = JSON.stringify(replayAll(load()));
  assert.equal(a, b);
});

test("committed fixtures: schema-valid, synthetic, and the measured numbers are pinned", () => {
  const all = load();
  assert.ok(all.length >= 2);
  for (const t of all) assert.ok(!/\/home\/|\/Users\//.test(JSON.stringify(t)), `${t.id}: no real home paths`);
  const r = replayAll(all);
  assert.equal(r.total.transcripts, all.length);
  // Ratchet: the recall hit rate on the committed fixtures must not fall. The misses are paraphrase questions
  // (cache-bug#4, #5) that lexical recall does not answer; they are in the fixtures on purpose.
  assert.ok(r.total.hitRate >= 0.62, `hit rate ${r.total.hitRate}`);
  assert.equal(r.total.contextHitRate, 1);
  assert.deepEqual(r.transcripts.flatMap((x) => x.missed).sort(), ["cache-bug#4:cache-store", "cache-bug#4:cache-ttl", "cache-bug#5:owner"]);
  const text = renderReplay(r);
  assert.match(text, /recall hit rate \d+\/\d+ = /);
  assert.match(text, /estimate/);
});

test("parseTranscript refuses a fixture that names an unknown fact or has the wrong schema", () => {
  assert.throws(() => parseTranscript({ ...tiny(), schema: "nope" }), /schema/);
  assert.throws(() => parseTranscript({ ...tiny(), turns: [{ role: "agent", recall: "q", needs: ["zzz"] }] }), /unknown fact/);
  assert.throws(() => parseTranscript({ ...tiny(), facts: [{ key: "a", content: "x" }, { key: "a", content: "y" }] }), /duplicate/);
  assert.throws(() => parseTranscript({ ...tiny(), turns: [{ role: "tool", text: "x", finds: "zzz" }] }), /unknown fact/);
});

test("script: prints the report offline, --json parses, --min-hit gates the exit code", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: process.env.TMPDIR ?? "/tmp" };
  for (const k of Object.keys(env)) if (k.startsWith("OPENGATE_TG_")) delete env[k];
  const run = (...a: string[]) => spawnSync(process.execPath, [join(ROOT, "scripts", "transcript-replay.mjs"), ...a], { encoding: "utf8", env });
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /# transcript replay/);
  const json = run("--json");
  assert.equal(JSON.parse(json.stdout).total.transcripts, load().length);
  const strict = run("--min-hit", "0.99");
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /below --min-hit/);
});
