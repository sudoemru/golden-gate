import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import type { Note } from "./notes.ts";
import type { OpenTask } from "./tasks.ts";
import { judgeTriage, parseBacklog, renderTriage, triage, TRIAGE_QUESTIONS } from "./triage.ts";
import type { Judge, JudgeResult } from "./judge.ts";
import { rmTree } from "./fs.testkit.ts";

const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const ago = (days: number): string => new Date(NOW - days * 86_400_000).toISOString();
let nextId = 1;
const ev = (eventType: string, payload: unknown, o: { days?: number; agent?: string; sessionId?: string; toolName?: string } = {}): LedgerEvent => ({
  id: nextId++, ts: ago(o.days ?? 0), agent: o.agent ?? "claude-code", sessionId: o.sessionId ?? "s1", eventType, toolName: o.toolName ?? null,
  payload: JSON.stringify(payload), payloadBytes: 10, cwd: "/repo", prevHash: "", hash: "",
});
const todo = (id: number, content: string, days = 5, extra: Partial<OpenTask> = {}): OpenTask => ({
  id, content, area: null, scope: "/repo", sessionId: "s0", createdAt: ago(days), closedAt: null, goalId: null, sourceEventIds: [], stale: false, ...extra,
});
const note = (id: number, kind: Note["kind"], content: string, days = 1): Note => ({ id, kind, content, area: null, sessionId: "s0", createdAt: ago(days), sourceEventIds: [] });

test("parseBacklog reads open GFM task items: the #N id, the trailing date, nothing that is already done", () => {
  const md = [
    "# backlog",
    "- [ ] #71 Parity additions — next: latency `2026-10-04`",
    "- [x] #70 shipped already `2026-10-01`",
    "* [ ] an item with no id",
    "  - [ ] #12 `@sen` gh auth login `2026-09-04`",
    "plain prose line",
  ].join("\n");
  assert.deepEqual(parseBacklog(md), [
    { id: "71", text: "Parity additions — next: latency", date: "2026-10-04", line: 2 },
    { id: null, text: "an item with no id", date: null, line: 4 },
    { id: "12", text: "`@sen` gh auth login", date: "2026-09-04", line: 5 },
  ]);
});

test("work tagged for the human waits apart; the rest is ranked — related friction and citations above mere heat — each with its reason", () => {
  const backlog = parseBacklog([
    "- [ ] #1 `@sen` gh auth login `2026-09-04`",
    "- [ ] #2 measure hookLatency coverage for subagent transcripts `2026-10-01`",
    "- [ ] #3 rename the panelPresence heartbeat file `2026-09-20`",
    "- [ ] #4 tidy the release-battery notes `2026-09-01`",
  ].join("\n"));
  const todos = [todo(9, "investigate sessionHint startup cost on SessionStart", 2)];
  const notes = [
    note(50, "friction", "panelPresence heartbeat file name confuses the doctor check"),
    note(51, "bug", "panelPresence heartbeat file never expires"),
  ];
  const events = [
    ev("UserPromptSubmit", { prompt: "why is hookLatency coverage partial for subagent transcripts? see backlog #2" }, { days: 1 }),
    ev("PostToolUse", { tool_input: { command: "grep -rn hookLatency src" } }, { toolName: "Bash" }),
    ev("UserPromptSubmit", { prompt: "after that, backlog #3 too" }, { days: 2 }),
  ];
  const t = triage({ todos, backlog, notes, events, now: NOW, cwd: "/repo" }, { limit: 5 });
  assert.deepEqual(t.waiting.map((w) => w.id), ["backlog #1"]);
  // Triage surfaces what is being missed: a bug and a friction note pointing at #3 outrank #2, which is merely in use.
  assert.deepEqual(t.next.slice(0, 2).map((w) => w.id), ["backlog #3", "backlog #2"]);
  assert.match(t.next[1]!.why.join(" · "), /in use in the last 3 days/);
  assert.match(t.next[1]!.why.join(" · "), /cited 1×/);
  const three = t.next.find((w) => w.id === "backlog #3")!;
  assert.match(three.why.join(" · "), /2 related note\(s\)/);
  const four = t.next.find((w) => w.id === "backlog #4")!;
  assert.ok(t.next.indexOf(four) > t.next.indexOf(three), "nothing points at #4: it ranks below");
  assert.equal(t.counts.todos, 1);
  assert.equal(t.counts.backlog, 4);
});

