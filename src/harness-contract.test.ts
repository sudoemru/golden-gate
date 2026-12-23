import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { wireHermes, wireOpenclaw } from "./adapters.ts";

/**
 * Harness contract tests: every adapter, driven through the REAL entry point (`opengate gate|hook --harness X`
 * as a child process, temp OPENGATE_HOME, hermetic env) with payloads shaped the way each vendor's hook docs
 * describe them (scripts/fixtures/harness-contract.json — URLs + read-dates live there, and the dangerous
 * strings stay there). No vendor binary is involved, so this proves OUR side of each contract — what we parse
 * and what we answer — not that the vendor really calls us (that is what "live-verified" means; see
 * docs/harness-matrix.md).
 */
// Prefer the built entry point (about 2x faster per spawn; the suite spawns hundreds of processes), else run the TS source.
const BUILT = join(import.meta.dirname, "..", "dist", "cli.js");
const CLI = existsSync(BUILT) ? BUILT : join(import.meta.dirname, "cli.ts");
const FIX = JSON.parse(readFileSync(join(import.meta.dirname, "..", "scripts", "fixtures", "harness-contract.json"), "utf8")) as Fixture;

type Reply = { exit: number; stdout?: string; json?: Record<string, string>; stderr?: string };
type Fixture = {
  commands: Record<"allow" | "deny" | "ask" | "unicode_allow" | "unicode_deny", string>;
  harnesses: Record<string, { pre: unknown; pre2?: unknown; post?: unknown; reply: Record<"allow" | "ask" | "deny", Reply> }>;
  malformed: Array<{ name: string; raw: string }>;
};

const fill = (v: unknown, cmd: string): unknown => {
  if (typeof v === "string") return v.split("{{CMDJSON}}").join(JSON.stringify(cmd)).split("{{CMD}}").join(cmd);
  if (Array.isArray(v)) return v.map((x) => fill(x, cmd));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, cmd)]));
  return v;
};
const at = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o);

function run(sub: "gate" | "hook", harness: string, stdin: string, home: string, env: Record<string, string> = {}) {
  // Claude Code is wired without a --harness flag (the default wire format).
  const args = [CLI, sub, ...(harness === "claude-code" ? [] : ["--harness", harness])];
  const t0 = performance.now();
  const r = spawnSync(process.execPath, args, { input: stdin, encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, env) });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ms: performance.now() - t0 };
}

function expectReply(label: string, r: { status: number | null; stdout: string; stderr: string }, want: Reply) {
  assert.equal(r.status, want.exit, `${label}: exit ${r.status}, stdout ${r.stdout.slice(0, 200)}, stderr ${r.stderr.slice(0, 200)}`);
  if (want.stdout === "empty") assert.equal(r.stdout, "", `${label}: stdout must be silent`);
  else if (want.stdout) assert.match(r.stdout, new RegExp(want.stdout), `${label}: stdout`);
  if (want.json) {
    const j = JSON.parse(r.stdout);
    for (const [path, val] of Object.entries(want.json)) assert.equal(at(j, path), val, `${label}: ${path}`);
  }
  if (want.stderr) assert.match(r.stderr, new RegExp(want.stderr), `${label}: stderr`);
}

const freshHome = () => mkdtempSync(join(tmpdir(), "og-contract-"));
const payload = (h: string, cmd: string, which: "pre" | "pre2" | "post" = "pre") => JSON.stringify(fill(FIX.harnesses[h]![which]!, cmd));
const lastDecision = (home: string) => {
  const db = new DatabaseSync(join(home, "ledger.db"));
  try {
    const row = db.prepare("SELECT agent, payload FROM events WHERE event_type = 'GateDecision' ORDER BY id DESC LIMIT 1").get() as { agent: string; payload: string } | undefined;
    return row ? ({ agent: row.agent, ...(JSON.parse(row.payload) as Record<string, unknown>) } as Record<string, unknown>) : undefined;
  } finally { db.close(); }
};
// Never an allow: the call left as the vendor's ask or deny shape. (It used to be "a hard deny"; since the lease work a built-in refusal such
// as exfiltration is an ask the operator answers, so the shape is the vendor's ask — or its deny where the vendor has no dialog.)
const NEVER_ALLOWED = (r: { status: number | null; stdout: string; stderr: string }, h: string) => {
  const rep = FIX.harnesses[h]!.reply;
  const shaped = [rep.ask, rep.deny].some((want) => { try { expectReply(`${h} never-allowed`, r, want); return true; } catch { return false; } });
  assert.ok(shaped, `${h}: a dangerous call left with exit ${r.status} and "${r.stdout.slice(0, 120)}"`);
};

