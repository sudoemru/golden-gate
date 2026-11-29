/**
 * Live fleet E2E: runs the conductor against REAL lanes and prints a JSON measurement.
 *
 *   node scripts/fleet-live-e2e.ts <out.json>
 *
 * Needs a logged-in `claude` that works from this shell: set CLAUDE_CODE_OAUTH_TOKEN (the token is only handed to the
 * lane processes, never printed or written) or have ~/.claude credentials. A lane that is not usable is reported as
 * unavailable, not faked. Everything runs in a throwaway OPENGATE_HOME and HOME (so the lane's own hooks and the real
 * ~/.opengate are never touched); the lanes ask a one-line question with `--tools=` (no tool calls).
 *
 * Phases:  A  4 real claude steps, maxParallel 2                       -> success rate, per-step time
 *          B  fault injection on the real lane: SIGKILL on attempt 1,   -> retry, recovery, receipts
 *             hang (timeout) on attempt 1, then the real claude runs
 *          C  codex lane (logged out here)                              -> unavailable, nothing started
 *          D  conductor overhead: 20 no-op steps vs a direct spawn      -> ms per step
 *          E  baseline: 3 direct `claude -p` runs                       -> what the lane costs without the conductor
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.ts";
import { crewSummary, probeLane, runPlan, type Plan, type RunState } from "../src/fleet-conductor.ts";
import { loadPolicy } from "../src/policy.ts";

const out = process.argv[2];
const root = mkdtempSync(join(tmpdir(), "og-f19-live-"));
const home = join(root, "ogh");
const hh = join(root, "home");
const bin = join(root, "bin");
for (const d of [home, hh, bin]) spawnSync("mkdir", ["-p", d]);
const env: NodeJS.ProcessEnv = { ...process.env, HOME: hh, OPENGATE_HOME: home, PATH: process.env.PATH ?? "" };
for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_TG_CHAT2"]) delete env[k];

const MODEL = "claude-sonnet-5-5";
const CLAUDE = ["claude", "-p", "--model", MODEL, "--tools="];
// Fault wrapper: on the FIRST attempt of a step named kill-*/hang-* the lane dies or hangs; any later attempt is the real claude.
const wrapper = join(bin, "fault-claude.sh");
writeFileSync(wrapper, `#!/bin/sh
m="${root}/mark-$OPENGATE_FLEET_STEP"
if [ ! -e "$m" ]; then
  : > "$m"
  case "$OPENGATE_FLEET_STEP" in
    kill-*) kill -9 $$ ;;
    hang-*) sleep 120 ;;
  esac
fi
exec "$@"
`);
chmodSync(wrapper, 0o755);

const ledger = new Ledger(join(root, "ledger.db"));
const policy = loadPolicy({ home });
const run = (plan: Plan): Promise<RunState> => runPlan(plan, { ledger, home, env, policy, cwd: root, sessionId: "fleet-live-e2e" });
const types = (t: string) => ledger.scanAll().filter((e) => e.eventType === t).map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
const summary = (r: RunState) => ({ runId: r.runId, status: r.status, steps: r.steps.map((s) => ({ id: s.id, lane: s.lane, status: s.status, attempts: s.attempts, durationMs: s.durationMs, signal: s.signal, reason: s.reason, answer: s.summary, attemptLog: s.attemptLog?.map((a) => ({ n: a.n, outcome: a.outcome, exit: a.exit, signal: a.signal, durationMs: a.durationMs, backoffMs: a.backoffMs })) })), crew: crewSummary(r) });

const result: Record<string, unknown> = { model: MODEL, startedAt: new Date().toISOString() };
const probes = { claude: probeLane({ steps: [] }, "claude", env), codex: probeLane({ steps: [] }, "codex", env) };
result.probes = probes;

