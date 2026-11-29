import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { argvFor, collectResults, crewSummary, fleetRunsView, listRuns, parseClaudeResult, probeLane, readLog, readRun, renderRun, resolveRun, roleCrewSummary, runPlan, runUsage, validatePlan, type Plan } from "./fleet-conductor.ts";

const SECRET = "sk-" + "Ab12Cd34Ef56Gh78Ij90Kl";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "og-fleetrun-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const ledger = new Ledger(join(root, "ledger.db"));
  const script = (name: string, body: string): string => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const policy = loadPolicy({ home });
  const run = (plan: Plan, extra: Partial<Parameters<typeof runPlan>[1]> = {}) => runPlan(plan, { ledger, home, env, policy, cwd: root, ...extra });
  const types = (t: string) => ledger.scanAll().filter((e) => e.eventType === t).map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  return { root, home, bin, ledger, script, env, run, types, cleanup: () => { ledger.close(); rmTree(root); } };
}

test("validatePlan names the first problem", () => {
  const bad = (p: unknown) => { const r = validatePlan(p); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.match(bad(null), /JSON object/);
  assert.match(bad({ steps: [] }), /non-empty/);
  assert.match(bad({ steps: [{ id: "a", lane: "nope", prompt: "x" }] }), /not built-in/);
  assert.match(bad({ steps: [{ id: "a", lane: "codex", prompt: "x", depends: ["z"] }] }), /unknown step/);
  assert.match(bad({ steps: [{ id: "a", lane: "codex", prompt: "x", depends: ["b"] }, { id: "b", lane: "codex", prompt: "y", depends: ["a"] }] }), /cycle/);
  assert.match(bad({ lanes: { r: { ssh: "root@host" } }, steps: [{ id: "a", lane: "r", prompt: "x" }] }), /bare ~\/.ssh\/config alias/);
  assert.match(bad({ lanes: { r: { ssh: "h", command: ["x"] } }, steps: [{ id: "a", lane: "r", prompt: "x" }] }), /exactly one/);
  assert.match(bad({ lanes: { r: { ssh: "h" } }, steps: [{ id: "a", lane: "r", prompt: "x", worktree: true }] }), /worktree is local/);
  assert.match(bad({ steps: [{ id: "a", lane: "codex", prompt: "x", memoryMax: "lots" }] }), /memoryMax/);
  assert.ok(validatePlan({ steps: [{ id: "a", lane: "claude", prompt: "x" }] }).ok);
});

test("runs steps in dependency order; output is logged redacted; every transition is a receipt", async () => {
  const f = fixture();
  const tool = f.script("fake-lane", `echo "got: $1"; echo "key=${SECRET}"; echo oops >&2`);
  const st = await f.run({ name: "t1", lanes: { fake: { command: [tool] } }, steps: [{ id: "b", lane: "fake", prompt: "second", depends: ["a"] }, { id: "a", lane: "fake", prompt: "first" }] });
  assert.equal(st.status, "done");
  assert.deepEqual(st.steps.map((s) => `${s.id}:${s.status}`), ["b:done", "a:done"]);
  const a = st.steps.find((s) => s.id === "a")!, b = st.steps.find((s) => s.id === "b")!;
  assert.ok(a.endedAt! <= b.startedAt!, "a finished before b began");
  const log = readFileSync(a.log!, "utf8");
  assert.match(log, /got: first/);
  assert.match(log, /oops/);
  assert.equal(log.includes(SECRET), false, "secret redacted in the log");
  assert.equal(a.logSha256!.length, 64);
  assert.equal(f.types("FleetRunStarted").length, 1);
  assert.equal(f.types("FleetStepStarted").length, 2);
  assert.equal(f.types("FleetStepFinished").length, 2);
  assert.deepEqual(f.types("FleetRunFinished").map((p) => p.status), ["done"]);
  const all = JSON.stringify(f.types("FleetStepStarted"));
  assert.equal(all.includes(SECRET), false);
  assert.ok(f.types("FleetStepStarted")[0]!.promptSha256, "prompt is a hash, not stored whole");
  f.cleanup();
});

test("a failing step skips its dependents and the run fails", async () => {
  const f = fixture();
  const tool = f.script("fake-lane", `[ "$1" = bad ] && exit 3; echo ok`);
  const st = await f.run({ lanes: { fake: { command: [tool] } }, steps: [{ id: "a", lane: "fake", prompt: "bad" }, { id: "b", lane: "fake", prompt: "x", depends: ["a"] }, { id: "c", lane: "fake", prompt: "x" }] });
  assert.equal(st.status, "failed");
  const by = Object.fromEntries(st.steps.map((s) => [s.id, s]));
  assert.equal(by.a!.status, "failed");
  assert.equal(by.a!.exit, 3);
  assert.equal(by.b!.status, "skipped");
  assert.match(by.b!.reason!, /dependency 'a' failed/);
  assert.equal(by.c!.status, "done");
  f.cleanup();
});

test("timeout kills the step's whole process group", async () => {
  const f = fixture();
  const mark = join(f.root, "child-alive");
  const tool = f.script("fake-lane", `(sleep 3; echo late > ${mark}) &\nsleep 30`);
  const t0 = Date.now();
  const st = await f.run({ lanes: { fake: { command: [tool] } }, steps: [{ id: "slow", lane: "fake", prompt: "x", timeoutSec: 0.4 }] });
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(st.steps[0]!.status, "timeout");
  assert.equal(st.steps[0]!.timedOut, true);
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(existsSync(mark), false, "the background child died with the group");
  f.cleanup();
});

test("maxParallel runs steps concurrently (barrier, not timing)", async () => {
  const f = fixture();
  const sync = join(f.root, "sync");
  mkdirSync(sync);
  const tool = f.script("fake-lane", `touch ${sync}/$1; i=0; while [ ! -e ${sync}/p1 ] || [ ! -e ${sync}/p2 ]; do i=$((i+1)); [ $i -gt 100 ] && exit 9; sleep 0.05; done; echo met`);
  const st = await f.run({ maxParallel: 2, lanes: { fake: { command: [tool] } }, steps: [{ id: "p1", lane: "fake", prompt: "p1" }, { id: "p2", lane: "fake", prompt: "p2" }] });
  assert.equal(st.status, "done");
  f.cleanup();
});

test("budget: maxSteps stops launching; maxSeconds kills the running step", async () => {
  const f = fixture();
  const tool = f.script("fake-lane", `echo ok`);
  const a = await f.run({ budget: { maxSteps: 1 }, lanes: { fake: { command: [tool] } }, steps: [{ id: "a", lane: "fake", prompt: "x" }, { id: "b", lane: "fake", prompt: "x" }, { id: "c", lane: "fake", prompt: "x" }] });
  assert.equal(a.status, "budget-exceeded");
  assert.deepEqual(a.steps.map((s) => s.status), ["done", "skipped", "skipped"]);
  assert.match(a.steps[1]!.reason!, /maxSteps 1/);
  const sleeper = f.script("sleeper", `sleep 30`);
  const t0 = Date.now();
  const b = await f.run({ budget: { maxSeconds: 0.4 }, lanes: { s: { command: [sleeper] } }, steps: [{ id: "a", lane: "s", prompt: "x" }, { id: "b", lane: "s", prompt: "x", depends: ["a"] }] });
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(b.status, "budget-exceeded");
  assert.deepEqual(b.steps.map((s) => s.status), ["timeout", "skipped"]);
  assert.match(b.steps[0]!.reason!, /budget/);
  f.cleanup();
});

test("a writing step gets its own worktree and branch; nothing is merged", async () => {
  const f = fixture();
  const repo = join(f.root, "repo");
  mkdirSync(repo);
  const g = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { env: f.env, encoding: "utf8" });
  g("init", "-q", "-b", "main"); writeFileSync(join(repo, "a.txt"), "1\n"); g("add", "."); g("commit", "-qm", "init");
  const tool = f.script("fake-lane", `echo changed > new-file.txt; pwd`);
  const st = await f.run({ lanes: { fake: { command: [tool] } }, steps: [{ id: "w", lane: "fake", prompt: "x", worktree: repo }] });
  const s = st.steps[0]!;
  assert.equal(s.status, "done");
  assert.match(s.branch!, /^fleet\/fr-/);
  assert.equal(s.changedFiles, 1);
  assert.ok(existsSync(join(s.worktree!, "new-file.txt")));
  assert.equal(existsSync(join(repo, "new-file.txt")), false, "the main checkout is untouched");
  assert.match(readFileSync(s.log!, "utf8"), /wt-w/);
  assert.match(g("branch", "--list", "fleet/*").stdout, /fleet\/fr-/);
  assert.equal(f.types("FleetStepFinished")[0]!.changedFiles, 1);
  f.cleanup();
});

