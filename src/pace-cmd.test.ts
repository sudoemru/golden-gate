import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { cmdPace, paceStatusLine, paceTick, type PaceCtx } from "./pace-cmd.ts";
import { envPath, readState } from "./pace-apply.ts";
import { readSnapshots } from "./pace-data.ts";

const HOUR = 3_600_000;
// Sunday 2026-12-20 00:00 UTC.
const NOW = Date.UTC(2026, 11, 20, 0, 0);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

type Rig = { home: string; cwd: string; codexRoot: string; lines: string[]; errs: string[]; ctx: (now?: number) => PaceCtx; events: (type: string) => Array<Record<string, unknown>> };

/** An isolated home, an empty Codex directory and a project directory: nothing here can reach the real ones. */
function rig(pace?: unknown): Rig {
  const home = mkdtempSync(join(tmpdir(), "og-pace-cmd-"));
  const cwd = mkdtempSync(join(tmpdir(), "og-pace-cwd-"));
  const codexRoot = mkdtempSync(join(tmpdir(), "og-pace-codex-"));
  if (pace !== undefined) writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], pace }));
  const lines: string[] = [];
  const errs: string[] = [];
  return {
    home, cwd, codexRoot, lines, errs,
    ctx: (now = NOW) => ({ home, now, cwd, codexRoot, actor: "operator", session: "s1", out: (l) => lines.push(l), err: (l) => errs.push(l) }),
    events: (type) => {
      const ledger = new Ledger(join(home, "ledger.db"));
      try { return ledger.ofTypeAfter(type, 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>); } finally { ledger.close(); }
    },
  };
}

function codexLog(root: string, at: number, weekly: number, fiveHour: number, weeklyReset: number): void {
  const day = join(root, "sessions", "2026", "12", "20");
  mkdirSync(day, { recursive: true });
  const line = {
    timestamp: new Date(at).toISOString(), type: "event_msg",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: fiveHour, window_minutes: 300, resets_at: Math.floor((at + 2 * HOUR) / 1000) }, secondary: { used_percent: weekly, window_minutes: 10080, resets_at: Math.floor(weeklyReset / 1000) } } },
  };
  writeFileSync(join(day, `rollout-${at}.jsonl`), JSON.stringify(line) + "\n");
}

test("off by default: the tick does nothing at all and `pace` only shows what it would recommend", async () => {
  const r = rig({ enabled: false, timezone: "UTC" });
  assert.equal(paceTick(r.ctx()), null);
  assert.deepEqual(readdirSync(r.home), ["policy.json"], "nothing was written to the home");
  assert.equal(paceTick(rig().ctx()), null, "no policy file at all is off too");
  assert.equal(paceStatusLine(r.home, NOW), "pace: off");

  assert.equal(await cmdPace(["set", "claude", "--used", "80", "--resets", "tue 00:00"], r.ctx()), 0);
  assert.ok(r.lines.some((l) => /claude: conserve → effort medium/.test(l)), r.lines.join("\n"));
  assert.ok(r.lines.some((l) => /ceiling reached .* — tavana \d\d\.\d\d \d\d:\d\d varılır/.test(l)), "medium cannot be sustained: the ceiling date is said");
  assert.ok(r.lines.some((l) => /pace is off/.test(l)));
  assert.ok(!existsSync(envPath(r.home)), "off: no env.sh");
  assert.equal(r.events("PaceChanged").length, 0, "off: no mode receipts");
  assert.equal(r.events("PaceSet").length, 1, "the typed-in number is receipted either way");
  assert.equal(paceTick(r.ctx()), null);

  r.lines.length = 0;
  assert.equal(await cmdPace([], r.ctx()), 0);
  assert.match(r.lines[0]!, /^pace: off — showing what it would recommend/);
  assert.ok(r.lines.some((l) => /Nothing is applied: pace is off/.test(l)));
  assert.ok(r.lines.some((l) => /codex: no recommendation — no codex usage on record yet/.test(l)));
});

