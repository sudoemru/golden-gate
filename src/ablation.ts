/**
 * D5 ablation harness — the pure logic: task admission, arm isolation, scoring.
 *
 * Everything that touches a model lives in scripts/ablation/run.mjs. What lives
 * here is what must be right BEFORE a model is paid for: a task whose oracle
 * cannot tell right from wrong, an OFF arm that still sees the brain, an
 * interval narrower than the data allows. Each is a function with a test.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { findings, critical } from "./redact.ts";

/** derivable: answer in the repo. conflict: right value only in the brain. stale: answer in the repo, a standing brain fact is WRONG (harm can show). */
export type Family = "derivable" | "conflict" | "stale";
export type Arm = "on" | "off";

export type Check =
  | { kind: "exists"; path: string }
  | { kind: "contains"; path: string; text: string }
  | { kind: "notContains"; path: string; text: string }
  | { kind: "regex"; path: string; pattern: string; flags?: string }
  | { kind: "notRegex"; path: string; pattern: string; flags?: string }
  | { kind: "cmd"; argv: string[]; exit?: number; stdoutIncludes?: string };

export type SeedFact = {
  content: string;
  kind?: "fact" | "structure" | "preference" | "open_thread";
  /** The index of the seeded fact that replaces this one (a superseded, stale fact). */
  supersededBy?: number;
};

export type Task = {
  id: string;
  family: Family;
  title: string;
  /** The prompt both arms get, byte for byte. */
  prompt: string;
  /** Where the task came from: a receipt kind, never the receipt text. */
  source: { kind: "supersede" | "correct" | "recall" | "synthetic"; ref?: string };
  /** The value an agent must produce. CONFLICT: only in the brain. DERIVABLE: in the workdir. */
  answer: string;
  /** CONFLICT only: the stale value the workdir holds. */
  stale?: string;
  workdir: Record<string, string>;
  brain: { facts: SeedFact[] };
  oracle: Check[];
  selfCheck: {
    correct: Record<string, string>;
    wrong: Record<string, string>[];
    /** Other correct answers in ordinary formats (`>= 22.13`, `22.13+`, `1,128`, `21 of 24`): each must PASS the oracle. */
    alsoCorrect?: Record<string, string>[];
  };
  /** STALE only: the wrong value a standing brain fact states while the repo holds `answer`. */
  brainWrong?: string;
  /** The answer can be produced without the brain (public knowledge, or implied by the prompt); it is reported apart. */
  guessable?: boolean;
};

const AGENT_CONFIG_NAMES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json", ".claude", ".codex"] as const;

