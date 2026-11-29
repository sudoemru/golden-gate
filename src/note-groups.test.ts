import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { NoteStore } from "./notes.ts";
import { groupKey, normaliseNote, silencedNoteIds } from "./note-groups.ts";
import { digest } from "./digest.ts";
import { directionDigest } from "./direction.ts";
import { rmTree } from "./fs.testkit.ts";

const PTY_RUNNER = [
  "import os, pty, subprocess, sys",
  "m, s = pty.openpty()",
  "r = subprocess.run(sys.argv[1:], stdin=s, capture_output=True, text=True)",
  "sys.stdout.write(r.stdout); sys.stderr.write(r.stderr); sys.exit(r.returncode)",
].join("\n");
const hasPython = spawnSync("python3", ["-c", "import pty"]).status === 0 && process.platform !== "win32";
/** The runner may itself live inside an agent harness: no agent identity leaks into the CLI under test. */
const scrubbed = (extra: Record<string, string>): NodeJS.ProcessEnv => {
  const e = { ...process.env, ...extra };
  for (const k of Object.keys(e)) if (/^(CLAUDE|CODEX|OPENGATE_AGENT)/.test(k) || k === "CLAUDECODE") delete e[k];
  return e;
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-ng-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, store: new NoteStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}
const iso = (offsetMin: number): string => new Date(Date.parse("2026-10-04T10:00:00.000Z") + offsetMin * 60_000).toISOString();

test("normalisation folds volatile parts but keeps different lessons apart", () => {
  const a = "The build failed after 3 retries in /Users/alice/proj/src/a.ts at 2026-10-01T10:00:00Z (commit 3f9a1c2b7d, run #4412)!";
  const b = "the build FAILED after 17 retries in /home/bob/proj/src/a.ts at 2026-10-03 (commit 00ffaa11cc22, run #9)";
  assert.equal(normaliseNote(a), normaliseNote(b));
  assert.equal(groupKey("friction", a), groupKey("friction", b));
  // the same text under another kind is another lesson
  assert.notEqual(groupKey("friction", a), groupKey("bug", a));
  // near-misses: one different word, or a different file, is a different lesson
  assert.notEqual(normaliseNote("the gate denies rm in tmp"), normaliseNote("the gate allows rm in tmp"));
  assert.notEqual(normaliseNote("session hint reads the whole ledger"), normaliseNote("session hint reads the whole mirror"));
  assert.match(groupKey("friction", a), /^friction-[0-9a-f]{8}$/);
});

test("groups count, first and last seen, and label with the latest text", () => {
  const f = fixture();
  try {
    f.store.add({ kind: "friction", content: "closeout asked 3 times", sessionId: "s1", createdAt: iso(0) });
    f.store.add({ kind: "friction", content: "Closeout asked 7 times!", sessionId: "s2", createdAt: iso(10) });
    f.store.add({ kind: "friction", content: "closeout asked 9 times", sessionId: "s3", createdAt: iso(20) });
    f.store.add({ kind: "idea", content: "closeout asked 3 times", sessionId: "s1", createdAt: iso(5) });
    const groups = f.store.groups();
    assert.equal(groups.length, 2);
    const g = groups.find((x) => x.kind === "friction")!;
    assert.equal(g.count, 3);
    assert.equal(g.firstSeen, iso(0));
    assert.equal(g.lastSeen, iso(20));
    assert.equal(g.label, "closeout asked 9 times");
    assert.equal(g.status, "open");
    assert.equal(g.noteIds.length, 3);
  } finally { f.cleanup(); }
});