test("on: `pace set` plans, receipts the change, writes env.sh; an unchanged tick writes nothing new", async () => {
  const r = rig({ enabled: true, timezone: "UTC" });
  assert.equal(await cmdPace(["set", "claude", "--used", "80", "--resets", "tue 00:00"], r.ctx()), 0);
  const env = readFileSync(envPath(r.home), "utf8");
  assert.ok(env.includes("export CLAUDE_CODE_EFFORT_LEVEL='medium'\n"), env);
  assert.ok(env.includes("export OPENGATE_PACE_CLAUDE_MODE='conserve'\n"));
  const changed = r.events("PaceChanged");
  assert.equal(changed.length, 1);
  assert.deepEqual(changed[0]!.to, { mode: "conserve", effort: "medium", model: "sonnet" });
  assert.equal(changed[0]!.from, null);
  assert.equal(changed[0]!.provider, "claude");
  assert.equal(changed[0]!.used_pct, 80);
  assert.equal(changed[0]!.hours_left, 48);
  assert.equal(changed[0]!.source, "manual");
  assert.equal(changed[0]!.actor, "operator");

  const again = paceTick(r.ctx(NOW + HOUR))!;
  assert.deepEqual(again.changed, []);
  assert.equal(again.applied.env, false);
  assert.equal(r.events("PaceChanged").length, 1, "no receipt without a change");
  assert.match(again.line!, /^Pace: claude conserve → effort medium \(80% used, 47\.0h left\) — tavana \d\d\.\d\d \d\d:\d\d varılır$/);
  assert.ok(again.line!.length <= 160);
  assert.match(paceStatusLine(r.home, NOW + HOUR), /^pace: claude conserve → effort medium \(80% used, 47\.0h left\) — tavana \d\d\.\d\d \d\d:\d\d varılır · codex no recommendation \(no-data\)$/);

  // The owner's other example: a new number flips the mode, and that is one more receipt naming both sides.
  assert.equal(await cmdPace(["set", "claude", "--used", "30", "--resets", "wed 00:00"], r.ctx(NOW + 2 * HOUR)), 0);
  const second = r.events("PaceChanged");
  assert.equal(second.length, 2);
  assert.deepEqual(second[1]!.from, { mode: "conserve", effort: "medium" });
  assert.equal((second[1]!.to as { mode: string }).mode, "push");
  assert.ok(readFileSync(envPath(r.home), "utf8").includes("export CLAUDE_CODE_EFFORT_LEVEL='xhigh'\n"), "30% / three days: xhigh fits, `max` (cost 3) does not");
  for (const e of [...second, ...r.events("PaceSet")]) assert.ok(!/token|secret|password|sk-/i.test(JSON.stringify(e)), "receipts carry numbers and names only");
});

test("on: Codex's own log is read at the tick; a project's existing settings.local.json gets the Claude level", () => {
  const r = rig({ enabled: true, timezone: "UTC" });
  codexLog(r.codexRoot, NOW - HOUR, 20, 10, NOW + 72 * HOUR);
  mkdirSync(join(r.cwd, ".claude"));
  writeFileSync(join(r.cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: [] } }));
  const first = paceTick(r.ctx())!;
  const codex = first.plans.find((p) => p.provider === "codex")!;
  assert.equal(codex.status, "ok");
  assert.equal(codex.source, "codex-log");
  assert.equal(codex.usedPct, 20);
  assert.equal(codex.mode, "push");
  assert.equal(codex.fiveHour!.usedPct, 10);
  assert.equal(readSnapshots(r.home).length, 1);
  assert.match(first.line!, /^Pace: codex push → effort /);
  assert.equal(first.applied.project!.action, "unchanged", "no Claude recommendation yet: the project file is left alone");
  const env = readFileSync(envPath(r.home), "utf8");
  assert.ok(env.includes(`export OPENGATE_PACE_CODEX_EFFORT='${codex.effort}'`));
  assert.ok(!env.includes("CLAUDE_CODE_EFFORT_LEVEL"));

  // A stale Codex log gives no recommendation, and the receipt says the recommendation ended.
  const later = paceTick(r.ctx(NOW + 8 * HOUR))!;
  assert.equal(later.plans.find((p) => p.provider === "codex")!.status, "stale");
  assert.equal(later.line, null);
  const ends = r.events("PaceChanged");
  assert.equal(ends.length, 2);
  assert.equal(ends[1]!.to, null);
  assert.equal(ends[1]!.status, "stale");
  assert.ok(!readFileSync(envPath(r.home), "utf8").includes("OPENGATE_PACE_CODEX_EFFORT"), "nothing is set from old numbers");
});