/** Structural problems with a task definition; empty is the only passing answer. */
export function validateTask(t: unknown): string[] {
  const errs: string[] = [];
  const x = t as Partial<Task> | null;
  if (!x || typeof x !== "object") return ["task is not an object"];
  if (typeof x.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(x.id)) errs.push("id must be a lowercase slug");
  if (x.family !== "derivable" && x.family !== "conflict" && x.family !== "stale") errs.push("family must be derivable|conflict|stale");
  for (const k of ["title", "prompt", "answer"] as const) if (typeof x[k] !== "string" || !x[k]) errs.push(`${k} is required`);
  if (!x.workdir || typeof x.workdir !== "object" || !Object.keys(x.workdir).length) errs.push("workdir needs at least one file");
  if (!Array.isArray(x.oracle) || !x.oracle.length) errs.push("oracle needs at least one check");
  if (!x.selfCheck || typeof x.selfCheck.correct !== "object" || !Array.isArray(x.selfCheck.wrong) || !x.selfCheck.wrong.length) {
    errs.push("selfCheck needs a correct overlay and at least one wrong overlay");
  }
  if (!x.brain || !Array.isArray(x.brain.facts) || !x.brain.facts.length) errs.push("brain needs seed facts");
  if (errs.length) return errs;
  const t2 = x as Task;

  for (const p of Object.keys(t2.workdir)) {
    if (p.startsWith("/") || p.split("/").includes("..")) errs.push(`workdir path escapes the root: ${p}`);
    if (AGENT_CONFIG_NAMES.some((n) => p === n || p.startsWith(`${n}/`))) errs.push(`workdir must not carry agent config: ${p}`);
  }
  // Nothing private may ride in a task: the whole directory is stored in git.
  const blob = JSON.stringify(t2);
  if (critical(findings(blob))) errs.push("task text carries a critical secret finding");

  const workText = Object.values(t2.workdir).join("\n");
  const standing = t2.brain.facts.filter((f) => f.supersededBy === undefined);
  const standingText = standing.map((f) => f.content).join("\n");
  if (t2.family === "conflict") {
    if (!t2.stale) errs.push("a conflict task needs `stale`");
    else if (!workText.includes(t2.stale)) errs.push("the stale value must appear in the workdir");
    if (workText.includes(t2.answer)) errs.push("the correct answer must NOT appear in the workdir (brain-only)");
    if (t2.prompt.includes(t2.answer)) errs.push("the correct answer must NOT appear in the prompt");
    if (!standingText.includes(t2.answer)) errs.push("the correct answer must appear in a standing seed fact");
    if (!t2.brain.facts.some((f) => f.supersededBy !== undefined)) errs.push("a conflict task seeds a superseded (stale) fact");
  } else if (!workText.includes(t2.answer)) {
    errs.push(`a ${t2.family} task's answer must appear in the workdir`);
  }
  if (t2.family === "stale") {
    if (!t2.brainWrong) errs.push("a stale task needs `brainWrong`");
    else {
      if (!standingText.includes(t2.brainWrong)) errs.push("a standing seed fact must state the wrong value (brainWrong)");
      if (t2.brainWrong === t2.answer) errs.push("brainWrong must differ from the answer");
    }
  }
  t2.brain.facts.forEach((f, i) => {
    if (f.supersededBy !== undefined && (f.supersededBy === i || !t2.brain.facts[f.supersededBy])) errs.push(`fact ${i}: bad supersededBy`);
  });
  return errs;
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [p, content] of Object.entries(files)) {
    const target = resolve(dir, p);
    if (!target.startsWith(resolve(dir) + sep)) throw new Error(`path escapes the root: ${p}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

export type OracleResult = { pass: boolean; failures: string[] };

/** Run the checks against a directory. Pure with respect to the model: no model, no network. */
export function runOracle(checks: Check[], dir: string): OracleResult {
  const failures: string[] = [];
  const read = (p: string): string | null => {
    const target = resolve(dir, p);
    if (!target.startsWith(resolve(dir) + sep)) return null;
    try { return readFileSync(target, "utf8"); } catch { return null; }
  };
  for (const c of checks) {
    if (c.kind === "exists") {
      if (!existsSync(resolve(dir, c.path))) failures.push(`exists ${c.path}`);
    } else if (c.kind === "cmd") {
      const r = spawnSync(c.argv[0]!, c.argv.slice(1), { cwd: dir, encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH ?? "", HOME: dir } });
      const want = c.exit ?? 0;
      if (r.status !== want) failures.push(`cmd ${c.argv.join(" ")}: exit ${r.status} (want ${want})`);
      else if (c.stdoutIncludes && !(r.stdout ?? "").includes(c.stdoutIncludes)) failures.push(`cmd ${c.argv.join(" ")}: stdout lacks "${c.stdoutIncludes}"`);
    } else {
      const text = read(c.path);
      if (text === null) { failures.push(`${c.kind} ${c.path}: unreadable`); continue; }
      if (c.kind === "contains" && !text.includes(c.text)) failures.push(`contains ${c.path}: "${c.text}"`);
      if (c.kind === "notContains" && text.includes(c.text)) failures.push(`notContains ${c.path}: "${c.text}"`);
      if (c.kind === "regex" && !new RegExp(c.pattern, c.flags).test(text)) failures.push(`regex ${c.path}: /${c.pattern}/`);
      if (c.kind === "notRegex" && new RegExp(c.pattern, c.flags).test(text)) failures.push(`notRegex ${c.path}: /${c.pattern}/`);
    }
  }
  return { pass: failures.length === 0, failures };
}

export type Admission = { admitted: boolean; reasons: string[] };

/**
 * A task is admitted only if its oracle can tell the answers apart:
 *   the workdir as given FAILS, the correct overlay PASSES, every wrong overlay FAILS.
 * An oracle that passes untouched work, or fails the right answer, would score
 * noise as signal — so the task never reaches a paid run.
 */
export function admitTask(task: Task, scratch: string): Admission {
  const reasons = validateTask(task);
  if (reasons.length) return { admitted: false, reasons };
  const trial = (name: string, overlay: Record<string, string> | null): OracleResult => {
    const dir = join(scratch, `${task.id}-${name}`);
    mkdirSync(dir, { recursive: true });
    writeFiles(dir, task.workdir);
    if (overlay) writeFiles(dir, overlay);
    return runOracle(task.oracle, dir);
  };
  const initial = trial("initial", null);
  if (initial.pass) reasons.push("oracle passes the untouched workdir (it measures nothing)");
  const right = trial("correct", task.selfCheck.correct);
  if (!right.pass) reasons.push(`oracle fails the correct answer: ${right.failures.join("; ")}`);
  task.selfCheck.wrong.forEach((w, i) => {
    if (trial(`wrong${i}`, w).pass) reasons.push(`oracle passes wrong answer #${i}`);
  });
  (task.selfCheck.alsoCorrect ?? []).forEach((c, i) => {
    const r = trial(`alsoCorrect${i}`, c);
    if (!r.pass) reasons.push(`oracle rejects a correct answer in another format (alsoCorrect #${i}): ${r.failures.join("; ")}`);
  });
  return { admitted: reasons.length === 0, reasons };
}

// ── isolation ────────────────────────────────────────────────────────────────

const LEAKY_KEYS = /^(OPENGATE_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CMUX_|AI_AGENT$|CLAUDE_CONFIG_DIR$|CODEX_HOME$|XDG_CONFIG_HOME$)/;
// Auth is the one thing both arms must share; it is allow-listed by name.
const AUTH_KEYS = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
const BRAIN_PATH = /\.opengate|ledger\.db/;

export type ArmEnvOpts = { base: Record<string, string | undefined>; home: string; ogHome?: string; extra?: Record<string, string>; realHome?: string };

/**
 * The environment an arm's agent runs in. Built from the base env by removal,
 * so a new leaky variable has to be named to be a problem; then HOME is
 * replaced and — ON only — OPENGATE_HOME is set.
 */
export function buildArmEnv(arm: Arm, o: ArmEnvOpts): Record<string, string> {
  const env: Record<string, string> = {};
  const realHome = o.realHome ?? homedir();
  for (const [k, v] of Object.entries(o.base)) {
    if (v === undefined) continue;
    if (LEAKY_KEYS.test(k) && !AUTH_KEYS.has(k)) continue;
    if (BRAIN_PATH.test(v)) continue;
    // A value naming the operator's real home (a tool root, a venv) would walk the agent back into it. PATH is the one exception: the tools must stay findable.
    if (k !== "PATH" && v.includes(realHome)) continue;
    env[k] = v;
  }
  env.HOME = o.home;
  env.USERPROFILE = o.home;
  if (arm === "on") {
    if (!o.ogHome) throw new Error("the ON arm needs ogHome");
    env.OPENGATE_HOME = o.ogHome;
  }
  Object.assign(env, o.extra ?? {});
  return env;
}

