import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { hintUsage, type HintUsage } from "./hint-usage.ts";
import { KEEP_MIN_PCT, MIN_SAMPLE_DEFAULT, hintVerdict, renderHintVerdict, type HintVerdict } from "./hint-verdict.ts";
import { rmTree } from "./fs.testkit.ts";

/** A HintUsage with only the numbers the verdict reads. */
function usage(o: { prompts?: number; factHints?: number; pointerHints?: number; pulled?: number; echoed?: number; noTrace?: number; cannotTell?: number; pointerTurns?: number; pointerRecalled?: number }): HintUsage {
  const pulled = o.pulled ?? 0, echoed = o.echoed ?? 0, noTrace = o.noTrace ?? 0, cannotTell = o.cannotTell ?? 0;
  return {
    prompts: o.prompts ?? 0,
    hints: { pointer: o.pointerHints ?? 0, facts: o.factHints ?? 0, sessions: 1 },
    pointer: { turns: o.pointerTurns ?? 0, recalled: o.pointerRecalled ?? 0 },
    facts: { handed: pulled + echoed + noTrace + cannotTell, pulled, echoed, noTrace, cannotTell },
    missed: { pulls: 0, facts: 0, hintSpoke: 0, hintSilent: 0, outsideTurn: 0, top: [] },
    unreadable: 0,
  };
}

test("hint verdict: the plan's rule is 10 % and the sample floor is 30", () => {
  assert.equal(KEEP_MIN_PCT, 10);
  assert.equal(MIN_SAMPLE_DEFAULT, 30);
});

test("hint verdict: at or above 10 % visibly used keeps the hint; under it recommends default off", () => {
  const keep = hintVerdict(usage({ prompts: 200, factHints: 40, pulled: 2, echoed: 2, noTrace: 36 }));
  assert.equal(keep.decision, "KEEP");
  assert.deepEqual(keep.usage, { used: 4, measurable: 40, pct: 10, cannotTell: 0 });
  assert.deepEqual(keep.visible, { prompts: 200, hinted: 40, pct: 20 });
  assert.match(keep.reason, /4 of 40 .*keep the hint on by default/);

  const off = hintVerdict(usage({ prompts: 200, factHints: 40, echoed: 3, noTrace: 37 }));
  assert.equal(off.decision, "RECOMMEND_DEFAULT_OFF");
  assert.equal(off.usage.pct, 7.5);
  assert.match(off.reason, /3 of 40 .*under 10 %.*off by default/);

  assert.equal(hintVerdict(usage({ factHints: 30, noTrace: 30 })).decision, "RECOMMEND_DEFAULT_OFF", "zero use on a full sample");
});

test("hint verdict: the threshold is compared exactly, not on the rounded percentage", () => {
  // 229 of 2300 is 9.957 %, which rounds to ~10 %: still under the rule.
  const v = hintVerdict(usage({ factHints: 2300, echoed: 229, noTrace: 2071 }));
  assert.equal(v.usage.pct, 10);
  assert.equal(v.decision, "RECOMMEND_DEFAULT_OFF");
  assert.equal(hintVerdict(usage({ factHints: 2300, echoed: 230, noTrace: 2070 })).decision, "KEEP");
});

test("hint verdict: cannot-tell facts are on neither side; a small sample gets no verdict", () => {
  // 500 handed, but only 12 could show use: no verdict, however good 4 of 12 looks.
  const v = hintVerdict(usage({ prompts: 900, factHints: 200, echoed: 4, noTrace: 8, cannotTell: 488 }));
  assert.equal(v.decision, "INSUFFICIENT_DATA");
  assert.deepEqual(v.usage, { used: 4, measurable: 12, pct: 33.3, cannotTell: 488 });
  assert.match(v.reason, /12 measurable handing\(s\), under the 30 needed/);
  // The floor is the caller's to lower, and then the same numbers do get judged.
  assert.equal(hintVerdict(usage({ factHints: 200, echoed: 4, noTrace: 8, cannotTell: 488 }), { minSample: 12 }).decision, "KEEP");
  assert.equal(hintVerdict(usage({ factHints: 200, echoed: 4, noTrace: 8 }), { minSample: 0 }).rule.minSample, 1);
});

test("hint verdict: no hint at all is insufficient data with its own reason, and percentages without a base are null", () => {
  const v = hintVerdict(usage({ prompts: 50 }));
  assert.equal(v.decision, "INSUFFICIENT_DATA");
  assert.match(v.reason, /no hint was handed/);
  assert.deepEqual(v.visible, { prompts: 50, hinted: 0, pct: 0 });
  assert.equal(v.usage.pct, null);
  assert.equal(hintVerdict(usage({})).visible.pct, null);
});

test("hint verdict: pointer turns count as units, used when the agent recalled in them", () => {
  const v = hintVerdict(usage({ prompts: 100, pointerHints: 30, pointerTurns: 30, pointerRecalled: 6 }));
  assert.deepEqual(v.usage, { used: 6, measurable: 30, pct: 20, cannotTell: 0 });
  assert.equal(v.decision, "KEEP");
  const mixed = hintVerdict(usage({ factHints: 20, pulled: 1, noTrace: 19, pointerHints: 20, pointerTurns: 20, pointerRecalled: 1 }));
  assert.deepEqual([mixed.usage.used, mixed.usage.measurable, mixed.decision], [2, 40, "RECOMMEND_DEFAULT_OFF"]);
});

