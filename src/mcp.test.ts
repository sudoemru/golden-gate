import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore, type NewMemory } from "./memory.ts";
import { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { TaskStore } from "./tasks.ts";
import { TOOLS, handle, handleAsync, sessionHint, HINT_TOKEN_BUDGET, SCHEMA_TOKEN_BUDGET } from "./mcp.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-mcp-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const e = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash",
    cwd: "/p", payload: { tool_input: { command: "npm test" } },
  });
  const store = new MemoryStore(ledger);
  const draft = (over: Partial<NewMemory> = {}): NewMemory => ({
    kind: "fact", content: "this project runs tests with npm test",
    scope: "/p", confidence: 0.9, sourceEventIds: [e.id], ...over,
  });
  return { ledger, store, e, draft, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const req = (method: string, params?: unknown) => ({ jsonrpc: "2.0" as const, id: 1, method, params });
const textOf = (res: NonNullable<ReturnType<typeof handle>>): string =>
  (res.result as { content: Array<{ text: string }> }).content[0]!.text;

test("tools/list returns exactly the documented thirty tools (fifteen original + thirteen read-only extras + two secret-by-name tools)", () => {
  const names = [
    "recall", "context", "search", "digest", "coach", "goals", "todos", "history",
    "why", "agents", "friction", "todo_add", "note_add", "decide", "handoff_ack",
    "gate_check", "gate_rules", "approvals", "status", "ledger_recent", "ledger_verify",
    "facts", "golden_rules", "notes", "goal_show", "sync_status", "backup_status", "handoffs",
    "secret_request", "secret_status",
  ];
  assert.deepEqual(TOOLS.map((tool) => tool.name), names);

  const f = fixture();
  const res = handle(req("tools/list"), f.store, f.ledger)!;
  assert.deepEqual(
    (res.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name),
    names,
  );
  f.cleanup();
});

test("recall's as_of says what it accepts — an agent cannot guess the format", () => {
  const recall = TOOLS.find((tool) => tool.name === "recall")!;
  const asOf = (recall.inputSchema.properties as Record<string, { description?: string }>).as_of!;
  assert.match(asOf.description ?? "", /event id/);
  assert.match(asOf.description ?? "", /ISO/);
});

test("the whole tool schema fits its context budget", () => {
  const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(TOOLS), "utf8") / 4);
  assert.ok(tokens <= SCHEMA_TOKEN_BUDGET, `schema costs ~${tokens} tokens`);
});

test("initialize answers with the protocol shape a client expects", () => {
  const f = fixture();
  const res = handle(req("initialize"), f.store, f.ledger)!;
  assert.equal(res.jsonrpc, "2.0");
  assert.ok((res.result as Record<string, unknown>).serverInfo);
  assert.ok((res.result as Record<string, unknown>).protocolVersion);
  f.cleanup();
});