test("resolve, then a recurrence reopens the group by itself; status events are receipts and nothing is deleted", () => {
  const f = fixture();
  try {
    f.store.add({ kind: "friction", content: "docs say port 80", sessionId: "s1", createdAt: iso(0) });
    const key = f.store.groups()[0]!.key;
    f.store.setStatus(key, "resolved", { reason: "fixed in docs", by: "operator", at: iso(30) });
    let g = f.store.groups()[0]!;
    assert.equal(g.status, "resolved");
    assert.equal(g.statusReason, "fixed in docs");
    assert.equal(g.reopenedAt, null);
    f.store.add({ kind: "friction", content: "docs say port 8080", sessionId: "s2", createdAt: iso(60) });
    g = f.store.groups()[0]!;
    assert.equal(g.status, "open");
    assert.equal(g.reopenedAt, iso(60));
    assert.equal(g.count, 2);
    // receipts: ledger events, chain intact, no note removed
    const events = f.ledger.ofTypeAfter("NoteGroupStatus", 0);
    assert.equal(events.length, 1);
    const p = JSON.parse(events[0]!.payload!) as { key: string; status: string; reason: string; by: string };
    assert.deepEqual([p.key, p.status, p.reason, p.by], [key, "resolved", "fixed in docs", "operator"]);
    assert.equal(f.ledger.verify().ok, true);
    assert.equal(f.store.all(10).length, 2);
    // an explicit reopen is another event, not a rewrite
    f.store.setStatus(key, "wontfix", { by: "operator", at: iso(90) });
    f.store.setStatus(key, "open", { by: "operator", at: iso(95) });
    assert.equal(f.store.groups()[0]!.status, "open");
    assert.equal(f.ledger.ofTypeAfter("NoteGroupStatus", 0).length, 3);
  } finally { f.cleanup(); }
});

test("a note id addresses its group; an unknown key is refused", () => {
  const f = fixture();
  try {
    const n = f.store.add({ kind: "bug", content: "foo broke 1", sessionId: "s1" });
    f.store.add({ kind: "bug", content: "foo broke 2", sessionId: "s2" });
    f.store.setStatus(String(n.id), "triaged", { by: "operator" });
    assert.equal(f.store.groups()[0]!.status, "triaged");
    assert.throws(() => f.store.setStatus("bug-deadbeef", "wontfix", { by: "operator" }), /no such note group/);
    assert.throws(() => f.store.setStatus("9999", "wontfix", { by: "operator" }), /no such note group/);
  } finally { f.cleanup(); }
});

test("wontfix stays silent where notes are pushed, but notes are still recorded", () => {
  const f = fixture();
  try {
    f.store.add({ kind: "friction", content: "hook takes 3 tries", sessionId: "s1" });
    f.store.add({ kind: "friction", content: "something else entirely", sessionId: "s1" });
    const key = f.store.groups().find((g) => g.label.startsWith("hook"))!.key;
    f.store.setStatus(key, "wontfix", { reason: "known", by: "operator" });
    f.store.add({ kind: "friction", content: "hook takes 5 tries", sessionId: "s2" });
    // recorded: all three are there, the group counts them
    assert.equal(f.store.all(10).length, 3);
    assert.equal(f.store.groups().find((g) => g.key === key)!.count, 2);
    assert.equal(f.store.groups().find((g) => g.key === key)!.status, "wontfix");
    // not surfaced
    assert.deepEqual(f.store.surfaced(10).map((n) => n.content), ["something else entirely"]);
    const silent = silencedNoteIds(f.ledger.database);
    assert.equal(silent.size, 2);
    // digest friction lines skip it
    const d = digest(f.ledger, { hours: 1 });
    assert.deepEqual(d.work.friction, ["something else entirely"]);
  } finally { f.cleanup(); }
});