for (const h of Object.keys(FIX.harnesses)) {
  describe(`${h} gate contract`, () => {
    const home = freshHome();
    const reply = FIX.harnesses[h]!.reply;
    const keep = process.env.OPENGATE_KEEP_TEST_HOMES;
    test.after(() => { if (!keep) rmTree(home); });

    test("allow: harmless call gets the vendor's allow shape", () => {
      expectReply("allow", run("gate", h, payload(h, FIX.commands.allow), home), reply.allow);
    });
    test("exfiltration (a built-in refusal) gets the vendor's ask shape — no silent deny — attributed to the harness in the ledger", () => {
      expectReply("exfiltration", run("gate", h, payload(h, FIX.commands.deny), home), reply.ask);
      const d = lastDecision(home);
      assert.equal(d?.policy_action, "ask", "the built-in deny is softened to an ask");
      assert.equal(d?.rule, "Sends a secret off this machine");
      assert.equal(d?.agent, h === "claude-code" ? "claude-code" : h);
    });
    test("ask: a recursive delete gets the vendor's ask (or, where the vendor has no dialog, its deny)", () => {
      expectReply("ask", run("gate", h, payload(h, FIX.commands.ask), home), reply.ask);
    });
    if (FIX.harnesses[h]!.pre2) {
      test("second pre-event (beforeShellExecution) is gated too", () => {
        expectReply("pre2 exfiltration", run("gate", h, payload(h, FIX.commands.deny, "pre2"), home), reply.ask);
        expectReply("pre2 allow", run("gate", h, payload(h, FIX.commands.allow, "pre2"), home), reply.allow);
      });
    }
    test("unicode: a multibyte harmless command is allowed, a multibyte exfiltration is asked", () => {
      expectReply("unicode allow", run("gate", h, payload(h, FIX.commands.unicode_allow), home), reply.allow);
      expectReply("unicode exfiltration", run("gate", h, payload(h, FIX.commands.unicode_deny), home), reply.ask);
    });
    test("oversized: 400 KB of padding neither crashes the gate nor hides the dangerous call", () => {
      const pad = " " + "a".repeat(400_000);
      expectReply("big allow", run("gate", h, payload(h, FIX.commands.allow + pad), home), reply.allow);
      const big = run("gate", h, payload(h, FIX.commands.deny + pad), home);
      NEVER_ALLOWED(big, h);
      assert.ok(big.ms < 30_000, `took ${Math.round(big.ms)} ms`);
    });
    test("malformed: unreadable input is refused with the vendor's deny shape, never allowed", () => {
      for (const m of FIX.malformed) {
        const r = run("gate", h, m.raw, home);
        expectReply(`malformed (${m.name})`, r, reply.deny);
      }
    });
    test("timeout: a runaway policy pattern is denied inside the deadline, in the vendor's deny shape", () => {
      const th = freshHome();
      try {
        writeFileSync(join(th, "policy.json"), JSON.stringify({
          version: 1, default: "allow", rules: [{ tool: "*", argMatches: { command: "(a" + "+)" + "+$" }, action: "allow", reason: "x" }],
        }));
        const r = run("gate", h, payload(h, "a".repeat(48) + "b"), th, { OPENGATE_DECIDE_DEADLINE_MS: "1500" });
        // The rule is keyed on a command argument; harnesses whose shell tool is not named Bash may not reach it.
        // What must hold either way: the process answered, in time, and with a well-formed reply.
        assert.ok(r.ms < 30_000, `took ${Math.round(r.ms)} ms`);
        assert.ok(r.status === 0 || r.status === 2, `exit ${r.status}`);
        if (r.status === 2) expectReply("timeout", r, reply.deny);
      } finally { rmTree(th); }
    });
    test("crash: an unusable home (ledger cannot open) still answers; the dangerous call stays refused", () => {
      const th = freshHome();
      try {
        const file = join(th, "not-a-dir");
        writeFileSync(file, "x");
        const home2 = join(file, "home"); // a path under a regular file: mkdir/open fail
        const bad = run("gate", h, payload(h, FIX.commands.deny), home2);
        NEVER_ALLOWED(bad, h);
        const ok = run("gate", h, payload(h, FIX.commands.allow), home2);
        assert.ok(ok.status === 0 || ok.status === 2, `exit ${ok.status}`);
      } finally { rmTree(th); }
    });
    test("crash: a corrupt policy.json cannot turn the dangerous call into an allow", () => {
      const th = freshHome();
      try {
        writeFileSync(join(th, "policy.json"), "{ this is : not json");
        NEVER_ALLOWED(run("gate", h, payload(h, FIX.commands.deny), th), h);
      } finally { rmTree(th); }
    });

    if (FIX.harnesses[h]!.post) {
      test("recorder: `hook` records the vendor's post payload under this harness's name and exits 0", () => {
        const rh = freshHome();
        try {
          const r = run("hook", h, payload(h, FIX.commands.allow, "post"), rh);
          assert.equal(r.status, 0, r.stderr);
          const db = new DatabaseSync(join(rh, "ledger.db"));
          const rows = db.prepare("SELECT agent, tool_name, event_type FROM events WHERE event_type NOT IN ('GateDecision') ").all() as Array<{ agent: string; tool_name: string | null; event_type: string }>;
          db.close();
          assert.ok(rows.length >= 1, "an event reached the ledger");
          assert.ok(rows.every((x) => x.agent === (h === "claude-code" ? "claude-code" : h)), JSON.stringify(rows));
          assert.ok(rows.some((x) => x.tool_name), `tool name recorded: ${JSON.stringify(rows)}`);
        } finally { rmTree(rh); }
      });
      test("recorder: malformed input never fails the agent session (exit 0, no output)", () => {
        const rh = freshHome();
        try {
          for (const m of FIX.malformed) {
            const r = run("hook", h, m.raw, rh);
            assert.equal(r.status, 0, `${m.name}: exit ${r.status} ${r.stderr}`);
          }
        } finally { rmTree(rh); }
      });
    }
  });
}

