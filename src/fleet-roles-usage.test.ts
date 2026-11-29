import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { argvFor, collectResults, parseClaudeResult, probeLane, renderRun, roleCrewSummary, runPlan, runUsage, validatePlan, type Plan } from "./fleet-conductor.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "og-fleetrole-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const ledger = new Ledger(join(root, "ledger.db"));
  const script = (name: string, body: string): string => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
  const policy = loadPolicy({ home });
  const run = (plan: Plan) => runPlan(plan, { ledger, home, env, policy, cwd: root, sleep: async () => {} });
  const types = (t: string) => ledger.scanAll().filter((e) => e.eventType === t).map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  // A stand-in for `claude`: answers the last argument in `--output-format json` shape, records its flags.
  const claude = (extra = ""): string => script("claude", `if [ "$1" = auth ]; then echo '{"loggedIn": true}'; exit 0; fi
echo "$@" > ${root}/claude-flags-$$
${extra}
for a; do p="$a"; done
printf '{"type":"result","subtype":"success","is_error":false,"result":"answer for %s","total_cost_usd":0.0123,"num_turns":1,"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}\\n' "$p"`);
  return { root, home, bin, ledger, script, claude, env, run, types, cleanup: () => { ledger.close(); rmTree(root); } };
}

test("roles: a step names a role, the plan maps it to a lane; disagreement, unknown role and unknown lane are refused", () => {
  const lanes = { fast: { command: ["x"] } };
  const ok = validatePlan({ lanes, roles: { runner: "fast", reviewer: "claude" }, steps: [{ id: "a", role: "runner", prompt: "p" }, { id: "b", role: "reviewer", lane: "claude", prompt: "q" }] });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.plan.steps.map((s) => s.lane), ["fast", "claude"]);
  const bad = (p: unknown): string => { const r = validatePlan(p); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.match(bad({ lanes, roles: { runner: "fast" }, steps: [{ id: "a", role: "runner", lane: "codex", prompt: "p" }] }), /maps to lane 'fast' but the step names lane 'codex'/);
  assert.match(bad({ lanes, roles: { runner: "fast" }, steps: [{ id: "a", role: "ghost", prompt: "p" }] }), /role 'ghost' is not in plan.roles/);
  assert.match(bad({ lanes, roles: { runner: "nope" }, steps: [{ id: "a", lane: "fast", prompt: "p" }] }), /role 'runner': lane 'nope'/);
  assert.match(bad({ lanes, roles: { "../x": "fast" }, steps: [{ id: "a", lane: "fast", prompt: "p" }] }), /not a plain identifier/);
  assert.match(bad({ lanes, steps: [{ id: "a", prompt: "p" }] }), /lane 'undefined'/);
});

