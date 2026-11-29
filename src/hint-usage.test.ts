import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { anchors, hintUsage, renderHintUsage } from "./hint-usage.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), "og-hintuse-")), "ledger.db"));
  const seed = ledger.append({ agent: "t", sessionId: "seed", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/repo/x" } }, cwd: "/repo" });
  const store = new MemoryStore(ledger);
  const fact = (content: string) => store.add({ kind: "fact", content, scope: "/repo", confidence: 0.8, sourceEventIds: [seed.id] }).id;
  const ev = (sessionId: string, eventType: string, payload: unknown, opts: { agent?: string; toolName?: string } = {}) =>
    ledger.append({ agent: opts.agent ?? "claude-code", sessionId, eventType, toolName: opts.toolName ?? null, payload, cwd: "/repo" });
  const prompt = (s: string, text: string) => ev(s, "UserPromptSubmit", { prompt: text }).id;
  const hintFacts = (s: string, promptId: number, ids: number[]) =>
    ev(s, "PromptHint", { prompt: promptId, mode: "facts", facts: ids.length, returned: ids, terms: ["x"], tokens: 40 }, { agent: "opengate" });
  const hintPointer = (s: string, promptId: number) => ev(s, "PromptHint", { prompt: promptId, facts: 3, terms: ["x"] }, { agent: "opengate" });
  const recall = (s: string, via: string, ids: number[]) => ev(s, "Recall", { query: "q", via, returned: ids }, { agent: "opengate" });
  const tool = (s: string, toolName: string, input: unknown, response?: unknown) =>
    ev(s, "PostToolUse", { tool_input: input, ...(response === undefined ? {} : { tool_response: response }) }, { toolName });
  const run = () => hintUsage(ledger.scanAll(), (id) => store.get(id)?.content ?? null);
  return { ledger, store, fact, prompt, hintFacts, hintPointer, recall, tool, run };
}

test("anchors are the terms an agent would only type on purpose: paths, file names, code identifiers, flags, backticked spans", () => {
  const a = anchors("The policy.json file supports a factGrade block; run `node scripts/sync-public.mjs` with --include-older, see src/policy.ts and HINT_MIN_HITS or user_version.");
  for (const want of ["policy.json", "factGrade", "node scripts/sync-public.mjs", "--include-older", "src/policy.ts", "HINT_MIN_HITS", "user_version"]) {
    assert.ok(a.includes(want), `${want} missing from ${JSON.stringify(a)}`);
  }
  // Ordinary words, brand names and prose slashes are what any tool call might contain.
  assert.deepEqual(anchors("The partners footer shows logos for GitHub, TypeScript and Turkish Airlines, and/or others."), []);
  assert.deepEqual(anchors("short a.b x_y"), [], "too short to be distinctive");
});

test("a handed fact whose distinctive term shows up in the agent's next tool call counts as echoed; silence is no trace; no term is cannot-tell", () => {
  const f = fixture();
  const echoed = f.fact("The policy.json file supports a factGrade configuration.");
  const ignored = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const vague = f.fact("The partners footer displays logos for several airlines.");
  const p = f.prompt("s1", "how is grading configured here?");
  f.hintFacts("s1", p, [echoed, ignored, vague]);
  f.tool("s1", "Read", { file_path: "/repo/policy.json" });
  const u = f.run();
  assert.deepEqual(u.hints, { pointer: 0, facts: 1, sessions: 1 });
  assert.deepEqual(u.facts, { handed: 3, pulled: 0, echoed: 1, noTrace: 1, cannotTell: 1 });
  f.ledger.close();
});

test("an echo must follow the hint: a term the operator typed, or the agent used before the hint, is not counted", () => {
  const f = fixture();
  const fromPrompt = f.fact("The policy.json file supports a factGrade configuration.");
  const fromBefore = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const p0 = f.prompt("s1", "look around");
  f.tool("s1", "Bash", { command: "cat ops/shop-deploy.sh" });
  const p = f.prompt("s1", "what does policy.json say about factGrade?");
  f.hintFacts("s1", p, [fromPrompt, fromBefore]);
  f.tool("s1", "Read", { file_path: "/repo/policy.json" });
  f.tool("s1", "Bash", { command: "bash ops/shop-deploy.sh" });
  assert.ok(p0 < p);
  const u = f.run();
  assert.equal(u.facts.echoed, 0);
  assert.equal(u.facts.cannotTell, 2, "every anchor was already in the session; we cannot tell what the hint caused");
  f.ledger.close();
});

test("an echo is bound to the hinted turn and to what the agent typed, never to what a tool returned", () => {
  const f = fixture();
  const later = f.fact("The policy.json file supports a factGrade configuration.");
  const inResponse = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const p = f.prompt("s1", "anything about grading?");
  f.hintFacts("s1", p, [later, inResponse]);
  f.tool("s1", "Bash", { command: "ls ops" }, "shop-deploy.sh\nREADME");
  f.prompt("s1", "next question");
  f.tool("s1", "Read", { file_path: "/repo/policy.json" });
  const u = f.run();
  assert.deepEqual(u.facts, { handed: 2, pulled: 0, echoed: 0, noTrace: 2, cannotTell: 0 });
  f.ledger.close();
});

test("a turn the agent answered without a single tool call shows nothing either way: cannot tell, not no trace", () => {
  const f = fixture();
  const a = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const p = f.prompt("s1", "how do deploys work?");
  f.hintFacts("s1", p, [a]);
  f.prompt("s1", "thanks");
  const u = f.run();
  assert.deepEqual(u.facts, { handed: 1, pulled: 0, echoed: 0, noTrace: 0, cannotTell: 1 });
  f.ledger.close();
});

test("a prompt the ledger kept only the head of cannot rule out that the operator typed the term: cannot tell", () => {
  const f = fixture();
  const a = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const p = f.ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "UserPromptSubmit", payload: { prompt: { __opengate_truncated: true, originalBytes: 90_000, head: "a long paste…" } } }).id;
  f.hintFacts("s1", p, [a]);
  f.tool("s1", "Bash", { command: "bash ops/shop-deploy.sh" });
  const u = f.run();
  assert.deepEqual(u.facts, { handed: 1, pulled: 0, echoed: 0, noTrace: 0, cannotTell: 1 });
  f.ledger.close();
});