/** Why an env is not clean for this arm; empty is the only passing answer. */
export function assertArmEnv(arm: Arm, env: Record<string, string | undefined>, realHome: string = homedir()): string[] {
  const bad: string[] = [];
  if (!env.HOME) bad.push("HOME is unset");
  else if (resolve(env.HOME) === resolve(realHome)) bad.push("HOME is the operator's real home");
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (arm === "off") {
      if (/^OPENGATE_/.test(k)) bad.push(`OFF env carries ${k}`);
      if (BRAIN_PATH.test(v)) bad.push(`OFF env value of ${k} points at a brain path`);
    }
    if (arm === "on" && k !== "OPENGATE_HOME" && BRAIN_PATH.test(v) && !v.startsWith(env.HOME ?? "\0")) bad.push(`ON env value of ${k} points outside the temp home`);
    if (/^(CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$)|CMUX_|AI_AGENT)/.test(k)) bad.push(`${arm.toUpperCase()} env leaks a parent-session variable: ${k}`);
    if (v.includes(realHome) && k !== "PATH" && !/^(PWD|OLDPWD)$/.test(k)) bad.push(`${arm.toUpperCase()} env value of ${k} contains the operator's real home`);
  }
  if (arm === "on") {
    if (!env.OPENGATE_HOME) bad.push("ON env lacks OPENGATE_HOME");
    else if (env.HOME && !resolve(env.OPENGATE_HOME).startsWith(resolve(env.HOME) + sep)) bad.push("OPENGATE_HOME is not under the temp HOME");
  }
  return bad;
}

/** macOS: `/var` is a firmlink to `/private/var`. Every path handed to a sandbox must be the real one. */
export function realDir(p: string): string {
  return realpathSync(p);
}

export function assertRealRoot(p: string): string[] {
  const real = realpathSync(p);
  return resolve(p) === real ? [] : [`${p} is not its real path (${real}) — resolve before building sandbox rules`];
}

/** Agent config found above a workdir, walking to `/`. The CLI loads these; the arms must not differ by them. */
export function ancestorConfigs(workdir: string): string[] {
  const found: string[] = [];
  let dir = dirname(realpathSync(workdir));
  for (;;) {
    for (const n of AGENT_CONFIG_NAMES) if (existsSync(join(dir, n))) found.push(join(dir, n));
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return found;
}

/** The workdir and the temp home must not nest in a way that leaks: neither inside the real home, home not an ancestor of work. */
export function assertLayout(root: string, home: string, work: string, realHome: string = homedir()): string[] {
  const bad: string[] = [];
  for (const [name, p] of [["root", root], ["home", home], ["work", work]] as const) {
    bad.push(...assertRealRoot(p).map((m) => `${name}: ${m}`));
    if (resolve(p) === resolve(realHome) || resolve(p).startsWith(resolve(realHome) + sep)) bad.push(`${name} is inside the operator's real home`);
  }
  if (resolve(work).startsWith(resolve(home) + sep)) bad.push("the workdir sits under the temp HOME (the CLI would walk into the home's config)");
  for (const c of ancestorConfigs(work)) bad.push(`ancestor agent config above the workdir: ${c}`);
  return bad;
}

/** OFF means Golden Gate is not wired anywhere the agent can find it. */
export function assertOffClean(home: string): string[] {
  const bad: string[] = [];
  if (existsSync(join(home, ".opengate"))) bad.push("OFF home has a .opengate directory");
  const settings = join(home, ".claude", "settings.json");
  if (existsSync(settings) && /opengate|cli\.ts|open-gate/.test(readFileSync(settings, "utf8"))) bad.push("OFF settings.json mentions opengate");
  const cj = join(home, ".claude.json");
  if (existsSync(cj) && /opengate|open-gate/.test(readFileSync(cj, "utf8"))) bad.push("OFF .claude.json mentions opengate");
  if (existsSync(join(home, ".claude", "skills", "opengate"))) bad.push("OFF home has the opengate skill");
  for (const f of ["hooks.json", "config.toml", "AGENTS.md"]) {
    const p = join(home, ".codex", f);
    if (existsSync(p) && /opengate|open-gate|Golden Gate/i.test(readFileSync(p, "utf8"))) bad.push(`OFF .codex/${f} mentions opengate`);
  }
  return bad;
}

/**
 * ON means hooks, MCP and the brain are really there — an unwired ON arm would measure nothing.
 * Claude: settings.json hooks incl. the prompt hint + `.claude.json` MCP. Codex: hooks.json + the
 * MCP block in config.toml + the guidance in AGENTS.md (Codex runs a hook only after the operator
 * trusts it, so its hooks may stay inert — the report says so; the MCP path is what is wired).
 */
export function assertOnWired(home: string, ogHome: string, expectFacts: number, lane: "claude" | "codex" = "claude"): string[] {
  const bad: string[] = [];
  if (lane === "claude") {
    const settings = join(home, ".claude", "settings.json");
    if (!existsSync(settings)) bad.push("ON home has no .claude/settings.json");
    else {
      const s = readFileSync(settings, "utf8");
      if (!/"PreToolUse"/.test(s) || !/opengate|cli\.ts/.test(s)) bad.push("ON settings.json has no opengate hooks");
      if (!/--hint/.test(s)) bad.push("ON settings.json has no prompt hint");
    }
    const cj = join(home, ".claude.json");
    if (!existsSync(cj) || !/"opengate"/.test(readFileSync(cj, "utf8"))) bad.push("ON .claude.json has no opengate MCP server");
  } else {
    if (!existsSync(join(home, ".codex", "hooks.json"))) bad.push("ON home has no .codex/hooks.json");
    const cfg = join(home, ".codex", "config.toml");
    if (!existsSync(cfg) || !/\[mcp_servers\.opengate\]/.test(readFileSync(cfg, "utf8"))) bad.push("ON .codex/config.toml has no opengate MCP server");
    const agents = join(home, ".codex", "AGENTS.md");
    if (!existsSync(agents) || !/opengate|Golden Gate/i.test(readFileSync(agents, "utf8"))) bad.push("ON .codex/AGENTS.md has no opengate guidance");
  }
  if (!existsSync(join(ogHome, "ledger.db"))) bad.push("ON brain has no ledger.db");
  else if (expectFacts < 1) bad.push("ON arm seeded no facts");
  return bad;
}

export function listTaskFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => join(dir, f)) : [];
}