test("notes on one subject group together; decisions and praise are not triage; a quiet old note drops out", () => {
  const notes = [
    note(92, "friction", "codex dropped the S0 lane at part 6/7 with 'workspace is out of credits'", 2),
    note(82, "bug", "codex exec failed mid-run on 3 parallel analyses with 'workspace is out of credits'", 9),
    note(40, "decision", "codex lanes stay read-only for review steps", 1),
    note(41, "praise", "the gate caught a destructive command", 1),
    note(10, "friction", "an ancient complaint about the panel colours", 40),
  ];
  const t = triage({ todos: [], backlog: [], notes, events: [], now: NOW }, { limit: 5 });
  assert.equal(t.notes.length, 1);
  assert.deepEqual(t.notes[0]!.ids, [92, 82]);
  assert.equal(t.notes[0]!.kind, "bug", "the group carries its most serious kind");
  assert.match(t.notes[0]!.why.join(" · "), /×2/);
});

test("asks the gate raised are grouped by rule, with how many reached nobody; live one-time codes are counted", () => {
  const ask = (rule: string, decision: string, days = 1) => ev("GateDecision", { decision, policy_action: "ask", reason: `${rule} — approval state is unavailable`, rule }, { days, toolName: "Bash" });
  const events = [
    ask("Recursive force delete", "deny"), ask("Recursive force delete", "deny"), ask("Recursive force delete", "allow"),
    ask("Publishes a release", "deny"), ask("Old one", "deny", 9),
    ev("GateDecision", { decision: "allow", policy_action: "allow", rule: null }, { toolName: "Read" }),
    ev("ApprovalPending", { code: "1234", call: "h", expires_at: new Date(NOW + 300_000).toISOString() }, { sessionId: "s7" }),
    ev("ApprovalPending", { code: "5678", call: "h2", expires_at: new Date(NOW - 1000).toISOString() }, { sessionId: "s7" }),
  ];
  const t = triage({ todos: [], backlog: [], notes: [], events, now: NOW }, { limit: 5 });
  assert.deepEqual(t.asks.map((a) => [a.rule, a.asks, a.denied]), [["Recursive force delete", 3, 2], ["Publishes a release", 1, 1]]);
  assert.equal(t.pendingCodes, 1, "the expired code is not pending");
  const consumed = triage({ todos: [], backlog: [], notes: [], events: [...events, ev("ApprovalConsumed", { pending: events[6]!.id }, { sessionId: "s7" })], now: NOW });
  assert.equal(consumed.pendingCodes, 0);
});

test("the report names each section only when it has something, and every work line carries a reason", () => {
  const t = triage({ todos: [todo(3, "wire the deployHook retry")], backlog: [], notes: [], events: [], now: NOW, cwd: "/repo" });
  const text = renderTriage(t);
  assert.match(text, /Next up/);
  assert.match(text, /todo #3 +wire the deployHook retry/);
  assert.match(text, /5 d old/);
  assert.doesNotMatch(text, /Waiting on you|Recurring friction|Asks nobody answered/);
  assert.match(renderTriage(triage({ todos: [], backlog: [], notes: [], events: [], now: NOW })), /Nothing to triage/);
});

test("`opengate triage --json` reads the project's backlog.md and the ledger, and leaves a TriageRun receipt", () => {
  const home = mkdtempSync(join(tmpdir(), "og-triage-"));
  try {
    const og = join(home, ".opengate");
    const repo = join(home, "repo");
    mkdirSync(og);
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "backlog.md"), "- [ ] #5 `@sen` npm login\n- [ ] #6 add the triage section to the panel `2026-10-04`\n");
    const env = { ...process.env, HOME: home, OPENGATE_HOME: og };
    const cli = join(import.meta.dirname, "cli.ts");
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "triage", "--json"], { env, cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { waiting: Array<{ id: string }>; next: Array<{ id: string }> };
    assert.deepEqual(out.waiting.map((w) => w.id), ["backlog #5"]);
    assert.deepEqual(out.next.map((w) => w.id), ["backlog #6"]);
    const ledger = new Ledger(join(og, "ledger.db"));
    const receipt = ledger.recent(5).find((e) => e.eventType === "TriageRun");
    ledger.close();
    assert.ok(receipt, "a TriageRun receipt");
    assert.deepEqual((JSON.parse(receipt!.payload!) as { counts: { backlog: number } }).counts.backlog, 2);
  } finally {
    rmTree(home);
  }
});

