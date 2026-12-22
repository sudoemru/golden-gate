/**
 * Output redaction at the recorder (plan v3 PR-2, H6): what a tool printed reaches the ledger masked, a
 * `SecretInOutput` receipt says which classes and how many, and nothing downstream of the ledger (history, restore,
 * friction, distill) reads a different world because of it.
 *
 * Every credential-shaped string below is assembled at runtime (names and values are joined from pieces), so this
 * file carries none.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Ledger, MAX_PAYLOAD_BYTES } from "./ledger.ts";
import { OUTPUT_SCAN_HEAD, redactOutput, summarize, withoutOutput } from "./hook.ts";
import { cmdHook, scanOutput } from "./hook-cmd.ts";
import { KnownValueScanner, envSecretValues } from "./taint.ts";
import { fileHistory } from "./history.ts";
import { restoreFile } from "./restore.ts";
import { failed, friction } from "./friction.ts";
import { distill, type Distiller } from "./distill.ts";
import { MemoryStore } from "./memory.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

// Shapes redact.ts knows, built from pieces.
const PROVIDER = ["gh", "p_", "A1b2C3d4".repeat(5).slice(0, 36)].join("");
const BEARER = ["Bea", "rer ", "zQ9".repeat(12)].join("");
const ASSIGNED = ["hunter", "2-", "kT7".repeat(5)].join("");
const assignment = (name: string, value: string) => [name, value].join("=");
const named = (...pairs: Array<[string, unknown]>) => Object.fromEntries(pairs);
// Variable and field names that say "credential", joined so that no line here reads as one being assigned.
const N = {
  dbPass: ["DEMO_DB", "PASSWORD"].join("_"), pgPass: ["PG", "PASSWORD"].join(""), ghTok: ["GH", "TOKEN"].join("_"), myPwd: ["MYSQL", "PWD"].join("_"),
  apiTok: ["API", "TOKEN"].join("_"), dbUrl: ["DATABASE", "SECRET", "URL"].join("_"), keyFile: ["SSL", "KEY", "FILE"].join("_"), tlsKey: ["TLS", "KEY"].join("_"),
  tokHint: ["API", "TOKEN", "HINT"].join("_"), emptyTok: ["EMPTY", "TOKEN"].join("_"), field: ["pass", "word"].join(""),
};
// A value with no shape at all: only a scanner that knows it can find it.
const passphrase = () => `correct-horse-${randomBytes(6).toString("hex")}`;

const ALLOW: Policy = { version: 1, default: "allow", rules: [] };

/** Run the real recorder against a private home; returns the ledger rows it left. */
async function record(events: Array<Record<string, unknown>>, env: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "og-hook-redact-"));
  const saved: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("OPENGATE_HOME", home);
  set("OPENGATE_AGENT", undefined);
  for (const [k, v] of Object.entries(env)) set(k, String(v));
  try {
    for (const e of events) await cmdHook([], JSON.stringify({ session_id: "s1", cwd: home, ...e }));
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const ledger = new Ledger(join(home, "ledger.db"));
  return { home, ledger, rows: ledger.scanAll(), cleanup: () => { ledger.close(); rmTree(home); } };
}
const allPayloads = (rows: Array<{ payload: string | null }>) => rows.map((r) => r.payload ?? "").join("\n");

test("a known secret in a tool's output: 0 raw matches in the ledger, 1 receipt with classes and counts only", async () => {
  const secret = passphrase();
  const stdout = ["HOME=/home/u", assignment(N.dbPass, secret), `connecting with ${secret} ...`].join("\n");
  const r = await record([
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "printenv" }, tool_response: { stdout, stderr: "", interrupted: false } },
  ], named([N.dbPass, secret]));
  try {
    assert.equal(allPayloads(r.rows).split(secret).length - 1, 0, "the value is nowhere in the ledger");
    const receipts = r.rows.filter((e) => e.eventType === "SecretInOutput");
    assert.equal(receipts.length, 1);
    const p = JSON.parse(receipts[0]!.payload!) as { event: number; classes: Record<string, number>; total: number };
    const post = r.rows.find((e) => e.eventType === "PostToolUse")!;
    assert.equal(p.event, post.id);
    assert.deepEqual(Object.keys(p).sort(), ["classes", "event", "total"]);
    assert.ok(p.classes["known-value"]! >= 1);
    assert.equal(p.total, Object.values(p.classes).reduce((a, b) => a + b, 0));
    for (const v of Object.values(p.classes)) assert.equal(typeof v, "number");
    // The rest of the result is there, in its shape.
    const stored = JSON.parse(post.payload!) as { tool_input: unknown; tool_response: { stdout: string; stderr: string; interrupted: boolean } };
    assert.deepEqual(stored.tool_input, { command: "printenv" });
    assert.equal(stored.tool_response.interrupted, false);
    assert.match(stored.tool_response.stdout, /^HOME=\/home\/u\n/);
    assert.match(stored.tool_response.stdout, /\[redacted\]/);
    assert.match(summarize("SecretInOutput", "Bash", receipts[0]!.payload), /masked in the ledger; rotate/);
  } finally { r.cleanup(); }
});