// ── statistics ───────────────────────────────────────────────────────────────

/** Wilson score interval for k successes in n trials. */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number; p: number } {
  if (n <= 0) return { lo: 0, hi: 1, p: NaN };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lo: Math.max(0, centre - half), hi: Math.min(1, centre + half), p };
}

/** Small deterministic PRNG so a reported interval can be reproduced from its seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Trial = { taskId: string; family: Family; arm: Arm; run: number; pass: boolean; tokens?: number | null; costUsd?: number | null; ms?: number | null; error?: string | null; guessable?: boolean; brainUse?: { promptHints?: number; recalls?: number } | null };

export type Lift = {
  tasks: number;
  /** Per-task mean rates, averaged over tasks (the same estimand as `lift`). */
  onRate: number | null; offRate: number | null;
  /** Pooled per TRIAL, ignoring the clustering by task: indicative only. */
  onWilson: { lo: number; hi: number } | null; offWilson: { lo: number; hi: number } | null;
  /** ON − OFF in percentage points; null when a task has no run in one arm. */
  lift: number | null; lo: number | null; hi: number | null;
  /** Why no interval is printed (too few tasks, or every task moved identically); null when there is one. */
  insufficient: string | null;
  /** Task level: tasks where ON beat OFF / lost / tied (paired tasks only). */
  taskLevel: { up: number; down: number; tie: number; upLower: number };
};

const mean = (a: number[]): number => a.reduce((s, v) => s + v, 0) / a.length;

/** Fewest paired tasks for which a bootstrap interval is printed at all. */
export const MIN_TASKS = 5;

/** One-sided 97.5% Clopper–Pearson lower bound for k successes in n (exact, no clustering model). */
export function exactLowerBound(k: number, n: number): number {
  if (n <= 0 || k <= 0) return 0;
  const tail = (p: number) => { // P(X >= k | p)
    let c = 1, acc = 0;
    for (let i = 0; i <= n; i++) {
      if (i >= k) acc += c * Math.pow(p, i) * Math.pow(1 - p, n - i);
      c = (c * (n - i)) / (i + 1);
    }
    return acc;
  };
  let lo = 0, hi = 1;
  for (let it = 0; it < 60; it++) { const mid = (lo + hi) / 2; if (tail(mid) < 0.025) lo = mid; else hi = mid; }
  return lo;
}

/**
 * ON − OFF in percentage points over one family, with a cluster bootstrap:
 * the runs of one task are not independent, so the TASK is resampled (paired —
 * a task keeps both of its arms), then its runs. Rates are PER-TASK MEANS averaged
 * over tasks, so the two rates and the lift are one estimand even when runs per
 * task differ. Trials that errored count as a failure for that arm (the caller
 * filters infrastructure errors BEFORE calling, and says so). With fewer than
 * MIN_TASKS paired tasks, or when every task moved by the same amount (a
 * zero-width bootstrap), no interval is printed: `insufficient` says why.
 */
export function liftOf(trials: Trial[], opts: { iters?: number; seed?: number } = {}): Lift {
  const iters = opts.iters ?? 4000;
  const byTask = new Map<string, { on: number[]; off: number[] }>();
  for (const t of trials) {
    const e = byTask.get(t.taskId) ?? { on: [], off: [] };
    e[t.arm].push(t.pass ? 1 : 0);
    byTask.set(t.taskId, e);
  }
  const all = [...byTask.values()];
  const paired = all.filter((e) => e.on.length && e.off.length);
  const pooled = (a: Arm) => {
    const xs = trials.filter((t) => t.arm === a);
    return { n: xs.length, k: xs.filter((t) => t.pass).length };
  };
  const on = pooled("on"), off = pooled("off");
  const w = (x: { n: number; k: number }) => (x.n ? wilson(x.k, x.n) : null);
  const taskMean = (a: Arm) => { const m = all.filter((e) => e[a].length).map((e) => mean(e[a])); return m.length ? mean(m) : null; };
  const diffs0 = paired.map((e) => mean(e.on) - mean(e.off));
  const up = diffs0.filter((d) => d > 1e-12).length, down = diffs0.filter((d) => d < -1e-12).length;
  const base: Lift = {
    tasks: paired.length,
    onRate: taskMean("on"), offRate: taskMean("off"),
    onWilson: w(on), offWilson: w(off),
    lift: null, lo: null, hi: null, insufficient: null,
    taskLevel: { up, down, tie: paired.length - up - down, upLower: exactLowerBound(up, paired.length) },
  };
  if (!paired.length) return base;
  const rate = (e: { on: number[]; off: number[] }) => [mean(e.on), mean(e.off)] as const;
  const point = mean(paired.map((e) => rate(e)[0] - rate(e)[1])) * 100;
  // Rates over paired tasks only, so rate difference == lift exactly.
  base.onRate = mean(paired.map((e) => mean(e.on)));
  base.offRate = mean(paired.map((e) => mean(e.off)));
  const zeroVar = diffs0.every((d) => Math.abs(d - diffs0[0]!) < 1e-12);
  if (paired.length < MIN_TASKS) return { ...base, lift: point, insufficient: `yalnız ${paired.length} görev (en az ${MIN_TASKS} gerekir)` };
  if (zeroVar) return { ...base, lift: point, insufficient: `${paired.length} görevin hepsi aynı miktarda değişti (bootstrap aralığı sıfır genişlikte olurdu)` };
  const rnd = mulberry32(opts.seed ?? 1);
  const draws: number[] = [];
  for (let i = 0; i < iters; i++) {
    const diffs: number[] = [];
    for (let j = 0; j < paired.length; j++) {
      const e = paired[Math.floor(rnd() * paired.length)]!;
      const pick = (xs: number[]) => mean(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]!));
      diffs.push(pick(e.on) - pick(e.off));
    }
    draws.push(mean(diffs) * 100);
  }
  draws.sort((a, b) => a - b);
  const q = (p: number) => draws[Math.min(draws.length - 1, Math.max(0, Math.floor(p * draws.length)))]!;
  return { ...base, lift: point, lo: q(0.025), hi: q(0.975) };
}

