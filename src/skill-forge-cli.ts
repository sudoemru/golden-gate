/**
 * CLI front ends for the Skill Forge and the task-aware context compiler.
 * Kept out of cli-main.ts so that file only gains dispatch lines.
 */
import { homedir } from "node:os";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { RuleStore } from "./rules.ts";
import { loadPolicy } from "./policy.ts";
import { embedConfigFrom } from "./embed.ts";
import { factSimilarity } from "./context-semantic.ts";
import { embedderFor } from "./embed-local.ts";
import { floorFor } from "./recall-hybrid.ts";
import { redact, redactValue } from "./redact.ts";
import { compileTaskContext, recordTaskContextRun } from "./context-task.ts";
import { ForgeStore, renderProposal } from "./forge.ts";
import { findCandidate, renderCandidate, renderCandidateLine, statusFromEvents, writeSkill,
} from "./skill-forge.ts";
import { mineAll } from "./skill-procedures.ts";
import { driftReport, parseAgents, promoteToAgents, renderDrift, renderUsage, retireSkill, skillUsage } from "./skill-sync.ts";

type Args = { pos: string[]; flags: Map<string, string | true> };

export function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--") && VALUE_FLAGS.has(a.slice(2))) { flags.set(a.slice(2), next); i++; } else flags.set(a.slice(2), true);
  }
  return { pos, flags };
}
const VALUE_FLAGS = new Set(["to", "min", "min-sessions", "budget", "task", "scope", "limit", "session", "because", "to-agents", "agents", "project"]);

const USAGE = `Usage: opengate skills candidates [--all] [--limit N] [--min N] [--min-sessions N] [--json]
       opengate skills show <id> [--json]
       opengate skills promote <id> --to <dir> [--force]   (writes <dir>/<name>/SKILL.md; only on this explicit command)
       opengate skills reject <id> [--because "<why>"]
       opengate skills promote <id> --to-agents claude,codex,hermes,cursor|all [--project <dir>] [--force] [--allow-outside-home]   (HUMAN terminal only; one SkillPromoted receipt per agent)
       opengate skills sync --check [--json]      drift of placed skills vs their receipts (exit 1 on drift)
       opengate skills retire <id|name> [--agents a,b] [--force]   (HUMAN terminal only)
       opengate skills usage [id|name] [--json]   loads since promotion + workflow calls/failures before vs after`;

/** The procedure candidate a forge draft's name overlaps (>= 2 shared words), if any: one story, not two lists. */
function coveredBy(draftName: string, cands: Array<{ id: string; name: string; kind?: string }>): string | null {
  const words = new Set(draftName.split("-").filter((w) => w.length > 2));
  for (const c of cands) {
    if (c.kind !== "procedure") continue;
    if (c.name.split("-").filter((w) => words.has(w)).length >= 2) return c.id;
  }
  return null;
}

/** The default list is the best 20 meaningful candidates (a domain-specific step, near-duplicates folded); --all lists every raw sequence. */
const DEFAULT_LIMIT = 20;