test("shapes are masked without knowing the value: provider key, auth scheme, NAME=value, in every output field", async () => {
  const r = await record([
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat .env" }, tool_response: { stdout: [assignment(N.apiTok, ASSIGNED), assignment("GH", PROVIDER), ""].join("\n"), stderr: "" } },
    { hook_event_name: "PostToolUseFailure", tool_name: "WebFetch", tool_input: { url: "https://example.com" }, error: `request failed: Authorization: ${BEARER}` },
    { hook_event_name: "SubagentStop", agent_type: "explorer", last_assistant_message: `I found the key ${PROVIDER} in config.` },
    { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "/p/a.ts" }, tool_response: { file: { content: "export const x = 1;\n" } } },
  ]);
  try {
    const text = allPayloads(r.rows);
    for (const raw of [PROVIDER, BEARER.slice(7), ASSIGNED]) assert.equal(text.includes(raw), false);
    assert.equal(r.rows.filter((e) => e.eventType === "SecretInOutput").length, 3, "one receipt per event that carried one; the clean Read leaves none");
    const classes = r.rows.filter((e) => e.eventType === "SecretInOutput").map((e) => Object.keys((JSON.parse(e.payload!) as { classes: object }).classes).join(","));
    assert.ok(classes.some((c) => c.includes("provider-key")) && classes.some((c) => c.includes("auth-scheme")), classes.join(" | "));
  } finally { r.cleanup(); }
});

test("structure-preserving: keys, numbers, booleans, arrays and clean strings come back as they went in", () => {
  const response = {
    stdout: `ci uses ${PROVIDER}`, exitCode: 2, interrupted: false, is_error: true,
    files: [{ path: "/a", size: 10 }, { path: "/b", note: `auth ${BEARER}` }],
    meta: { total_tokens: 1234, nested: { deep: ["plain", 7, null, true] } },
  };
  const payload = { tool_input: { command: `echo ${PROVIDER}` }, tool_response: response, effort: { level: "high" } };
  const frozen = JSON.stringify(payload);
  const { payload: out, found } = redactOutput(payload);
  assert.equal(JSON.stringify(payload), frozen, "the input is not mutated");
  const o = out as typeof payload;
  assert.deepEqual(o.tool_input, payload.tool_input, "tool_input is not the recorder's to change");
  assert.deepEqual(o.effort, payload.effort);
  assert.equal(o.tool_response.exitCode, 2);
  assert.equal(o.tool_response.is_error, true);
  assert.equal(o.tool_response.interrupted, false);
  assert.deepEqual(o.tool_response.meta, response.meta);
  assert.deepEqual(o.tool_response.files[0], { path: "/a", size: 10 });
  assert.deepEqual(Object.keys(o.tool_response), Object.keys(response));
  assert.equal(JSON.stringify(o.tool_response).includes(PROVIDER), false);
  assert.equal(JSON.stringify(o.tool_response).includes(BEARER.slice(7)), false);
  assert.ok(found && found.classes["provider-key"]! >= 1 && found.classes["auth-scheme"]! >= 1);
});

test("nothing to mask: the very same payload object, no receipt", async () => {
  const payload = { tool_input: { command: "ls" }, tool_response: { stdout: "a.ts\nb.ts\n", stderr: "" } };
  const r = redactOutput(payload, new KnownValueScanner([passphrase()]));
  assert.equal(r.payload, payload);
  assert.equal(r.found, null);
  const rec = await record([{ hook_event_name: "PostToolUse", tool_name: "Bash", ...payload }]);
  try { assert.equal(rec.rows.filter((e) => e.eventType === "SecretInOutput").length, 0); } finally { rec.cleanup(); }
});

