/**
 * #34 resume anywhere — Claude Code hook + Codex. Real processes against a temp OPENGATE_HOME:
 * the hook is its own `opengate gate` process, the approval goes through the signed callback path (live.decide with a
 * pairing code), the resume is a NEW `opengate sealed run` process. The ask is parked, approved from "elsewhere", and
 * the exact call runs once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { Ledger } from "./ledger.ts";
import { approvalSecret, signCallback } from "./approval-sign.ts";
import { decide } from "./live.ts";
import { setResumeEnabled } from "./sealed-resume.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const PAIR = "123456";

type Fx = { home: string; marker: string; proc: (args: string[], input?: string, env?: Record<string, string>) => ReturnType<typeof spawnSync>; hook: (cmd: string, o?: { harness?: "codex"; mode?: string; sid?: string; extra?: Record<string, unknown> }) => { status: number | null; out: Record<string, unknown>; ms: number }; ledger: () => Ledger; approve: (id8: string) => { status: number; ok: boolean }; list: () => string; handle: (id8: string) => string; cleanup: () => void };

function fixture(sealing: boolean): Fx {
  const home = mkdtempSync(join(tmpdir(), "og-park-"));
  const marker = join(home, "ran.log");
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" }] }));
  if (sealing) setResumeEnabled(home, true);
  // The operator's verbs refuse anything that is not a terminal outside an agent: run them on a pty with the agent variables blanked.
  const NO_AGENT = Object.fromEntries(["OPENGATE_AGENT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "GEMINI_CLI", "CURSOR_AGENT"].map((k) => [k, ""]));
  const proc: Fx["proc"] = (args, input, env = {}) => {
    const asAgent = Object.values(env).some((v) => v !== "");
    if (args[0] === "gate" || asAgent) return spawnSync(process.execPath, [CLI, ...args], { input, encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, env) });
    return spawnSync("python3", ["-I", "-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, CLI, ...args], { input: "", encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, { ...NO_AGENT, ...env }) });
  };
  const hook: Fx["hook"] = (cmd, o = {}) => {
    const t0 = performance.now();
    const r = proc(["gate", ...(o.harness ? ["--harness", o.harness] : [])], JSON.stringify({ session_id: o.sid ?? "s1", hook_event_name: "PreToolUse", cwd: home, tool_name: "Bash", tool_input: { command: cmd, ...(o.extra ?? {}) }, permission_mode: o.mode ?? "auto", tool_use_id: "t" + Math.random() }));
    const ms = performance.now() - t0;
    let out: Record<string, unknown> = {};
    try { out = JSON.parse(String(r.stdout)) as Record<string, unknown>; } catch { /* codex prints on stderr */ }
    out.__stderr = String(r.stderr);
    return { status: r.status, out, ms };
  };
  const ledger = (): Ledger => new Ledger(join(home, "ledger.db"));
  const approve: Fx["approve"] = (id8) => {
    const l = ledger();
    try {
      const req = l.scanAll().filter((e) => e.eventType === "ApprovalRequested").map((e) => JSON.parse(e.payload!) as { nonce: string; cmdHash: string; expiresAt: number }).find((p) => p.nonce.startsWith(id8))!;
      const data = signCallback(approvalSecret(home), { nonce: req.nonce, cmdHash: req.cmdHash, expiresAt: req.expiresAt }, "approve");
      const r = decide(l, home, { data, code: PAIR }, Date.now(), { pairCode: PAIR, pairFails: { n: 0 } }, "test-signed");
      return { status: r.status, ok: r.body.ok };
    } finally { l.close(); }
  };
  const list = (): string => String(proc(["sealed", "list"], undefined, {}).stdout);
  const handle = (id8: string): string => /handle: (rs1:\S+)/.exec(list().split("\n").filter((_, i, a) => a[i - 1]?.startsWith(id8) || a[i]?.startsWith(id8)).join("\n"))?.[1] ?? "";
  return { home, marker, proc, hook, ledger, approve, list, handle, cleanup: () => rmTree(home) };
}