/** `opengate skills …`. `argv` is everything after the word `skills`. */
export function runSkills(argv: string[], who: { sessionId: string; cwd: string }): number {
  const { pos, flags } = parseArgs(argv);
  const sub = pos[0];
  const ledger = new Ledger();
  try {
    const events = ledger.scanAll();
    const status = statusFromEvents(events);
    const min = flags.has("min") ? Number(flags.get("min")) : undefined;
    const minS = flags.has("min-sessions") ? Number(flags.get("min-sessions")) : undefined;
    const opts = {
      status,
      ...(min && min > 0 ? { minOccurrences: min } : {}),
      ...(minS && minS > 0 ? { minSessions: minS } : {}),
    };
    const forgeSection = (): void => {
      if (flags.has("json")) return;
      const open = new ForgeStore(ledger).list("proposed");
      if (!open.length) return;
      console.log(`\nAlso pending — ${open.length} drafted proposal(s) from \`opengate forge\` (a separate store: written drafts, ≥3 sessions; friction, sequences, decisions):`);
      for (const p of open) {
        const same = coveredBy(p.name, all);
        console.log(redact(`  forge:${p.id}  ${p.kind}  ${p.name}  — ${p.evidence}${same ? `  (same ground as ${same}: prefer the procedure, its commands are parametrized)` : ""}`));
      }
      console.log("  Read: opengate skills show forge:<n>   Promote/refuse: opengate forge accept|reject <n>");
    };
    const listAll = flags.has("all");
    // show/promote/reject resolve an id against the raw list too, so an id seen under `--all` still works.
    const all = mineAll(events, { ...opts, all: listAll || (sub !== undefined && sub !== "candidates") });
    if (sub === undefined || sub === "candidates") {
      const pool = listAll ? all : all.filter((c) => c.status === "candidate");
      const lim = flags.has("limit") ? Number(flags.get("limit")) : DEFAULT_LIMIT;
      const shown = listAll ? pool : pool.slice(0, lim > 0 ? lim : DEFAULT_LIMIT);
      if (flags.has("json")) { console.log(JSON.stringify(redactValue(shown), null, 2)); return 0; }
      if (!shown.length) {
        console.log("No skill candidates: nothing recurs >= 3 times across >= 2 sessions with a domain-specific step (or all were rejected/promoted; see --all for raw sequences).");
        forgeSection();
        return 0;
      }
      for (const c of shown) console.log(renderCandidateLine(c));
      const hidden = listAll ? 0 : pool.length - shown.length;
      console.log(`\n${shown.length} candidate(s)${hidden ? ` of ${pool.length} (best ${shown.length} by measured benefit; --limit N or --all for more)` : ""}. Inspect: opengate skills show <id>. Nothing is promoted automatically.`);
      forgeSection();
      return 0;
    }
    if ((sub === "show" || sub === "promote" || sub === "reject") && /^forge:\d+$/.test(pos[1] ?? "")) {
      // One story: `skills` is the front door; forge:<n> are the stored, drafted proposals of `opengate forge`.
      const n = Number(pos[1]!.slice(6));
      const p = new ForgeStore(ledger).get(n);
      if (!p) { console.error(`No forge proposal #${n}.`); return 1; }
      if (sub === "show") { console.log(redact(renderProposal(p))); return 0; }
      console.error(`forge:${n} is a drafted forge proposal; ${sub} it with: opengate forge ${sub === "promote" ? "accept" : "reject"} ${n}${sub === "reject" ? ' --because "<why>"' : ""}  (nothing was changed)`);
      return 2;
    }
    if (sub === "sync") {
      if (!flags.has("check")) { console.error("skills sync only has --check (a report; it writes nothing). To place a skill: skills promote <id> --to-agents …"); return 2; }
      const rows = driftReport(events);
      console.log(flags.has("json") ? JSON.stringify(redactValue(rows), null, 2) : renderDrift(rows));
      return rows.some((r) => r.state !== "ok") ? 1 : 0;
    }
    if (sub === "usage") {
      const rows = skillUsage(events, pos[1] ? { ref: pos[1] } : {});
      console.log(flags.has("json") ? JSON.stringify(redactValue(rows), null, 2) : renderUsage(rows));
      return 0;
    }
    if (sub === "retire") {
      if (!pos[1]) { console.error(USAGE); return 2; }
      const ag = typeof flags.get("agents") === "string" ? parseAgents(String(flags.get("agents"))) : undefined;
      if (ag && "error" in ag) { console.error(ag.error); return 2; }
      const r = retireSkill(pos[1], ledger, who, { ...(ag ? { agents: ag } : {}), force: flags.has("force") });
      if (!r.ok) { console.error(r.refused); return 2; }
      if (!r.lines.length) { console.error(`nothing placed under '${redact(pos[1])}' (opengate skills sync --check lists placements)`); return 1; }
      for (const l of r.lines) console.log(`${l.status.padEnd(12)} ${l.agent}  ${l.path}${l.detail ? `  (${l.detail})` : ""}`);
      return r.lines.some((l) => l.status === "refused") ? 1 : 0;
    }
    if (sub === "show" || sub === "promote" || sub === "reject") {
      const ref = pos[1];
      if (!ref) { console.error(USAGE); return 2; }
      const c = findCandidate(all, ref);
      if ("error" in c) { console.error(c.error); return 1; }
      if (sub === "show") {
        console.log(flags.has("json") ? JSON.stringify(redactValue(c), null, 2) : renderCandidate(c));
        return 0;
      }
      if (sub === "reject") {
        const because = typeof flags.get("because") === "string" ? redact(String(flags.get("because"))) : null;
        ledger.append({ agent: "opengate", sessionId: who.sessionId, eventType: "SkillCandidateRejected", cwd: who.cwd, payload: { id: c.id, name: c.name, ...(because ? { because } : {}) } });
        console.log(`${c.id} rejected; it will not be offered again (opengate skills candidates --all shows it).`);
        return 0;
      }
      const toAgents = flags.get("to-agents");
      if (toAgents !== undefined) {
        const ag = typeof toAgents === "string" ? parseAgents(toAgents) : { error: "--to-agents needs a list: claude,codex,hermes,cursor (or all)" };
        if ("error" in ag) { console.error(ag.error); return 2; }
        const project = typeof flags.get("project") === "string" ? String(flags.get("project")) : who.cwd;
        const r = promoteToAgents(c, ledger, who, {
          agents: ag, where: { home: homedir(), project }, force: flags.has("force"), allowOutsideHome: flags.has("allow-outside-home"),
          announce: (ts) => { console.log(`Resolved targets (HOME ${homedir()}):`); for (const t of ts) console.log(`  ${t.agent.padEnd(7)} ${t.path}${t.detected ? "" : "  (not installed)"}`); },
        });
        if (!r.ok) { console.error(r.refused); return 2; }
        for (const l of r.lines) console.log(`${l.status.padEnd(9)} ${l.agent}  ${l.path}${l.sha256 ? `  sha256 ${l.sha256.slice(0, 12)}` : ""}${l.detail ? `  (${l.detail})` : ""}`);
        console.log("Review what was written before relying on it. `opengate skills sync --check` shows drift; `skills usage` measures use.");
        return r.lines.some((l) => l.status === "failed") ? 1 : 0;
      }
      const to = flags.get("to");
      if (typeof to !== "string" || !to) { console.error("promote needs an explicit --to <dir>; nothing was written."); return 2; }
      try {
        const w = writeSkill(c, to, flags.has("force"));
        ledger.append({ agent: "opengate", sessionId: who.sessionId, eventType: "SkillPromoted", cwd: who.cwd, payload: { id: c.id, name: c.name, path: w.path, sha256: w.sha256, receipts: c.receipts } });
        console.log(`Wrote ${w.path} (sha256 ${w.sha256.slice(0, 12)}). Review it before relying on it.`);
        return 0;
      } catch (err) {
        console.error(redact(String((err as Error).message)));
        return 1;
      }
    }
    console.error(USAGE);
    return 2;
  } finally {
    ledger.close();
  }
}