test("from: a dependent worktree starts from the predecessor's result commit; depends alone does not", async () => {
  const f = fixture();
  const repo = join(f.root, "repo");
  mkdirSync(repo);
  const g = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { env: f.env, encoding: "utf8" });
  g("init", "-q", "-b", "main"); writeFileSync(join(repo, "a.txt"), "1\n"); g("add", "."); g("commit", "-qm", "init");
  const tool = f.script("fake-lane", `if [ "$1" = one ]; then echo first > from-one.txt; else ls; fi`);
  const lanes = { fake: { command: [tool] } };
  const st = await f.run({ lanes, steps: [
    { id: "one", lane: "fake", prompt: "one", worktree: repo },
    { id: "two", lane: "fake", prompt: "two", worktree: repo, depends: ["one"], from: "one" },
    { id: "three", lane: "fake", prompt: "three", worktree: repo, depends: ["one"] },
  ] });
  assert.equal(st.status, "done");
  const by = Object.fromEntries(st.steps.map((s) => [s.id, s]));
  assert.ok(by.one!.resultCommit, "predecessor sealed a result commit");
  assert.equal(by.two!.fromStep, "one");
  assert.match(readFileSync(by.two!.log!, "utf8"), /from-one\.txt/, "two sees one's file");
  assert.doesNotMatch(readFileSync(by.three!.log!, "utf8"), /from-one\.txt/, "depends alone starts from HEAD");
  assert.equal(f.types("FleetStepFinished").find((e) => e.step === "two")!.resultCommit, undefined);
  assert.equal(f.types("FleetStepFinished").find((e) => e.step === "two")!.from, "one");
  assert.equal(existsSync(join(repo, "from-one.txt")), false, "the main checkout is untouched");
  f.cleanup();
});

