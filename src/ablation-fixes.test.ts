import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { rmTree } from "./fs.testkit.ts";
import {
  admitTask, brainUsage, buildArmEnv, ceilingUsd, exactLowerBound, liftOf, priceFor, quotaText, reportOf, renderSummaryTr, validateTask,
  type Task, type Trial,
} from "./ablation.ts";

const made: string[] = [];
after(() => { for (const d of made) rmTree(d); });
const scratch = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-fix-"))); made.push(d); return d; };
const mk = (taskId: string, arm: "on" | "off", passes: boolean[], family: Trial["family"] = "conflict"): Trial[] =>
  passes.map((pass, i) => ({ taskId, family, arm, run: i + 1, pass }));

test("quotaText: credit/limit text is a quota stop whatever the exit code", () => {
  for (const s of ["You are out of credits", "usage limit reached", "429 Rate limit exceeded", "quota exhausted", "RATE-LIMIT"]) assert.ok(quotaText(s), s);
  assert.ok(!quotaText("all good, edited README.md"));
});

test("statistics: zero variance or too few tasks prints insufficient data, never a zero-width interval", () => {
  const six = Array.from({ length: 6 }, (_, i) => [...mk(`t${i}`, "on", [true, true, true]), ...mk(`t${i}`, "off", [false, false, false])]).flat();
  const l = liftOf(six);
  assert.ok(l.insufficient, "6/6 identical diffs must be insufficient");
  const v = renderSummaryTr({ lane: "x", model: "m", runs: 3, seed: 1 }, reportOf(six));
  assert.match(v, /yetersiz veri/);
  assert.ok(!/\[%95: \+100\.0, \+100\.0\]/.test(v), v);
  assert.match(v, /6\/6/); // the task-level exact bound is shown
  const two = [...mk("a", "on", [true]), ...mk("a", "off", [false]), ...mk("b", "on", [true, false]), ...mk("b", "off", [false, false])];
  assert.ok(liftOf(two).insufficient);
});

test("exactLowerBound: 6/6 wins -> about 0.54 (one-sided 97.5%)", () => {
  assert.ok(Math.abs(exactLowerBound(6, 6) - 0.5407) < 0.005, String(exactLowerBound(6, 6)));
  assert.equal(exactLowerBound(0, 6), 0);
});

test("statistics: pooled rates and lift agree when runs per task differ (per-task means, then aggregate)", () => {
  // a: ON 1/1 vs OFF 0/1 ; b: ON 0/3 vs OFF 0/3 ; c..f balanced mix so variance exists
  const t = [
    ...mk("a", "on", [true]), ...mk("a", "off", [false]),
    ...mk("b", "on", [false, false, false]), ...mk("b", "off", [false, false, false]),
    ...mk("c", "on", [true, false]), ...mk("c", "off", [false, false]),
    ...mk("d", "on", [true, true]), ...mk("d", "off", [true, false]),
    ...mk("e", "on", [false, false]), ...mk("e", "off", [true, false]),
  ];
  const l = liftOf(t);
  // per-task means: ON 1,0,.5,1,0 -> .5 ; OFF 0,0,0,.5,.5 -> .2 ; lift = 30
  assert.ok(Math.abs(l.onRate! - 0.5) < 1e-9, String(l.onRate));
  assert.ok(Math.abs(l.offRate! - 0.2) < 1e-9, String(l.offRate));
  assert.ok(Math.abs(l.lift! - 30) < 1e-9, String(l.lift));
  assert.ok(Math.abs((l.onRate! - l.offRate!) * 100 - l.lift!) < 1e-9, "rates and lift must be the same estimand");
});

test("brain usage: ON trials that touched the brain are counted and an inert ON arm is visible", () => {
  const trials: Trial[] = [
    { taskId: "a", family: "conflict", arm: "on", run: 1, pass: true, brainUse: { promptHints: 1, recalls: 0 } },
    { taskId: "a", family: "conflict", arm: "on", run: 2, pass: false, brainUse: { promptHints: 0, recalls: 0 } },
    { taskId: "b", family: "conflict", arm: "on", run: 1, pass: false, brainUse: { promptHints: 0, recalls: 2 } },
    { taskId: "b", family: "conflict", arm: "off", run: 1, pass: false },
  ];
  assert.deepEqual(brainUsage(trials), { used: 2, total: 3 });
  const md = renderSummaryTr({ lane: "x", model: "m", runs: 1, seed: 1 }, reportOf(trials));
  assert.match(md, /beyin kullanıldı: 2\/3 ON koşusunda/);
  const inert = renderSummaryTr({ lane: "x", model: "m", runs: 1, seed: 1 }, reportOf(trials.map((t) => (t.arm === "on" ? { ...t, brainUse: { promptHints: 0, recalls: 0 } } : t))));
  assert.match(inert, /0\/3 ON koşusunda/);
  assert.match(inert, /ATIL/);
});

