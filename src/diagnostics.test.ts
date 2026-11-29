import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiagnostics, defaultName, exportDiagnostics, renderDiagnostics, scrubber, type DiagnosticsInput } from "./diagnostics.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import type { Policy } from "./policy.ts";

const SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd";
const TG = "OPENGATE_TG_TOKEN=123456789:AAH_planted_telegram_secret_value_xyz";

function fixture(): { root: string; user: string; og: string } {
  const root = mkdtempSync(join(tmpdir(), "og-diag-"));
  const user = join(root, "user");
  const og = join(user, ".opengate");
  mkdirSync(og, { recursive: true });
  return { root, user, og };
}

function input(f: { user: string; og: string }, over: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  const policy: Policy = {
    version: 1, default: "ask", rules: [{ id: "r1", action: "deny", tool: "Bash" } as never],
    judge: { provider: "ollama", model: SECRET, mode: "shadow" },
  };
  return {
    version: "9.9.9", install: "git", home: f.og, userHome: f.user, tails: ["hook", "gate", "closeout"], policy,
    checks: [{ name: "ledger", ok: true, detail: `at ${f.og}/ledger.db` }, { name: "mcp", ok: false, detail: "missing", fix: "opengate init" }],
    now: new Date(2026, 9, 4, 13, 5, 9), ...over,
  };
}

test("a planted secret in error.log and in a policy field never reaches the bundle; the home folds to ~", (t) => {
  const f = fixture();
  t.after(() => rmTree(f.root));
  writeFileSync(join(f.og, "error.log"), [`2026-10-04T10:00:00Z boom in ${f.user}/proj ${SECRET}`, `2026-10-04T10:00:01Z ${TG}`].join("\n") + "\n");
  const d = collectDiagnostics(input(f));
  for (const text of [renderDiagnostics(d), JSON.stringify(d)]) {
    assert.ok(!text.includes(SECRET), "provider key leaked");
    assert.ok(!text.includes("planted_telegram_secret"), "telegram token leaked");
    assert.ok(!text.includes(f.user), "home path not folded");
  }
  assert.match(d.errorLog.lines[0]!, /^2026-10-04T10:00:00Z boom in ~\/proj/);
  assert.match(d.checks[0]!.detail, /^at ~[\\/]\.opengate[\\/]ledger\.db/);
});

test("the error log is cut to its last 50 lines", (t) => {
  const f = fixture();
  t.after(() => rmTree(f.root));
  writeFileSync(join(f.og, "error.log"), Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n") + "\n");
  const d = collectDiagnostics(input(f));
  assert.equal(d.errorLog.lines.length, 50);
  assert.equal(d.errorLog.lines[0], "line 30");
  assert.equal(d.errorLog.total, 80);
});

test("policy summary names the switches, never values; hooks are names only; ledger stats are counts", (t) => {
  const f = fixture();
  t.after(() => rmTree(f.root));
  mkdirSync(join(f.user, ".claude"), { recursive: true });
  writeFileSync(join(f.user, ".claude", "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{ hooks: [{ command: `/usr/bin/node ${f.user}/opengate/src/cli.ts gate` }, { command: "other-tool run" }] }],
      PostToolUse: [{ hooks: [{ command: "node /x/opengate/src/cli.ts hook" }] }],
    },
  }));
  const ledger = new Ledger(join(f.og, "ledger.db"));
  ledger.append({ agent: "claude-code", sessionId: "s", eventType: "UserPromptSubmit", payload: { prompt: "my private prompt text" } });
  ledger.close();
  const pol = { version: 1, default: "ask", rules: [], routing: { hint: true }, triage: { judge: "auto" }, embed: { provider: "ollama", model: "m", timeoutMs: 1 } } as unknown as Policy;
  const d = collectDiagnostics(input(f, { policy: pol }));
  assert.deepEqual(d.policy.switches, { judge: null, rerank: null, embed: { provider: "ollama" }, routingHint: true, routingApply: false, triageJudge: "auto" });
  assert.deepEqual(d.hooks, { "claude-code": ["PostToolUse:hook", "PreToolUse:gate"] });
  assert.equal(d.ledger.events, 1);
  assert.equal(d.ledger.schema, d.ledger.expectedSchema);
  const text = renderDiagnostics(d);
  assert.ok(!text.includes("my private prompt"), "event payload leaked");
  assert.match(text, /\[FAIL\] mcp: missing/);
  assert.match(text, /\(fix: `opengate init`\)/);
});