test("from: validation needs depends and worktrees on both steps", () => {
  const bad = (p: unknown): string => { const r = validatePlan(p); return r.ok ? "ok" : r.error; };
  const lanes = { fake: { command: ["/bin/true"] } };
  assert.match(bad({ lanes, steps: [{ id: "a", lane: "fake", prompt: "x", worktree: true }, { id: "b", lane: "fake", prompt: "x", worktree: true, from: "a" }] }), /must be one of its depends/);
  assert.match(bad({ lanes, steps: [{ id: "a", lane: "fake", prompt: "x", worktree: true }, { id: "b", lane: "fake", prompt: "x", depends: ["a"], from: "a" }] }), /from needs a worktree/);
  assert.match(bad({ lanes, steps: [{ id: "a", lane: "fake", prompt: "x" }, { id: "b", lane: "fake", prompt: "x", worktree: true, depends: ["a"], from: "a" }] }), /has no worktree/);
  assert.equal(bad({ lanes, steps: [{ id: "a", lane: "fake", prompt: "x", worktree: true }, { id: "b", lane: "fake", prompt: "x", worktree: true, depends: ["a"], from: "a" }] }), "ok");
});

test("memoryMax goes through systemd-run when it exists, and says so when it does not", async () => {
  const f = fixture();
  const args = join(f.root, "sd-args");
  f.script("systemd-run", `printf '%s\\n' "$@" > ${args}\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"`);
  const tool = f.script("fake-lane", `echo ran-$1`);
  const plan: Plan = { lanes: { fake: { command: [tool] } }, steps: [{ id: "m", lane: "fake", prompt: "hi", memoryMax: "64M" }] };
  const on = await f.run(plan, { systemd: true });
  assert.equal(on.steps[0]!.memoryCap, "systemd-run");
  const seen = readFileSync(args, "utf8");
  assert.match(seen, /MemoryMax=64M/);
  assert.match(seen, /--user/);
  assert.match(readFileSync(on.steps[0]!.log!, "utf8"), /ran-hi/);
  const off = await f.run(plan, { systemd: false });
  assert.equal(off.steps[0]!.memoryCap, "unavailable");
  assert.equal(off.steps[0]!.status, "done", "an unavailable cap is recorded, not fatal");
  assert.equal(f.types("FleetStepFinished").some((p) => p.memoryCap === "unavailable"), true);
  f.cleanup();
});