test("hint verdict: the text names the rule, both rates and the decision; the off-switch appears only when recommended", () => {
  const off = renderHintVerdict(hintVerdict(usage({ prompts: 400, factHints: 60, echoed: 1, noTrace: 59 })), 30);
  assert.match(off, /Verdict — last 30 days \(rule: visible usage >= 10% keeps the hint on by default; at least 30 measurable handings\)/);
  assert.match(off, /the hint spoke on 60 of 400 prompt\(s\) \(~15%\)/);
  assert.match(off, /1 of 60 measurable handing\(s\) visibly used \(~1\.7%\)/);
  assert.match(off, /RECOMMEND_DEFAULT_OFF/);
  assert.match(off, /opengate init --no-hint/);
  assert.match(off, /A recommendation only: nothing was changed/);
  const keep = renderHintVerdict(hintVerdict(usage({ prompts: 400, factHints: 60, echoed: 9, noTrace: 51 })), 30);
  assert.match(keep, /KEEP/);
  assert.doesNotMatch(keep, /--no-hint/);
  const none = renderHintVerdict(hintVerdict(usage({})), 30);
  assert.match(none, /INSUFFICIENT_DATA/);
  assert.match(none, /0 of 0 prompt\(s\) \(—\)/);
});

test("hint usage counts the prompts of the window, hinted or not", () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), "og-hintverdict-")), "ledger.db"));
  const ev = (s: string, eventType: string, payload: unknown, agent = "claude-code") => ledger.append({ agent, sessionId: s, eventType, payload }).id;
  const p = ev("s1", "UserPromptSubmit", { prompt: "one" });
  ev("s1", "PromptHint", { prompt: p, facts: 2, terms: ["x"] }, "opengate");
  ev("s1", "UserPromptSubmit", { prompt: "two" });
  ev("s2", "UserPromptSubmit", { prompt: "three" });
  const u = hintUsage(ledger.scanAll(), () => null);
  assert.equal(u.prompts, 3);
  assert.deepEqual(hintVerdict(u).visible, { prompts: 3, hinted: 1, pct: 33.3 });
  ledger.close();
});

/** Every file under a directory with its content hash. The ledger file itself is compared by its events (opening it may checkpoint its WAL). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    if (/^ledger\.db(-wal|-shm)?$/.test(name)) { out[name.replace(/-(wal|shm)$/, "")] = "ledger"; continue; }
    if (name === "compile-cache") continue;
    out[name] = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
  }
  return out;
}

test("`opengate hint --usage --days 30`: the verdict is printed and in --json, and the command changes nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "og-hintverdict-cli-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    const ledger = new Ledger(join(og, "ledger.db"));
    const seed = ledger.append({ agent: "t", sessionId: "seed", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/x" } } });
    const store = new MemoryStore(ledger);
    const used = store.add({ kind: "fact", content: "The policy.json file supports a factGrade configuration.", scope: "/repo", confidence: 0.8, sourceEventIds: [seed.id] }).id;
    const unused = store.add({ kind: "fact", content: "Deploys go through ops/shop-deploy.sh, never a mirror sync.", scope: "/repo", confidence: 0.8, sourceEventIds: [seed.id] }).id;
    // Four hinted turns, each handing both facts and followed by a tool call; the agent echoes one fact once.
    for (let i = 0; i < 4; i++) {
      const s = `s${i}`;
      const p = ledger.append({ agent: "claude-code", sessionId: s, eventType: "UserPromptSubmit", payload: { prompt: `question ${i}` } }).id;
      ledger.append({ agent: "opengate", sessionId: s, eventType: "PromptHint", payload: { prompt: p, mode: "facts", facts: 2, returned: [used, unused], terms: ["x"], tokens: 40 } });
      ledger.append({ agent: "claude-code", sessionId: s, eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: i === 0 ? "/repo/policy.json" : "/repo/README.md" } } });
    }
    ledger.append({ agent: "claude-code", sessionId: "quiet", eventType: "UserPromptSubmit", payload: { prompt: "no hint here" } });
    const lastId = ledger.lastId();
    ledger.close();
    // A home policy the command must leave exactly as it is.
    writeFileSync(join(og, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [] }, null, 2) + "\n");
    const before = snapshot(og);

    const env = { ...process.env, HOME: home, OPENGATE_HOME: og, OPENGATE_NO_UPDATE_CHECK: "1" };
    const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "hint", "--usage", ...args], { env, encoding: "utf8" });

    const j = run("--days", "30", "--json");
    assert.equal(j.status, 0, j.stderr);
    const out = JSON.parse(j.stdout) as HintUsage & { days: number; verdict: HintVerdict };
    assert.equal(out.days, 30);
    assert.equal(out.prompts, 5);
    assert.deepEqual(out.verdict.usage, { used: 1, measurable: 8, pct: 12.5, cannotTell: 0 });
    assert.deepEqual(out.verdict.visible, { prompts: 5, hinted: 4, pct: 80 });
    assert.equal(out.verdict.decision, "INSUFFICIENT_DATA", "8 measurable handings are under the default floor of 30");

    const text = run("--days", "30", "--min-sample", "8");
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Prompt hint usage — last 30 days/);
    assert.match(text.stdout, /Verdict — last 30 days/);
    assert.match(text.stdout, /KEEP\s+visibly used 1 of 8/);

    assert.equal(run("--min-sample", "0").status, 2);
    assert.equal(run("--min-sample", "many").status, 2);

    // Nothing changed: the policy file is byte-identical, the ledger holds the same events, no file appeared.
    assert.deepEqual(snapshot(og), before);
    const after = new Ledger(join(og, "ledger.db"));
    assert.equal(after.lastId(), lastId);
    after.close();
  } finally {
    rmTree(home);
  }
});