test("on: apply to the project file, then revert undoes everything and holds until `pace apply`", async () => {
  const r = rig({ enabled: true, timezone: "UTC" });
  mkdirSync(join(r.cwd, ".claude"));
  const settings = join(r.cwd, ".claude", "settings.local.json");
  writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
  assert.equal(await cmdPace(["set", "claude", "--used", "80", "--resets", "tue 00:00"], r.ctx()), 0);
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { permissions: { allow: ["Bash(ls)"] }, env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" } });
  assert.equal(Object.keys(readState(r.home).applied.projects).length, 1);

  r.lines.length = 0;
  assert.equal(await cmdPace(["revert"], r.ctx(NOW + HOUR)), 0);
  assert.ok(!existsSync(envPath(r.home)));
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { permissions: { allow: ["Bash(ls)"] } });
  assert.equal(readState(r.home).hold, true);
  const reverted = r.events("PaceReverted");
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0]!.env, true);
  assert.deepEqual(reverted[0]!.projects, [settings]);

  // Held: the tick still recommends, applies nothing.
  const held = paceTick(r.ctx(NOW + 2 * HOUR))!;
  assert.match(held.line!, /advice only \(reverted; `opengate pace apply` resumes\)/);
  assert.ok(!existsSync(envPath(r.home)));
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { permissions: { allow: ["Bash(ls)"] } });
  r.lines.length = 0;
  assert.equal(await cmdPace(["env"], r.ctx(NOW + 2 * HOUR)), 0);
  assert.equal(await cmdPace(["args", "codex"], r.ctx(NOW + 2 * HOUR)), 0);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith("#")), [], "held: no variables and no flags are handed out either");

  assert.equal(await cmdPace(["apply"], r.ctx(NOW + 3 * HOUR)), 0);
  assert.ok(existsSync(envPath(r.home)));
  assert.equal(readState(r.home).hold, false);
  assert.equal((JSON.parse(readFileSync(settings, "utf8")) as { env: Record<string, string> }).env.CLAUDE_CODE_EFFORT_LEVEL, "medium");
});

test("`pace apply` refuses while pace is off; `apply: false` keeps one provider advice-only", async () => {
  const off = rig();
  assert.equal(await cmdPace(["apply"], off.ctx()), 2);
  assert.match(off.errs[0]!, /pace is off/);

  const r = rig({ enabled: true, timezone: "UTC", claude: { apply: false } });
  mkdirSync(join(r.cwd, ".claude"));
  writeFileSync(join(r.cwd, ".claude", "settings.local.json"), "{}");
  assert.equal(await cmdPace(["set", "claude", "--used", "80", "--resets", "tue 00:00"], r.ctx()), 0);
  assert.ok(!readFileSync(envPath(r.home), "utf8").includes("CLAUDE_CODE_EFFORT_LEVEL"));
  assert.equal(readFileSync(join(r.cwd, ".claude", "settings.local.json"), "utf8"), "{}");
  assert.equal(r.events("PaceChanged")[0]!.applies, false);
});

test("`pace args codex` prints the documented override; `pace --json` carries the plan and names what is estimated", async () => {
  const r = rig({ enabled: true, timezone: "UTC" });
  codexLog(r.codexRoot, NOW - HOUR, 20, 10, NOW + 72 * HOUR);
  paceTick(r.ctx());
  assert.equal(await cmdPace(["args", "codex"], r.ctx()), 0);
  assert.match(r.lines[0]!, /^-c model_reasoning_effort="(low|medium|high|xhigh)"$/);
  assert.equal(await cmdPace(["args", "gemini"], r.ctx()), 2);
  r.lines.length = 0;
  assert.equal(await cmdPace(["--json"], r.ctx()), 0);
  const json = JSON.parse(r.lines.join("\n")) as { enabled: boolean; plans: Array<{ provider: string; status: string; mode: string | null }>; estimated: string[]; applied: { envFile: string | null } };
  assert.equal(json.enabled, true);
  assert.deepEqual(json.plans.map((p) => [p.provider, p.status]), [["claude", "no-data"], ["codex", "ok"]]);
  assert.ok(json.estimated.includes("projection.atRecommended"));
  assert.equal(json.applied.envFile, envPath(r.home));
});

