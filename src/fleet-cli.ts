/** `opengate fleet run|status|logs` — the CLI face of fleet-conductor.ts. */
import { readFileSync } from "node:fs";
import { Ledger, opengateHome } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import { argvFor, collectResults, fmtUsage, listRuns, probeLane, readLog, roleCrewSummary, runUsage, renderRun, renderRuns, resolveRun, runPlan, validatePlan, BUILTIN_LANES, type Plan } from "./fleet-conductor.ts";

const USAGE = `Usage: opengate fleet run <plan.json> [--max-parallel N] [--dry-run] [--json]
       opengate fleet status [run] [--json]
       opengate fleet logs <run> <step> [--tail N]
       opengate fleet results [run] [--tail N] [--json]
       opengate fleet lanes [plan.json] [--probe-ssh] [--json]`;

function parse(argv: string[]): { pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const k = a.slice(2);
    if ((k === "max-parallel" || k === "tail" || k === "retries" || k === "backoff") && argv[i + 1] !== undefined) flags.set(k, argv[++i]!); else flags.set(k, true);
  }
  return { pos, flags };
}

/** `argv` is everything after the word `fleet`. */
export async function runFleetCommand(argv: string[], who: { sessionId: string; cwd: string }): Promise<number> {
  const { pos, flags } = parse(argv);
  const sub = pos[0];
  const home = opengateHome();
  if (sub === "status") {
    if (!pos[1]) {
      const rs = listRuns(home);
      console.log(flags.has("json") ? JSON.stringify(redactValue(rs), null, 2) : renderRuns(rs));
      return 0;
    }
    const r = resolveRun(home, pos[1]);
    if ("error" in r) { console.error(r.error); return 1; }
    console.log(flags.has("json") ? JSON.stringify(redactValue(r), null, 2) : renderRun(r));
    return 0;
  }
  if (sub === "results") {
    const r = resolveRun(home, pos[1]);
    if ("error" in r) { console.error(r.error); return 1; }
    const tail = typeof flags.get("tail") === "string" ? Number(flags.get("tail")) : 40;
    const res = collectResults(r, tail > 0 ? tail : 40);
    if (flags.has("json")) { console.log(JSON.stringify(redactValue(res), null, 2)); return 0; }
    console.log(`${r.runId}  ${r.name}  ${r.status}`);
    for (const x of res) console.log(`\n== ${x.id} [${x.lane}${x.role ? `/${x.role}` : ""}] ${x.status}${x.attempts > 1 ? ` after ${x.attempts} attempts` : ""}${x.reason ? ` — ${x.reason}` : ""}${x.usage ? `  {${fmtUsage(x.usage, x.unmetered)}}` : ""}\n${x.output || "(no output)"}`);
    const roles = roleCrewSummary(r), total = runUsage(r);
    for (const c of roles) console.log(`\nrole ${c.lane}: ${c.done}/${c.steps} done  ${fmtUsage(c.usage, c.unmetered)}`);
    if (total.usage) console.log(`\nrun total (as reported by the lanes, ${total.meteredSteps}/${r.steps.length} steps metered): ${fmtUsage(total.usage, total.unmetered)}`);
    return r.status === "done" ? 0 : 1;
  }
  if (sub === "lanes") {
    let plan: Plan = { steps: [] };
    if (pos[1]) {
      try { const v = validatePlan(JSON.parse(readFileSync(pos[1], "utf8"))); if (!v.ok) { console.error(`plan refused: ${v.error}`); return 2; } plan = v.plan; } catch (err) { console.error(`cannot read plan: ${redact(String((err as Error).message)).slice(0, 200)}`); return 2; }
    }
    const names = [...new Set([...Object.keys(BUILTIN_LANES), ...Object.keys(plan.lanes ?? {})])];
    const probes = names.map((n) => probeLane(plan, n, process.env, { ssh: flags.has("probe-ssh") }));
    console.log(flags.has("json") ? JSON.stringify(redactValue(probes), null, 2) : probes.map((p) => `${p.available ? "ok " : "NO "} ${p.lane.padEnd(10)} ${p.detail}`).join("\n"));
    return probes.some((p) => !p.available) ? 1 : 0;
  }
  if (sub === "logs") {
    const r = resolveRun(home, pos[1]);
    if ("error" in r) { console.error(r.error); return 1; }
    if (!pos[2]) { console.error(`${USAGE}\nsteps of ${r.runId}: ${r.steps.map((s) => s.id).join(", ")}`); return 2; }
    const tail = typeof flags.get("tail") === "string" ? Number(flags.get("tail")) : undefined;
    const text = readLog(home, r, pos[2], tail && tail > 0 ? tail : undefined);
    if (text === null) { console.error(`no log for step '${redact(pos[2])}' in ${r.runId}`); return 1; }
    process.stdout.write(text);
    return 0;
  }
  if (sub !== "run" || !pos[1]) { console.error(USAGE); return 2; }
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(pos[1], "utf8")); } catch (err) { console.error(`cannot read plan: ${redact(String((err as Error).message)).slice(0, 200)}`); return 2; }
  const v = validatePlan(raw);
  if (!v.ok) { console.error(`plan refused: ${v.error}`); return 2; }
  const plan = v.plan;
  const mp = typeof flags.get("max-parallel") === "string" ? Number(flags.get("max-parallel")) : undefined;
  for (const [flag, key] of [["retries", "retries"], ["backoff", "backoffSec"]] as const) {
    const raw2 = flags.get(flag);
    if (typeof raw2 === "string") { const n = Number(raw2); plan[key] = n; const chk = validatePlan(plan); if (!chk.ok) { console.error(`--${flag}: ${chk.error}`); return 2; } }
  }
  if (mp !== undefined) { if (!Number.isInteger(mp) || mp < 1 || mp > 16) { console.error("--max-parallel: an integer 1..16"); return 2; } plan.maxParallel = mp; }
  if (flags.has("dry-run")) {
    console.log(`plan '${redact(plan.name ?? "plan")}': ${plan.steps.length} step(s), maxParallel ${plan.maxParallel ?? 1}${plan.budget ? `, budget ${JSON.stringify(plan.budget)}` : ""}`);
    for (const s of plan.steps) {
      const a = argvFor(plan, s);
      console.log(`  ${s.id.padEnd(14)} ${s.lane.padEnd(8)}${s.role ? ` <${s.role}>` : ""} ${a.ok ? redact(a.argv.slice(0, -1).join(" ")) + " <prompt>" : a.reason}${s.depends?.length ? `  after ${s.depends.join(",")}` : ""}${s.worktree ? "  [worktree]" : ""}${(s.fallback ?? plan.fallbacks?.[s.lane]) ? `  fallback ${s.fallback ?? plan.fallbacks?.[s.lane]}` : ""}${s.memoryMax ? `  mem<=${s.memoryMax}` : ""}`);
    }
    console.log("dry run: nothing was started.");
    return 0;
  }
  const ledger = new Ledger();
  try {
    const st = await runPlan(plan, { ledger, home, sessionId: who.sessionId, cwd: who.cwd });
    console.log(flags.has("json") ? JSON.stringify(redactValue(st), null, 2) : renderRun(st));
    return st.status === "done" ? 0 : 1;
  } finally {
    ledger.close();
  }
}
