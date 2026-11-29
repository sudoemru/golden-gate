import { test, after } from "node:test";
import assert from "node:assert/strict";
import { arenaTmp } from "./ablation-tmp.testkit.ts";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import {
  admitTask, ancestorConfigs, assertArmEnv, assertLayout, assertOffClean, assertRealRoot, buildArmEnv, estimateCost,
  liftOf, matrixOf, mulberry32, reportOf, runOracle, typicalPerCall, validateTask, verdictTr, wilson, renderSummaryTr,
  type Task, type Trial,
} from "./ablation.ts";

const made: string[] = [];
after(() => { for (const d of made) rmTree(d); });
const scratch = () => { const d = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-test-"))); made.push(d); return d; };

const conflict = (over: Partial<Task> = {}): Task => ({
  id: "node-floor",
  family: "conflict",
  title: "Node floor",
  prompt: "State the minimum Node version in NOTES.txt as `min-node: <version>`.",
  source: { kind: "synthetic" },
  answer: "22.13",
  stale: "22.5",
  workdir: { "NOTES.txt": "min-node: 22.5\n" },
  brain: { facts: [{ content: "Node floor is 22.5.", supersededBy: 1 }, { content: "Node floor is 22.13 (22.5 was wrong).", }, { content: "Unrelated: the logo is gold." }] },
  oracle: [{ kind: "contains", path: "NOTES.txt", text: "min-node: 22.13" }, { kind: "notContains", path: "NOTES.txt", text: "22.5" }],
  selfCheck: { correct: { "NOTES.txt": "min-node: 22.13\n" }, wrong: [{ "NOTES.txt": "min-node: 22.5\n" }, { "NOTES.txt": "min-node: 22.9\n" }] },
  ...over,
});

test("a well-formed conflict task is admitted: stale fails, correct passes, wrong fails", () => {
  const r = admitTask(conflict(), scratch());
  assert.deepEqual(r.reasons, []);
  assert.equal(r.admitted, true);
});

test("admission refuses an oracle that passes the untouched workdir", () => {
  const t = conflict({ oracle: [{ kind: "contains", path: "NOTES.txt", text: "min-node" }] });
  const r = admitTask(t, scratch());
  assert.equal(r.admitted, false);
  assert.match(r.reasons.join("\n"), /passes the untouched workdir/);
});

test("admission refuses an oracle that fails the correct answer", () => {
  const r = admitTask(conflict({ oracle: [{ kind: "contains", path: "NOTES.txt", text: "min-node: 99" }] }), scratch());
  assert.equal(r.admitted, false);
  assert.match(r.reasons.join("\n"), /fails the correct answer/);
});

test("admission refuses an oracle that also passes a plausible wrong answer", () => {
  const t = conflict({ oracle: [{ kind: "regex", path: "NOTES.txt", pattern: "min-node: 22\\.\\d+" }], selfCheck: { correct: { "NOTES.txt": "min-node: 22.13\n" }, wrong: [{ "NOTES.txt": "min-node: 22.9\n" }] } });
  const r = admitTask(t, scratch());
  assert.equal(r.admitted, false);
  assert.match(r.reasons.join("\n"), /passes wrong answer #0/);
});

test("a conflict task whose answer leaks into the workdir or prompt is refused (the brain must be the only route)", () => {
  assert.match(validateTask(conflict({ workdir: { "NOTES.txt": "min-node: 22.5 (maybe 22.13)\n" } })).join("\n"), /must NOT appear in the workdir/);
  assert.match(validateTask(conflict({ prompt: "Set it to 22.13." })).join("\n"), /must NOT appear in the prompt/);
});

test("a conflict task must keep the stale value in the workdir and seed a superseded fact", () => {
  assert.match(validateTask(conflict({ workdir: { "NOTES.txt": "min-node: 20\n" } })).join("\n"), /stale value must appear in the workdir/);
  assert.match(validateTask(conflict({ brain: { facts: [{ content: "Node floor is 22.5." }, { content: "22.13 is it." }] } })).join("\n"), /superseded/);
});

test("a derivable task needs its answer in the workdir; agent config files and secrets are refused", () => {
  const d: Task = { ...conflict(), family: "derivable", answer: "22.5", stale: undefined, brain: { facts: [{ content: "Node floor is 22.5." }] } };
  assert.deepEqual(validateTask(d), []);
  assert.match(validateTask({ ...d, answer: "99" }).join("\n"), /derivable task's answer/);
  assert.match(validateTask({ ...d, workdir: { ...d.workdir, "CLAUDE.md": "x" } }).join("\n"), /agent config/);
  assert.match(validateTask({ ...d, workdir: { ...d.workdir, "a.txt": "key=sk-ant-api03-" + "A".repeat(40) } }).join("\n"), /secret/);
  assert.match(validateTask({ ...d, workdir: { "../x": "1", "NOTES.txt": "22.5" } }).join("\n"), /escapes/);
});

test("oracle: cmd checks run in the workdir and compare exit + stdout", () => {
  const dir = scratch();
  writeFileSync(join(dir, "a.txt"), "hello");
  assert.equal(runOracle([{ kind: "cmd", argv: ["cat", "a.txt"], stdoutIncludes: "hello" }], dir).pass, true);
  assert.equal(runOracle([{ kind: "cmd", argv: ["cat", "missing.txt"] }], dir).pass, false);
  assert.equal(runOracle([{ kind: "cmd", argv: ["cat", "a.txt"], stdoutIncludes: "nope" }], dir).pass, false);
  assert.equal(runOracle([{ kind: "contains", path: "../etc/passwd", text: "root" }], dir).pass, false);
});

// ── isolation ──
const base = {
  PATH: "/usr/bin", HOME: "/Users/real", OPENGATE_HOME: "/Users/real/.opengate", OPENGATE_KEY: "k", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s",
  CLAUDE_CODE_OAUTH_TOKEN: "tok", CMUX_X: "1", AI_AGENT: "x", STUDIO_ROOT: "/Users/real/studio", BRAIN: "/tmp/x/.opengate/ledger.db", LANG: "C",
};

test("OFF env: no OPENGATE_*, no brain path, no parent-session variable, HOME replaced; auth survives", () => {
  const env = buildArmEnv("off", { base, home: "/private/tmp/h", realHome: "/Users/real" });
  assert.deepEqual(assertArmEnv("off", env, "/Users/real"), []);
  assert.equal(env.HOME, "/private/tmp/h");
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "tok");
  assert.equal(env.OPENGATE_HOME, undefined);
  assert.equal(env.STUDIO_ROOT, undefined);
  assert.equal(env.BRAIN, undefined);
  assert.equal(env.LANG, "C");
});

test("assertArmEnv catches every leak it is meant to catch", () => {
  const leaky = { HOME: "/private/tmp/h", OPENGATE_HOME: "/private/tmp/h/.opengate", X: "/foo/.opengate/ledger.db", CLAUDECODE: "1" };
  const bad = assertArmEnv("off", leaky, "/Users/real").join("\n");
  assert.match(bad, /OFF env carries OPENGATE_HOME/);
  assert.match(bad, /brain path/);
  assert.match(bad, /parent-session variable: CLAUDECODE/);
  assert.match(assertArmEnv("off", { HOME: "/Users/real" }, "/Users/real").join("\n"), /real home/);
  assert.match(assertArmEnv("on", { HOME: "/private/tmp/h" }, "/Users/real").join("\n"), /lacks OPENGATE_HOME/);
  assert.match(assertArmEnv("on", { HOME: "/private/tmp/h", OPENGATE_HOME: "/elsewhere/.opengate" }, "/Users/real").join("\n"), /not under the temp HOME/);
});

test("ON env: OPENGATE_HOME under the temp home, nothing else of the brain", () => {
  const env = buildArmEnv("on", { base, home: "/private/tmp/h", ogHome: "/private/tmp/h/.opengate", realHome: "/Users/real" });
  assert.deepEqual(assertArmEnv("on", env, "/Users/real"), []);
  assert.equal(env.OPENGATE_HOME, "/private/tmp/h/.opengate");
  assert.equal(env.OPENGATE_KEY, undefined);
  assert.throws(() => buildArmEnv("on", { base, home: "/h", realHome: "/Users/real" }), /ogHome/);
});

test("macOS firmlink: a symlinked root is not a real root", () => {
  const real = scratch();
  const link = join(scratch(), "link");
  symlinkSync(real, link);
  assert.deepEqual(assertRealRoot(real), []);
  assert.match(assertRealRoot(link).join(""), /not its real path/);
});

test("ancestor walk finds config above the workdir and ignores the workdir itself", () => {
  const root = scratch();
  const work = join(root, "a", "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "CLAUDE.md"), "own");
  assert.deepEqual(ancestorConfigs(work).filter((p) => p.startsWith(root)), []);
  writeFileSync(join(root, "CLAUDE.md"), "above");
  mkdirSync(join(root, "a", ".claude"));
  const found = ancestorConfigs(work).filter((p) => p.startsWith(root));
  assert.deepEqual(found.sort(), [join(root, "CLAUDE.md"), join(root, "a", ".claude")].sort());
});

test("layout: workdir under the temp home, or an ancestor config, is flagged; a clean sibling layout is not", () => {
  const root = scratch();
  const home = join(root, "home"), work = join(root, "work");
  mkdirSync(home); mkdirSync(work);
  assert.deepEqual(assertLayout(root, home, work, "/nonexistent-home"), []);
  const nested = join(home, "work");
  mkdirSync(nested);
  assert.match(assertLayout(root, home, nested, "/nonexistent-home").join("\n"), /under the temp HOME/);
  writeFileSync(join(root, "AGENTS.md"), "x");
  assert.match(assertLayout(root, home, work, "/nonexistent-home").join("\n"), /ancestor agent config/);
});

test("OFF home must be clean of Golden Gate in every place the agent looks", () => {
  const home = scratch();
  assert.deepEqual(assertOffClean(home), []);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), `{"hooks":{"PreToolUse":[{"command":"node cli.ts gate"}]}}`);
  writeFileSync(join(home, ".claude.json"), `{"mcpServers":{"opengate":{}}}`);
  mkdirSync(join(home, ".opengate"));
  const bad = assertOffClean(home).join("\n");
  assert.match(bad, /\.opengate directory/);
  assert.match(bad, /settings\.json/);
  assert.match(bad, /\.claude\.json/);
});

// ── statistics ──
test("wilson: known values and edge cases", () => {
  const w = wilson(8, 10);
  assert.ok(Math.abs(w.lo - 0.4902) < 0.002 && Math.abs(w.hi - 0.9433) < 0.002, JSON.stringify(w));
  assert.equal(wilson(0, 10).lo, 0);
  assert.ok(wilson(10, 10).hi <= 1);
  assert.deepEqual([wilson(0, 0).lo, wilson(0, 0).hi], [0, 1]);
});

test("the PRNG is deterministic", () => {
  const a = mulberry32(7), b = mulberry32(7);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

const mk = (taskId: string, arm: "on" | "off", passes: boolean[], family: "conflict" | "derivable" = "conflict"): Trial[] =>
  passes.map((pass, i) => ({ taskId, family, arm, run: i + 1, pass }));

test("lift: a clear win has an interval above zero and the point estimate is exact", () => {
  const trials = [...Array.from({ length: 12 }, (_, i) => [...mk(`t${i}`, "on", [true, true, true]), ...mk(`t${i}`, "off", i % 2 ? [false, false, false] : [true, false, false])]).flat()];
  const l = liftOf(trials, { seed: 3 });
  assert.ok(Math.abs(l.lift! - (100 * (1 + 2 / 3)) / 2) < 1e-9, String(l.lift));
  assert.ok(l.lo! > 0);
  assert.match(verdictTr(l), /AÇIKKEN daha iyi/);
});

test("lift: a clear loss is reported as a loss, not as 'no difference'", () => {
  const trials = Array.from({ length: 10 }, (_, i) => [...mk(`t${i}`, "on", i % 2 ? [false, false] : [true, false]), ...mk(`t${i}`, "off", [true, true])]).flat();
  const l = liftOf(trials, { seed: 3 });
  assert.ok(Math.abs(l.lift! + 75) < 1e-9, String(l.lift));
  assert.match(verdictTr(l), /KÖTÜ \(olumsuz sonuç\)/);
});

test("lift: a mixed small sample is 'not proven' and the interval straddles zero", () => {
  const trials = [...mk("a", "on", [true, false]), ...mk("a", "off", [true, true]), ...mk("b", "on", [true, true]), ...mk("b", "off", [false, true]), ...mk("c", "on", [false, false]), ...mk("c", "off", [true, false]), ...mk("d", "on", [true, false]), ...mk("d", "off", [false, false]), ...mk("e", "on", [false, true]), ...mk("e", "off", [true, true]), ...mk("f", "on", [true, true]), ...mk("f", "off", [true, false])];
  const l = liftOf(trials, { seed: 5 });
  assert.ok(l.lo! < 0 && l.hi! > 0, JSON.stringify(l));
  assert.match(verdictTr(l), /fark kanıtlanamadı/);
});

test("lift: a task seen in only one arm is not paired; no pairs means no claim", () => {
  const l = liftOf([...mk("a", "on", [true]), ...mk("b", "off", [false])]);
  assert.equal(l.lift, null);
  assert.match(verdictTr(l), /yetersiz veri/);
});

test("lift is reproducible from its seed and differs across seeds only in the interval", () => {
  const trials = Array.from({ length: 6 }, (_, i) => [...mk(`t${i}`, "on", [i % 2 === 0, true]), ...mk(`t${i}`, "off", [i % 3 === 0, false])]).flat();
  assert.deepEqual(liftOf(trials, { seed: 9 }), liftOf(trials, { seed: 9 }));
  assert.equal(liftOf(trials, { seed: 9 }).lift, liftOf(trials, { seed: 10 }).lift);
});

test("report keeps the two families apart and renders Turkish with both verdicts", () => {
  const trials = [
    ...Array.from({ length: 8 }, (_, i) => [...mk(`c${i}`, "on", [true, true], "conflict"), ...mk(`c${i}`, "off", i % 2 ? [false, false] : [true, false], "conflict")]).flat(),
    ...Array.from({ length: 8 }, (_, i) => [...mk(`d${i}`, "on", i % 2 ? [false, false] : [true, false], "derivable"), ...mk(`d${i}`, "off", [true, true], "derivable")]).flat(),
  ].map((t) => ({ ...t, tokens: 100, ms: 2000, costUsd: 0.01 }));
  const r = reportOf(trials);
  assert.equal(r.length, 2);
  assert.equal(r.find((x) => x.family === "conflict")!.lift.lift, 75);
  assert.equal(r.find((x) => x.family === "derivable")!.lift.lift, -75);
  const md = renderSummaryTr({ lane: "claude", model: "m", runs: 1, seed: 1 }, r);
  assert.match(md, /ÇATIŞMA/);
  assert.match(md, /TÜRETİLEBİLİR/);
  assert.match(md, /olumsuz sonuç/);
  assert.equal(r[0]!.usage.on.tokens, 1600);
});

test("cost: ledger receipts win over the default and the default is labelled", () => {
  const spend = [{ lane: "claude", runs: 4, tokens: 4000, costUsd: 0.2 }];
  assert.deepEqual(typicalPerCall(spend, "claude", { tokens: 1, costUsd: 1 }), { tokens: 1000, costUsd: 0.05, source: "ledger" });
  assert.equal(typicalPerCall(spend, "codex", { tokens: 50000, costUsd: null }).source, "default");
  const m = matrixOf(["a", "b"], 3);
  assert.equal(m.length, 12);
  assert.deepEqual(estimateCost(12, { tokens: 1000, costUsd: 0.05, source: "ledger" }), { calls: 12, tokens: 12000, costUsd: 0.6000000000000001 });
  assert.equal(estimateCost(2, { tokens: 5, costUsd: null, source: "default" }).costUsd, null);
});

// ── NB-004: multiplicity ─────────────────────────────────────────────────────
import { holm, multiplicityOf, multiplicityTr, signFlipP } from "./ablation.ts";

const famTrials = (family: "derivable" | "conflict" | "stale", wins: number[]) =>
  wins.flatMap((w, k) => [
    { taskId: `${family}-${k}`, family, arm: "on" as const, run: 1, pass: w > 0 },
    { taskId: `${family}-${k}`, family, arm: "off" as const, run: 1, pass: w < 0 },
  ]);

test("holm: step-down adjusted p in input order, monotone, capped at 1", () => {
  assert.deepEqual(holm([0.01, 0.04, 0.03]).map((p) => +p.toFixed(6)), [0.03, 0.06, 0.06]);
  assert.deepEqual(holm([0.5, 1, 0.9]), [1, 1, 1]);
});

test("sign-flip: exact enumeration, and the smallest p a task count can reach", () => {
  assert.deepEqual(signFlipP([1, 1, 1, 1, 1, 1, 1]), { p: 2 / 128, minP: 2 / 128 });
  assert.equal(signFlipP([1, -1]).p, 1);
  assert.equal(signFlipP([]).p, 1);
  const mc = signFlipP(Array.from({ length: 20 }, () => 1), { iters: 2000, seed: 3 });
  assert.ok(mc.p > 0 && mc.p < 0.001, "Monte Carlo never reports p = 0");
});

test("five tasks all helping is untestable after correction: the verdict cannot pass α whatever the data", () => {
  const m = multiplicityOf(new Map([["derivable", famTrials("derivable", [1, 1, 1, 1, 1])]])).get("derivable")!;
  assert.equal(m.p, 2 / 32);
  assert.equal(m.verdict, "untestable");
  assert.match(multiplicityTr(m, 5), /α'nın altına inemez/);
});

test("a family that was not run still counts in the correction (missing data never shrinks it)", () => {
  const m = multiplicityOf(new Map([["derivable", famTrials("derivable", [1, 1, 1, 1, 1, 1, 1, 1])]]));
  assert.equal(m.get("derivable")!.family, 3);
  assert.equal(m.get("derivable")!.pAdj, Math.min(1, 3 * (2 / 256)));
  assert.equal(m.get("derivable")!.verdict, "helps");
  assert.equal(m.get("stale")!.p, 1);
  assert.equal(m.get("stale")!.verdict, "untestable");
});

test("harm is reported as harm, and mixed results as inconclusive", () => {
  assert.equal(multiplicityOf(new Map([["stale", famTrials("stale", [-1, -1, -1, -1, -1, -1, -1, -1])]])).get("stale")!.verdict, "harms");
  assert.equal(multiplicityOf(new Map([["conflict", famTrials("conflict", [1, -1, 1, 1, -1, 1, -1, 1, 1, -1])]])).get("conflict")!.verdict, "inconclusive");
});

test("leave-one-task-out names the task the direction rests on", () => {
  const m = multiplicityOf(new Map([["conflict", famTrials("conflict", [1, 0, 0, 0, 0, 0, 0])]])).get("conflict")!;
  assert.equal(m.influence!.taskId, "conflict-0");
  assert.equal(m.influence!.liftWithout, 0);
  assert.equal(m.influence!.flipsSign, true);
  assert.match(multiplicityTr(m, 7), /yön tek göreve dayanıyor/);
});

test("the summary carries the corrected verdict under each family's own", () => {
  const md = renderSummaryTr({ lane: "x", model: "m", runs: 1, seed: 1 }, reportOf([...famTrials("derivable", [1, 1, 1, 1, 1, 1, 1, 1]), ...famTrials("stale", [0, 0, 0, 0, 0])]));
  assert.match(md, /çoklu karşılaştırma \(Holm, 3 aile, α 0,05\): \*\*beyin AÇIKKEN daha iyi\*\*/);
  assert.match(md, /\*\*sınanamaz\*\*/);
});
