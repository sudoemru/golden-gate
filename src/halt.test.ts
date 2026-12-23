/**
 * The kill switch: `opengate halt` / `opengate resume`.
 * Every string below that looks like a command is test DATA — judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeHalt, clearHalt, haltDenial, haltLine, haltPath, readHalt, setHalt, HALT_REASON } from "./halt.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY, decide, loadPolicy, type Policy } from "./policy.ts";
import { doctor } from "./doctor.ts";
import { overview } from "./panel-data.ts";
import { handle } from "./mcp.ts";
import { MemoryStore } from "./memory.ts";
import { syncNow } from "./sync-engine.ts";
import { FolderHub } from "./sync-hub.ts";
import { writeSyncSettings } from "./sync-state.ts";
import { addMember, initIdentity } from "./team.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { rmTree } from "./fs.testkit.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `og-halt-${p}-`));
const T0 = Date.parse("2026-11-02T10:00:00Z");

// ---- state ----------------------------------------------------------------------------------

test("halt state: set, read, expire by itself, resume keeps the record, a broken file is a halt", () => {
  const home = tmp("state");
  try {
    assert.equal(activeHalt(home, T0), null);
    const s = setHalt(home, { reason: "runaway agent", forMs: 3_600_000, by: "operator", now: T0 });
    assert.equal(s.until, new Date(T0 + 3_600_000).toISOString());
    assert.equal(activeHalt(home, T0 + 1000)!.reason, "runaway agent");
    assert.equal(activeHalt(home, T0 + 3_600_001), null, "a timed halt ends by itself");
    assert.equal(activeHalt(home, T0 + 3_600_001) === null && readHalt(home) !== null, true, "the file stays; only its effect ends");

    setHalt(home, { by: "operator", now: T0 });
    assert.ok(activeHalt(home, T0 + 10 ** 9), "no --for: until resume");
    const r = clearHalt(home, { by: "operator", now: T0 - 5000 });
    assert.equal(activeHalt(home, T0), null);
    assert.ok(Date.parse(r.at) > T0, "a resume is never ordered before the halt it lifts");
    assert.equal(readHalt(home) !== null && (readHalt(home) as { halted: boolean }).halted, false);

    writeFileSync(haltPath(home), "{ not json");
    const bad = activeHalt(home, T0);
    assert.equal(bad?.corrupt, true, "an unreadable kill switch is not 'off'");
    assert.match(haltLine(bad)!, /HALTED/);
  } finally { rmTree(home); }
});

test("a secret in the reason never reaches the file", () => {
  const home = tmp("redact");
  try {
    setHalt(home, { reason: "key AKIAABCDEFGHIJKLMNOP leaked", by: "operator" });
    assert.ok(!readFileSync(haltPath(home), "utf8").includes("AKIAABCDEFGHIJKLMNOP"));
  } finally { rmTree(home); }
});

// ---- what stays open ------------------------------------------------------------------------

test("haltDenial: only allowlisted reads inside the project pass", () => {
  const h = { state: null, corrupt: false, until: null, reason: null };
  const cwd = tmp("proj");
  try {
    mkdirSync(join(cwd, "src"));
    assert.equal(haltDenial(h, "Read", { file_path: join(cwd, "src/a.ts") }, cwd), null);
    assert.equal(haltDenial(h, "Read", { file_path: "src/a.ts" }, cwd), null, "relative to the project");
    assert.equal(haltDenial(h, "Grep", { pattern: "x" }, cwd), null, "searching the cwd");
    assert.equal(haltDenial(h, "Glob", { pattern: "src/**/*.ts" }, cwd), null);
    assert.equal(haltDenial(h, "Grep", { pattern: "x", path: join(cwd, "src") }, cwd), null);
    for (const [tool, input] of [
      ["Read", { file_path: "/etc/passwd" }], ["Read", { file_path: join(cwd, "../outside") }], ["Read", { file_path: "../../x" }],
      ["Grep", { pattern: "x", path: "/" }], ["Glob", { pattern: "/etc/*" }], ["Glob", { pattern: "../*" }],
      ["Bash", { command: "ls" }], ["Write", { file_path: join(cwd, "a"), content: "x" }], ["Edit", {}], ["WebFetch", { url: "http://x" }],
      ["mcp__x__y", {}], ["Task", {}],
    ] as const) {
      const d = haltDenial(h, tool, input, cwd);
      assert.ok(d && d.startsWith(HALT_REASON), `${tool} ${JSON.stringify(input)} → ${d}`);
    }
    assert.ok(haltDenial(h, "Read", { file_path: "a" }, null), "no project known: nothing is inside it");
    // The allowlist is configurable.
    assert.equal(haltDenial(h, "TodoWrite", {}, cwd, ["Read", "TodoWrite"]), null);
    assert.ok(haltDenial(h, "Glob", { pattern: "*" }, cwd, ["Read"]));
  } finally { rmTree(cwd); }
});