/** `opengate context --task "<text>" [--budget N] [--scope dir] [--json]`. */
export async function runContextTask(argv: string[], who: { sessionId: string; cwd: string }): Promise<number> {
  const { pos, flags } = parseArgs(argv);
  const task = String(flags.get("task") ?? "");
  if (!task.trim() || task === "true") { console.error('Usage: opengate context [scope] --task "<text>" [--budget N] [--json]'); return 2; }
  const scope = pos[0] ?? (typeof flags.get("scope") === "string" ? String(flags.get("scope")) : who.cwd);
  const budgetRaw = flags.get("budget");
  const ledger = new Ledger();
  try {
    const cfg = embedConfigFrom(loadPolicy());
    const embedder = cfg ? embedderFor(cfg) : undefined;
    // Stored fact vectors + ONE embedded text (the task): the old path embedded 300 candidates per question (minutes on a CPU).
    const semanticFacts = embedder ? (t: string) => factSimilarity(ledger, embedder, t) : undefined;
    const out = await compileTaskContext(
      { store: new MemoryStore(ledger), tasks: new TaskStore(ledger), goals: new GoalStore(ledger), ledger, db: ledger.database },
      { scope, task, ...(typeof budgetRaw === "string" ? { budget: Number(budgetRaw) } : {}), golden: new RuleStore(ledger).goldenIds(scope), ...(semanticFacts ? { semanticFacts, semanticFloor: Math.max(0.3, (cfg!.floor ?? floorFor(cfg!.model)) - 0.1) } : {}) },
    );
    console.log(flags.has("json") ? JSON.stringify(redactValue(out), null, 2) : out.text);
    recordTaskContextRun(ledger, who.sessionId, out.report, scope);
    return 0;
  } finally {
    ledger.close();
  }
}