const reason = (o: Record<string, unknown>): string => String((o.hookSpecificOutput as { permissionDecisionReason?: string } | undefined)?.permissionDecisionReason ?? o.__stderr ?? "");
const decision = (o: Record<string, unknown>): string => String((o.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ?? "");
const idOf = (o: Record<string, unknown>): string => /parked as request ([0-9a-f]{8})/.exec(reason(o))?.[1] ?? "";
const CMD = (f: Fx) => `echo deploy-ran >> ${f.marker}`;
const ran = (f: Fx): number => (existsSync(f.marker) ? readFileSync(f.marker, "utf8").split("\n").filter(Boolean).length : 0);

test("Claude Code: park → signed approval → resume in a NEW process runs once; second resume, agent retry and tampered handle are refused", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const asked = f.hook(cmd);
    assert.equal(decision(asked.out), "deny");
    const id = idOf(asked.out);
    assert.match(id, /^[0-9a-f]{8}$/, reason(asked.out));
    assert.match(reason(asked.out), /onay \d{4}/, "the in-session code is still offered");
    // Identical retry while pending: same id, still denied.
    assert.equal(idOf(f.hook(cmd).out), id);
    assert.equal(f.list().includes("awaiting-approval"), true);
    assert.equal(f.handle(id), "", "no handle before approval");
    // The seal on disk is encrypted: the command never appears in it, nor in a ledger payload as an input.
    const seal = readdirSync(join(f.home, "resume")).find((n) => n.endsWith(".seal"))!;
    assert.equal(readFileSync(join(f.home, "resume", seal), "utf8").includes("deploy-ran"), false);
    // Approve through the signed callback path (what a Telegram button does).
    assert.deepEqual(f.approve(id), { status: 200, ok: true });
    const handle = f.handle(id);
    assert.match(handle, /^rs1:[0-9a-f]{24}:[0-9a-f]{20}$/);
    // A tampered handle is refused and spends nothing.
    const bad = f.proc(["sealed", "run", handle.slice(0, -1) + (handle.endsWith("0") ? "1" : "0"), "--run"], undefined, {});
    assert.notEqual(bad.status, 0);
    assert.equal(ran(f), 0);
    // Resume in a new process: the exact call runs once.
    const t0 = performance.now();
    const ok = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    const resumeMs = performance.now() - t0;
    assert.equal(ok.status, 0, String(ok.stdout));
    assert.equal(ran(f), 1);
    assert.ok(resumeMs < 20_000, `resume took ${Math.round(resumeMs)} ms`);
    // Second resume: spent.
    const again = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    assert.notEqual(again.status, 0);
    assert.match(String(again.stdout), /spent|already used/);
    assert.equal(ran(f), 1);
    // The agent's own identical retry cannot spend it a second time.
    assert.equal(decision(f.hook(cmd).out), "deny");
    assert.equal(ran(f), 1);
  } finally { f.cleanup(); }
});

test("Claude Code: the agent's retry spends the parked approval once, with the sealed input restored; a later resume is refused", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const id = idOf(f.hook(cmd, { extra: { timeout: 5000 } }).out);
    assert.deepEqual(f.approve(id), { status: 200, ok: true });
    const handle = f.handle(id);
    // The retry differs in a field the approval does not bind: the approved input replaces it.
    const retry = f.hook(cmd, { sid: "another-session", extra: { timeout: 999_999 } });
    assert.equal(decision(retry.out), "allow", reason(retry.out));
    assert.deepEqual((retry.out.hookSpecificOutput as { updatedInput: unknown }).updatedInput, { command: cmd, timeout: 5000 });
    assert.match(reason(retry.out), /parked request/);
    // A different session of the same operator could spend it (that is the point): but only once.
    assert.equal(decision(f.hook(cmd, { sid: "third" }).out), "deny");
    const late = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    assert.notEqual(late.status, 0);
    assert.match(String(late.stdout), /spent|already used/);
  } finally { f.cleanup(); }
});

test("Claude Code: a changed command is a different call — the approval does not carry over", () => {
  const f = fixture(true);
  try {
    const id = idOf(f.hook(CMD(f)).out);
    f.approve(id);
    const other = f.hook(CMD(f) + " && echo extra");
    assert.equal(decision(other.out), "deny");
    assert.equal(ran(f), 0);
  } finally { f.cleanup(); }
});

test("Claude Code: a damaged seal denies the approved retry and the resume (fail closed)", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const id = idOf(f.hook(cmd).out);
    f.approve(id);
    const handle = f.handle(id);
    const file = join(f.home, "resume", readdirSync(join(f.home, "resume")).find((n) => n.endsWith(".seal"))!);
    const body = JSON.parse(readFileSync(file, "utf8")) as { ct: string };
    body.ct = body.ct.replace(/^../, (x) => (x === "00" ? "01" : "00"));
    writeFileSync(file, JSON.stringify(body));
    const r = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    assert.notEqual(r.status, 0);
    assert.match(String(r.stdout), /missing or damaged|spent/);
    assert.equal(ran(f), 0);
  } finally { f.cleanup(); }
});