test("a result that is a JSON string (Hermes): byte-identical when clean, valid JSON with the same keys when masked", () => {
  const clean = '{"output": "ok", "exit_code": 0, "error": null}';
  assert.equal((redactOutput({ tool_response: clean }).payload as { tool_response: string }).tool_response, clean);
  const blocked = '{"error": "pre_tool_call plugin callback timed out or is still running"}';
  assert.equal((redactOutput({ tool_response: blocked }).payload as { tool_response: string }).tool_response, blocked, "doctor's blocked-call probe compares this text");
  const dirty = JSON.stringify(named(["output", `export GH=${PROVIDER}`], ["exit_code", 0], [N.field, ["s3cr3t", "value", "here"].join("-")], ["error", null]));
  const res = redactOutput({ tool_response: dirty });
  const out = (res.payload as { tool_response: string }).tool_response;
  assert.equal(typeof out, "string");
  const parsed = JSON.parse(out) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["output", "exit_code", N.field, "error"]);
  assert.equal(parsed.exit_code, 0);
  assert.equal(parsed[N.field], "[redacted]");
  assert.equal(out.includes(PROVIDER), false);
  assert.ok(res.found!.classes["named-field"] === 1 && res.found!.classes["provider-key"]! >= 1, JSON.stringify(res.found));
  // text that only looks like JSON is still scanned as text
  const notJson = `{ not json ${PROVIDER}`;
  assert.equal((redactOutput({ tool_response: notJson }).payload as { tool_response: string }).tool_response.includes(PROVIDER), false);
});

test("a huge output: only the head is scanned, and no byte past it can reach the ledger", () => {
  assert.ok(OUTPUT_SCAN_HEAD >= 2 * MAX_PAYLOAD_BYTES, "the scanned head must cover everything truncation can keep");
  const secret = passphrase();
  const dir = mkdtempSync(join(tmpdir(), "og-hook-redact-big-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    for (const at of [100, OUTPUT_SCAN_HEAD - 10, OUTPUT_SCAN_HEAD + 5000, 300_000]) {
      const stdout = "x".repeat(at) + ` ${secret} ` + "y".repeat(400_000 - at);
      const event = { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "cat big" }, tool_response: { stdout, stderr: `tail ${secret}` } } };
      const found = { value: null };
      const row = ledger.append(scanOutput(event, found, (p: unknown) => redactOutput(p, new KnownValueScanner([secret]))));
      assert.equal((ledger.getMany([row.id])[0]!.payload ?? "").includes(secret), false, `secret at ${at}`);
      assert.ok(row.payloadBytes! > 400_000, "the true size is still what the ledger prices the call with");
    }
  } finally { ledger.close(); rmTree(dir); }
});

test("the recorder stays fail-open, and a scan that fails stores no output instead of raw output", async () => {
  const secret = passphrase();
  const event = { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "x" }, tool_response: { stdout: secret }, error: secret } };
  const found = { value: null };
  const home = mkdtempSync(join(tmpdir(), "og-hook-redact-fail-"));
  const savedHome = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = home;
  try {
    const stored = scanOutput(event, found, () => { throw new Error("scanner broke"); });
    assert.equal(JSON.stringify(stored).includes(secret), false);
    assert.deepEqual((stored.payload as { tool_input: unknown }).tool_input, { command: "x" });
    assert.match(String((stored.payload as { tool_response: unknown }).tool_response), /not recorded/);
    assert.equal(found.value, null);
    assert.ok(existsSync(join(home, "error.log")) && /scanner broke/.test(readFileSync(join(home, "error.log"), "utf8")));
    assert.deepEqual(withoutOutput({ tool_input: 1 }), { tool_input: 1 });
    // Unparseable input and an event without output still do what they did: no throw, nothing lost.
    await cmdHook([], "not json");
    await cmdHook([], JSON.stringify({ session_id: "s", hook_event_name: "Stop" }));
  } finally {
    if (savedHome === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = savedHome;
    rmTree(home);
  }
});

test("envSecretValues: names that say credential, values that are one opaque token", () => {
  const p1 = passphrase(), p2 = passphrase(), p3 = passphrase();
  const url = ["postgres", "://", "app", ":", `${p2}x`, "@", "db.internal:5432/app"].join("");
  const got = envSecretValues(named(
    [N.dbPass, p1], [N.pgPass, p2], [N.ghTok, p3], [N.myPwd, "mysql-" + p1], [N.dbUrl, url],
    [N.keyFile, "/etc/ssl/private/server.key"], [N.tlsKey, "certs/prod/server.pem"],
    ["KEYBOARD_LAYOUT", "us-international"], ["COMPASS_HOME", "/opt/compass"], ["TOKENIZERS_PARALLELISM", "false-but-long-enough"], ["OLDPWD", "/home/u/project"],
    [N.tokHint, "a value with blanks is prose"], [N.emptyTok, ""],
  ) as Record<string, string>);
  assert.deepEqual(new Set(got), new Set([p1, p2, p3, "mysql-" + p1, `${p2}x`]));
});

