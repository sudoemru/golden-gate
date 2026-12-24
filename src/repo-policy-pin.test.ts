// Repo-policy contractHash (todo 27.4, decision #591): pin on first sight; a change is not applied and asks until the operator accepts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { Ledger } from "./ledger.ts";
import { checkPin, cmdRepoPolicy, contractHash, pinDoctorLine, pinsPath, readPins, repoPolicyFile, setPin } from "./repo-policy-pin.ts";
import { runGate } from "./gate.ts";
import { loadProjectPolicy, type Policy } from "./policy.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const POLICY = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^make deploy$" }, action: "deny", reason: "repo says no deploys" }] };

function fx() {
  const root = mkdtempSync(join(tmpdir(), "og-pin-"));
  const home = join(root, "home"), repo = join(root, "repo");
  mkdirSync(home); mkdirSync(join(repo, ".opengate"), { recursive: true });
  const write = (p: unknown) => writeFileSync(repoPolicyFile(repo), typeof p === "string" ? p : JSON.stringify(p, null, 2));
  write(POLICY);
  return { root, home, repo, write, cleanup: () => rmTree(root) };
}
async function capture<T>(fn: () => T): Promise<{ out: string; err: string; value: T }> {
  const o = console.log, e = console.error; let out = "", err = "";
  console.log = (...a: unknown[]) => { out += a.join(" ") + "\n"; }; console.error = (...a: unknown[]) => { err += a.join(" ") + "\n"; };
  try { const value = fn(); return { out, err, value }; } finally { console.log = o; console.error = e; }
}
const OP = { actor: "operator", env: {} as Record<string, string>, tty: true };