test("a recall response carries the receipts each fact came from", () => {
  const f = fixture();
  f.store.add(f.draft());
  const res = handle(req("tools/call", { name: "recall", arguments: { query: "how do I run tests" } }), f.store, f.ledger)!;
  const text = (res.result as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(text, /npm test/);
  assert.match(text, new RegExp(`${f.e.id}`)); // the receipt id travels with the fact
  f.cleanup();
});

test("every read tool returns text for a seeded temporary ledger", () => {
  const f = fixture();
  f.store.add(f.draft());
  new GoalStore(f.ledger).add({ content: "ship the MCP surface", scope: "/p", sessionId: "s" });
  new TaskStore(f.ledger).add({ content: "finish MCP tests", scope: "/p", sessionId: "s" });

  const calls: Array<[string, Record<string, unknown>]> = [
    ["recall", { query: "run tests", scope: "/p" }],
    ["context", { scope: "/p" }],
    ["search", { query: "npm", scope: "/p" }],
    ["coach", { days: 30, scope: "/p" }],
    ["goals", { scope: "/p" }],
    ["todos", { scope: "/p" }],
    ["history", { target: "fact", key: "tests" }],
    ["why", { query: "run tests" }],
    ["agents", {}],
    ["friction", { days: 30 }],
  ];
  for (const [name, args] of calls) {
    const res = handle(req("tools/call", { name, arguments: args }), f.store, f.ledger)!;
    assert.equal(res.error, undefined, name);
    assert.ok(textOf(res).trim().length > 0, `${name} returned no text`);
  }
  f.cleanup();
});

test("each MCP write creates a row carrying the current session receipt", () => {
  const f = fixture();
  const env = { CLAUDE_CODE_SESSION_ID: "s" } as NodeJS.ProcessEnv;
  const goal = new GoalStore(f.ledger).add({ content: "ship MCP", scope: "/p", sessionId: "s" });
  const calls = [
    ["todo_add", { content: "finish the adapter", area: "mcp", scope: "/p", goal_id: goal.id }],
    ["note_add", { kind: "improvement", content: "schemas should stay terse", area: "mcp" }],
    ["decide", { what: "keep MCP thin", because: "the stores own persistence" }],
  ] as const;
  for (const [name, args] of calls) {
    const res = handle(req("tools/call", { name, arguments: args }), f.store, f.ledger, env)!;
    assert.equal(res.error, undefined, name);
    assert.match(textOf(res), /#\d+/);
  }

  const task = new TaskStore(f.ledger).all()[0]!;
  assert.deepEqual(task.sourceEventIds, [f.e.id]);
  const notes = new NoteStore(f.ledger).all();
  assert.equal(notes.length, 2);
  assert.deepEqual(notes[0]!.sourceEventIds, [f.e.id]);
  assert.deepEqual(notes[1]!.sourceEventIds, [f.e.id]);
  assert.match(notes[0]!.content, /because: the stores own persistence/);

  const fallback = handle(
    req("tools/call", { name: "note_add", arguments: { kind: "idea", content: "fallback session" } }),
    f.store,
    f.ledger,
    {},
  )!;
  assert.equal(fallback.error, undefined);
  assert.equal(new NoteStore(f.ledger).all()[0]!.sessionId, "mcp");
  f.cleanup();
});

test("tool failures are JSON-RPC errors and never escape handle", () => {
  const f = fixture();
  const unknown = handle(req("tools/call", { name: "destroy_everything", arguments: {} }), f.store, f.ledger)!;
  assert.equal(unknown.error?.code, -32602);
  assert.doesNotThrow(() => handle(
    req("tools/call", { name: "note_add", arguments: { kind: "unknown", content: "x" } }),
    f.store,
    f.ledger,
  ));
  const invalid = handle(
    req("tools/call", { name: "note_add", arguments: { kind: "unknown", content: "x" } }),
    f.store,
    f.ledger,
  )!;
  assert.equal(invalid.error?.code, -32602);
  f.cleanup();
});

test("provider keys in seeded receipts never appear in search, why, or history", () => {
  const f = fixture();
  const key = "sk-proj-" + "abcdef1234567890abcdef";
  const secretEvent = f.ledger.append({
    agent: "claude-code",
    sessionId: "secret-session",
    eventType: "PostToolUse",
    toolName: "Bash",
    cwd: "/p",
    payload: { tool_input: { command: `check provider credentials ${key}` } },
  });
  const memory = f.store.add(f.draft({
    content: "provider credentials stay local",
    sourceEventIds: [secretEvent.id],
  }));
  const calls = [
    ["search", { query: "provider", scope: "/p" }],
    ["why", { query: "provider credentials" }],
    ["history", { target: "fact", key: String(memory.id) }],
  ] as const;
  for (const [name, args] of calls) {
    const res = handle(req("tools/call", { name, arguments: args }), f.store, f.ledger)!;
    const text = textOf(res);
    assert.doesNotMatch(text, /abcdef1234567890/, name);
    assert.match(text, /\[redacted\]/, `${name} did not show that redaction happened`);
  }
  f.cleanup();
});

test("MCP why and recall redact provider-shaped values in facts and receipts", () => {
  const f = fixture();
  const key = "sk-ant-api03-" + "U".repeat(40);
  const event = f.ledger.append({
    agent: "codex", sessionId: "secret", eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: `provider tests ${key}` } },
  });
  f.store.add(f.draft({ content: `provider tests ${key}`, sourceEventIds: [event.id] }));
  for (const name of ["why", "recall"] as const) {
    const res = handle(req("tools/call", { name, arguments: { query: "provider tests" } }), f.store, f.ledger)!;
    assert.doesNotMatch(textOf(res), new RegExp(key));
    assert.match(textOf(res), /\[redacted\]/);
  }
  f.cleanup();
});