const fakeJudge = (answer: (state: string) => JudgeResult | Promise<JudgeResult>): Judge & { asked: string[] } => {
  const asked: string[] = [];
  return { name: "fake", local: true, available: () => true, asked, ask: async (state) => { asked.push(state); return answer(state); } };
};
const yes = (pu: number, pb: number): JudgeResult => ({ ok: true, ms: 5, inputChars: 10, answers: [{ id: "urgent", type: "bool", p: pu }, { id: "unblocks", type: "bool", p: pb }] });

test("a judge re-ranks the top of the work list with two yes/no questions; its answer is on the line, the model-free reasons stay", async () => {
  assert.deepEqual(TRIAGE_QUESTIONS.map((q) => q.type), ["bool", "bool"], "bool only: the one type every provider (Jev included) answers");
  const t = triage({ todos: [todo(1, "polish the panel colours", 30), todo(2, "the gate denies every Bash call after the upgrade", 1)], backlog: [], notes: [], events: [], now: NOW, cwd: "/repo" }, { limit: 5 });
  assert.equal(t.next[0]!.id, "todo #1", "model-free: equal score, older first");
  const judge = fakeJudge((s) => (s.includes("denies every Bash") ? yes(0.9, 0.8) : yes(0.1, 0.05)));
  const r = await judgeTriage(t, judge, { top: 12 });
  assert.deepEqual(r.triage.next.map((w) => w.id), ["todo #2", "todo #1"]);
  assert.match(r.triage.next[0]!.why.join(" · "), /judge urgent 0\.90 · unblocks 0\.80/);
  assert.match(r.triage.next[0]!.why.join(" · "), /this project/, "the counted reasons stay");
  assert.deepEqual({ asked: r.asked, answered: r.answered }, { asked: 2, answered: 2 });
  assert.deepEqual(r.before, ["todo #1", "todo #2"]);
  assert.ok(!judge.asked.some((s) => s.includes("/repo")), "no paths leave for the judge beyond the item text");
});

test("a judge that fails, or a run out of time, leaves those items exactly where the model-free order put them", async () => {
  const t = triage({ todos: [todo(1, "first thing", 30), todo(2, "second thing", 20), todo(3, "third thing", 10)], backlog: [], notes: [], events: [], now: NOW, cwd: "/repo" }, { limit: 5 });
  const down = await judgeTriage(t, fakeJudge(() => ({ ok: false, why: "timeout", ms: 1500 })), { top: 12 });
  assert.deepEqual(down.triage.next.map((w) => w.id), ["todo #1", "todo #2", "todo #3"]);
  assert.match(down.triage.next[0]!.why.join(" · "), /judge: no answer \(timeout\)/);
  assert.equal(down.failed.timeout, 3);
  let clock = 0;
  const slow = fakeJudge(() => { clock += 40_000; return yes(0.9, 0.9); });
  const budget = await judgeTriage(t, slow, { top: 12, totalMs: 60_000, now: () => clock });
  assert.equal(slow.asked.length, 2, "the third would start after the budget");
  assert.match(budget.triage.next.find((w) => w.id === "todo #3")!.why.join(" · "), /judge: not asked \(time budget\)/);
});