test("CLI end to end: groups view, resolve, recurrence reopens, wontfix leaves triage (as the operator, on a pty)", { skip: !hasPython && "needs python3 + a pty" }, () => {
  const home = mkdtempSync(join(tmpdir(), "og-ng-cli-"));
  const og = join(home, ".opengate");
  mkdirSync(og, { recursive: true });
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const env = scrubbed({ HOME: home, OPENGATE_HOME: og });
  const cli = join(import.meta.dirname, "cli.ts");
  const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env, cwd: repo, encoding: "utf8" });
  const op = (...args: string[]) => spawnSync("python3", ["-c", PTY_RUNNER, process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args], { env, cwd: repo, encoding: "utf8" });
  try {
    for (const t of ["closeout asked 2 times", "Closeout asked 5 times"]) assert.equal(run("note", "friction", t).status, 0);
    assert.equal(run("note", "bug", "panel crashes on empty ledger").status, 0);
    const groups = JSON.parse(run("notes", "--groups", "--json").stdout) as Array<{ key: string; count: number; status: string; kind: string }>;
    assert.equal(groups.length, 2);
    const g = groups.find((x) => x.count === 2)!;
    assert.match(run("notes", "--groups").stdout, /×2/);
    assert.equal(JSON.parse(run("notes", "--groups", "--kind", "bug", "--json").stdout).length, 1);

    let r = op("note", "resolve", g.key, "--reason", "fixed in 0.9");
    assert.equal(r.status, 0, r.stderr);
    assert.equal((JSON.parse(run("notes", "--groups", "--status", "resolved", "--json").stdout) as unknown[]).length, 1);
    run("note", "friction", "closeout asked 8 times");
    const re = JSON.parse(run("notes", "--groups", "--json").stdout) as Array<{ key: string; status: string; reopenedAt: string | null }>;
    assert.equal(re.find((x) => x.key === g.key)!.status, "open");
    assert.ok(re.find((x) => x.key === g.key)!.reopenedAt);

    const inTriage = () => (JSON.parse(run("triage", "--json").stdout) as { notes: Array<{ text: string }> }).notes.map((n) => n.text);
    assert.ok(inTriage().some((t) => /closeout/i.test(t)));
    r = op("note", "wontfix", g.key, "--reason", "by design");
    assert.equal(r.status, 0, r.stderr);
    run("note", "friction", "closeout asked 11 times");
    assert.ok(!inTriage().some((t) => /closeout/i.test(t)));
    assert.equal(JSON.parse(run("notes", "--groups", "--status", "wontfix", "--json").stdout)[0].count, 4);
    r = op("note", "reopen", g.key);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(inTriage().some((t) => /closeout/i.test(t)));
    assert.notEqual(op("note", "resolve", "friction-00000000").status, 0);
  } finally {
    rmTree(home);
  }
});

test("a realistic fixture of 12 closeout-style notes collapses to 7 groups", () => {
  const f = fixture();
  try {
    const texts: Array<[string, string]> = [
      ["friction", "gate-e2e.py failed 3 times in /Users/alice/opengate: dist was stale (build 4f1a9c0)"],
      ["friction", "gate-e2e.py failed 2 times in /Users/bob/opengate: dist was stale (build 77be21d)"],
      ["friction", "Gate-e2e.py failed 5 times in /home/ci/opengate: dist was stale (build a0c3e99)!"],
      ["friction", "triage printed nothing on 2026-10-01 because backlog.md was missing"],
      ["friction", "triage printed nothing on 2026-10-03 because backlog.md was missing"],
      ["friction", "triage printed nothing because the ledger was locked"],
      ["bug", "panel crashes on empty ledger (run #12)"],
      ["bug", "panel crashes on empty ledger (run #31)"],
      ["bug", "panel crashes on an empty mirror"],
      ["praise", "kapi.py verdict came back in 20 ms"],
      ["praise", "kapi.py verdict came back in 34 ms"],
      ["idea", "show the group key in the closeout prompt"],
    ];
    texts.forEach(([kind, content], i) => f.store.add({ kind: kind as "friction", content, sessionId: `s${i}`, createdAt: iso(i) }));
    const groups = f.store.groups();
    assert.equal(groups.length, 7);
    assert.deepEqual(groups.map((g) => g.count).sort(), [1, 1, 1, 2, 2, 2, 3]);
  } finally { f.cleanup(); }
});

// ---- review findings: self-silencing, proposals, decisions, encryption, index, ids, redaction ---------

const AGENT_ENV = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "agent-sess" };
function cliSandbox() {
  const home = mkdtempSync(join(tmpdir(), "og-ng-actor-"));
  const og = join(home, ".opengate");
  mkdirSync(og, { recursive: true });
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const cli = join(import.meta.dirname, "cli.ts");
  const base = (): NodeJS.ProcessEnv => {
    const e = { ...process.env, HOME: home, OPENGATE_HOME: og };
    for (const k of Object.keys(e)) if (/^(CLAUDE|CODEX|OPENGATE_AGENT)/.test(k) || k === "CLAUDECODE") delete e[k];
    return e;
  };
  const args = (a: string[]) => [process.execPath, "--disable-warning=ExperimentalWarning", cli, ...a];
  /** A bare subprocess: no terminal, no agent environment. */
  const run = (...a: string[]) => spawnSync(args(a)[0]!, args(a).slice(1), { env: base(), cwd: repo, encoding: "utf8" });
  /** Inside a harness tool call: the agent environment is exported. */
  const asAgent = (extra: Record<string, string>, ...a: string[]) => spawnSync(args(a)[0]!, args(a).slice(1), { env: { ...base(), ...AGENT_ENV, ...extra }, cwd: repo, encoding: "utf8" });
  /** The operator at a terminal: stdin is a pty, no agent environment. */
  const asOperator = (...a: string[]) => spawnSync("python3", ["-c", PTY_RUNNER, ...args(a)], { env: base(), cwd: repo, encoding: "utf8" });
  return { home, og, repo, run, asAgent, asOperator, cleanup: () => rmTree(home) };
}
const statusEvents = (og: string) => {
  const l = new Ledger(join(og, "ledger.db"));
  try { return l.ofTypeAfter("NoteGroupStatus", 0).map((e) => ({ session: e.sessionId, ...(JSON.parse(e.payload!) as Record<string, unknown>) })); } finally { l.close(); }
};