test("asking for a handed fact again — an explicit recall or a why on its id — counts as pulled", () => {
  const f = fixture();
  const a = f.fact("The policy.json file supports a factGrade configuration.");
  const b = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const c = f.fact("Tests run with node --test and need no build step.");
  const p = f.prompt("s1", "how do deploys and grading work?");
  f.hintFacts("s1", p, [a, b, c]);
  f.recall("s1", "mcp", [a]);
  f.tool("s1", "mcp__opengate__why", { query: `#${b}` });
  f.tool("s1", "Bash", { command: `opengate why ${c}` });
  const u = f.run();
  assert.deepEqual(u.facts, { handed: 3, pulled: 3, echoed: 0, noTrace: 0, cannotTell: 0 });
  assert.equal(u.missed.facts, 0, "asking again for what was handed is not a miss");
  f.ledger.close();
});

test("a pointer hint is taken up when the agent recalls in the same turn; what that recall returns is the hint working, not a miss", () => {
  const f = fixture();
  const a = f.fact("The policy.json file supports a factGrade configuration.");
  const p1 = f.prompt("s1", "how does grading work?");
  f.hintPointer("s1", p1);
  f.recall("s1", "cli", [a]);
  const p2 = f.prompt("s1", "and the panel?");
  f.hintPointer("s1", p2);
  f.prompt("s1", "ok");
  f.recall("s1", "cli", []);
  const u = f.run();
  assert.deepEqual(u.hints, { pointer: 2, facts: 0, sessions: 1 });
  assert.deepEqual(u.pointer, { turns: 2, recalled: 1 });
  assert.equal(u.missed.facts, 0);
  f.ledger.close();
});