test("haltAllow in the home policy is read (strictly), and a project policy cannot set it", () => {
  const home = tmp("allow");
  try {
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], haltAllow: ["Read", "Grep"] }));
    assert.deepEqual(loadPolicy({ home }).haltAllow, ["Read", "Grep"]);
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], haltAllow: ["Read", "rm -rf /"] }));
    assert.equal(loadPolicy({ home }).haltAllow, undefined, "one bad entry drops the key: the default applies");
  } finally { rmTree(home); }
});

// ---- the gate ----------------------------------------------------------------------------------

const raw = (tool: string, input: unknown, cwd: string, mode = "bypassPermissions") =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd, tool_name: tool, tool_input: input, permission_mode: mode });
const verdict = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };

test("gate: halted → everything but project reads is denied 'halted by operator', in every mode, with a receipt", async () => {
  const dir = tmp("gate");
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const halt = { state: null, corrupt: false, until: null, reason: "stop" };
    const allowAll: Policy = { version: 1, default: "allow", rules: [] };
    for (const mode of ["default", "plan", "acceptEdits", "auto", "bypassPermissions"]) {
      const out = await runGate(raw("Bash", { command: "ls" }, dir, mode), { policy: allowAll, ledger, halt, env: { OPENGATE_AGENT: "claude-code" } });
      const v = verdict(out);
      assert.equal(v.permissionDecision, "deny", mode);
      assert.match(v.permissionDecisionReason, /halted by operator/);
      assert.equal(out.exitCode, 2, mode);
    }
    const read = await runGate(raw("Read", { file_path: join(dir, "a.txt") }, dir), { policy: allowAll, ledger, halt });
    assert.equal(verdict(read).permissionDecision, "allow", "a project read goes on to the normal decision");
    const outside = await runGate(raw("Read", { file_path: "/etc/passwd" }, dir), { policy: allowAll, ledger, halt });
    assert.equal(verdict(outside).permissionDecision, "deny");
    // …and a read that the normal policy denies stays denied: halt only tightens.
    const denyEnv: Policy = { version: 1, default: "allow", rules: [{ tool: "Read", argMatches: { file_path: "secret" }, action: "deny", reason: "secret file" }] };
    const sec = await runGate(raw("Read", { file_path: join(dir, "secret.txt") }, dir), { policy: denyEnv, ledger, halt });
    assert.equal(verdict(sec).permissionDecision, "deny");
    // not halted: nothing changes
    const free = await runGate(raw("Bash", { command: "ls" }, dir), { policy: allowAll, ledger, halt: null });
    assert.equal(verdict(free).permissionDecision, "allow");
    const receipts = ledger.ofTypeAfter("GateDecision", 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
    assert.ok(receipts.some((p) => p.halted === true && p.decision === "deny" && /halted by operator/.test(String(p.reason))));
  } finally { ledger.close(); rmTree(dir); }
});