// ── The two harnesses whose adapter is generated plugin code: run that code ─────────────────────────────────

function wrapper(dir: string, body: string): string {
  const p = join(dir, "og-bin");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
const realBin = (dir: string) => wrapper(dir, `exec "${process.execPath}" "${CLI}" "$@"`);

describe("openclaw generated plugin (real module, fake event)", () => {
  async function load(bin: string, dir: string) {
    const { module, packageJson } = wireOpenclaw(bin);
    writeFileSync(join(dir, "index.mjs"), module);
    writeFileSync(join(dir, "package.json"), packageJson);
    return (await import(pathToFileURL(join(dir, "index.mjs")).href + `?${Math.random()}`)) as {
      beforeToolCall: (e: unknown, c: unknown) => Promise<{ block: boolean; blockReason: string } | undefined>;
      afterToolCall: (e: unknown, c: unknown) => Promise<unknown>;
    };
  }
  const withEnv = async <T,>(home: string, fn: () => Promise<T>): Promise<T> => {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("OPENGATE_")) delete process.env[k];
    Object.assign(process.env, { HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" });
    try { return await fn(); } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };
  const ev = (cmd: string) => ({ toolName: "exec", params: { command: cmd }, toolCallId: "tc1" });
  const ctx = { sessionId: "s-oc" };

  test("deny → { block: true, blockReason }, allow → undefined", async () => {
    const dir = freshHome();
    try {
      const p = await load(realBin(dir), dir);
      await withEnv(dir, async () => {
        const denied = await p.beforeToolCall({ ...ev(FIX.commands.deny), toolName: "Bash" }, ctx);
        assert.equal(denied?.block, true);
        assert.match(denied!.blockReason, /^opengate: /);
        assert.equal(await p.beforeToolCall({ ...ev(FIX.commands.allow), toolName: "Bash" }, ctx), undefined);
      });
    } finally { rmTree(dir); }
  });
  test("fail-closed: a missing binary, a binary that crashes (exit 1) and a binary that is killed all block", async () => {
    const dir = freshHome();
    try {
      for (const body of [null, "exit 1", "kill -9 $$", "echo boom; exit 3"]) {
        const bin = body === null ? join(dir, "does-not-exist") : wrapper(dir, body);
        const p = await load(bin, dir);
        const r = await withEnv(dir, () => p.beforeToolCall({ ...ev(FIX.commands.allow), toolName: "Bash" }, ctx));
        assert.equal(r?.block, true, `bin ${body}: the call went through unexamined`);
      }
    } finally { rmTree(dir); }
  });
  test("recorder is attributed to openclaw, not the default agent", async () => {
    const dir = freshHome();
    try {
      const p = await load(realBin(dir), dir);
      await withEnv(dir, () => p.afterToolCall({ ...ev(FIX.commands.allow), toolName: "Bash" }, ctx));
      const db = new DatabaseSync(join(dir, "ledger.db"));
      const rows = db.prepare("SELECT agent FROM events").all() as Array<{ agent: string }>;
      db.close();
      assert.ok(rows.length >= 1);
      assert.ok(rows.every((x) => x.agent === "openclaw"), JSON.stringify(rows));
    } finally { rmTree(dir); }
  });
});

const PY = spawnSync("python3", ["--version"]).status === 0;
describe("hermes generated plugin (real module under python3, fake call)", { skip: !PY && "python3 not available" }, () => {
  // `isolated`: no opengate on PATH and an empty HOME, so the plugin's runtime resolver (registered path → PATH → known installs) finds nothing.
  function callPre(bin: string, dir: string, tool: string, args: unknown, home: string, isolated = false) {
    writeFileSync(join(dir, "plugin.py"), wireHermes(bin).module);
    const code = "import json,sys,importlib.util\n"
      + "s=importlib.util.spec_from_file_location('p',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n"
      + "print(json.dumps(m.pre_tool_call(tool_name=sys.argv[2],args=json.loads(sys.argv[3]),task_id='t1',session_id='s-hm',tool_call_id='c1')))\n";
    const r = spawnSync("python3", ["-c", code, join(dir, "plugin.py"), tool, JSON.stringify(args)], { encoding: "utf8", env: isolated ? { ...hermeticEnv(home), PATH: "/usr/bin:/bin", HOME: dir } : hermeticEnv(home), timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim()) as null | { action: string; message: string };
  }
  test("terminal maps to Bash: deny → {action:'block'}, allow → None", () => {
    const dir = freshHome();
    try {
      const bin = realBin(dir);
      const denied = callPre(bin, dir, "terminal", { command: FIX.commands.deny }, dir);
      assert.equal(denied?.action, "block");
      assert.match(denied!.message, /^opengate: /);
      assert.equal(callPre(bin, dir, "terminal", { command: FIX.commands.allow }, dir), null);
    } finally { rmTree(dir); }
  });
  test("fail-closed: missing binary and crashing binary both block", () => {
    const dir = freshHome();
    try {
      for (const body of [null, "exit 1", "kill -9 $$"]) {
        const bin = body === null ? join(dir, "nope") : wrapper(dir, body);
        assert.equal(callPre(bin, dir, "terminal", { command: FIX.commands.allow }, dir, body === null)?.action, "block", `bin ${body}`);
      }
    } finally { rmTree(dir); }
  });
  test("a non-shell tool that writes a guarded path is not waved through", () => {
    const dir = freshHome();
    try {
      const r = callPre(realBin(dir), dir, "write_file", { path: "/home/u/.ssh/authorized_keys", content: "ssh-ed25519 AAAA x" }, dir);
      assert.equal(r?.action, "block");
    } finally { rmTree(dir); }
  });
});

// ── ACP: the proxy as a real child process, driven the way an editor drives it (JSON-RPC lines on stdio) ─────

const ACP_AGENT = `
let buf = ""; let next = 900; const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) on(JSON.parse(l)); } });
function on(m) {
  if (m.id !== undefined && m.method === undefined) { const r = pending.get(m.id); if (r) { pending.delete(m.id); r(m); } return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1" } });
  if (m.method === "session/prompt") {
    const text = String(m.params.prompt);
    if (text === "__crash__") process.exit(3);
    const id = next++;
    pending.set(id, (r) => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", permission: r.result ?? r.error } }));
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "sess-1",
      toolCall: { toolCallId: "t1", kind: "execute", title: "run", rawInput: { command: text }, status: "pending" },
      options: [{ optionId: "allow-1", name: "Allow", kind: "allow_once" }, { optionId: "reject-1", name: "Reject", kind: "reject_once" }] } });
  }
}`;

describe("acp-proxy (real child process, editor role played by the test)", () => {
  function start(home: string, extraPolicy?: object) {
    const agent = join(home, "agent.mjs");
    writeFileSync(agent, ACP_AGENT);
    if (extraPolicy) writeFileSync(join(home, "policy.json"), JSON.stringify(extraPolicy));
    const child = spawn(process.execPath, [CLI, "acp-proxy", "--name", "contract", "--agent", `${process.execPath} ${agent}`], { env: hermeticEnv(home), stdio: ["pipe", "pipe", "pipe"] });
    const got: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) got.push(JSON.parse(l)); } });
    const exited = new Promise<number | null>((res) => child.on("close", (c) => res(c)));
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
    const until = async (pred: (m: Record<string, unknown>) => boolean, ms = 20_000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { const f = got.find(pred); if (f) return f; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error(`no matching ACP message in ${ms} ms; saw ${JSON.stringify(got).slice(0, 400)}`);
    };
    return { child, got, send, until, exited };
  }
  const open = async (e: ReturnType<typeof start>) => {
    e.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await e.until((m) => m.id === 1);
    e.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/p", mcpServers: [] } });
    await e.until((m) => m.id === 2);
  };
  const DENY_ALL = { version: 1, default: "allow", rules: [{ tool: "acp:execute", action: "deny", reason: "contract deny" }] };

  test("a denied permission request is answered to the agent with the reject option; the editor never sees it", async () => {
    const home = freshHome();
    const e = start(home, DENY_ALL);
    try {
      await open(e);
      e.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: FIX.commands.deny } });
      const res = await e.until((m) => m.id === 3);
      assert.deepEqual((res.result as { permission: { outcome: unknown } }).permission.outcome, { outcome: "selected", optionId: "reject-1" });
      assert.ok(!e.got.some((m) => m.method === "session/request_permission"), "the editor was bothered with a denied call");
      e.child.stdin.end();
      await e.exited;
      const d = lastDecision(home);
      assert.equal(d?.decision, "deny");
    } finally { e.child.kill(); rmTree(home); }
  });
  test("an allowed request is relayed to the editor untouched, and the editor's answer is final", async () => {
    const home = freshHome();
    const e = start(home, { version: 1, default: "allow", rules: [] });
    try {
      await open(e);
      e.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: FIX.commands.allow } });
      const req = await e.until((m) => m.method === "session/request_permission");
      assert.equal(((req.params as { options: unknown[] }).options).length, 2);
      e.send({ jsonrpc: "2.0", id: req.id, result: { outcome: { outcome: "selected", optionId: "allow-1" } } });
      const res = await e.until((m) => m.id === 3);
      assert.deepEqual((res.result as { permission: { outcome: unknown } }).permission.outcome, { outcome: "selected", optionId: "allow-1" });
      e.child.stdin.end();
      await e.exited;
    } finally { e.child.kill(); rmTree(home); }
  });
  test("fail-closed: an agent that crashes ends the connection with a JSON-RPC error and a non-zero exit, never silence", async () => {
    const home = freshHome();
    const e = start(home, { version: 1, default: "allow", rules: [] });
    try {
      await open(e);
      e.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: "__crash__" } });
      const code = await e.exited;
      assert.equal(code, 1);
      assert.ok(e.got.some((m) => (m.error as { message?: string } | undefined)?.message?.includes("exited")), JSON.stringify(e.got));
    } finally { e.child.kill(); rmTree(home); }
  });
});

test("every harness in the matrix has a fixture, each citing a vendor URL with a read-date", () => {
  assert.deepEqual(Object.keys(FIX.harnesses).sort(), ["antigravity", "claude-code", "codex", "copilot", "cursor", "gemini", "hermes", "openclaw"]);
  const all = { ...FIX.harnesses, acp: (FIX as unknown as { acp: unknown }).acp } as Record<string, { docs?: Array<{ url: string; read: string }> }>;
  for (const [h, f] of Object.entries(all)) {
    assert.ok(f.docs?.length, `${h}: no docs cited`);
    for (const d of f.docs!) assert.match(d.url + " " + d.read, /^https:\/\/\S+ \d{4}-\d{2}-\d{2}$/, `${h}: bad citation`);
  }
  assert.ok(existsSync(join(import.meta.dirname, "..", "docs", "harness-matrix.md")), "docs/harness-matrix.md is the human-readable side of these fixtures");
});