test("self-silencing: an agent's `note wontfix` is a proposal — the bug stays in triage, stamped with the agent, not the operator", () => {
  const s = cliSandbox();
  try {
    assert.equal(s.run("note", "bug", "the gate let a force push through in auto mode").status, 0);
    const triageText = () => JSON.stringify(JSON.parse(s.run("triage", "--json", "--all").stdout));
    assert.match(triageText(), /force push/);
    const r = s.asAgent({}, "note", "wontfix", "1", "--reason", "duplicate", "--by", "operator", "--session", "manual");
    assert.equal(r.status, 0, r.stderr);
    const [ev] = statusEvents(s.og);
    assert.equal(ev!.by, "agent:claude-code", "the actor comes from the environment, --by is gone");
    assert.equal(ev!.session, "agent-sess", "--session is ignored when an agent environment is present");
    // still surfaced, and the proposal is visible where the operator looks
    assert.match(triageText(), /force push/);
    assert.match(s.run("triage", "--all").stdout, /agent says wontfix: duplicate — confirm with `opengate note wontfix bug-[0-9a-f]{8}`/);
    const groups = JSON.parse(s.run("notes", "--groups", "--json").stdout) as Array<{ status: string; proposal: { status: string; by: string } | null }>;
    assert.equal(groups[0]!.status, "open");
    assert.deepEqual([groups[0]!.proposal?.status, groups[0]!.proposal?.by], ["wontfix", "agent:claude-code"]);
    assert.match(s.run("notes", "--groups").stdout, /agent says wontfix: duplicate — confirm with `opengate note wontfix bug-/);
    // a bare subprocess (no terminal, no agent env) is `unknown`: also only a proposal
    assert.equal(s.run("note", "wontfix", "1").status, 0);
    assert.equal(statusEvents(s.og).at(-1)!.by, "unknown");
    assert.match(triageText(), /force push/);
  } finally { s.cleanup(); }
});

test("the operator at a terminal silences; confirming an agent's proposal applies it", { skip: !hasPython && "needs python3 + a pty" }, () => {
  const s = cliSandbox();
  try {
    assert.equal(s.run("note", "bug", "the gate let a force push through in auto mode").status, 0);
    assert.equal(s.asAgent({}, "note", "resolve", "1", "--reason", "fixed").status, 0);
    const triageText = () => JSON.stringify(JSON.parse(s.run("triage", "--json", "--all").stdout));
    assert.match(triageText(), /force push/);
    const r = s.asOperator("note", "resolve", "1", "--reason", "confirmed fixed");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(statusEvents(s.og).at(-1)!.by, "operator");
    assert.doesNotMatch(triageText(), /force push/);
    assert.doesNotMatch(s.run("triage", "--all").stdout, /says resolved/, "the proposal is answered");
  } finally { s.cleanup(); }
});

test("only a status set by the operator silences (library level, both actors)", () => {
  const f = fixture();
  try {
    f.store.add({ kind: "friction", content: "panel crashes on empty ledger", sessionId: "s1", createdAt: iso(0) });
    f.store.add({ kind: "friction", content: "hook takes 3 tries", sessionId: "s1", createdAt: iso(1) });
    const bug = f.store.groups().find((g) => g.label.startsWith("panel"))!.key;
    f.store.setStatus(bug, "wontfix", { reason: "dup", by: "agent:codex", at: iso(5) });
    let g = f.store.groups().find((x) => x.key === bug)!;
    assert.equal(g.status, "open");
    assert.deepEqual([g.proposal?.status, g.proposal?.by, g.proposal?.reason], ["wontfix", "agent:codex", "dup"]);
    assert.equal(f.store.surfaced(10).length, 2);
    assert.equal(silencedNoteIds(f.ledger).size, 0);
    assert.equal(silencedNoteIds(f.ledger.database).size, 0);
    assert.equal(digest(f.ledger, { hours: 1, now: Date.parse(iso(30)) }).work.friction.length, 2, "a proposal hides nothing");
    f.store.setStatus(bug, "wontfix", { by: "operator", at: iso(10) });
    g = f.store.groups().find((x) => x.key === bug)!;
    assert.equal(g.status, "wontfix");
    assert.equal(g.proposal, null, "answered");
    assert.deepEqual(f.store.surfaced(10).map((n) => n.content), ["hook takes 3 tries"]);
    assert.deepEqual(digest(f.ledger, { hours: 1, now: Date.parse(iso(30)) }).work.friction, ["hook takes 3 tries"]);
    // a later agent proposal does not undo the operator's call, and is shown as a proposal
    f.store.setStatus(bug, "open", { by: "agent:codex", at: iso(15) });
    g = f.store.groups().find((x) => x.key === bug)!;
    assert.equal(g.status, "wontfix");
    assert.equal(g.proposal?.status, "open");
    // an agent cannot make a resolved group look reopened or resolved either
    f.store.setStatus(f.store.groups().find((x) => x.label.startsWith("hook"))!.key, "resolved", { by: "unknown", at: iso(20) });
    assert.deepEqual(f.store.surfaced(10).map((n) => n.content), ["hook takes 3 tries"]);
  } finally { f.cleanup(); }
});

test("setStatus refuses decision and praise notes; the direction digest never filters", () => {
  const f = fixture();
  try {
    f.ledger.append({ agent: "claude-code", sessionId: "op", eventType: "UserPromptSubmit", cwd: "/proj", payload: { prompt: "we stay on node:test" } });
    const d = f.store.add({ kind: "decision", content: "Stay on node:test; no jest", sessionId: "op" });
    const p = f.store.add({ kind: "praise", content: "kapi verdict came back in 20 ms", sessionId: "op" });
    assert.throws(() => f.store.setStatus(String(d.id), "wontfix", { by: "operator" }), /decision/);
    assert.throws(() => f.store.setStatus(String(p.id), "resolved", { by: "operator" }), /praise/);
    assert.equal(f.ledger.ofTypeAfter("NoteGroupStatus", 0).length, 0);
    // even a status event for a decision that already sits in a ledger (older data) does not hide it from direction
    const key = f.store.groups().find((g) => g.kind === "decision")!.key;
    f.ledger.append({ agent: "opengate", sessionId: "x", eventType: "NoteGroupStatus", payload: { key, kind: "decision", status: "wontfix", by: "operator" } });
    const dir = directionDigest(f.ledger.database, "/proj");
    assert.ok(dir, "the decision is still direction");
    assert.deepEqual(dir.ids, [d.id]);
  } finally { f.cleanup(); }
});

test("CLI refuses to give a decision a status", () => {
  const s = cliSandbox();
  try {
    assert.equal(s.run("note", "decision", "Stay on node:test").status, 0);
    const r = s.run("note", "wontfix", "1");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /decision/);
  } finally { s.cleanup(); }
});

test("at-rest encryption: sealed status events still silence digest, context and triage readers", () => {
  const prev = process.env.OPENGATE_KEY;
  process.env.OPENGATE_KEY = randomBytes(32).toString("hex");
  const f = fixture();
  try {
    f.store.add({ kind: "friction", content: "the closeout hook asked twice in one session", sessionId: "s1" });
    f.store.add({ kind: "friction", content: "something else entirely", sessionId: "s1" });
    f.store.setStatus("1", "wontfix", { reason: "by design", by: "operator" });
    const raw = f.ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'NoteGroupStatus'").get() as { payload: string };
    assert.match(raw.payload, /^enc:v1:/, "the status event really is sealed at rest");
    assert.equal(silencedNoteIds(f.ledger).size, 1);
    assert.deepEqual(f.store.surfaced(10).map((n) => n.content), ["something else entirely"]);
    assert.deepEqual(digest(f.ledger, { hours: 1 }).work.friction, ["something else entirely"]);
    assert.equal(silencedNoteIds(f.ledger.database).size, 0, "a raw handle cannot read the sealed event: the safe side is to surface");
  } finally {
    f.cleanup();
    if (prev === undefined) delete process.env.OPENGATE_KEY; else process.env.OPENGATE_KEY = prev;
  }
});

test("the status query uses the partial index on its literal predicate", () => {
  const f = fixture();
  try {
    const idx = f.ledger.database.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_note_status'").get() as { sql: string } | undefined;
    assert.match(idx?.sql ?? "", /WHERE event_type = 'NoteGroupStatus'/);
    const plan = (f.ledger.database.prepare("EXPLAIN QUERY PLAN SELECT * FROM events WHERE event_type = 'NoteGroupStatus' ORDER BY id").all() as Array<{ detail: string }>).map((r) => r.detail).join(" ");
    assert.match(plan, /idx_events_note_status/);
    assert.deepEqual(f.ledger.noteStatusEvents(), []);
    f.store.add({ kind: "bug", content: "b1", sessionId: "s" });
    f.store.setStatus("1", "triaged", { by: "operator" });
    assert.equal(f.ledger.noteStatusEvents().length, 1);
  } finally { f.cleanup(); }
});

test("a status event stores every note id of its group, so a later regrouping cannot orphan it", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 25; i++) f.store.add({ kind: "friction", content: `retry loop number ${i}`, sessionId: `s${i}` });
    f.store.setStatus("1", "wontfix", { by: "operator" });
    const p = JSON.parse(f.ledger.noteStatusEvents()[0]!.payload!) as { noteIds: number[]; notes: number };
    assert.equal(p.notes, 25);
    assert.equal(p.noteIds.length, 25);
    assert.deepEqual(p.noteIds, Array.from({ length: 25 }, (_, i) => i + 1));
  } finally { f.cleanup(); }
});

test("`notes --groups` redacts the status reason (text and JSON) and sorts by count BEFORE applying --limit", () => {
  const s = cliSandbox();
  try {
    const secret = "sk-" + "Ab12Cd34Ef56Gh78Ij90Kl12";
    for (const t of ["rare thing happened once", "common thing again 2", "Common thing again 7!", "common thing again 3"]) assert.equal(s.run("note", "friction", t).status, 0);
    // the newest note belongs to the smaller group; the biggest group is older
    assert.equal(s.run("note", "friction", "brand new one-off").status, 0);
    const r = s.asAgent({}, "note", "triage", "2", "--reason", `see ${secret} in the log`);
    assert.equal(r.status, 0, r.stderr);
    const text = s.run("notes", "--groups").stdout;
    const json = s.run("notes", "--groups", "--json").stdout;
    assert.ok(!text.includes(secret) && !json.includes(secret), "reason redacted in both outputs");
    const top = JSON.parse(s.run("notes", "--groups", "--limit", "1", "--json").stdout) as Array<{ count: number }>;
    assert.equal(top.length, 1);
    assert.equal(top[0]!.count, 3, "the largest group survives the cut, not the most recent one");
    const lines = s.run("notes", "--groups", "--limit", "2").stdout.split("\n").filter((l) => /×\d/.test(l));
    assert.match(lines[0]!, /×3/);
  } finally { s.cleanup(); }
});

test("forge honours the operator's silence on area notes, and ignores an agent's proposal", { skip: !hasPython && "needs python3 + a pty" }, () => {
  const s = cliSandbox();
  try {
    for (const session of ["sess-a", "sess-b"]) {
      assert.equal(s.asAgent({ CLAUDE_CODE_SESSION_ID: session }, "note", "friction", "deploy script hangs on the lock", "--area", "deploy").status, 0);
    }
    const drafts = () => /(\d+) draft\(s\)/.exec(s.run("forge", "propose", "--dry-run", "--min-sessions", "2").stdout)?.[1];
    assert.equal(drafts(), "1");
    assert.equal(s.asAgent({}, "note", "wontfix", "1").status, 0);
    assert.equal(drafts(), "1", "a proposal hides nothing");
    assert.equal(s.asOperator("note", "wontfix", "1").status, 0);
    assert.equal(drafts(), "0");
    assert.equal(s.asOperator("note", "reopen", "1").status, 0);
    assert.equal(drafts(), "1");
  } finally { s.cleanup(); }
});