test("contractHash ignores key order and whitespace, notices any value change; non-JSON hashes raw", () => {
  const a = contractHash('{"version":1,"rules":[{"tool":"Bash","action":"deny"}]}');
  assert.equal(contractHash('{\n "rules": [ {"action":"deny","tool":"Bash"} ],\n "version": 1 }'), a);
  assert.notEqual(contractHash('{"version":1,"rules":[{"tool":"Bash","action":"ask"}]}'), a);
  assert.notEqual(contractHash("{not json"), contractHash("{not json "));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("check: none → first → pinned → changed; accept needs the operator and pins the new hash with a receipt", async () => {
  const f = fx();
  try {
    assert.equal(checkPin(f.home, join(f.root, "elsewhere")).state, "none");
    assert.equal(checkPin(f.home, f.repo).state, "first");
    setPin(f.home, repoPolicyFile(f.repo), contractHash(readFileSync(repoPolicyFile(f.repo), "utf8")), "first-use");
    assert.equal(statSync(pinsPath(f.home)).mode & 0o777, 0o600);
    assert.equal(checkPin(f.home, f.repo).state, "pinned");
    f.write({ ...POLICY, rules: [] });
    const c = checkPin(f.home, f.repo);
    assert.equal(c.state, "changed");
    assert.equal(pinDoctorLine(f.home, f.repo)!.ok, false);
    assert.match(pinDoctorLine(f.home, f.repo)!.fix!, /repo-policy accept/);
    // agent / no tty: refused, pin unchanged
    for (const ctx of [{ env: { OPENGATE_AGENT: "claude-code" }, tty: true }, { env: {}, tty: false }]) {
      const r = await capture(() => cmdRepoPolicy(["accept", "--dir", f.repo], { home: f.home, cwd: f.root, ...ctx }));
      assert.equal(r.value, 2);
      assert.match(r.err, /operator's call/);
    }
    assert.equal(checkPin(f.home, f.repo).state, "changed");
    // status is free for everyone and says CHANGED
    const s = await capture(() => cmdRepoPolicy(["status", "--dir", f.repo], { home: f.home, cwd: f.root, env: { OPENGATE_AGENT: "x" }, tty: false }));
    assert.match(s.out, /CHANGED/);
    const ok = await capture(() => cmdRepoPolicy(["accept", "--dir", f.repo], { home: f.home, cwd: f.root, ...OP }));
    assert.equal(ok.value, 0);
    assert.equal(checkPin(f.home, f.repo).state, "pinned");
    assert.equal(pinDoctorLine(f.home, f.repo)!.ok, true);
    const l = new Ledger(join(f.home, "ledger.db"));
    try {
      const ev = l.ofTypeAfter("RepoPolicyAccepted", 0);
      assert.equal(ev.length, 1);
      assert.equal((JSON.parse(ev[0]!.payload as unknown as string) as { by: string }).by, "operator");
    } finally { l.close(); }
    assert.equal((await capture(() => cmdRepoPolicy(["accept", "--dir", f.repo], { home: f.home, cwd: f.root, ...OP }))).out.includes("nothing to accept"), true);
    assert.equal((await capture(() => cmdRepoPolicy(["bogus"], { home: f.home, cwd: f.root, ...OP }))).value, 2);
  } finally { f.cleanup(); }
});

test("gate: a held repo policy turns Bash/Write allows into asks, leaves reads alone, and never turns a deny into an allow", async () => {
  const held = { reason: "the repo policy changed (aaaa → bbbb)" };
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^blocked$" }, action: "deny", reason: "no" }] };
  const raw = (tool: string, input: unknown) => JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: "/p", tool_name: tool, tool_input: input, permission_mode: "default" });
  const dec = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecision as string;
  assert.equal(dec(await runGate(raw("Bash", { command: "ls" }), { policy: p, repoPolicyHeld: held })), "ask");
  assert.equal(dec(await runGate(raw("Write", { file_path: "/p/a.txt", content: "x" }), { policy: p, repoPolicyHeld: held })), "ask");
  assert.match(JSON.parse((await runGate(raw("Bash", { command: "ls" }), { policy: p, repoPolicyHeld: held })).stdout).hookSpecificOutput.permissionDecisionReason, /changed/);
  assert.equal(dec(await runGate(raw("Read", { file_path: "/p/a.txt" }), { policy: p, repoPolicyHeld: held })), "allow");
  assert.equal(dec(await runGate(raw("Bash", { command: "blocked" }), { policy: p, repoPolicyHeld: held })), "deny");
  assert.equal(dec(await runGate(raw("Bash", { command: "ls" }), { policy: p })), "allow");
});

test("real gate process: first call pins and applies the repo policy; an edited file is held (not applied, asks) until accepted; then applies again", () => {
  const f = fx();
  try {
    const call = (command: string) => spawnSync(process.execPath, [CLI, "gate"], {
      cwd: f.repo, input: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: f.repo, tool_name: "Bash", tool_input: { command }, permission_mode: "default" }),
      encoding: "utf8", timeout: 60_000, env: hermeticEnv(f.home),
    });
    const out = (r: { stdout: string }) => (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
    const first = out(call("make deploy"));
    assert.equal(first.permissionDecision, "deny", "the repo policy applies on first sight");
    assert.match(first.permissionDecisionReason, /repo says no deploys/);
    assert.equal(Object.keys(readPins(f.home).pins).length, 1);
    // an edit that DROPS the deny: held, so the old restriction cannot be silently lifted
    f.write({ version: 1, default: "allow", rules: [] });
    const held = out(call("make deploy"));
    assert.equal(held.permissionDecision, "ask");
    assert.match(held.permissionDecisionReason, /changed since you trusted it/);
    // a second held call leaves no second receipt for the same change
    call("ls");
    const l = new Ledger(join(f.home, "ledger.db"));
    try { assert.equal(l.ofTypeAfter("RepoPolicyChangeHeld", 0).length, 1); assert.equal(l.ofTypeAfter("RepoPolicyPinned", 0).length, 1); } finally { l.close(); }
    const r = spawnSync(process.execPath, [CLI, "repo-policy", "status"], { cwd: f.repo, encoding: "utf8", env: hermeticEnv(f.home) });
    assert.match(r.stdout, /CHANGED/);
    // the operator accepts (in-process: a tty is required by the real verb)
    setPin(f.home, repoPolicyFile(f.repo), contractHash(readFileSync(repoPolicyFile(f.repo), "utf8")), "operator");
    assert.equal(out(call("make deploy")).permissionDecision, "allow", "the accepted (empty) policy applies");
  } finally { f.cleanup(); }
});

test("a repo with no policy file never touches the pin store; the home directory's own policy is not a repo policy", () => {
  const f = fx();
  try {
    const bare = join(f.root, "bare"); mkdirSync(bare);
    const r = spawnSync(process.execPath, [CLI, "gate"], { cwd: bare, input: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: bare, tool_name: "Bash", tool_input: { command: "ls" }, permission_mode: "default" }), encoding: "utf8", timeout: 60_000, env: hermeticEnv(f.home) });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(readPins(f.home).pins, {});
    assert.equal(loadProjectPolicy(bare, f.home), null);
  } finally { f.cleanup(); }
});