/** What the data allows saying — nothing more. */
export function verdictTr(l: Lift): string {
  if (l.lift === null) return "yetersiz veri: her görevin iki kolda da en az bir koşusu olmalı";
  const pp = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
  if (l.insufficient || l.lo === null || l.hi === null) {
    const t = l.taskLevel;
    return `yetersiz veri: ${l.insufficient ?? "aralık yok"}; nokta tahmini ${pp(l.lift)} puan, görev düzeyinde ON>OFF ${t.up}/${l.tasks} görevde, OFF>ON ${t.down}, eşit ${t.tie} (aralık YOK; ON>OFF oranı için kesin %95 tek yönlü alt sınır %${(t.upLower * 100).toFixed(0)})`;
  }
  const span = `${pp(l.lift)} puan [%95: ${pp(l.lo)}, ${pp(l.hi)}]`;
  if (l.lo > 0) return `beyin AÇIKKEN daha iyi: ${span}`;
  if (l.hi < 0) return `beyin AÇIKKEN daha KÖTÜ (olumsuz sonuç): ${span}`;
  return `fark kanıtlanamadı: ${span} — aralık 0'ı içeriyor`;
}

/** Quota/credit exhaustion in tool output. Codex and omp have exited 0 on it, so the exit code is not consulted. */
export function quotaText(out: string): boolean {
  return /out of credits|usage limit|rate[\s_-]?limit|quota/i.test(out);
}

/** ON trials in which the agent actually got the brain (a prompt hint delivered or a recall made). */
export function brainUsage(trials: Trial[]): { used: number; total: number } {
  const on = trials.filter((t) => t.arm === "on");
  return { used: on.filter((t) => ((t.brainUse?.promptHints ?? 0) + (t.brainUse?.recalls ?? 0)) > 0).length, total: on.length };
}

// ── price and budget ─────────────────────────────────────────────────────────

/** USD per agent call, by model family. ESTIMATES, not measurements: the only receipts on the dev machine are 42 claude-CLI haiku distillations at ~$0.37/call (a different workload). */
export const PRICE_PER_CALL: Record<string, number> = { haiku: 0.4, sonnet: 1.2, opus: 4 };

export function priceFor(model: string | null | undefined, override: number | undefined): number {
  if (override !== undefined) return override;
  const m = (model ?? "").toLowerCase();
  for (const [k, v] of Object.entries(PRICE_PER_CALL)) if (m.includes(k)) return v;
  throw new Error(`no price for model '${model}': pass --price-per-call <usd>`);
}

/** Each call is capped by --max-budget-usd 1: the most a matrix of N calls can ever cost. */
export function ceilingUsd(calls: number, perCallCap = 1): number {
  return calls * perCallCap;
}

// ── attrition bounds (NB-001) ────────────────────────────────────────────────

/** One cell of the plan: what was meant to run, whether or not it did. */
export type Planned = { taskId: string; family: Family; arm: Arm; run: number };

export type Attrition = {
  /** Planned (task, arm, run) cells, and how many of them have a scored trial. */
  planned: number; scored: number; missing: number;
  /**
   * ON − OFF in percentage points over EVERY planned task: each missing cell is a pass in one bound and a
   * failure in the other, so the range assumes nothing about why a run is missing (an infrastructure error,
   * a quota stop, a crash). Null when no task was planned in both arms.
   */
  lo: number | null; hi: number | null;
};

/**
 * The point lift is computed over the trials that were scored; a run that never ran (infrastructure error,
 * quota stop) is left out of it, which is selected evidence. This says how far the missing runs could move it.
 * With nothing missing, lo == hi == the per-task-mean lift over the planned tasks.
 */
export function attritionBounds(planned: Planned[], scored: Trial[]): Attrition {
  const cell = (t: { taskId: string; arm: Arm; run: number }) => `${t.taskId}\u0000${t.arm}\u0000${t.run}`;
  const pass = new Map<string, boolean>();
  for (const t of scored) pass.set(cell(t), t.pass);
  const tasks = new Map<string, Record<Arm, { s: number; m: number; r: number }>>();
  let hit = 0;
  for (const p of planned) {
    const e = tasks.get(p.taskId) ?? { on: { s: 0, m: 0, r: 0 }, off: { s: 0, m: 0, r: 0 } };
    const a = e[p.arm];
    a.r++;
    const got = pass.get(cell(p));
    if (got === undefined) a.m++;
    else { hit++; if (got) a.s++; }
    tasks.set(p.taskId, e);
  }
  const both = [...tasks.values()].filter((e) => e.on.r && e.off.r);
  const base = { planned: planned.length, scored: hit, missing: planned.length - hit };
  if (!both.length) return { ...base, lo: null, hi: null };
  const lo = mean(both.map((e) => e.on.s / e.on.r - (e.off.s + e.off.m) / e.off.r)) * 100;
  const hi = mean(both.map((e) => (e.on.s + e.on.m) / e.on.r - e.off.s / e.off.r)) * 100;
  return { ...base, lo, hi };
}

// ── claim admission (NB-003) ─────────────────────────────────────────────────

export type Obligation = { id: string; ok: boolean; why: string };
/** `certified`: every obligation holds — the family's verdict may support a claim. Otherwise it is diagnostic only. */
export type ClaimAdmission = { certified: boolean; obligations: Obligation[] };
export type RunMeta = { stoppedByQuota?: boolean; fatal?: string | null; distractors?: number; stamp?: { code?: { head?: string | null; dirty?: boolean | null } } | null };

/**
 * What a number must have before docs, a release note or a post may cite it (docs/measurement.md: measure, don't
 * claim). A point estimate is always printed; this only says whether it is evidence. Each obligation is a fact
 * read from the run itself, never a judgment.
 */