test("gate: a halt beats an approver that would say yes", async () => {
  const dir = tmp("approver");
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", argMatches: { command: "." }, reason: "ask" }] };
    const yes = { available: () => true, ask: async () => ({ approved: true, via: "telegram" as const, detail: "yes" }) };
    const out = await runGate(raw("Bash", { command: "ls" }, dir, "default"), { policy: p, ledger, approver: yes, halt: { state: null, corrupt: false, until: null, reason: null } });
    assert.equal(verdict(out).permissionDecision, "deny");
  } finally { ledger.close(); rmTree(dir); }
});

// ---- governance -------------------------------------------------------------------------------

test("built-in: halt and resume are governance verbs (ask); `halt status` and plain mentions stay free", () => {
  const ask = (c: string) => decide(DEFAULT_POLICY, "Bash", { command: c });
  for (const bin of ["opengate", "open-gate", "node dist/cli.js", "npx open-gate", "/usr/local/bin/opengate", "node src/cli.ts"]) {
    for (const verb of ["halt", "halt --reason x --for 1h", "halt --for 30m", "resume"]) {
      const d = ask(`${bin} ${verb}`);
      assert.equal(d.action, "ask", `${bin} ${verb}`);
      assert.equal(d.reason, "Changes the gate's own governance");
    }
    assert.equal(ask(`${bin} halt status`).action, "allow", `${bin} halt status`);
  }
  assert.equal(ask("cd /p && opengate resume").action, "ask");
  assert.equal(ask('git commit -m "opengate halt on deploy"').action, "allow", "a mention is data");
});

test("built-in: writing halt.json asks (it is the switch itself)", () => {
  for (const [tool, input] of [["Write", { file_path: "/home/u/.opengate/halt.json", content: "{}" }], ["Edit", { file_path: "/home/u/.opengate/halt.json", old_string: "a", new_string: "b" }], ["Bash", { command: "rm ~/.opengate/halt.json" }], ["Bash", { command: "echo '{}' > $OPENGATE_HOME/halt.json" }]] as const) {
    const d = decide(DEFAULT_POLICY, tool, input);
    assert.equal(d.action, "ask", `${tool} ${JSON.stringify(input)}`);
  }
  assert.equal(decide(DEFAULT_POLICY, "Bash", { command: "cat ~/.opengate/halt.json" }).action, "allow", "reading it is free");
});

// ---- the CLI, as processes -----------------------------------------------------------------------

const cli = join(import.meta.dirname, "cli.ts");
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX_|GEMINI_|CURSOR_)/.test(k)) env[k] = v;
  return env;
}
function sandbox() {
  const h = tmp("cli");
  const base = { ...cleanEnv(), HOME: h, OPENGATE_HOME: h, OPENGATE_NO_UPDATE_CHECK: "1" };
  const run = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...base, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 60_000 });
  const runTty = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...base, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 60_000 });
  const gate = (tool: string, input: unknown) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "gate"], { env: base, cwd: h, encoding: "utf8", timeout: 60_000, input: raw(tool, input, h, "default") });
  return { h, run, runTty, gate };
}
const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal" };
const AGENT = { CLAUDE_CODE_SESSION_ID: "halt-test" };

test("CLI: an agent identity can neither halt nor resume (exit 2, nothing written)", () => {
  const s = sandbox();
  try {
    for (const env of [AGENT, { OPENGATE_AGENT: "codex" }, { CODEX_THREAD_ID: "t" }, {}]) { // {} = no terminal: indistinguishable from a stripped agent
      for (const verb of [["halt", "--reason", "x"], ["resume"]]) {
        const r = s.run(env, ...verb);
        assert.equal(r.status, 2, `${JSON.stringify(env)} ${verb[0]}: ${r.stderr}`);
        assert.match(r.stderr, /operator/i);
      }
    }
    assert.equal(existsSync(haltPath(s.h)), false);
  } finally { rmTree(s.h); }
});