test("ssh lane: user and port are validated and become argv words, never part of the host string", () => {
  const ok = validatePlan({ lanes: { h: { ssh: "127.0.0.1", user: "hermes", port: 2222 } }, steps: [{ id: "a", lane: "h", prompt: "uptime" }] });
  assert.ok(ok.ok);
  if (!ok.ok) return;
  const a = argvFor(ok.plan, ok.plan.steps[0]!);
  assert.ok(a.ok);
  if (a.ok) { assert.deepEqual(a.argv, ["ssh", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-l", "hermes", "-p", "2222", "127.0.0.1", "uptime"]); assert.equal(a.host, "hermes@127.0.0.1:2222"); }
  const bad = (lane: unknown): boolean => validatePlan({ lanes: { h: lane }, steps: [{ id: "a", lane: "h", prompt: "p" }] }).ok;
  assert.equal(bad({ ssh: "h", user: "-oProxyCommand=evil" }), false);
  assert.equal(bad({ ssh: "h", user: "a b" }), false);
  assert.equal(bad({ ssh: "h", user: "x;id" }), false);
  assert.equal(bad({ ssh: "h", port: 0 }), false);
  assert.equal(bad({ ssh: "h", port: 70000 }), false);
  assert.equal(bad({ ssh: "-oProxyCommand=x" }), false);
  assert.equal(bad({ ssh: "user@h" }), false);
  assert.equal(bad({ command: ["x"], user: "hermes" }), false, "user needs an ssh lane");
});

test("claude lanes are asked for --output-format json unless the lane chose one; other lanes are untouched", () => {
  const plan: Plan = { lanes: { c2: { command: ["/opt/claude", "-p", "--model", "m", "--tools="] }, c3: { command: ["claude", "-p", "--output-format", "text"] }, o: { command: ["omp", "-p"] } }, steps: [] };
  const step = (lane: string) => ({ id: "a", lane, prompt: "PROMPT" });
  const get = (lane: string) => { const a = argvFor(plan, step(lane)); assert.ok(a.ok); return a.ok ? a.argv : []; };
  assert.deepEqual(get("claude"), ["claude", "--output-format", "json", "-p", "PROMPT"]);
  assert.deepEqual(get("c2"), ["/opt/claude", "--output-format", "json", "-p", "--model", "m", "--tools=", "PROMPT"]);
  assert.deepEqual(get("c3"), ["claude", "-p", "--output-format", "text", "PROMPT"]);
  assert.deepEqual(get("o"), ["omp", "-p", "PROMPT"]);
});

test("parseClaudeResult: object, event array, trailing noise; anything without a result+usage is null", () => {
  const res = { type: "result", result: "hi", is_error: false, total_cost_usd: 0.5, num_turns: 2, usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 } };
  const want = { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, costUsd: 0.5, turns: 2 };
  assert.deepEqual(parseClaudeResult(JSON.stringify(res))?.usage, want);
  assert.deepEqual(parseClaudeResult(JSON.stringify([{ type: "system" }, res]))?.usage, want);
  assert.deepEqual(parseClaudeResult(`warning: x\n${JSON.stringify(res)}\n`)?.usage, want);
  assert.equal(parseClaudeResult("")?.usage, undefined);
  assert.equal(parseClaudeResult("plain text answer"), null);
  assert.equal(parseClaudeResult(JSON.stringify({ type: "result", result: "x" })), null, "no usage block: nothing is guessed");
  assert.equal(parseClaudeResult(JSON.stringify({ type: "assistant", usage: { input_tokens: 1 } })), null);
  const odd = parseClaudeResult(JSON.stringify({ type: "result", usage: { input_tokens: -5, output_tokens: "7" } }));
  assert.deepEqual(odd?.usage, { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, costUsd: null });
});

test("a run with roles: usage per step, per role and per run, in the state, receipts, results and the rendered crew", async () => {
  const f = fixture();
  const cl = f.claude();
  const plan: Plan = {
    name: "crew", maxParallel: 2,
    lanes: { cl: { command: [cl] }, plain: { command: [f.script("plain", "echo done-plain")] } },
    roles: { reviewer: "cl", coder: "cl", runner: "plain" },
    steps: [{ id: "r1", role: "reviewer", prompt: "review one" }, { id: "c1", role: "coder", prompt: "code one" }, { id: "c2", role: "coder", prompt: "code two" }, { id: "x1", role: "runner", prompt: "go" }],
  };
  const v = validatePlan(plan);
  assert.ok(v.ok);
  const st = await f.run(plan);
  assert.equal(st.status, "done");
  const flags = readFileSync(join(f.root, readdirFlag(f.root)[0]!), "utf8");
  assert.match(flags, /^--output-format json /, "the conductor asked for JSON");
  const c1 = st.steps.find((s) => s.id === "c1")!;
  assert.deepEqual(c1.usage, { input: 10, output: 5, cacheRead: 100, cacheCreate: 20, costUsd: 0.0123, turns: 1 });
  assert.equal(c1.role, "coder");
  assert.equal(st.steps.find((s) => s.id === "x1")!.usage, undefined, "a lane that reports nothing is not priced");
  const roles = roleCrewSummary(st);
  assert.deepEqual(roles.map((r) => [r.lane, r.steps, r.done, r.usage?.input ?? null, r.lanes]), [["reviewer", 1, 1, 10, ["cl"]], ["coder", 2, 2, 20, ["cl"]], ["runner", 1, 1, null, ["plain"]]]);
  assert.ok(Math.abs(roles[1]!.usage!.costUsd! - 0.0246) < 1e-9);
  const total = runUsage(st);
  assert.equal(total.usage!.input, 30);
  assert.equal(total.usage!.output, 15);
  assert.equal(total.meteredSteps, 3);
  assert.equal(total.unmetered, 0);
  const out = renderRun(st);
  assert.match(out, /crew by role:/);
  assert.match(out, /coder\s+2\/2 done.*in 20 out 10 \(cache r 200\/w 40\), \$0\.0246/);
  assert.match(out, /usage \(as reported by the lanes, 3\/4 steps metered\): in 30 out 15/);
  const res = collectResults(st);
  assert.equal(res.find((x) => x.id === "r1")!.output, "answer for review one");
  assert.equal(res.find((x) => x.id === "r1")!.role, "reviewer");
  assert.equal(res.find((x) => x.id === "x1")!.output, "done-plain");
  const att = f.types("FleetStepAttempt").find((p) => p.step === "c1")!;
  assert.equal((att.usage as { input: number }).input, 10);
  assert.equal(att.role, "coder");
  assert.equal((f.types("FleetRunFinished")[0]!.usage as { input: number }).input, 30);
  assert.equal(f.types("FleetStepStarted").find((p) => p.step === "x1")!.role, "runner");
  f.cleanup();
});

function readdirFlag(root: string): string[] {
  return readdirSync(root).filter((n) => n.startsWith("claude-flags-"));
}

test("a retried claude step: the killed attempt is said to be unmetered, only the reporting attempt is priced", async () => {
  const f = fixture();
  const mark = join(f.root, "mark");
  const cl = f.claude(`if [ ! -e ${mark} ]; then : > ${mark}; kill -9 $$; fi`);
  const st = await f.run({ retries: 2, lanes: { cl: { command: [cl] } }, steps: [{ id: "k", lane: "cl", prompt: "x" }] });
  const s = st.steps[0]!;
  assert.equal(s.status, "done");
  assert.equal(s.attempts, 2);
  assert.deepEqual(s.attemptLog!.map((a) => [a.outcome, a.usage?.input ?? null]), [["failed", null], ["done", 10]]);
  assert.equal(s.usage!.input, 10, "the dead attempt adds nothing");
  assert.equal(s.unmetered, 1);
  assert.match(renderRun(st), /1 attempt\(s\) unmetered/);
  const fin = f.types("FleetStepFinished")[0]!;
  assert.equal(fin.unmetered, 1);
  f.cleanup();
});

test("ssh lane with a login: argv carries -l, the remote command is judged by the local gate, a denied one never starts ssh", async () => {
  const f = fixture();
  const rec = join(f.root, "ssh-argv");
  f.script("ssh", `printf '%s\\n' "$@" > ${rec}\necho remote-out`);
  const plan = (cmd: string): Plan => ({ lanes: { box: { ssh: "127.0.0.1", user: "hermes" } }, roles: { runner: "box" }, steps: [{ id: "r", role: "runner", prompt: cmd }] });
  const ok = await f.run(plan("uptime"));
  assert.equal(ok.steps[0]!.status, "done");
  assert.equal(ok.steps[0]!.host, "hermes@127.0.0.1");
  assert.deepEqual(readFileSync(rec, "utf8").trim().split("\n"), ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-l", "hermes", "127.0.0.1", "uptime"]);
  rmTree(rec);
  const denied = await f.run(plan("rm -rf /"));
  assert.equal(denied.steps[0]!.status, "abandoned");
  assert.match(denied.steps[0]!.reason!, /local gate/);
  assert.equal(denied.steps[0]!.attempts ?? 0, 0, "no attempt, so no retry");
  assert.equal(existsSync(rec), false, "ssh was never started");
  f.cleanup();
});

test("probeLane --probe-ssh opens one connection and reports what happened; the default opens none", () => {
  const f = fixture();
  const plan: Plan = { lanes: { box: { ssh: "127.0.0.1", user: "hermes" } }, steps: [] };
  const spy = join(f.root, "ssh-ran");
  f.script("ssh", `echo "$@" > ${spy}\n[ "$(echo "$@" | grep -c ' down ')" = 1 ] && { echo 'Permission denied (publickey).' >&2; exit 255; }\nexit 0`);
  assert.match(probeLane(plan, "box", f.env).detail, /not probed/);
  assert.equal(existsSync(spy), false, "no connection without --probe-ssh");
  const up = probeLane(plan, "box", f.env, { ssh: true });
  assert.equal(up.available, true);
  assert.match(readFileSync(spy, "utf8"), /-l hermes 127\.0\.0\.1 true/);
  const down = probeLane({ lanes: { box: { ssh: "down" } }, steps: [] }, "box", f.env, { ssh: true });
  assert.equal(down.available, false);
  assert.match(down.detail, /Permission denied/);
  f.cleanup();
});