test("a denied request is never resumable; an approved one cannot be redeemed by an agent session", () => {
  const f = fixture(true);
  try {
    const id = idOf(f.hook(CMD(f)).out);
    f.approve(id);
    const handle = f.handle(id);
    const asAgent = f.proc(["sealed", "run", handle, "--run"], undefined, { CLAUDECODE: "1" });
    assert.notEqual(asAgent.status, 0);
    assert.equal(ran(f), 0);
    // A second command, denied by the operator.
    const id2 = idOf(f.hook(CMD(f) + " # two").out);
    const l = f.ledger();
    try { l.append({ agent: "opengate", sessionId: "cli-approval", eventType: "ApprovalDecision", payload: { nonce: l.scanAll().filter((e) => e.eventType === "ApprovalRequested").map((e) => JSON.parse(e.payload!) as { nonce: string }).find((p) => p.nonce.startsWith(id2))!.nonce, decision: "deny", via: "cli" } }); } finally { l.close(); }
    assert.equal(f.handle(id2), "");
    assert.equal(decision(f.hook(CMD(f) + " # two").out), "deny");
  } finally { f.cleanup(); }
});

test("Codex: an unanswered ask is parked; approved elsewhere it runs once via the retry OR the resume, never both", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const asked = f.hook(cmd, { harness: "codex", mode: "default" });
    assert.equal(asked.status, 2, JSON.stringify(asked.out));
    const id = idOf(asked.out);
    assert.match(id, /^[0-9a-f]{8}$/, reason(asked.out));
    assert.deepEqual(f.approve(id), { status: 200, ok: true });
    // Resume in a new process.
    const handle = f.handle(id);
    assert.match(handle, /^rs1:/);
    const ok = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    assert.equal(ok.status, 0, String(ok.stdout));
    assert.equal(ran(f), 1);
    // Retry after the resume: refused (still parked-pending again, new id), never a second pass.
    const retry = f.hook(cmd, { harness: "codex", mode: "default" });
    assert.equal(retry.status, 2);
    assert.equal(ran(f), 1);
  } finally { f.cleanup(); }
});

test("Codex: the agent's identical retry passes once after approval; then the resume is refused", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const id = idOf(f.hook(cmd, { harness: "codex", mode: "default" }).out);
    f.approve(id);
    const handle = f.handle(id);
    const retry = f.hook(cmd, { harness: "codex", mode: "default" });
    assert.equal(retry.status, 0, JSON.stringify(retry.out));
    const late = f.proc(["sealed", "run", handle, "--run"], undefined, {});
    assert.notEqual(late.status, 0);
    assert.equal(ran(f), 0, "the retry passed the call to Codex; nothing was run by us");
  } finally { f.cleanup(); }
});

test("harness isolation: a Claude Code approval never opens the identical Codex call, and the other way round", () => {
  const f = fixture(true);
  try {
    const cmd = CMD(f);
    const cc = idOf(f.hook(cmd).out);
    f.approve(cc);
    const codex = f.hook(cmd, { harness: "codex", mode: "default" });
    assert.equal(codex.status, 2, "a Claude Code approval does not release Codex");
    assert.notEqual(idOf(codex.out), cc);
  } finally { f.cleanup(); }
});

test("sealing off (default): nothing is parked, no resume directory, the deny is the old one", () => {
  const f = fixture(false);
  try {
    const cc = f.hook(CMD(f));
    assert.equal(decision(cc.out), "deny");
    assert.equal(idOf(cc.out), "");
    const cx = f.hook(CMD(f), { harness: "codex", mode: "default" });
    assert.equal(cx.status, 2);
    assert.equal(idOf(cx.out), "");
    assert.equal(existsSync(join(f.home, "resume")), false);
    const l = f.ledger();
    try { assert.equal(l.scanAll().filter((e) => e.eventType === "ApprovalRequested").length, 0); } finally { l.close(); }
  } finally { f.cleanup(); }
});

test("an explicit human refusal / allowed call never parks (Codex: only timeout / error / unavailable)", () => {
  const f = fixture(true);
  try {
    const allowed = f.hook("echo hello", { harness: "codex", mode: "default" });
    assert.equal(allowed.status, 0);
    const l = f.ledger();
    try { assert.equal(l.scanAll().filter((e) => e.eventType === "ApprovalRequested").length, 0); } finally { l.close(); }
  } finally { f.cleanup(); }
});