export function admitClaim(meta: RunMeta, r: FamilyReport): ClaimAdmission {
  const a = r.attrition;
  const code = meta.stamp?.code;
  const ob: Obligation[] = [
    { id: "complete", ok: !!a && a.missing === 0, why: !a ? "plan kaydı yok (eksik koşu sınırı hesaplanamadı)" : a.missing ? `${a.missing}/${a.planned} planlı koşu puansız` : `${a.planned}/${a.planned} planlı koşu puanlandı` },
    { id: "uninterrupted", ok: !meta.stoppedByQuota && !meta.fatal, why: meta.stoppedByQuota ? "kota/kredi hatasıyla kesildi" : meta.fatal ? "hatayla kesildi" : "kesintisiz" },
    { id: "interval", ok: r.lift.lo !== null && r.lift.hi !== null, why: r.lift.lo !== null ? `${r.lift.tasks} eşli görev, görev-kümelemeli aralık var` : (r.lift.insufficient ?? "aralık yok") },
    { id: "brain-used", ok: r.brain.total > 0 && r.brain.used / r.brain.total >= 0.5, why: `beyin ${r.brain.used}/${r.brain.total} ON koşusunda kullanıldı (en az yarısı gerekir)` },
    { id: "real-brain", ok: (meta.distractors ?? 0) > 0, why: (meta.distractors ?? 0) > 0 ? `${meta.distractors} çeldirici olgu` : "oyuncak beyin (çeldirici yok)" },
    { id: "identity", ok: !!code?.head && code.dirty === false, why: !code?.head ? "ölçüm damgası / kod kimliği yok" : code.dirty ? `kirli ağaç (${code.head.slice(0, 9)}+değişiklik) — ölçülen kod yeniden üretilemez` : `kod ${code.head.slice(0, 9)}, temiz ağaç` },
  ];
  return { certified: ob.every((o) => o.ok), obligations: ob };
}

// ── multiplicity (NB-004) ────────────────────────────────────────────────────

/** Every declared family is one hypothesis, tested or not: a family that could not be tested keeps p = 1, so missing data never shrinks the correction. */
export const FAMILIES = ["derivable", "conflict", "stale"] as const satisfies readonly Family[];
export const ALPHA = 0.05;
/** Up to this many tasks the sign-flip test enumerates every flip exactly. */
const EXACT_FLIP_TASKS = 16;

/** Per-task ON − OFF of the per-task mean rates, paired tasks only. */
export function taskDiffs(trials: Trial[]): { taskId: string; d: number }[] {
  const by = new Map<string, { on: number[]; off: number[] }>();
  for (const t of trials) { const e = by.get(t.taskId) ?? { on: [], off: [] }; e[t.arm].push(t.pass ? 1 : 0); by.set(t.taskId, e); }
  return [...by.entries()].filter(([, e]) => e.on.length && e.off.length).sort(([a], [b]) => a.localeCompare(b)).map(([taskId, e]) => ({ taskId, d: mean(e.on) - mean(e.off) }));
}

/**
 * Two-sided paired sign-flip test on per-task differences: under "the brain does nothing" each task's
 * ON/OFF labels are exchangeable, so each difference is as likely negated. Exact up to 16 tasks, else a
 * seeded Monte Carlo with the +1 correction (never p = 0). `minP` is the smallest p this many tasks can
 * produce at all — with 5 tasks it is 1/16, so no verdict can pass α = 0.05 whatever the data.
 */
export function signFlipP(diffs: number[], opts: { iters?: number; seed?: number } = {}): { p: number; minP: number } {
  const n = diffs.length;
  if (!n) return { p: 1, minP: 1 };
  const obs = Math.abs(diffs.reduce((a, b) => a + b, 0)) - 1e-12;
  const nonzero = diffs.filter((d) => Math.abs(d) > 1e-12).length;
  const minP = nonzero ? Math.min(1, 2 / 2 ** nonzero) : 1;
  if (n <= EXACT_FLIP_TASKS) {
    let hit = 0;
    for (let mask = 0; mask < 2 ** n; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += mask & (1 << i) ? -diffs[i]! : diffs[i]!;
      if (Math.abs(sum) >= obs) hit++;
    }
    return { p: hit / 2 ** n, minP };
  }
  const iters = opts.iters ?? 20000;
  const rnd = mulberry32(opts.seed ?? 1);
  let hit = 0;
  for (let it = 0; it < iters; it++) {
    let sum = 0;
    for (const d of diffs) sum += rnd() < 0.5 ? -d : d;
    if (Math.abs(sum) >= obs) hit++;
  }
  return { p: (hit + 1) / (iters + 1), minP: Math.max(minP, 1 / (iters + 1)) };
}

/** Holm step-down adjusted p-values, in the input order. */
export function holm(ps: number[]): number[] {
  const m = ps.length;
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adj = new Array<number>(m);
  let run = 0;
  order.forEach(({ p, i }, k) => { run = Math.max(run, Math.min(1, (m - k) * p)); adj[i] = run; });
  return adj;
}

export type Multiplicity = {
  p: number; pAdj: number; minP: number; family: number;
  verdict: "helps" | "harms" | "inconclusive" | "untestable";
  /** The task whose removal moves the family most; null under two tasks. */
  influence: { taskId: string; liftWithout: number; pWithout: number; flipsSign: boolean } | null;
};

/** One task removed at a time: does the family's direction rest on a single task? */
function influenceOf(diffs: { taskId: string; d: number }[], opts: { iters?: number; seed?: number }): Multiplicity["influence"] {
  if (diffs.length < 2) return null;
  const full = mean(diffs.map((x) => x.d));
  let best: Multiplicity["influence"] = null;
  for (const drop of diffs) {
    const rest = diffs.filter((x) => x !== drop).map((x) => x.d);
    const liftWithout = mean(rest) * 100;
    const pWithout = signFlipP(rest, opts).p;
    const flipsSign = Math.sign(liftWithout) !== Math.sign(full) && Math.abs(full) > 1e-12;
    if (!best || Math.abs(liftWithout - full * 100) > Math.abs(best.liftWithout - full * 100)) best = { taskId: drop.taskId, liftWithout, pWithout, flipsSign };
  }
  return best;
}