test("the recorder's cost: redacting an ordinary result is far below the 10 ms the plan allows", () => {
  const scanner = new KnownValueScanner([passphrase(), passphrase()]);
  const stdout = readFileSync(new URL("./hook.ts", import.meta.url), "utf8").slice(0, 4096);
  const payload = { tool_input: { command: "cat src/hook.ts" }, tool_response: { stdout, stderr: "", interrupted: false } };
  for (let i = 0; i < 20; i++) redactOutput(payload, scanner); // warm
  const runs: number[] = [];
  for (let i = 0; i < 200; i++) { const t = performance.now(); redactOutput(payload, scanner); runs.push(performance.now() - t); }
  runs.sort((a, b) => a - b);
  const p50 = runs[100]!;
  assert.ok(p50 < 10, `p50 ${p50.toFixed(2)} ms for a 4 KiB result`);
});

// ── downstream regressions: the ledger's readers see the same world ─────────

test("history and restore: an Edit whose result carried a secret is listed and reversed exactly as before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hook-redact-restore-"));
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 2;\nconst y = 3;\n", "utf8");
  const input = { file_path: file, old_string: "const x = 1;", new_string: "const x = 2;" };
  const response = { filePath: file, oldString: input.old_string, newString: input.new_string, originalFile: `const x = 1;\n// ${assignment(N.apiTok, ASSIGNED)}\n`, structuredPatch: [{ oldStart: 1, lines: ["-const x = 1;", "+const x = 2;"] }] };
  const r = await record([{ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: dir, tool_input: input, tool_response: response }]);
  try {
    assert.equal(allPayloads(r.rows).includes(ASSIGNED), false);
    const changes = fileHistory(r.rows, file);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.kind, "edit");
    assert.equal(changes[0]!.old, input.old_string);
    assert.equal(changes[0]!.new, input.new_string);
    const edit = r.rows.find((e) => e.toolName === "Edit" && e.eventType === "PostToolUse")!;
    const report = restoreFile({ ledger: r.ledger, events: r.rows, policy: ALLOW, projectPolicy: null, path: file, eventId: edit.id, yes: true, sessionId: "s1" });
    assert.equal(report.status, "applied", JSON.stringify(report));
    assert.equal(readFileSync(file, "utf8"), "const x = 1;\nconst y = 3;\n");
  } finally { r.cleanup(); rmTree(dir); }
});

test("friction: failures are still failures, successes still successes, and the example line carries no secret", async () => {
  const r = await record([
    { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "psql -c 'select 1'" }, error: `connection refused for ${assignment(N.pgPass, ASSIGNED)}` },
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "psql -c 'select 1'" }, tool_response: `Error: auth failed with ${BEARER}` },
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "psql -c 'select 1'" }, tool_response: { stdout: `ok ${PROVIDER}`, is_error: true } },
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "grep -c error log.txt" }, tool_response: { stdout: `error count 3 ${PROVIDER}`, stderr: "" } },
  ]);
  try {
    const posts = r.rows.filter((e) => e.eventType.startsWith("PostToolUse"));
    assert.deepEqual(posts.map(failed), [true, true, true, false]);
    const report = friction(r.rows);
    assert.equal(JSON.stringify(report).includes(ASSIGNED) || JSON.stringify(report).includes(PROVIDER), false);
    assert.ok(report.items.some((i) => i.toolName === "Bash" && i.failures === 3), JSON.stringify(report.items.map((i) => [i.key, i.failures])));
  } finally { r.cleanup(); }
});

test("distill: the model sees the masked output, and a fact citing that event is still learned", async () => {
  const r = await record([
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: ["693 passing", assignment(N.apiTok, ASSIGNED), assignment("GH", PROVIDER)].join("\n") } },
    { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "/p/package.json" }, tool_response: { file: { content: '{"scripts":{"test":"node --test"}}' } } },
  ]);
  try {
    const post = r.rows.find((e) => e.eventType === "PostToolUse" && e.toolName === "Bash")!;
    let seen = "";
    const model: Distiller = async (_s, user) => { seen += user; return JSON.stringify([{ kind: "fact", content: "the test suite runs with npm test and reports 693 passing", confidence: 0.9, sourceEventIds: [post.id] }]); };
    const store = new MemoryStore(r.ledger);
    const result = await distill(r.ledger.scanAll(), store, model);
    assert.equal(seen.includes(ASSIGNED) || seen.includes(PROVIDER), false);
    assert.match(seen, /693 passing/);
    assert.equal(result.accepted, 1);
    assert.deepEqual(store.sourcesOf(store.all()[0]!.id), [post.id]);
  } finally { r.cleanup(); }
});