test("a recall that finds nothing says so instead of erroring", () => {
  const f = fixture();
  const res = handle(req("tools/call", { name: "recall", arguments: { query: "kubernetes" } }), f.store, f.ledger)!;
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> };
  assert.equal(result.isError, undefined);
  // "Says so": there must be a message, and it must say nothing was found. An
  // empty content array also has isError undefined.
  const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
  assert.ok(text.trim().length > 0, "no message at all");
  assert.match(text, /nothing|no /i);
  f.cleanup();
});

test("a broken brain degrades to 'nothing recalled', never to a failed tool call", () => {
  // The agent's session must not break because our memory did.
  const f = fixture();
  const broken = { current: () => { throw new Error("disk gone"); } } as unknown as MemoryStore;
  const res = handle(req("tools/call", { name: "recall", arguments: { query: "tests" } }), broken, f.ledger)!;
  assert.equal(res.error, undefined);
  assert.equal((res.result as { isError?: boolean }).isError, undefined);
  f.cleanup();
});

test("an unknown method is answered with an error, not silence", () => {
  const f = fixture();
  const res = handle(req("nonsense/method"), f.store, f.ledger)!;
  assert.ok(res.error);
  f.cleanup();
});

test("a notification gets no reply, per JSON-RPC", () => {
  const f = fixture();
  assert.equal(handle({ jsonrpc: "2.0", method: "notifications/initialized" }, f.store, f.ledger), null);
  f.cleanup();
});

test("the session hint is a nudge, not a payload", () => {
  const f = fixture();
  f.store.add(f.draft());
  const hint = sessionHint(f.store, { source: "startup", cwd: "/p" });
  assert.ok(Math.ceil(Buffer.byteLength(hint, "utf8") / 4) <= HINT_TOKEN_BUDGET, `hint costs too much: ${hint}`);
  assert.match(hint, /recall/);
  assert.doesNotMatch(hint, /npm test/); // no facts inlined — the point is to pull
  f.cleanup();
});

test("with no facts for this project the hint is empty, not noise", () => {
  const f = fixture();
  assert.equal(sessionHint(f.store, { source: "startup", cwd: "/nowhere" }), "");
  f.cleanup();
});

test("the hint is skipped on resume, compact and fork — that context is already there", () => {
  // Verified: SessionStart fires on startup, resume, clear, compact and fork.
  // Re-injecting on the three that continue an existing conversation is pure
  // cost, and the cost is the thing this design is trying to avoid.
  const f = fixture();
  f.store.add(f.draft());
  for (const source of ["resume", "compact", "fork"]) {
    assert.equal(sessionHint(f.store, { source, cwd: "/p" }), "", source);
  }
  for (const source of ["startup", "clear"]) {
    assert.ok(sessionHint(f.store, { source, cwd: "/p" }).length > 0, source);
  }
  f.cleanup();
});

test("open work is announced as a count, never as a list", () => {
  // R-17 in one assertion. A memory layer that prints itself into every session
  // opening costs more than it saves; one number invites a question, a list is
  // a tax on every session forever.
  const f = fixture();
  f.store.add(f.draft());
  const hint = sessionHint(f.store, { source: "startup", cwd: "/p" }, { open: 3, stale: 1 });
  assert.match(hint, /3 unfinished \(1 stale\)/);
  assert.ok(Math.ceil(Buffer.byteLength(hint, "utf8") / 4) <= HINT_TOKEN_BUDGET, `hint costs too much: ${hint}`);
  f.cleanup();
});

test("no open work adds nothing at all", () => {
  const f = fixture();
  f.store.add(f.draft());
  const bare = sessionHint(f.store, { source: "startup", cwd: "/p" });
  assert.equal(sessionHint(f.store, { source: "startup", cwd: "/p" }, { open: 0, stale: 0 }), bare);
  f.cleanup();
});

test("open work alone is worth announcing even with an empty brain", () => {
  const f = fixture();
  const hint = sessionHint(f.store, { source: "startup", cwd: "/p" }, { open: 2, stale: 0 });
  assert.match(hint, /2 unfinished/);
  assert.doesNotMatch(hint, /knows 0/);
  f.cleanup();
});


test("golden rules are announced as a count, and the hint still fits its budget", () => {
  // The operator's tool injects up to six rule lines at startup. Ours injects a
  // number. Their budget is theirs; R-17 is ours.
  const f = fixture();
  f.store.add(f.draft());
  const hint = sessionHint(f.store, { source: "startup", cwd: "/p" }, { open: 3, stale: 1 }, 2);
  assert.match(hint, /2 golden rule\(s\) — opengate rule/);
  assert.doesNotMatch(hint, /runs tests with npm test/, "rule TEXT must never be in the hint");
  assert.ok(Math.ceil(Buffer.byteLength(hint, "utf8") / 4) <= HINT_TOKEN_BUDGET, `hint costs too much: ${hint}`);
  f.cleanup();
});