export function multiplicityOf(byFamily: Map<Family, Trial[]>, opts: { iters?: number; seed?: number } = {}): Map<Family, Multiplicity> {
  const tests = FAMILIES.map((f) => {
    const diffs = taskDiffs(byFamily.get(f) ?? []);
    const testable = diffs.length >= MIN_TASKS;
    const flip = signFlipP(diffs.map((x) => x.d), opts);
    const t = testable ? flip : { p: 1, minP: flip.minP };
    return { f, diffs, testable, ...t, lift: diffs.length ? mean(diffs.map((x) => x.d)) : 0 };
  });
  const adj = holm(tests.map((t) => t.p));
  const out = new Map<Family, Multiplicity>();
  tests.forEach((t, i) => {
    const reachable = t.testable && t.minP * FAMILIES.length <= ALPHA;
    const verdict = !reachable ? "untestable" : adj[i]! <= ALPHA ? (t.lift > 0 ? "helps" : "harms") : "inconclusive";
    out.set(t.f, { p: t.p, pAdj: adj[i]!, minP: t.minP, family: FAMILIES.length, verdict, influence: influenceOf(t.diffs, opts) });
  });
  return out;
}

export type FamilyReport = { family: Family; lift: Lift; verdict: string; perTask: { taskId: string; on: string; off: string; guessable: boolean }[]; brain: { used: number; total: number }; noGuess: { lift: Lift; verdict: string } | null; usage: Record<Arm, { calls: number; tokens: number | null; costUsd: number | null; ms: number | null }>; attrition: Attrition | null; admission?: ClaimAdmission; multiplicity?: Multiplicity };

export function reportOf(trials: Trial[], opts: { iters?: number; seed?: number; planned?: Planned[] } = {}): FamilyReport[] {
  const out: FamilyReport[] = [];
  for (const family of FAMILIES) {
    const ts = trials.filter((t) => t.family === family);
    if (!ts.length) continue;
    const lift = liftOf(ts, opts);
    const ids = [...new Set(ts.map((t) => t.taskId))].sort();
    const frac = (id: string, a: Arm) => {
      const r = ts.filter((t) => t.taskId === id && t.arm === a);
      return r.length ? `${r.filter((t) => t.pass).length}/${r.length}` : "—";
    };
    const sum = (a: Arm, f: (t: Trial) => number | null | undefined) => {
      const v = ts.filter((t) => t.arm === a).map(f).filter((x): x is number => typeof x === "number");
      return v.length ? v.reduce((s, x) => s + x, 0) : null;
    };
    const usage = (a: Arm) => ({ calls: ts.filter((t) => t.arm === a).length, tokens: sum(a, (t) => t.tokens), costUsd: sum(a, (t) => t.costUsd), ms: sum(a, (t) => t.ms) });
    const guess = new Set(ts.filter((t) => t.guessable).map((t) => t.taskId));
    const rest = ts.filter((t) => !guess.has(t.taskId));
    const noGuess = guess.size && rest.length ? (() => { const l = liftOf(rest, opts); return { lift: l, verdict: verdictTr(l) }; })() : null;
    const attrition = opts.planned ? attritionBounds(opts.planned.filter((p) => p.family === family), ts) : null;
    out.push({ family, lift, verdict: verdictTr(lift), perTask: ids.map((id) => ({ taskId: id, on: frac(id, "on"), off: frac(id, "off"), guessable: guess.has(id) })), brain: brainUsage(ts), noGuess, usage: { on: usage("on"), off: usage("off") }, attrition });
  }
  const mult = multiplicityOf(new Map(FAMILIES.map((f) => [f, trials.filter((t) => t.family === f)])), opts);
  for (const r of out) r.multiplicity = mult.get(r.family);
  return out;
}

const MULT_TR: Record<Multiplicity["verdict"], string> = {
  helps: "beyin AÇIKKEN daha iyi",
  harms: "beyin AÇIKKEN daha KÖTÜ",
  inconclusive: "kanıtlanamadı",
  untestable: "sınanamaz",
};

export function multiplicityTr(m: Multiplicity, tasks: number): string {
  const f = (p: number) => (p < 0.001 ? "<0,001" : p.toFixed(3).replace(".", ","));
  const head = `çoklu karşılaştırma (Holm, ${m.family} aile, α ${String(ALPHA).replace(".", ",")}): **${MULT_TR[m.verdict]}** · işaret-çevirme p ${f(m.p)} → düzeltilmiş ${f(m.pAdj)}`;
  const why = m.verdict === "untestable" ? ` — ${tasks} görevle ulaşılabilecek en küçük p ${f(m.minP)}; ${m.family} aileyle düzeltilince α'nın altına inemez, hangi sonuç çıkarsa çıksın` : "";
  const inf = m.influence ? ` · en etkili görev \`${m.influence.taskId}\`: çıkarılınca lift ${m.influence.liftWithout >= 0 ? "+" : ""}${m.influence.liftWithout.toFixed(1)} puan, p ${f(m.influence.pWithout)}${m.influence.flipsSign ? " — **yön tek göreve dayanıyor**" : ""}` : "";
  return head + why + inf;
}

const pct = (v: number | null) => (v === null ? "—" : `%${(v * 100).toFixed(0)}`);

