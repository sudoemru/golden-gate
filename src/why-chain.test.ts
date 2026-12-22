/**
 * `opengate why <event id>` (why-chain.ts): the receipt chain around one event. The flows below are made by the real
 * gate, the real approval command path and a real `ask` against a fake provider on 127.0.0.1 — the chain is read
 * from what those wrote, not from hand-made receipts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { decideApproval } from "./approver-panel.ts";
import { standingFor } from "./standing.ts";
import { loopGuardFor } from "./loop-guard.ts";
import { receiptChain, renderChain } from "./why-chain.ts";
import { rmTree } from "./fs.testkit.ts";
import { ask } from "./models/ask.ts";
import { homeModelsPath } from "./models/config.ts";
import { anthropicMessage, asRemote, fakeProvider } from "./models/fake-openai.testkit.ts";
import { setModelKey } from "./models/keys.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const DAY = 86_400_000;
const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const DENY_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bforbidden\\b" }, action: "deny", reason: "Never this" };
const POLICY: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE, DENY_RULE] } as Policy);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-whychain-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}
type Fx = ReturnType<typeof fixture>;
const hook = (o: { tool?: string; input: Record<string, unknown>; session?: string; toolUse?: string }) => JSON.stringify({ hook_event_name: "PreToolUse", session_id: o.session ?? "s1", tool_name: o.tool ?? "Bash", tool_input: o.input, cwd: "/work/p", ...(o.toolUse ? { tool_use_id: o.toolUse } : {}) });
const gate = (f: Fx, payload: string) => runGate(payload, {
  policy: POLICY, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, POLICY), loopGuard: loopGuardFor(f.ledger, POLICY),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
});
const last = (l: Ledger, type: string) => l.scanAll().filter((e) => e.eventType === type).at(-1)!;
const payloadOf = (e: { payload: string | null }) => JSON.parse(e.payload ?? "{}") as Record<string, any>;

test("approval → grant → rule and decision → the call that ran: one chain, in ledger order, from either end", async () => {
  const f = fixture();
  try {
    const deploy = { command: "make deploy" };
    assert.equal((await gate(f, hook({ input: deploy, toolUse: "tu_1" }))).exitCode, 2, "asked");
    const request = last(f.ledger, "ApprovalRequested");
    // The operator answers in the terminal: approve, and keep approving this exact call for a day.
    const answered = decideApproval(f.ledger, payloadOf(request).nonce as string, "approve", Date.now(), "cli", { forMs: DAY, policy: POLICY });
    assert.ok(answered.ok, answered.message);
    assert.equal((await gate(f, hook({ input: deploy, toolUse: "tu_2" }))).exitCode, 0, "the grant lets the retry through");
    const decision = last(f.ledger, "GateDecision");
    // The recorder's receipt for the call that then ran.
    const ran = f.ledger.append({ agent: "hermes", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: deploy, tool_use_id: "tu_2", tool_response: { exit_code: 0 } } });

    const chain = receiptChain(f.ledger, decision.id);
    assert.equal(chain.found, true);
    const types = chain.nodes.map((n) => n.type);
    for (const t of ["ApprovalRequested", "ApprovalDecision", "StandingGrantCreated", "StandingGrantUsed", "GateDecision", "PostToolUse"]) assert.ok(types.includes(t), `${t} is in the chain: ${types.join(", ")}`);
    assert.deepEqual(chain.nodes.map((n) => n.id), [...chain.nodes.map((n) => n.id)].sort((a, b) => a - b), "oldest first");
    const pos = (t: string) => types.lastIndexOf(t);
    assert.ok(pos("ApprovalRequested") < pos("ApprovalDecision") && pos("ApprovalDecision") < pos("StandingGrantCreated") && pos("StandingGrantCreated") < pos("StandingGrantUsed") && pos("StandingGrantUsed") < pos("GateDecision") && pos("GateDecision") < pos("PostToolUse"));

    const node = (t: string) => chain.nodes.filter((n) => n.type === t).at(-1)!;
    assert.deepEqual([node("GateDecision").id, node("GateDecision").via], [decision.id, "start"]);
    assert.match(node("GateDecision").text, /^ALLOW Bash: make deploy/);
    assert.ok(node("GateDecision").detail.some((d) => d === 'rule "Deploys production" (the policy said ask)'), node("GateDecision").detail.join(" | "));
    assert.ok(node("GateDecision").detail.some((d) => /^passed by exact grant [0-9a-f]{8} \(use 1\)$/.test(d)));
    assert.match(node("ApprovalDecision").text, /^answered approve through cli for 1d · requested_by hermes · approved_by operator$/);
    assert.equal(node("PostToolUse").id, ran.id);
    assert.equal(node("PostToolUse").via, "the call that ran");

    const text = renderChain(chain);
    assert.match(text, new RegExp(`^Receipt chain around #${decision.id} \\(\\d+ receipts, oldest first\\):`));
    assert.match(text, new RegExp(`^▶ #${decision.id}  \\S+ \\S+Z  GateDecision — ALLOW Bash: make deploy`, "m"));
    assert.match(text, new RegExp(`^  #${request.id}  .*ApprovalRequested — asked through`, "m"));
    assert.match(text, /Each id: opengate why <id>$/);

    // From the other end: the request reaches the decision it paid for and the run.
    const fromRequest = receiptChain(f.ledger, request.id).nodes.map((n) => n.id);
    assert.ok(fromRequest.includes(decision.id), "request → grant → use → decision");
    // And from the run back to the gate's decision.
    assert.ok(receiptChain(f.ledger, ran.id).nodes.some((n) => n.id === decision.id && n.via === "the gate's decision for this call"));
  } finally { f.cleanup(); }
});

test("a written file, a loop, an unknown id, a lone receipt", async () => {
  const f = fixture();
  try {
    assert.equal((await gate(f, hook({ tool: "Write", input: { file_path: "/work/p/src/app.ts", content: "x" }, toolUse: "tu_w" }))).exitCode, 0);
    const wrote = last(f.ledger, "GateDecision");
    f.ledger.append({ agent: "hermes", sessionId: "s1", eventType: "PostToolUse", toolName: "Write", payload: { tool_input: { file_path: "/work/p/src/app.ts" }, tool_use_id: "tu_w" } });
    const chain = receiptChain(f.ledger, wrote.id);
    assert.deepEqual(chain.nodes.map((n) => n.type), ["GateDecision", "PostToolUse"]);
    assert.deepEqual(chain.nodes[1]!.detail, ["file /work/p/src/app.ts"]);
    assert.match(renderChain(chain), /^ {6}file \/work\/p\/src\/app\.ts$/m);

    for (let i = 0; i < 3; i++) await gate(f, hook({ input: { command: "run forbidden thing" } }));
    const loop = last(f.ledger, "LoopSuspected");
    const around = receiptChain(f.ledger, loop.id);
    assert.deepEqual(around.nodes.map((n) => [n.type, n.via]), [["GateDecision", "first decision of the loop"], ["GateDecision", "the decision that completed the loop"], ["LoopSuspected", "start"]]);
    assert.ok(receiptChain(f.ledger, payloadOf(loop).first as number).nodes.some((n) => n.type === "LoopSuspected" && n.via === "the loop this decision was part of"));

    assert.deepEqual(receiptChain(f.ledger, 999_999), { start: 999_999, found: false, nodes: [], omitted: 0 });
    assert.equal(renderChain(receiptChain(f.ledger, 999_999)), "No event #999999.");
    const lone = f.ledger.append({ agent: "x", sessionId: "s", eventType: "UserPromptSubmit", payload: {} });
    assert.match(renderChain(receiptChain(f.ledger, lone.id)), new RegExp(`^Receipt #${lone.id} — no other receipt names it or is named by it:\\n▶ #${lone.id} `));
  } finally { f.cleanup(); }
});

test("a model call: reservation → call → files, with path, size and digest and none of the content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-whychain-ask-"));
  const home = join(dir, "home"), cwd = join(dir, "proj");
  mkdirSync(home); mkdirSync(cwd);
  const HOST = "api.anthropic.com";
  const fake = await fakeProvider(["fake-claude"]);
  fake.respond(() => ({ json: anthropicMessage("answer-marker-okapi") }));
  writeFileSync(homeModelsPath(home), JSON.stringify({
    version: 1,
    providers: { claude: { kind: "anthropic", baseUrl: `https://${HOST}`, scope: ["*"], prices: { asOf: new Date().toISOString().slice(0, 10), perMTok: { "fake-claude": { in: 3, out: 15 } } } } },
    aliases: { smart: ["claude/fake-claude"] },
    limits: { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 },
  }), { mode: 0o600 });
  // Assembled at runtime: no credential-shaped literal in this file.
  setModelKey(home, "claude", ["s", "k", "-", "t", "e", "s", "t", "-"].join("") + Buffer.from(`why-${process.pid}-0123456789abcdef`).toString("base64url"), { noKeychain: true });
  writeFileSync(join(cwd, "notes.txt"), "file-marker-tapir\n");
  const ledger = new Ledger(join(home, "ledger.db"));
  try {
    const net = asRemote(fake, HOST);
    const r = await ask({ alias: "smart", prompt: "prompt-marker-civet?", cwd, agent: "claude-code", sessionId: "s1", via: "cli", files: ["notes.txt"] }, { ledger, opengateHome: home, env: {}, execArgv: [], keys: { noKeychain: true }, fetch: net.fetch, lookup: net.lookup, scope: { home: dir } });
    assert.equal(r.status, "done", JSON.stringify(r));
    if (r.status !== "done") return;
    const chain = receiptChain(ledger, r.receipt);
    assert.deepEqual(chain.nodes.map((n) => n.type), ["ModelCallStarted", "ModelCall"]);
    assert.equal(chain.nodes[0]!.via, "its reservation");
    assert.match(chain.nodes[1]!.text, /^model call done: claude\/fake-claude at https:\/\/api\.anthropic\.com:443 · out \d+ B · in \d+ B · \$0\.\d+$/);
    assert.equal(chain.nodes[1]!.detail.length, 1);
    assert.match(chain.nodes[1]!.detail[0]!, /^file notes\.txt · 18 B · sha256:[0-9a-f]{12}$/);
    // From the reservation forward, too.
    assert.deepEqual(receiptChain(ledger, chain.nodes[0]!.id).nodes.map((n) => n.id), chain.nodes.map((n) => n.id));
    const out = JSON.stringify(chain) + renderChain(chain);
    for (const marker of ["answer-marker-okapi", "prompt-marker-civet", "file-marker-tapir"]) assert.equal(out.includes(marker), false, "no content in the chain");
  } finally { ledger.close(); await fake.close(); rmTree(dir); }
});

test("the CLI: why <id>, why #<id> and why event <id> print the chain; --json is the chain; an unknown id exits 1; nothing is written", () => {
  const home = mkdtempSync(join(tmpdir(), "og-whychain-cli-"));
  try {
    const l = new Ledger(join(home, "ledger.db"));
    const decision = l.append({ agent: "codex", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", policy_action: "deny", reason: "Never this", rule: "Never this", summary: "Bash: run forbidden thing", tool_use_id: "tu_9" } });
    l.append({ agent: "codex", sessionId: "s1", eventType: "PostToolUseFailure", toolName: "Bash", payload: { tool_input: { command: "run forbidden thing" }, tool_use_id: "tu_9" } });
    const before = l.scanAll().length;
    l.close();
    const env: NodeJS.ProcessEnv = { ...process.env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
    for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_KEY"]) delete env[k];
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "why", ...args], { env, encoding: "utf8" });
    const plain = run(String(decision.id));
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /— deny for Bash: Bash: run forbidden thing\nReason: Never this/, "what the receipt itself says comes first");
    assert.match(plain.stdout, new RegExp(`Receipt chain around #${decision.id} \\(2 receipts, oldest first\\):`));
    assert.match(plain.stdout, /PostToolUseFailure — FAILED: Bash run forbidden thing\n {6}↳ the call that ran/);
    assert.equal(run(`#${decision.id}`).stdout, plain.stdout);
    assert.equal(run("event", String(decision.id)).stdout, plain.stdout);
    const j = JSON.parse(run(String(decision.id), "--json").stdout) as { start: number; nodes: Array<{ id: number; type: string }> };
    assert.deepEqual([j.start, j.nodes.map((n) => n.type)], [decision.id, ["GateDecision", "PostToolUseFailure"]]);
    const missing = run("424242");
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /No event #424242\./);
    const again = new Ledger(join(home, "ledger.db"));
    try { assert.equal(again.scanAll().length, before, "read-only"); } finally { again.close(); }
  } finally { rmTree(home); }
});