test("a fact the agent asked for that no hint in the session handed is a miss, split by whether the hint spoke on that turn", () => {
  const f = fixture();
  const a = f.fact("The policy.json file supports a factGrade configuration.");
  const b = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const c = f.fact("Tests run with node --test and need no build step.");
  // Turn 1: the hint handed a; the agent then asked and got a and b → b missed, the hint spoke.
  const p1 = f.prompt("s1", "grading?");
  f.hintFacts("s1", p1, [a]);
  f.recall("s1", "mcp", [a, b]);
  // Turn 2: the hint stayed silent; the agent asked and got a (handed earlier in the session) and b again.
  f.prompt("s1", "and deploys?");
  f.recall("s1", "cli", [a, b]);
  // Another session, silent hint, asks for b and c.
  f.prompt("s2", "tests?");
  f.recall("s2", "mcp", [b, c]);
  // Not agent pulls: the hint's own receipt and the phone.
  f.recall("s2", "hint", [c]);
  f.recall("s2", "telegram", [c]);
  // A pull with no prompt turn to stand in (a shell outside a session).
  f.recall("cli", "cli", [c]);
  const u = f.run();
  assert.equal(u.missed.pulls, 3, "three recalls asked for something no hint handed");
  assert.equal(u.missed.facts, 4, "s1: b twice; s2: b and c");
  assert.equal(u.missed.hintSpoke, 1);
  assert.equal(u.missed.hintSilent, 2);
  assert.equal(u.missed.outsideTurn, 1);
  assert.deepEqual(u.missed.top[0], { id: b, times: 3 });
  f.ledger.close();
});

test("a payload that cannot be read is counted, never guessed at", () => {
  const sealed = { id: 1, ts: "2026-10-04T00:00:00.000Z", agent: "opengate", sessionId: "s1", eventType: "PromptHint", toolName: null, payload: null, payloadBytes: 10, cwd: null, prevHash: "", hash: "", encrypted: true } as LedgerEvent;
  const u = hintUsage([sealed], () => null);
  assert.equal(u.unreadable, 1);
  assert.equal(u.hints.facts + u.hints.pointer, 0);
});

test("the report marks every rate as an estimate, says what 'used' can and cannot see, and records nothing", () => {
  const f = fixture();
  const a = f.fact("The policy.json file supports a factGrade configuration.");
  const b = f.fact("Deploys go through ops/shop-deploy.sh, never a mirror sync.");
  const p = f.prompt("s1", "grading?");
  f.hintFacts("s1", p, [a, b]);
  f.tool("s1", "Read", { file_path: "/repo/policy.json" });
  f.prompt("s2", "deploys?");
  f.recall("s2", "mcp", [b]);
  const text = renderHintUsage(f.run(), 14, (id) => f.store.get(id)?.content ?? null);
  assert.match(text, /last 14 days/);
  assert.match(text, /~50%/);
  assert.match(text, /only what the agent typed into a tool call/);
  assert.match(text, new RegExp(`#${b} ×1`));
  assert.match(text, /nothing was recorded/i);
  f.ledger.close();
});

test("`opengate hint --usage --json` reads the window from the real ledger: prompts, hints, recalls, and tool calls only where a hint spoke", () => {
  const home = mkdtempSync(join(tmpdir(), "og-hintuse-cli-"));
  try {
    mkdirSync(join(home, ".opengate"));
    const ledger = new Ledger(join(home, ".opengate", "ledger.db"));
    const seed = ledger.append({ agent: "t", sessionId: "seed", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/x" } } });
    const store = new MemoryStore(ledger);
    const a = store.add({ kind: "fact", content: "The policy.json file supports a factGrade configuration.", scope: "/repo", confidence: 0.8, sourceEventIds: [seed.id] }).id;
    const p = ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "UserPromptSubmit", payload: { prompt: "grading?" } }).id;
    ledger.append({ agent: "opengate", sessionId: "s1", eventType: "PromptHint", payload: { prompt: p, mode: "facts", facts: 1, returned: [a], terms: ["x"], tokens: 30 } });
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/repo/policy.json" } } });
    // A session no hint spoke in: its tool calls are not read, its recalls are.
    ledger.append({ agent: "claude-code", sessionId: "s2", eventType: "UserPromptSubmit", payload: { prompt: "and this?" } });
    ledger.append({ agent: "claude-code", sessionId: "s2", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/repo/policy.json" } } });
    ledger.append({ agent: "opengate", sessionId: "s2", eventType: "Recall", payload: { query: "q", via: "mcp", returned: [a] } });
    ledger.close();
    const env = { ...process.env, HOME: home, OPENGATE_HOME: join(home, ".opengate") };
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "hint", "--usage", "--json"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const u = JSON.parse(r.stdout) as ReturnType<typeof hintUsage> & { days: number };
    assert.equal(u.days, 14);
    assert.deepEqual(u.facts, { handed: 1, pulled: 0, echoed: 1, noTrace: 0, cannotTell: 0 });
    assert.deepEqual({ facts: u.missed.facts, silent: u.missed.hintSilent }, { facts: 1, silent: 1 });
  } finally {
    rmTree(home);
  }
});