test("export writes 0600 (where modes exist), --json parses, and the receipt has bytes but no content", (t) => {
  const f = fixture();
  t.after(() => rmTree(f.root));
  writeFileSync(join(f.og, "error.log"), `${SECRET}\n`);
  const md = exportDiagnostics(input(f));
  assert.equal(md.path, join(f.og, "diagnostics-20261004-130509.md"));
  assert.equal(md.checks, 2);
  assert.equal(md.failing, 1);
  assert.equal(md.bytes, statSync(md.path).size);
  if (process.platform !== "win32") assert.equal(statSync(md.path).mode & 0o777, 0o600);
  const out = join(f.root, "sub", "b.json");
  const js = exportDiagnostics(input(f), { out, json: true });
  const parsed = JSON.parse(readFileSync(out, "utf8")) as { checks: unknown[]; product: { version: string } };
  assert.equal(parsed.checks.length, 2);
  assert.equal(parsed.product.version, "9.9.9");
  assert.equal(js.path, out);
  const ledger = new Ledger(join(f.og, "ledger.db"));
  try {
    const rows = ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'DiagnosticsExported' ORDER BY id").all() as Array<{ payload: string }>;
    assert.equal(rows.length, 2);
    const p = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
    assert.deepEqual(Object.keys(p).sort(), ["bytes", "checks", "failing", "path"]);
    assert.equal(p.bytes, md.bytes);
    assert.match(String(p.path), /^~[\\/]\.opengate[\\/]diagnostics-/);
    assert.ok(!rows[0]!.payload.includes(f.user));
  } finally { ledger.close(); }
});

test("defaultName is local-time YYYYMMDD-HHMMSS; the scrubber folds both slash spellings", () => {
  assert.equal(defaultName(new Date(2026, 0, 2, 3, 4, 5), false), "diagnostics-20260102-030405.md");
  assert.equal(defaultName(new Date(2026, 0, 2, 3, 4, 5), true), "diagnostics-20260102-030405.json");
  const s = scrubber("C:\\Users\\me");
  assert.equal(s("C:\\Users\\me\\x and C:/Users/me/y"), "~\\x and ~/y");
});

test("CLI: `diagnostics --out` exits 0 even with failing checks, prints the path, and keeps the real home out", (t) => {
  const f = fixture();
  t.after(() => rmTree(f.root));
  writeFileSync(join(f.og, "error.log"), `${f.user}/oops ${SECRET}\n`);
  const out = join(f.root, "bundle.md");
  const env = { ...process.env, HOME: f.user, USERPROFILE: f.user, OPENGATE_HOME: f.og };
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "diagnostics", "--out", out], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /bundle\.md/);
  const text = readFileSync(out, "utf8");
  assert.match(text, /\[FAIL\]/, "a fresh temp home has failing checks, and they are reported");
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes(f.user));
  assert.match(text, /~\/oops/);
  const j = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "diagnostics", "--json", "--out", join(f.root, "b.json")], { env, encoding: "utf8" });
  assert.equal(j.status, 0, j.stderr);
  assert.ok(JSON.parse(readFileSync(join(f.root, "b.json"), "utf8")).checks.length > 0);
  const bad = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "diagnostics", "--out", f.root], { env, encoding: "utf8" });
  assert.notEqual(bad.status, 0, "an unwritable path is the one failure");
});