test("zero golden rules adds nothing", () => {
  const f = fixture();
  f.store.add(f.draft());
  const bare = sessionHint(f.store, { source: "startup", cwd: "/p" });
  assert.equal(sessionHint(f.store, { source: "startup", cwd: "/p" }, undefined, 0), bare);
  f.cleanup();
});

test("an empty recall points at search, and stays tiny (P6-A)", () => {
  const f = fixture();
  const res = handle(req("tools/call", { name: "recall", arguments: { query: "kubernetes" } }), f.store, f.ledger)!;
  const text = ((res.result as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");
  // The brain holds only what was distilled; the ledger holds everything that
  // happened. An agent told "nothing" with no next step re-explores instead.
  assert.match(text, /search/);
  assert.ok(Math.ceil(text.length / 4) <= 25, `empty recall costs ~${Math.ceil(text.length / 4)} tokens`);
  f.cleanup();
});

// ── brain freshness (19.09): agents were not the problem, the brain was unfed ──

test("a fresh brain's hint is unchanged; a stale one says how old it is, inside the budget", () => {
  const f = fixture();
  f.store.add(f.draft());
  const now = new Date();
  const fresh = sessionHint(f.store, { source: "startup", cwd: "/p" }, undefined, undefined, now);
  assert.doesNotMatch(fresh, /old/);
  // Measured: the brain here went unfed for 11 days while the ledger doubled, and
  // the hint kept saying "knows N facts". A number with no age is a stale invitation.
  const later = new Date(now.getTime() + 11 * 86_400_000);
  const stale = sessionHint(f.store, { source: "startup", cwd: "/p" }, { open: 3, stale: 1 }, 2, later);
  assert.match(stale, /11d old/);
  assert.match(stale, /distill/);
  assert.match(stale, /recall/);
  assert.ok(Math.ceil(Buffer.byteLength(stale, "utf8") / 4) <= HINT_TOKEN_BUDGET, `hint costs too much: ${stale}`);
  f.cleanup();
});

// ── recall rerank through the agent-facing path ──────────────────────────────

test("handleAsync: with a reranker, the agent sees the judge's order — still inside the budget, still with receipts", async () => {
  const f = fixture();
  const a = f.store.add(f.draft({ content: "a slot block holds five mini-slots" }));
  const b = f.store.add(f.draft({ content: "the publish script will block a private path" }));
  const call = req("tools/call", { name: "recall", arguments: { query: "block" } });
  const textOf = (res: unknown) => ((res as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);

  let sawPool = 0;
  const onlyB = async (_q: string, pool: Array<{ id: number }>) => { sawPool = pool.length; return pool.filter((r) => r.id === b.id) as never; };
  const ranked = textOf(await handleAsync(call, f.store, f.ledger, process.env, onlyB));
  assert.equal(sawPool, 2);
  assert.match(ranked, /publish script/);
  assert.doesNotMatch(ranked, /mini-slots/);
  assert.match(ranked, /receipts:/);

  // no reranker, or one that throws: exactly what the synchronous handler says
  const plain = textOf(handle(call, f.store, f.ledger));
  assert.equal(textOf(await handleAsync(call, f.store, f.ledger)), plain);
  const boom = async () => { throw new Error("boom"); };
  assert.equal(textOf(await handleAsync(call, f.store, f.ledger, process.env, boom)), plain);
  assert.ok(a.id !== b.id);
  f.cleanup();
});

test("handleAsync leaves every other call to the synchronous handler", async () => {
  const f = fixture();
  const list = req("tools/list", {});
  assert.deepEqual(await handleAsync(list, f.store, f.ledger, process.env, async (_q, p) => p), handle(list, f.store, f.ledger));
  f.cleanup();
});

test("an MCP recall writes a Recall receipt with the ids it returned, and an empty one says returned: []", () => {
  const f = fixture();
  f.store.add(f.draft());
  handle(req("tools/call", { name: "recall", arguments: { query: "how do I run tests" } }), f.store, f.ledger);
  const receipts = f.ledger.scanAll().filter((e) => e.eventType === "Recall");
  assert.equal(receipts.length, 1);
  const p = JSON.parse(receipts[0]!.payload!) as { via: string; returned: number[]; query: string };
  assert.equal(p.via, "mcp");
  assert.equal(p.returned.length, 1);
  assert.match(p.query, /run tests/);
  handle(req("tools/call", { name: "recall", arguments: { query: "zebra quantum lattice" } }), f.store, f.ledger);
  const empty = f.ledger.scanAll().filter((e) => e.eventType === "Recall");
  assert.equal(empty.length, 2);
  assert.deepEqual((JSON.parse(empty[1]!.payload!) as { returned: number[] }).returned, []);
  f.cleanup();
});

test("MCP as-of recall reads no full ledger scan and computes the standing set once", async () => {
  const f = fixture();
  const old = f.store.add(f.draft({ content: "this project runs tests with mocha" }));
  const later = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  const fresh = f.store.add(f.draft({ content: "this project runs tests with npm test", sourceEventIds: [later.id] }));
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } });
  f.store.supersede(old.id, fresh.id, receipt.id);
  let scans = 0;
  let ats = 0;
  const scanAll = f.ledger.scanAll.bind(f.ledger);
  f.ledger.scanAll = () => { scans++; return scanAll(); };
  const at = f.store.at.bind(f.store);
  f.store.at = (...args: Parameters<typeof at>) => { ats++; return at(...args); };
  for (const as_of of [String(f.e.id), new Date().toISOString()]) {
    scans = 0; ats = 0;
    const text = textOf(handle(req("tools/call", { name: "recall", arguments: { query: "how do I run tests", as_of } }), f.store, f.ledger)!);
    assert.equal(scans, 0, `scanAll on the recall path (${as_of})`);
    assert.equal(ats, 1, `at() computed ${ats} times (${as_of})`);
    assert.match(text, as_of === String(f.e.id) ? /mocha/ : /npm test/);
    scans = 0; ats = 0;
    const onlyFirst = async (_q: string, pool: Array<{ id: number }>) => pool;
    textOf((await handleAsync(req("tools/call", { name: "recall", arguments: { query: "how do I run tests", as_of } }), f.store, f.ledger, process.env, onlyFirst as never))!);
    assert.equal(scans, 0);
    assert.equal(ats, 1);
  }
  f.cleanup();
});

