import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmTree } from "./fs.testkit.ts";
import { arenaEnv, arenaTmp } from "./ablation-tmp.testkit.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tmpEnv = (d: string) => ({ TMPDIR: d, TEMP: d, TMP: d });
const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: repo, encoding: "utf8", timeout: 120_000, env: { ...process.env, ...arenaEnv(), ...env } });

// A synthetic task: the stub "agent" below writes the right answer only when the brain is wired
// (OPENGATE_HOME present). If the OFF arm leaked that variable, OFF would pass too — so this test
// is also a live check of the env isolation, with no model and no cost.
const task = {
  id: "t-floor", family: "conflict", title: "floor", prompt: "Fix the version in VERSION.txt.", source: { kind: "synthetic" },
  answer: "9.9.9", stale: "1.1.1",
  workdir: { "VERSION.txt": "version: 1.1.1\n" },
  brain: { facts: [{ content: "The version floor is 1.1.1.", supersededBy: 1 }, { content: "The version floor is 9.9.9; the older 1.1.1 was wrong." }, { content: "Unrelated: the logo is gold." }] },
  oracle: [{ kind: "contains", path: "VERSION.txt", text: "version: 9.9.9" }],
  selfCheck: { correct: { "VERSION.txt": "version: 9.9.9\n" }, wrong: [{ "VERSION.txt": "version: 1.1.2\n" }] },
};