test("ssh lane: `ssh -n <alias> '<cmd>'`, judged by the LOCAL gate first; a denied remote command never reaches ssh", async () => {
  const f = fixture();
  const rec = join(f.root, "ssh-argv");
  f.script("ssh", `printf '%s\\n' "$@" > ${rec}\necho remote-out`);
  const plan = (cmd: string): Plan => ({ lanes: { web1: { ssh: "web1" } }, steps: [{ id: "r", lane: "web1", prompt: cmd }] });
  const ok = await f.run(plan("uptime"));
  assert.equal(ok.steps[0]!.status, "done");
  assert.equal(ok.steps[0]!.judged, "local-gate");
  assert.deepEqual(readFileSync(rec, "utf8").trim().split("\n"), ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "web1", "uptime"]);
  assert.equal(ok.steps[0]!.host, "web1");
  rmTree(rec);
  const denied = await f.run(plan("rm -rf /"));
  assert.equal(denied.steps[0]!.status, "abandoned");
  assert.match(denied.steps[0]!.reason!, /local gate/);
  assert.equal(existsSync(rec), false, "ssh was never started");
  assert.equal(f.types("FleetStepStarted").length, 1, "only the allowed step started");
  assert.equal(f.types("FleetStepFinished").some((p) => p.judged === "local-gate" && p.host === "web1"), true);
  f.cleanup();
});

test("status and logs read what the run wrote; refs by prefix; a made-up run id is refused", async () => {
  const f = fixture();
  const tool = f.script("fake-lane", `echo line1; echo line2; echo line3`);
  const st = await f.run({ name: "listme", lanes: { fake: { command: [tool] } }, steps: [{ id: "a", lane: "fake", prompt: "x" }] });
  assert.equal(listRuns(f.home).length, 1);
  assert.equal(readRun(f.home, st.runId)?.name, "listme");
  assert.equal(readRun(f.home, "../../etc"), null);
  const r = resolveRun(f.home, st.runId.slice(0, 6));
  assert.ok(!("error" in r));
  assert.match(renderRun(st), /done\s+a\s+fake/);
  assert.equal(readLog(f.home, st, "a"), "line1\nline2\nline3\n");
  assert.equal(readLog(f.home, st, "a", 3), "line2\nline3\n");
  assert.equal(readLog(f.home, st, "zzz"), null);
  assert.equal(fleetRunsView(f.home).runs.length, 1);
  assert.ok("error" in (resolveRun(f.home, "fr-nothere") as object));
  f.cleanup();
});

// ── retry, availability, launch gate, crew, results ─────────────────────────

const NO_WAIT = (): Promise<void> => Promise.resolve();

test("retry: a failed attempt is tried again with doubling backoff, every attempt is a receipt, the step ends done", async () => {
  const f = fixture();
  const mark = join(f.root, "mark");
  const tool = f.script("flaky", `if [ -e ${mark} ]; then echo "ok on retry: $1"; exit 0; fi\ntouch ${mark}\necho "boom" >&2\nexit 3`);
  const waits: number[] = [];
  const st = await f.run({ lanes: { fl: { command: [tool] } }, steps: [{ id: "a", lane: "fl", prompt: "p", retries: 2, backoffSec: 2 }] }, { sleep: async (ms) => { waits.push(ms); } });
  const s = st.steps[0]!;
  assert.equal(s.status, "done");
  assert.equal(s.attempts, 2);
  assert.deepEqual(s.attemptLog!.map((a) => a.outcome), ["failed", "done"]);
  assert.deepEqual(waits, [2000]);
  const att = f.types("FleetStepAttempt");
  assert.deepEqual(att.map((p) => [p.attempt, p.outcome, p.willRetry]), [[1, "failed", true], [2, "done", false]]);
  assert.equal(att[0]!.backoffMs, 2000);
  assert.equal(f.types("FleetStepStarted").length, 1, "one start receipt per step, attempts are separate");
  assert.equal(f.types("FleetStepFinished")[0]!.attempts, 2);
  const fin = f.types("FleetRunFinished")[0]!;
  assert.deepEqual([fin.attempts, fin.retried, fin.recovered], [2, 1, 1]);
  assert.match(readFileSync(s.attemptLog![0]!.log!, "utf8"), /boom/, "the failed attempt keeps its own log");
  assert.match(readFileSync(s.log!, "utf8"), /ok on retry: p/);
  f.cleanup();
});

test("retry: backoff doubles and is capped; retries are exhausted, the step fails and says how often it tried", async () => {
  const f = fixture();
  const tool = f.script("bad", "exit 1");
  const waits: number[] = [];
  const st = await f.run({ lanes: { b: { command: [tool] } }, steps: [{ id: "a", lane: "b", prompt: "p", retries: 4, backoffSec: 20 }] }, { sleep: async (ms) => { waits.push(ms); } });
  assert.equal(st.steps[0]!.status, "failed");
  assert.equal(st.steps[0]!.attempts, 5);
  assert.deepEqual(waits, [20000, 40000, 60000, 60000]);
  assert.match(st.steps[0]!.reason!, /after 5 attempts/);
  f.cleanup();
});