// A ---------------------------------------------------------------------------------------------
if (probes.claude.available) {
  const t0 = Date.now();
  const a = await run({ name: "live-A", maxParallel: 2, lanes: { cs: { command: CLAUDE } }, steps: [1, 2, 3, 4].map((n) => ({ id: `s${n}`, lane: "cs", prompt: `Reply with exactly the number ${n * 11} and nothing else.`, timeoutSec: 90 })) });
  const wall = Date.now() - t0;
  const ok = a.steps.filter((s, i) => s.status === "done" && (s.summary ?? "").includes(String((i + 1) * 11))).length;
  result.A = { wallMs: wall, answeredCorrectly: ok, of: a.steps.length, ...summary(a) };

  // B -------------------------------------------------------------------------------------------
  const t1 = Date.now();
  const b = await run({ name: "live-B-fault", maxParallel: 2, retries: 2, backoffSec: 1, lanes: { fc: { command: ["sh", wrapper, ...CLAUDE] } }, steps: [
    { id: "kill-1", lane: "fc", prompt: "Reply with exactly the number 101 and nothing else.", timeoutSec: 60 },
    { id: "hang-1", lane: "fc", prompt: "Reply with exactly the number 202 and nothing else.", timeoutSec: 12 },
    { id: "ok-1", lane: "fc", prompt: "Reply with exactly the number 303 and nothing else.", timeoutSec: 60 },
  ] });
  result.B = { wallMs: Date.now() - t1, ...summary(b), attemptReceipts: types("FleetStepAttempt").filter((p) => String(p.runId) === b.runId).map((p) => ({ step: p.step, attempt: p.attempt, outcome: p.outcome, signal: p.signal ?? null, backoffMs: p.backoffMs ?? null, willRetry: p.willRetry })) };

  // E (baseline) --------------------------------------------------------------------------------
  const base: number[] = [];
  for (let i = 0; i < 3; i++) { const t = Date.now(); const r = spawnSync(CLAUDE[0]!, [...CLAUDE.slice(1), "Reply with exactly the number 7 and nothing else."], { env, encoding: "utf8", timeout: 90_000 }); if (r.status === 0) base.push(Date.now() - t); }
  result.E = { directRunsMs: base, meanMs: base.length ? Math.round(base.reduce((x, y) => x + y, 0) / base.length) : null };
} else result.A = result.B = result.E = { skipped: `claude lane unavailable: ${probes.claude.detail}` };

// C ---------------------------------------------------------------------------------------------
const c = await run({ name: "live-C-codex", retries: 2, steps: [{ id: "cx", lane: "codex", prompt: "Reply with exactly the number 1.", timeoutSec: 60 }] });
result.C = { codexProbe: probes.codex, ...summary(c) };

// D ---------------------------------------------------------------------------------------------
{
  const N = 20;
  const t0 = Date.now();
  const d = await run({ name: "live-D-overhead", maxParallel: 1, lanes: { noop: { command: ["true"] } }, steps: Array.from({ length: N }, (_, i) => ({ id: `n${i}`, lane: "noop", prompt: "x" })) });
  const wall = Date.now() - t0;
  const t1 = Date.now();
  for (let i = 0; i < N; i++) spawnSync("true", ["x"]);
  const direct = Date.now() - t1;
  result.D = { steps: N, status: d.status, conductorWallMs: wall, perStepMs: +(wall / N).toFixed(1), directSpawnPerStepMs: +(direct / N).toFixed(1), overheadPerStepMs: +((wall - direct) / N).toFixed(1) };
}

result.ledger = { events: ledger.scanAll().length, fleetEvents: ledger.scanAll().filter((e) => e.eventType.startsWith("Fleet")).length, byType: Object.fromEntries(["FleetRunStarted", "FleetStepStarted", "FleetStepAttempt", "FleetStepFinished", "FleetRunFinished"].map((t) => [t, types(t).length])), verify: ledger.verify() };
result.finishedAt = new Date().toISOString();
ledger.close();
const text = JSON.stringify(result, null, 2);
if (out) writeFileSync(out, text);
console.log(text);
