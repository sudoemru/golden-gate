import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { summarize } from "./gate.ts";
import { renderReplay, replayInputs, replayPolicies, replayRatePolicies } from "./policy-replay.ts";
import { DEFAULT_POLICY, withBuiltins, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

function history() {
  const dir = mkdtempSync(join(tmpdir(), "og-replay-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const call = (session: string, command: string, ran: boolean) => {
    ledger.append({ agent: "claude-code", sessionId: session, eventType: "GateDecision", toolName: "Bash", cwd: "/p", payload: { decision: ran ? "allow" : "deny", summary: summarize("Bash", { command }) } });
    if (ran) ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command, description: "x" } } });
  };
  call("s1", "npm test", true);
  call("s1", "make deploy", true);
  call("s2", "make deploy --prod", false);
  call("s2", "ls", true);
  const events = ledger.scanAll();
  ledger.close();
  rmTree(dir);
  return events;
}

const current: Policy = { version: 1, default: "allow", rules: [] };
const tighter: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^make\\s+deploy" }, action: "ask", reason: "deploys ask" }] };

test("each gated call is rebuilt from the result that followed it; one that never ran comes from the summary", () => {
  const { inputs, skipped } = replayInputs(history());
  assert.equal(inputs.length, 4);
  assert.equal(skipped, 0);
  const denied = inputs.find((x) => x.approx)!;
  assert.deepEqual(denied.input, { command: "make deploy --prod" });
  assert.equal(inputs.filter((x) => !x.approx).length, 3);
  assert.deepEqual(inputs[0]!.input, { command: "npm test", description: "x" }, "the full input, not the summary");
});

test("the same policy changes nothing; a tighter one names exactly the calls it would catch", () => {
  const { inputs } = replayInputs(history());
  assert.equal(replayPolicies(inputs, current, current).changed, 0);
  const r = replayPolicies(inputs, current, tighter);
  assert.equal(r.changed, 2);
  assert.equal(r.loosened, 0);
  assert.deepEqual(r.transitions.map((t) => [t.from, t.to, t.n]), [["allow", "ask", 2]]);
});

test("a looser candidate is flagged, and listed first", () => {
  const { inputs } = replayInputs(history());
  const r = replayPolicies(inputs, tighter, current);
  assert.equal(r.loosened, 2);
  assert.equal(r.transitions[0]!.loosens, true);
  assert.match(renderReplay(r, 30, "candidate.json"), /LOOSER than today[\s\S]*⚠ loosens/);
});

test("rolling replay limits only the call still inside the window and admits the expired one", () => {
  const inputs = [0, 10, 20, 70].map((seconds, i) => ({ eventId: i + 1, ts: new Date(Date.UTC(2026, 8, 27, 12, 0, seconds)).toISOString(), agent: "codex", cwd: "/p", toolName: "Bash", input: { command: "ls" }, approx: false }));
  const limited: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 2 }, reason: "loop" }] };
  const r = replayRatePolicies(inputs, current, limited);
  assert.equal(r.changed, 1);
  assert.deepEqual(r.transitions.map((t) => [t.from, t.to, t.n, t.examples.map((x) => x.eventId)]), [["allow", "deny", 1, [3]]]);
  assert.deepEqual(r.rate.candidate, { ask: 0, deny: 1 });
});

test("rate replay is deterministic and an identical policy has zero diff", () => {
  const { inputs } = replayInputs(history());
  const a = replayRatePolicies(inputs, tighter, tighter);
  const b = replayRatePolicies(inputs, tighter, tighter);
  assert.equal(a.changed, 0);
  assert.deepEqual(a, b);
  assert.equal(renderReplay(a, 30, "same.json"), renderReplay(b, 30, "same.json"));
});

// ── review 27.09: replay mirrors the live rate guard ─────────────────────────

const at = (seconds: number, i: number, over: Partial<{ toolName: string; cwd: string | null }> = {}) => ({
  eventId: i + 1, ts: new Date(Date.UTC(2026, 8, 27, 12, 0, seconds)).toISOString(), agent: "codex", cwd: "/p" as string | null,
  toolName: "Bash", input: { command: "ls" }, approx: false, ...over,
});
const decisionsOf = (r: ReturnType<typeof replayRatePolicies>, n: number) => {
  const by = new Map<number, string>();
  for (const t of r.transitions) for (const x of t.examples) by.set(x.eventId, t.to);
  return Array.from({ length: n }, (_, i) => by.get(i + 1) ?? "allow");
};

test("replay: a breached deny guard wins over an earlier ask guard, and asked calls count toward it", () => {
  const inputs = [0, 1, 2, 3].map((s, i) => at(s, i));
  const p: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", action: "ask", rate: { window_s: 60, max: 1 }, reason: "soft" },
    { tool: "Bash", action: "deny", rate: { window_s: 60, max: 2 }, reason: "hard" },
  ] };
  const r = replayRatePolicies(inputs, current, p);
  assert.deepEqual(decisionsOf(r, 4), ["allow", "ask", "deny", "deny"]);
  assert.deepEqual(r.rate.candidate, { ask: 1, deny: 2 });
});

test("replay: a tool:\"*\" guard counts every tool in one bucket", () => {
  const inputs = [at(0, 0, { toolName: "Bash" }), at(1, 1, { toolName: "Read" }), at(2, 2, { toolName: "Edit" })];
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "*", action: "deny", rate: { window_s: 60, max: 2 }, reason: "all tools" }] };
  assert.deepEqual(decisionsOf(replayRatePolicies(inputs, current, p), 3), ["allow", "allow", "deny"]);
});

test("replay: the bucket is the project, not the raw cwd string", () => {
  const inputs = [at(0, 0, { cwd: "/nonexistent-og-proj" }), at(1, 1, { cwd: "/nonexistent-og-proj/" })];
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 1 } }] };
  assert.deepEqual(decisionsOf(replayRatePolicies(inputs, current, p), 2), ["allow", "deny"]);
});

test("a live timed allow in the candidate is seen by replay: counted as looser and labelled with its expiry", () => {
  const cmd = ["git", "push", "--" + "force", "origin", "main"].join(" ");
  const inputs = [{ eventId: 1, ts: new Date().toISOString(), agent: "claude-code", cwd: "/p", toolName: "Bash", input: { command: cmd }, approx: false }];
  const now = Date.parse("2026-10-04T12:00:00Z");
  const exp = "2026-10-05T12:00:00Z";
  const timed = withBuiltins({ version: 1, default: "allow", rules: [], timedAllows: [{ tool: "Bash", argMatches: { command: "." }, action: "allow", expires: exp }] });
  const r = replayRatePolicies(inputs, DEFAULT_POLICY, timed, 0, now);
  assert.equal(r.loosened, 1, "an invisible timed allow would under-report this");
  assert.match(r.transitions[0]!.examples[0]!.text, /\(timed until 2026-10-05T12:00:00Z\)/);
  assert.match(renderReplay(r, 30, "candidate.json"), /timed until/);
  // after the expiry the same candidate changes nothing
  assert.equal(replayRatePolicies(inputs, DEFAULT_POLICY, timed, 0, Date.parse(exp) + 1).changed, 0);
});