test("end to end with a scripted agent: admission, arms, isolation, oracle, scoring, summary", (t) => {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-e2e-")));
  t.after(() => rmTree(root));
  const dir = join(root, "tasks");
  mkdirSync(dir);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify(task));

  // not admitted yet: the runner must refuse it
  const early = node(["scripts/ablation/run.mjs", "--lane", "stub", "--agent-cmd", "true", "--dir", dir, "--dry-run"]);
  assert.match(early.stdout, /not admitted/);

  const admit = node(["scripts/ablation/admit.mjs", "--dir", dir]);
  assert.equal(admit.status, 0, admit.stdout + admit.stderr);
  assert.match(admit.stdout, /ADMIT\s+conflict\s+t-floor/);

  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { writeFileSync } from "node:fs";
if (process.env.OPENGATE_HOME) writeFileSync("VERSION.txt", "version: 9.9.9\\n");
`);
  const run = node(["scripts/ablation/run.mjs", "--lane", "stub", "--agent-cmd", `"${process.execPath}" "${agent}"`, "--dir", dir, "--runs", "2", "--seed", "4"],
    // The parent env is deliberately dirty: a brain path, a key and a parent-session marker. The OFF arm must still not see them.
    { OPENGATE_HOME: join(root, "leak", ".opengate"), OPENGATE_KEY: "leaked", CLAUDECODE: "1" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const files = readdirSync(join(root, "results")).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1);
  const res = JSON.parse(readFileSync(join(root, "results", files[0]!), "utf8"));
  const on = res.trials.filter((x: { arm: string }) => x.arm === "on"), off = res.trials.filter((x: { arm: string }) => x.arm === "off");
  assert.equal(on.length, 2);
  assert.equal(off.length, 2);
  assert.ok(on.every((x: { pass: boolean }) => x.pass), "ON passes: the scripted agent saw the brain env");
  assert.ok(off.every((x: { pass: boolean }) => !x.pass), "OFF fails: it must not have seen OPENGATE_HOME");
  assert.equal(res.report[0].lift.lift, 100);
  assert.match(run.stdout, /ÇATIŞMA/);

  // NB-001: every planned cell scored → the attrition range collapses onto the point lift.
  assert.deepEqual(res.report[0].attrition, { planned: 4, scored: 4, missing: 0, lo: 100, hi: 100 });
  assert.match(run.stdout, /eksik koşu yok: 4\/4/);
  // NB-003: one task, toy brain → diagnostic, and the summary says which obligations failed.
  assert.equal(res.report[0].admission.certified, false);
  const failed = res.report[0].admission.obligations.filter((o: { ok: boolean }) => !o.ok).map((o: { id: string }) => o.id);
  assert.ok(failed.includes("interval") && failed.includes("real-brain"), failed.join(","));
  assert.match(run.stdout, /TANISAL — iddia dayanağı DEĞİL/);
  // NB-002: the result carries its stamp, and a result compared with itself is COMPARABLE.
  assert.equal(res.meta.stamp.estimator.name, "ablation-lift");
  assert.match(res.meta.stamp.workload.tasks, /^[0-9a-f]{64}$/);
  assert.equal(res.meta.stamp.conditions.lane, "stub");
  const resPath = join(root, "results", files[0]!);
  const same = node(["scripts/measure-compare.mjs", resPath, resPath]);
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.match(same.stdout, /COMPARABLE[\s\S]*conflict\s+lift \+100\.0 → \+100\.0 pp \(Δ \+0\.0\)/);
});

test("a task edited after admission is refused (never measure while authoring)", (t) => {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-e2e-")));
  t.after(() => rmTree(root));
  const dir = join(root, "tasks");
  mkdirSync(dir);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify(task));
  assert.equal(node(["scripts/ablation/admit.mjs", "--dir", dir]).status, 0);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify({ ...task, title: "edited" }));
  assert.match(node(["scripts/ablation/run.mjs", "--lane", "stub", "--agent-cmd", "true", "--dir", dir, "--dry-run"]).stdout, /not admitted/);
});

test("the claude lane without an explicit credential stops before spending anything", (t) => {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-e2e-")));
  t.after(() => rmTree(root));
  const dir = join(root, "tasks");
  mkdirSync(dir);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify(task));
  node(["scripts/ablation/admit.mjs", "--dir", dir]);
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" };
  const r = node(["scripts/ablation/run.mjs", "--lane", "claude", "--model", "haiku", "--budget", "5", "--dir", dir, "--runs", "1"], env);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /CLAUDE_CODE_OAUTH_TOKEN/);
});

test("a run larger than --max-calls is refused", (t) => {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-e2e-")));
  t.after(() => rmTree(root));
  const dir = join(root, "tasks");
  mkdirSync(dir);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify(task));
  node(["scripts/ablation/admit.mjs", "--dir", dir]);
  const r = node(["scripts/ablation/run.mjs", "--lane", "stub", "--agent-cmd", "true", "--dir", dir, "--runs", "20", "--max-calls", "5"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /exceeds --max-calls/);
});

// ── review fixes (v2) ────────────────────────────────────────────────────────
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const setup = (t: { after: (f: () => void) => void }) => {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-e2e-")));
  t.after(() => rmTree(root));
  const dir = join(root, "tasks");
  mkdirSync(dir);
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  writeFileSync(join(dir, "t-floor.json"), JSON.stringify(task));
  assert.equal(node(["scripts/ablation/admit.mjs", "--dir", dir]).status, 0);
  return { root, dir, tmp };
};
const run = (a: string[], env: Record<string, string> = {}) => node(["scripts/ablation/run.mjs", ...a], env);
const leftovers = (tmp: string) => readdirSync(tmp).filter((f) => f.startsWith("og-ablation-"));

test("codex lane is refused unless --allow-codex-auth-copy is given", (t) => {
  const { dir } = setup(t);
  const r = run(["--lane", "codex", "--model", "gpt-x", "--price-per-call", "0.1", "--budget", "5", "--dir", dir, "--runs", "1"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /--allow-codex-auth-copy/);
  assert.match(r.stderr, /logged out/);
});

test("a real run needs --budget, a known price, and an estimate within the budget", (t) => {
  const { dir } = setup(t);
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "x" };
  const noBudget = run(["--lane", "claude", "--model", "haiku", "--dir", dir, "--runs", "1"], env);
  assert.equal(noBudget.status, 3);
  assert.match(noBudget.stderr, /--budget/);
  const unknown = run(["--lane", "claude", "--model", "mystery-1", "--budget", "5", "--dir", dir, "--runs", "1"], env);
  assert.equal(unknown.status, 3);
  assert.match(unknown.stderr, /--price-per-call/);
  const tooBig = run(["--lane", "claude", "--model", "haiku", "--budget", "0.01", "--dir", dir, "--runs", "1"], env);
  assert.equal(tooBig.status, 3);
  assert.match(tooBig.stderr, /exceeds --budget/);
});

test("dry run shows the hard ceiling and says when --max-calls would refuse the matrix", (t) => {
  const { dir } = setup(t);
  const r = run(["--lane", "claude", "--model", "haiku", "--dir", dir, "--runs", "20", "--max-calls", "5", "--dry-run"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /HARD CEILING: 40 calls x \$1/);
  assert.match(r.stdout, /would be REFUSED/);
  assert.match(r.stdout, /TOY BRAIN/);
});

test("quota text with exit 0 stops the run, is not scored, and earlier trials are kept", (t) => {
  const { root, dir, tmp } = setup(t);
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { existsSync, writeFileSync } from "node:fs";
const seen = ${JSON.stringify(join(root, "seen"))};
if (existsSync(seen)) { console.log("Error: you are out of credits"); process.exit(0); }
writeFileSync(seen, "");
writeFileSync("VERSION.txt", "version: 9.9.9\\n");
`);
  const r = run(["--lane", "stub", "--agent-cmd", `"${process.execPath}" "${agent}"`, "--dir", dir, "--runs", "3"], tmpEnv(tmp));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /quota\/credit failure/);
  const jsonl = readdirSync(join(root, "results")).filter((f) => f.endsWith(".jsonl"));
  const lines = readFileSync(join(root, "results", jsonl[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.taskId).length, 1, "one trial before the quota stop, the quota trial itself not recorded");
  assert.match(r.stdout, /kota\/kredi/);
  // The 5 cells the quota stop never ran are not silently dropped: they bound the lift both ways.
  assert.match(r.stdout, /eksik koşu sınırı: 6 planlı koşunun 5'i puansız/);
  assert.match(r.stdout, /uninterrupted \(kota\/kredi hatasıyla kesildi\)/);
  assert.deepEqual(leftovers(tmp), []);
});