test("CLI: the operator halts, the real gate process denies, status shows it, resume lifts it", NO_PTY, () => {
  const s = sandbox();
  try {
    assert.equal(s.run(AGENT, "halt", "status").stdout.trim(), "Not halted.");
    const h = s.runTty({}, "halt", "--reason", "runaway", "--for", "2h");
    assert.equal(h.status, 0, `${h.stderr}|${h.stdout}`);
    assert.match(h.stdout, /HALTED/);

    const denied = s.gate("Bash", { command: "ls" });
    assert.equal(denied.status, 2); // exit 2 is the one guarantee of the PreToolUse wire
    assert.match(denied.stdout, /halted by operator/);
    assert.match(denied.stdout, /"permissionDecision":"deny"/);
    const read = s.gate("Read", { file_path: join(s.h, "x.txt") });
    assert.match(read.stdout, /"permissionDecision":"allow"/);

    const st = s.run(AGENT, "halt", "status");
    assert.match(st.stdout, /HALTED by operator/);
    assert.match(st.stdout, /runaway/);

    const doc = s.run({}, "doctor", "--json");
    assert.match(doc.stdout, /"name":\s*"halt"/);

    // the agent cannot lift it, and the ledger holds both receipts
    assert.equal(s.run(AGENT, "resume").status, 2);
    assert.match(s.gate("Bash", { command: "ls" }).stdout, /halted by operator/);

    const r = s.runTty({}, "resume");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.gate("Bash", { command: "ls" }).status, 0);
    assert.equal(s.run(AGENT, "halt", "status").stdout.trim(), "Not halted.");
    const l = new Ledger(join(s.h, "ledger.db"));
    try {
      assert.equal(l.ofTypeAfter("HaltSet", 0).length, 1);
      assert.equal(l.ofTypeAfter("HaltCleared", 0).length, 1);
    } finally { l.close(); }
  } finally { rmTree(s.h); }
});

test("CLI: an unreadable halt.json halts the real gate (fail-closed)", () => {
  const s = sandbox();
  try {
    writeFileSync(haltPath(s.h), "garbage");
    assert.match(s.gate("Bash", { command: "ls" }).stdout, /halted by operator/);
  } finally { rmTree(s.h); }
});

// ---- the surfaces ---------------------------------------------------------------------------------

test("doctor, MCP status and the panel overview show a halt", () => {
  const home = tmp("surf");
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = home;
  const ledger = new Ledger(join(home, "ledger.db"));
  try {
    assert.equal((overview(ledger) as { halt: unknown }).halt, null);
    setHalt(home, { reason: "stop", by: "operator" });
    const line = (overview(ledger) as { halt: string }).halt;
    assert.match(line, /HALTED by operator/);
    const status = handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "status", arguments: {} } }, new MemoryStore(ledger), ledger, { OPENGATE_HOME: home } as NodeJS.ProcessEnv)!;
    assert.match((status.result as { content: Array<{ text: string }> }).content[0]!.text, /halt\s+HALTED by operator/);
    const checks = doctor({ expectedTails: [], ledgerPath: join(home, "ledger.db"), mcpConfigPath: join(home, "nope.json"), policy: DEFAULT_POLICY, halt: activeHalt(home) });
    const c = checks.find((x) => x.name === "halt");
    assert.ok(c && c.ok === false && /resume/.test(c.fix ?? ""), JSON.stringify(c));
  } finally { ledger.close(); if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; rmTree(home); }
});

// ---- sync ---------------------------------------------------------------------------------------------

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });

function pair(t: test.TestContext) {
  const root = tmp("sync");
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const devices = ["alpha", "beta"].map((name) => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    const identity = initIdentity(home, ledger, name);
    addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
    writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
    return { name, home, ledger, identity };
  });
  t.after(() => devices.forEach((d) => d.ledger.close()));
  for (const a of devices) for (const b of devices) if (a !== b) addMember(a.ledger, { name: b.identity.name, publicKey: b.identity.publicKey, roles: ["device"] });
  const secret = randomBytes(32);
  const sync = (d: (typeof devices)[number]) => syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: keys(secret) });
  return { devices, sync };
}