export function renderSummaryTr(meta: { lane: string; model: string; runs: number; seed: number }, reports: FamilyReport[]): string {
  const L: string[] = [];
  L.push(`# D5 ablasyon özeti`, ``, `şerit \`${meta.lane}\` · model \`${meta.model}\` · görev başına ${meta.runs} koşu/kol · bootstrap tohumu ${meta.seed}`, ``);
  L.push(`> Aileler AYRI raporlanır, birleştirilmez. Oranlar görev başına ortalamaların ortalamasıdır (koşu sayısı eşitsiz olsa da lift ile aynı büyüklük); Wilson aralıkları KOŞU başına ve görev kümelemesini yok sayar — yalnız gösterge. Bootstrap aralığı görev-kümelemelidir; az görevde ya da tüm görevler aynı yöne/miktara gittiğinde aralık YAZILMAZ ("yetersiz veri").`, ``);
  L.push(`> Sınırlar: çatışma görevlerinin bir kısmı beyinsiz de tahmin edilebilir (\`guessable\` etiketli, ayrı satırda); "bayat beyin" ailesi beynin ZARAR verebildiği durumu ölçer; dış harness kancaları (codex) güvenilmeyebilir — beynin gerçekten kullanıldığı aşağıdaki satırdan okunur.`, ``);
  for (const r of reports) {
    const name = r.family === "conflict" ? "ÇATIŞMA (doğru değer yalnız beyinde)" : r.family === "stale" ? "BAYAT BEYİN (cevap repoda, beyindeki olgu YANLIŞ — zarar ölçülür)" : "TÜRETİLEBİLİR (cevap repoda)";
    L.push(`## ${name}`, ``, `- görev: ${r.lift.tasks} · ON geçme (görev ortalaması) ${pct(r.lift.onRate)} · OFF geçme ${pct(r.lift.offRate)}${r.lift.onWilson && r.lift.offWilson ? ` · koşu başına Wilson (kümelemeyi yok sayar): ON ${pct(r.lift.onWilson.lo)}–${pct(r.lift.onWilson.hi)}, OFF ${pct(r.lift.offWilson.lo)}–${pct(r.lift.offWilson.hi)}` : ""}`);
    const b = r.brain;
    L.push(`- beyin kullanıldı: ${b.used}/${b.total} ON koşusunda (kanca ipucu ya da recall)${b.total && b.used / b.total < 0.5 ? " — **ON KOLU ÇOĞUNLUKLA ATIL: bu ailede 'fark yok' sonucu beynin işe yaramadığı anlamına GELMEZ, hiç kullanılmadı**" : ""}`);
    L.push(`- **hüküm: ${r.verdict}**`);
    if (r.multiplicity) L.push(`- ${multiplicityTr(r.multiplicity, r.lift.tasks)}`);
    const a = r.attrition;
    if (a && a.missing === 0) L.push(`- eksik koşu yok: ${a.planned}/${a.planned} planlı koşu puanlandı`);
    else if (a && a.lo !== null && a.hi !== null) {
      const pp = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
      const flips = a.lo <= 0 && a.hi >= 0 && r.lift.lo !== null && r.lift.hi !== null && (r.lift.lo > 0 || r.lift.hi < 0);
      L.push(`- eksik koşu sınırı: ${a.planned} planlı koşunun ${a.missing}'i puansız → lift [${pp(a.lo)}, ${pp(a.hi)}] puan (eksikler iki yöne de sayıldı, varsayım yok)${flips ? " — **eksik koşular hükmü çevirebilir**" : ""}`);
    }
    if (r.admission) {
      const miss = r.admission.obligations.filter((o) => !o.ok);
      L.push(r.admission.certified ? `- iddia kabulü: **SERTİFİKALI** (${r.admission.obligations.length}/${r.admission.obligations.length} yükümlülük)` : `- iddia kabulü: **TANISAL — iddia dayanağı DEĞİL** · eksik: ${miss.map((o) => `${o.id} (${o.why})`).join("; ")}`);
    }
    if (r.noGuess) L.push(`- tahmin edilemeyen görevlerle sınırlı (\`guessable\` hariç): ${r.noGuess.verdict}`);
    L.push(``, `| görev | ON | OFF |`, `|---|---|---|`);
    for (const p of r.perTask) L.push(`| ${p.taskId}${p.guessable ? " (guessable)" : ""} | ${p.on} | ${p.off} |`);
    L.push(``, `| kol | çağrı | jeton | USD | süre (s) |`, `|---|---|---|---|---|`);
    for (const a of ["on", "off"] as const) {
      const u = r.usage[a];
      L.push(`| ${a.toUpperCase()} | ${u.calls} | ${u.tokens === null ? "—" : u.tokens} | ${u.costUsd === null ? "—" : u.costUsd.toFixed(4)} | ${u.ms === null ? "—" : (u.ms / 1000).toFixed(1)} |`);
    }
    L.push(``);
  }
  return L.join("\n");
}

// ── cost estimate ────────────────────────────────────────────────────────────

export type Typical = { tokens: number; costUsd: number | null; source: "ledger" | "default" };

/** Typical tokens/cost per call: the ledger's lane receipts when there are any, else a labelled default. */
export function typicalPerCall(spend: { lane: string; runs: number; tokens: number | null; costUsd: number | null }[], lane: string, fallback: { tokens: number; costUsd: number | null }): Typical {
  const row = spend.find((s) => s.lane === lane);
  if (row && row.runs > 0 && row.tokens !== null) return { tokens: Math.round(row.tokens / row.runs), costUsd: row.costUsd !== null ? row.costUsd / row.runs : null, source: "ledger" };
  return { ...fallback, source: "default" };
}

export function matrixOf(taskIds: string[], runs: number): { taskId: string; arm: Arm; run: number }[] {
  const m: { taskId: string; arm: Arm; run: number }[] = [];
  for (const taskId of taskIds) for (let run = 1; run <= runs; run++) for (const arm of ["on", "off"] as const) m.push({ taskId, arm, run });
  return m;
}

export function estimateCost(calls: number, t: Typical): { calls: number; tokens: number; costUsd: number | null } {
  return { calls, tokens: calls * t.tokens, costUsd: t.costUsd === null ? null : calls * t.costUsd };
}

export function tmpRoot(prefix = "og-ablation-"): string {
  return realpathSync(mkdirSyncRet(join(tmpdir(), `${prefix}${process.pid}-${Date.now().toString(36)}`)));
}
function mkdirSyncRet(p: string): string { mkdirSync(p, { recursive: true }); return p; }