// Windows has no SIGINT delivery to handlers (kill() terminates the process outright), so the cleanup-on-signal path is POSIX-only.
test("SIGINT during an agent call deletes the temp root and keeps the trials measured so far", { skip: process.platform === "win32" && "POSIX signals: Windows kill() cannot run signal handlers" }, async (t) => {
  const { root, dir, tmp } = setup(t);
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { existsSync, writeFileSync } from "node:fs";
const seen = ${JSON.stringify(join(root, "seen"))};
if (existsSync(seen)) { await new Promise((r) => setTimeout(r, 30000)); process.exit(0); }
writeFileSync(seen, "");
writeFileSync("VERSION.txt", "version: 9.9.9\\n");
`);
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/ablation/run.mjs", "--lane", "stub", "--agent-cmd", `"${process.execPath}" "${agent}"`, "--dir", dir, "--runs", "3"],
    { cwd: repo, env: { ...process.env, ...tmpEnv(tmp) }, stdio: "ignore" });
  const exited = new Promise<number | null>((res) => p.on("exit", (c) => res(c)));
  // wait until the second call is in flight: the first trial is on disk and a temp root exists
  const resDir = join(root, "results");
  for (let i = 0; i < 200; i++) {
    const f = existsSync(resDir) ? readdirSync(resDir).find((x) => x.endsWith(".jsonl")) : undefined;
    if (f && readFileSync(join(resDir, f), "utf8").trim().split("\n").length >= 2 && leftovers(tmp).length) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(leftovers(tmp).length > 0, "a temp root exists mid-run");
  p.kill("SIGINT");
  assert.equal(await exited, 130);
  assert.deepEqual(leftovers(tmp), [], "SIGINT left a temp root behind");
  const f = readdirSync(resDir).find((x) => x.endsWith(".jsonl"))!;
  assert.ok(readFileSync(join(resDir, f), "utf8").trim().split("\n").length >= 2, "the finished trial survives");
});

test("a throw inside prepareArm deletes the temp root and aborts cleanly", (t) => {
  const { dir, tmp } = setup(t);
  const emptyHome = join(tmp, "emptyhome");
  mkdirSync(emptyHome);
  // codex lane + opt-in + a home without ~/.codex/auth.json: prepareArm throws after the root exists
  const r = run(["--lane", "codex", "--allow-codex-auth-copy", "--model", "gpt-x", "--price-per-call", "0", "--budget", "1", "--dir", dir, "--runs", "1"], { ...tmpEnv(tmp), HOME: emptyHome, USERPROFILE: emptyHome });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ABORTED: no ~\/\.codex\/auth\.json/);
  assert.deepEqual(leftovers(tmp), []);
});

test("the ON arm gets the distractor facts (not a toy brain); a distractor naming the answer is dropped; summary shows brain usage", (t) => {
  const { root, dir, tmp } = setup(t);
  const facts = Array.from({ length: 40 }, (_, i) => ({ content: `Distractor ${i}: module m${i} keeps its helpers in lib/m${i}.ts.` }));
  facts.push({ content: "A stray fact that says the floor is 9.9.9 and must be dropped." });
  const dfile = join(root, "d.json");
  writeFileSync(dfile, JSON.stringify({ facts }));
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { DatabaseSync } from "node:sqlite";
import { appendFileSync } from "node:fs";
if (process.env.OPENGATE_HOME) {
  const d = new DatabaseSync(process.env.OPENGATE_HOME + "/ledger.db", { readOnly: true });
  appendFileSync(${JSON.stringify(join(root, "count.txt"))}, d.prepare("SELECT count(*) c FROM memories").get().c + "|" + d.prepare("SELECT count(*) c FROM memories WHERE content LIKE '%stray fact%'").get().c + "\\n");
}
`);
  const r = run(["--lane", "stub", "--agent-cmd", `"${process.execPath}" --disable-warning=ExperimentalWarning "${agent}"`, "--dir", dir, "--runs", "1", "--distractors", dfile, "--distractors-n", "30"], tmpEnv(tmp));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [count, stray] = readFileSync(join(root, "count.txt"), "utf8").trim().split("|").map(Number);
  assert.equal(count, 3 + 30, "task facts + 30 distractors");
  assert.equal(stray, 0);
  assert.match(r.stdout, /beyin kullanıldı: 0\/1 ON koşusunda/);
  assert.match(r.stdout, /ATIL/);
});