test("retry: a lane killed by a signal and a hung lane (timeout) are both retried", async () => {
  const f = fixture();
  const m1 = join(f.root, "m1"), m2 = join(f.root, "m2");
  const killed = f.script("killed", `if [ -e ${m1} ]; then echo fine; exit 0; fi\ntouch ${m1}\nkill -9 $$`);
  const hung = f.script("hung", `if [ -e ${m2} ]; then echo fine; exit 0; fi\ntouch ${m2}\nsleep 30`);
  const st = await f.run({ lanes: { k: { command: [killed] }, h: { command: [hung] } }, maxParallel: 2, steps: [{ id: "k", lane: "k", prompt: "p", retries: 1 }, { id: "h", lane: "h", prompt: "p", retries: 1, timeoutSec: 0.5 }] }, { sleep: NO_WAIT });
  assert.deepEqual(st.steps.map((s) => s.status), ["done", "done"]);
  assert.equal(st.steps[0]!.attemptLog![0]!.signal, "SIGKILL");
  assert.equal(st.steps[0]!.attemptLog![0]!.outcome, "failed");
  assert.equal(st.steps[1]!.attemptLog![0]!.outcome, "timeout");
  f.cleanup();
});

test("no retry for what a retry cannot fix: start error, gate refusal, unavailable lane", async () => {
  const f = fixture();
  const ran = join(f.root, "ran");
  f.script("ok", `echo x >> ${ran}`);
  const probe = (lane: string) => (lane === "off" ? { lane, available: false, detail: "codex not logged in" } : { lane, available: true, detail: "fine" });
  const st = await f.run({
    lanes: { nobin: { command: [join(f.root, "does-not-exist")] }, deny: { command: ["rm", "-rf", "/"] }, off: { command: ["ok"] } },
    steps: [{ id: "n", lane: "nobin", prompt: "p", retries: 3 }, { id: "d", lane: "deny", prompt: "p", retries: 3 }, { id: "o", lane: "off", prompt: "p", retries: 3 }],
    maxParallel: 3,
  }, { sleep: NO_WAIT, probe });
  assert.deepEqual(st.steps.map((s) => s.status), ["abandoned", "abandoned", "abandoned"]);
  assert.match(st.steps[1]!.reason!, /local gate/);
  assert.match(st.steps[2]!.reason!, /lane unavailable: codex not logged in/);
  assert.equal(existsSync(ran), false, "the unavailable lane was never started");
  assert.equal(f.types("FleetStepAttempt").filter((p) => p.step !== "n").length, 0, "gate refusal and unavailability start nothing");
  assert.equal(f.types("FleetStepAttempt").filter((p) => p.step === "n").length, 1, "a start error is one attempt, not four");
  f.cleanup();
});

test("every local lane command is judged by the local gate, not only ssh", async () => {
  const f = fixture();
  const st = await f.run({ lanes: { deny: { command: ["git", "push", "--force", "origin", "main"] } }, steps: [{ id: "d", lane: "deny", prompt: "p" }] });
  assert.equal(st.steps[0]!.status, "abandoned");
  assert.equal(st.steps[0]!.judged, "local-gate");
  assert.equal(f.types("FleetStepStarted").length, 0);
  f.cleanup();
});