test("sync: a halt on one device is a signed record that halts the other; its resume lifts it; the later one wins", async (t) => {
  const { devices: [a, b], sync } = pair(t);
  await sync(a!); await sync(b!);
  assert.equal(activeHalt(b!.home), null);

  setHalt(a!.home, { reason: "stop everything", by: "operator", now: Date.now() });
  const ra = await sync(a!);
  assert.deepEqual(ra.problems, []);
  const rb = await sync(b!);
  assert.deepEqual(rb.problems, []);
  const onB = activeHalt(b!.home);
  assert.ok(onB, "beta is halted");
  assert.equal(onB!.reason, "stop everything");
  assert.equal(b!.ledger.ofTypeAfter("HaltSyncApplied", 0).length, 1);
  assert.equal(a!.ledger.ofTypeAfter("HaltPublished", 0).length, 1);

  // beta does not echo what it applied back
  await sync(b!); await sync(a!);
  assert.equal(b!.ledger.ofTypeAfter("HaltPublished", 0).length, 0);

  // resume on beta travels back
  clearHalt(b!.home, { by: "operator", now: Date.now() + 1000 });
  await sync(b!); await sync(a!);
  assert.equal(activeHalt(a!.home), null);
  assert.equal(a!.ledger.ofTypeAfter("HaltSyncApplied", 0).length, 1);
});

test("sync: an older halt never overrides a newer local resume", async (t) => {
  const { devices: [a, b], sync } = pair(t);
  await sync(a!); await sync(b!);
  const now = Date.now();
  setHalt(a!.home, { by: "operator", now: now - 60_000 });
  await sync(a!);
  clearHalt(b!.home, { by: "operator", now });
  await sync(b!);
  assert.equal(activeHalt(b!.home), null, "beta resumed after alpha halted: the newer state wins");
  assert.equal(b!.ledger.ofTypeAfter("HaltSyncSuperseded", 0).length, 1);
});

test("CLI: halt also stops the child processes of a recorded governed session (the harness stays); --keep-processes leaves them", NO_PTY, async () => {
  const { spawn } = await import("node:child_process");
  const { realProcView, recordHarnessPid, descendants } = await import("./proc-tree.ts");
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const s = sandbox();
  const kids: Array<ReturnType<typeof spawn>> = [];
  try {
    for (const keep of [true, false]) {
      const harness = spawn(process.execPath, ["-e", "const {spawn}=require('node:child_process'); spawn('sh',['-c','sleep 300 & sleep 301; wait'],{stdio:'ignore'}); setInterval(()=>{},1000)"], { stdio: "ignore" });
      kids.push(harness);
      const proc = realProcView();
      let tree: number[] = [];
      for (let i = 0; i < 200 && tree.length < 3; i++) { tree = descendants([harness.pid!], proc.table()); await new Promise((r) => setTimeout(r, 50)); }
      assert.ok(tree.length >= 3);
      assert.ok(recordHarnessPid(s.h, { session: `cli-${keep}`, agent: "test", ppid: harness.pid!, proc }));
      const r = s.runTty({}, "halt", "--reason", "runaway", ...(keep ? ["--keep-processes"] : []));
      assert.equal(r.status, 0, `${r.stderr}|${r.stdout}`);
      await new Promise((res) => setTimeout(res, 500));
      if (keep) { assert.match(r.stdout, /left alone/); assert.ok(tree.every(alive), "kept"); }
      else { assert.match(r.stdout, /Stopped \d+ child process/); assert.ok(tree.every((p) => !alive(p)), "stopped"); assert.ok(alive(harness.pid!), "harness stays"); }
      assert.equal(s.runTty({}, "resume").status, 0);
      for (const p of tree) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
    }
  } finally { for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* */ } } rmTree(s.h); }
});