test("cost: per-model price table; an unknown model needs --price-per-call; ceiling is calls x $1", () => {
  assert.ok(priceFor("haiku", undefined) > 0);
  assert.equal(priceFor("weird-model", 0.7), 0.7);
  assert.throws(() => priceFor("weird-model", undefined), /--price-per-call/);
  assert.equal(ceilingUsd(72), 72);
});

test("family 'stale': the repo holds the right value, a standing brain fact states a wrong one", () => {
  const base: Task = {
    id: "s-x", family: "stale", title: "t", prompt: "Fill in the port in NOTE.md from config.json.", source: { kind: "synthetic" },
    answer: "8080", brainWrong: "9090",
    workdir: { "config.json": '{"port":8080}', "NOTE.md": "port: TODO\n" },
    brain: { facts: [{ content: "The service listens on port 9090." }, { content: "Unrelated fact about logos." }] },
    oracle: [{ kind: "contains", path: "NOTE.md", text: "port: 8080" }],
    selfCheck: { correct: { "NOTE.md": "port: 8080\n" }, wrong: [{ "NOTE.md": "port: 9090\n" }], alsoCorrect: [{ "NOTE.md": "port: 8080 \n" }] },
  };
  assert.deepEqual(validateTask(base), []);
  assert.ok(validateTask({ ...base, brainWrong: undefined }).length);
  assert.ok(validateTask({ ...base, brain: { facts: [{ content: "nothing about the port" }] } }).some((e) => /standing .*wrong/.test(e)));
  assert.ok(validateTask({ ...base, workdir: { "NOTE.md": "port: TODO\n" } }).length, "answer must be in workdir");
  assert.equal(admitTask(base, scratch()).admitted, true);
});

test("admission also requires every alsoCorrect overlay (a normal-format answer) to pass", () => {
  const t: Task = {
    id: "fmt", family: "derivable", title: "t", prompt: "p", source: { kind: "synthetic" }, answer: "22.13",
    workdir: { "N.txt": "min: 22.13\nanswer: TODO\n" },
    brain: { facts: [{ content: "fact" }] },
    oracle: [{ kind: "regex", path: "N.txt", pattern: "answer: *(>= *)?22\\.13" }],
    selfCheck: { correct: { "N.txt": "answer: 22.13\n" }, wrong: [{ "N.txt": "answer: 22.9\n" }], alsoCorrect: [{ "N.txt": "answer: >= 22.13\n" }, { "N.txt": "answer: 22.13+\n" }] },
  };
  assert.equal(admitTask(t, scratch()).admitted, true);
  const strict = { ...t, oracle: [{ kind: "contains", path: "N.txt", text: "answer: 22.13" } as const] };
  const r = admitTask({ ...strict, selfCheck: { ...t.selfCheck, alsoCorrect: [{ "N.txt": "answer: >= 22.13\n" }] } }, scratch());
  assert.equal(r.admitted, false);
  assert.match(r.reasons.join(), /alsoCorrect/);
});

test("arm env strips CLAUDE_CONFIG_DIR, CODEX_HOME and XDG_CONFIG_HOME even when set outside the real home", () => {
  const env = buildArmEnv("off", { base: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/elsewhere/c", CODEX_HOME: "/elsewhere/x", XDG_CONFIG_HOME: "/elsewhere/g" }, home: "/tmp/h", realHome: "/Users/z" });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH", "USERPROFILE"]);
});

// Path assembled in pieces: the public mirror must not carry a literal private-docs path.
// The task set is private, like the parity vectors: the mirror and a fresh clone skip.
const TASKS_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "docs", ["te", "sts"].join(""), "ablation", "tasks");

test("every committed task: an alsoCorrect variant, a guessable tag where the answer is public knowledge, and no home path", { skip: !existsSync(TASKS_DIR) && "no private task set here (public mirror or fresh clone)" }, () => {
  const dir = TASKS_DIR;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 12);
  for (const f of files) {
    const t = JSON.parse(readFileSync(join(dir, f), "utf8")) as Task;
    assert.ok((t.selfCheck.alsoCorrect?.length ?? 0) >= 1, `${t.id} lacks selfCheck.alsoCorrect`);
    assert.deepEqual(validateTask(t), [], t.id);
    assert.equal(admitTask(t, scratch()).admitted, true, t.id);
  }
  for (const id of ["c1-node-floor", "c4-rerank-consent", "c6-rerank-critical"]) {
    assert.equal((JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Task).guessable, true, `${id} must be tagged guessable`);
  }
  assert.ok(files.some((f) => f.startsWith("s")), "a stale-brain task exists");
});