test("an MCP brain write asks for a push now when sync is configured, and never otherwise", () => {
  const f = fixture();
  const home = mkdtempSync(join(tmpdir(), "og-mcp-push-"));
  const request = join(home, "sync", "push-request");
  const decide = (env: NodeJS.ProcessEnv) => handle(req("tools/call", { name: "decide", arguments: { what: "x", because: "y" } }), f.store, f.ledger, env)!;
  // No sync.json: nothing asked, nothing spawned.
  assert.equal(decide({ CLAUDE_CODE_SESSION_ID: "s", OPENGATE_HOME: home }).error, undefined);
  assert.equal(existsSync(request), false);
  // Configured: the request lands (the detached child finds no identity in this temp home and exits).
  mkdirSync(join(home, "sync"), { recursive: true });
  writeFileSync(join(home, "sync.json"), JSON.stringify({ deviceName: "t", hubs: ["folder:" + join(home, "hub")], epoch: 1 }));
  assert.equal(decide({ CLAUDE_CODE_SESSION_ID: "s", OPENGATE_HOME: home }).error, undefined);
  assert.equal(existsSync(request), true);
  // A read never asks.
  rmSync(request);
  handle(req("tools/call", { name: "goals", arguments: {} }), f.store, f.ledger, { OPENGATE_HOME: home } as NodeJS.ProcessEnv);
  assert.equal(existsSync(request), false);
  rmTree(home);
  f.cleanup();
});

test("search `local` keeps this device's items only", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { note: "quokka local" } });
  f.ledger.append({ agent: "device:laptop@ab12cd34", sessionId: "s", eventType: "SyncEvent", toolName: "Bash", cwd: "/p", payload: { note: "quokka remote" } });
  const run = (extra: object) => textOf(handle(req("tools/call", { name: "search", arguments: { query: "quokka", ...extra } }), f.store, f.ledger)!);
  assert.match(run({}), /\] remote/);
  const local = run({ local: true });
  assert.match(local, /\] local/);
  assert.doesNotMatch(local, /\] remote/);
  f.cleanup();
});
