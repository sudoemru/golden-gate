import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { NoteStore } from "./notes.ts";
import { DIRECTION_MAX, DIRECTION_TOKENS, directionDigest } from "./direction.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-dir-"));
  const here = join(dir, "proj");
  const there = join(dir, "other");
  mkdirSync(join(here, ".git"), { recursive: true });
  mkdirSync(join(there, ".git"), { recursive: true });
  const ledger = new Ledger(join(dir, "ledger.db"));
  const notes = new NoteStore(ledger);
  let n = 0;
  const decide = (cwd: string, content: string) => {
    const sessionId = `s${n++}`;
    ledger.append({ agent: "claude-code", sessionId, eventType: "PostToolUse", toolName: "Bash", cwd, payload: {} });
    return notes.add({ kind: "decision", content, sessionId });
  };
  return { dir, here, there, ledger, decide, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a blind start here hears this project's latest decisions, newest first, without their reasons", () => {
  const f = fixture();
  const a = f.decide(f.here, "Freeze the panel — because: the digest replaces the daily read");
  const b = f.decide(f.here, "Record failed calls — because: friction starved");
  f.decide(f.there, "Unrelated project call — because: elsewhere");
  const d = directionDigest(f.ledger.database, join(f.here, "src"))!;
  assert.deepEqual(d.ids, [b.id, a.id]);
  assert.match(d.text, /^Recent decisions here: n#\d+ Record failed calls · n#\d+ Freeze the panel$/);
  assert.doesNotMatch(d.text, /because|Unrelated/);
  f.cleanup();
});

test("at most DIRECTION_MAX lines, under the token ceiling, and silence when there is nothing here", () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) f.decide(f.here, `Decision number ${i} ${"x".repeat(200)} — because: y`);
  const d = directionDigest(f.ledger.database, f.here)!;
  assert.ok(d.ids.length <= DIRECTION_MAX);
  assert.ok(d.tokens <= DIRECTION_TOKENS);
  assert.equal(directionDigest(f.ledger.database, join(f.dir, "nowhere")), null);
  assert.equal(directionDigest(f.ledger.database, undefined), null);
  f.cleanup();
});

test("an old decision is no longer direction", () => {
  const f = fixture();
  f.decide(f.here, "Old call — because: z");
  const later = new Date(Date.now() + 30 * 86_400_000);
  assert.equal(directionDigest(f.ledger.database, f.here, later), null);
  f.cleanup();
});

test("a secret in a decision is redacted before it reaches a session", () => {
  const f = fixture();
  f.decide(f.here, "Use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA for now — because: test");
  const d = directionDigest(f.ledger.database, f.here)!;
  assert.doesNotMatch(d.text, /sk-ant-api03-A{20}/);
  f.cleanup();
});

test("after compaction the hook re-anchors with the direction only — no counts, no tip — and marks the receipt", async () => {
  const { spawnSync } = await import("node:child_process");
  const f = fixture();
  f.decide(f.here, "Record failed calls — because: friction starved");
  const home = join(f.dir, "home");
  mkdirSync(home, { recursive: true });
  f.ledger.close();
  const { copyFileSync } = await import("node:fs");
  copyFileSync(join(f.dir, "ledger.db"), join(home, "ledger.db"));
  const run = (source: string) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "session-hint"], {
    input: JSON.stringify({ source, cwd: f.here, session_id: `s-${source}` }), env: { ...process.env, OPENGATE_HOME: home }, encoding: "utf8",
  }).stdout;
  const compact = JSON.parse(run("compact")).hookSpecificOutput.additionalContext as string;
  assert.match(compact, /^Recent decisions here: n#\d+ Record failed calls$/);
  assert.equal(run("resume"), "", "a resumed session keeps its own context");
  const l = new Ledger(join(home, "ledger.db"));
  const hint = l.scanAll().find((e) => e.eventType === "SessionHint")!;
  assert.equal(JSON.parse(hint.payload!).source, "compact");
  l.close();
  rmTree(f.dir);
});