test("a parent claude session's variables do not reach a claude lane; other lanes keep the environment", async () => {
  const f = fixture();
  const a = f.script("claude", `echo "cc=[$CLAUDECODE] sock=[$CLAUDE_CODE_MESSAGING_SOCKET] tok=[$CLAUDE_CODE_OAUTH_TOKEN]"`);
  const b = f.script("other", `echo "cc=[$CLAUDECODE]"`);
  const env = { ...f.env, CLAUDECODE: "1", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/s", CLAUDE_CODE_OAUTH_TOKEN: "tok" };
  const st = await f.run({ lanes: { c: { command: [a] }, o: { command: [b] } }, maxParallel: 2, steps: [{ id: "c", lane: "c", prompt: "p" }, { id: "o", lane: "o", prompt: "p" }] }, { env, probe: (lane) => ({ lane, available: true, detail: "stub" }) });
  assert.match(readFileSync(st.steps[0]!.log!, "utf8"), /cc=\[\] sock=\[\] tok=\[tok\]/);
  assert.match(readFileSync(st.steps[1]!.log!, "utf8"), /cc=\[1\]/);
  f.cleanup();
});

test("probeLane: missing binary, logged-out codex, logged-in claude are told apart; ssh is not probed", () => {
  const f = fixture();
  f.script("codex", `if [ "$1" = login ]; then echo "Not logged in" >&2; exit 1; fi`);
  f.script("claude", `echo '{"loggedIn": true}'`);
  assert.equal(probeLane({ steps: [] }, "omp", { PATH: "/nonexistent" }).available, false);
  const c = probeLane({ steps: [] }, "codex", f.env);
  assert.equal(c.available, false);
  assert.match(c.detail, /not logged in/);
  assert.equal(probeLane({ steps: [] }, "claude", f.env).available, true);
  const sshp = probeLane({ lanes: { w: { ssh: "web1" } }, steps: [] }, "w", f.env);
  assert.match(sshp.detail, /not probed/);
  f.cleanup();
});

test("crew roll-up and collected results; results.json is written and redacted", async () => {
  const f = fixture();
  const mark = join(f.root, "m");
  const flaky = f.script("flaky", `if [ -e ${mark} ]; then echo "result for $1 key=${SECRET}"; exit 0; fi\ntouch ${mark}\nexit 1`);
  const fine = f.script("fine", `echo "done $1"`);
  const bad = f.script("bad", `echo nope; exit 2`);
  const st = await f.run({ lanes: { fl: { command: [flaky] }, fi: { command: [fine] }, ba: { command: [bad] } }, maxParallel: 1, steps: [
    { id: "a", lane: "fl", prompt: "pa", retries: 1 }, { id: "b", lane: "fi", prompt: "pb" }, { id: "c", lane: "ba", prompt: "pc" }, { id: "d", lane: "fi", prompt: "pd", depends: ["c"] },
  ] }, { sleep: NO_WAIT });
  const crew = Object.fromEntries(crewSummary(st).map((r) => [r.lane, r]));
  assert.deepEqual([crew.fl!.attempts, crew.fl!.retries, crew.fl!.recovered, crew.fl!.done], [2, 1, 1, 1]);
  assert.deepEqual([crew.fi!.steps, crew.fi!.done, crew.fi!.skipped], [2, 1, 1]);
  assert.deepEqual([crew.ba!.failed, crew.ba!.attempts], [1, 1]);
  assert.match(renderRun(st), /crew:/);
  const res = collectResults(st);
  assert.match(res[0]!.output, /result for pa/);
  assert.equal(res[0]!.output.includes(SECRET), false);
  assert.equal(res[3]!.status, "skipped");
  const file = JSON.parse(readFileSync(join(f.home, "fleet", st.runId, "results.json"), "utf8")) as { id: string }[];
  assert.deepEqual(file.map((x) => x.id), ["a", "b", "c", "d"]);
  f.cleanup();
});

test("validatePlan: retries and backoffSec are bounded, at plan and step level", () => {
  const base = { lanes: { f: { command: ["x"] } } };
  assert.equal(validatePlan({ ...base, steps: [{ id: "a", lane: "f", prompt: "p", retries: 5, backoffSec: 300 }] }).ok, true);
  for (const bad of [{ retries: 6 }, { retries: -1 }, { retries: 1.5 }, { backoffSec: 301 }, { backoffSec: "2" }]) {
    const r = validatePlan({ ...base, steps: [{ id: "a", lane: "f", prompt: "p", ...bad }] });
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  assert.equal(validatePlan({ ...base, retries: 9, steps: [{ id: "a", lane: "f", prompt: "p" }] }).ok, false);
});

test("maxSeconds wakes a retry that is waiting out its backoff; no further attempt starts", async () => {
  const f = fixture();
  const bad = f.script("bad", "exit 1");
  const t0 = Date.now();
  const st = await f.run({ lanes: { b: { command: [bad] } }, budget: { maxSeconds: 1 }, steps: [{ id: "a", lane: "b", prompt: "p", retries: 3, backoffSec: 30 }] });
  assert.ok(Date.now() - t0 < 6000, "did not sit out the 30 s backoff");
  assert.equal(st.steps[0]!.attempts, 1);
  assert.equal(st.status, "budget-exceeded");
  f.cleanup();
});