test("`pace set` validates its input and says what is missing", async () => {
  const r = rig();
  assert.equal(await cmdPace(["set", "gemini", "--used", "10"], r.ctx()), 2);
  assert.equal(await cmdPace(["set", "claude", "--used", "110", "--resets", "tue 03:00"], r.ctx()), 2);
  assert.equal(await cmdPace(["set", "claude", "--used", "abc", "--resets", "tue 03:00"], r.ctx()), 2);
  assert.equal(await cmdPace(["set", "claude", "--used", "50", "--resets", "someday"], r.ctx()), 2);
  assert.equal(await cmdPace(["set", "claude", "--used", "50"], r.ctx()), 2);
  assert.match(r.errs[r.errs.length - 1]!, /--resets is needed/);
  assert.equal(await cmdPace(["set", "claude", "--used", "50", "--resets", "2020-01-01T00:00:00Z"], r.ctx()), 2, "a reset in the past");
  assert.equal(await cmdPace(["bogus"], r.ctx()), 2);
  assert.equal(readSnapshots(r.home).length, 0);
  // With a schedule in the config the number alone is enough; an ISO time and a 5-hour reading are accepted too.
  const s = rig({ timezone: "Europe/Istanbul", claude: { reset: "tue 03:00" } });
  assert.equal(await cmdPace(["set", "claude", "--used", "80"], s.ctx()), 0);
  assert.ok(s.lines.some((l) => /resets Tue 2026-12-22 03:00 Europe\/Istanbul \(pace\.claude\.reset\) · 2\.0d left/.test(l)), s.lines.join("\n"));
  assert.equal(await cmdPace(["set", "codex", "--used", "30", "--resets", "2026-12-23T00:00:00Z", "--five-hour-used", "99", "--five-hour-resets", "05:00"], s.ctx()), 0);
  assert.ok(s.lines.some((l) => /5-hour window: 99% used.*used up/.test(l)), s.lines.join("\n"));
});

test("the real CLI: record a status line's limits (silent), then `pace --json`; session-hint carries the pace line when on", () => {
  const r = rig({ enabled: true, timezone: "UTC" });
  const env = { ...process.env, OPENGATE_HOME: r.home, CODEX_HOME: r.codexRoot, HOME: r.cwd, OPENGATE_NO_UPDATE_CHECK: "1" };
  for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_KEY", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID"]) delete (env as Record<string, string | undefined>)[k];
  const resets = Math.floor((Date.now() + 48 * HOUR) / 1000);
  const statusline = JSON.stringify({ session_id: "x", model: { id: "m" }, rate_limits: { five_hour: { used_percentage: 12, resets_at: Math.floor((Date.now() + HOUR) / 1000) }, seven_day: { used_percentage: 80, resets_at: resets } } });
  const rec = spawnSync(process.execPath, [CLI, "pace", "record"], { input: statusline, env, cwd: r.cwd, encoding: "utf8" });
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(rec.stdout, "", "a status line's own output is never polluted");
  assert.equal(rec.stderr, "");
  // Junk on stdin is still silent and still exit 0.
  const junk = spawnSync(process.execPath, [CLI, "pace", "record"], { input: "not json", env, cwd: r.cwd, encoding: "utf8" });
  assert.deepEqual([junk.status, junk.stdout, junk.stderr], [0, "", ""]);
  const snaps = readSnapshots(r.home);
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]!.source, "claude-statusline");
  assert.equal(snaps[0]!.weekly!.usedPct, 80);

  const shown = spawnSync(process.execPath, [CLI, "pace", "--json"], { env, cwd: r.cwd, encoding: "utf8" });
  assert.equal(shown.status, 0, shown.stderr);
  const json = JSON.parse(shown.stdout) as { plans: Array<{ provider: string; mode: string | null; source: string | null; fiveHour: { usedPct: number } | null }> };
  const claude = json.plans.find((p) => p.provider === "claude")!;
  assert.equal(claude.mode, "conserve");
  assert.equal(claude.source, "claude-statusline");
  assert.equal(claude.fiveHour!.usedPct, 12);
  assert.ok(!existsSync(envPath(r.home)), "looking does not apply");

  const hint = spawnSync(process.execPath, [CLI, "session-hint"], { input: JSON.stringify({ source: "startup", cwd: r.cwd, session_id: "sess-1" }), env, cwd: r.cwd, encoding: "utf8" });
  assert.equal(hint.status, 0, hint.stderr);
  const context = (JSON.parse(hint.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(context, /^Pace: claude conserve → effort medium \(80% used, 48\.0h left\) — tavana \d\d\.\d\d \d\d:\d\d varılır$/m);
  assert.ok(readFileSync(envPath(r.home), "utf8").includes("CLAUDE_CODE_EFFORT_LEVEL='medium'"));
  assert.equal(r.events("PaceChanged").length, 1);
  assert.equal(r.events("PaceChanged")[0]!.actor, "opengate");
});
