/**
 * Labelled evaluation of `context --task` on a real ledger copy.
 *
 * Each task has an oracle: an item is relevant when its text matches EVERY regex of the task. The oracle is
 * deliberately written with alternatives the task text does not contain (`telegram` -> `bot|telegram`, etc.) and was
 * checked by reading the matching items; it is a keyword oracle, so it rewards lexical recall — read the numbers as
 * "does the compiler find what a person grepping would find", not as a semantic ceiling.
 * Scope is a cwd that holds none of the facts, the common case (the agent starts in $HOME).
 */
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { compileTaskContext } from "./context-task.ts";

export type EvalTask = { task: string; all: RegExp[]; negative?: true };

export const EVAL_SCOPE = "/home/user/.hermes";

export const EVAL_TASKS: EvalTask[] = [
  { task: "shopa stripe webhook", all: [/stripe/i, /webhook/i] },
  { task: "clipper telegram bot", all: [/clipper/i, /telegram|\bbot\b/i] },
  { task: "opengate release battery", all: [/release/i, /batter/i] },
  { task: "vault unlock", all: [/vault/i, /unlock|mount|gocryptfs/i] },
  { task: "paydesk customer queue", all: [/paydesk/i, /queue|customer/i] },
  { task: "best price import", all: [/best.?price/i, /import/i], negative: true },
  { task: "shopa deploy md5 verify", all: [/deploy/i, /md5/i] },
  { task: "telegram away approval", all: [/telegram/i, /away|approv/i] },
  { task: "sitemap cron", all: [/sitemap/i, /cron/i] },
  { task: "php83 migration timezone", all: [/php ?8\.?3|php83/i] },
  { task: "ogf legal translations", all: [/ogf/i, /legal|i18n|translat/i] },
  { task: "ledger hash chain verify", all: [/hash.chain/i] },
  { task: "gate credential false positive", all: [/credential/i, /false positive|\bFP\b/i] },
  { task: "embedding recall hybrid", all: [/embed/i, /hybrid|recall/i] },
  { task: "demo moderation admin panel", all: [/moderasyon|moderation/i] },
];

/**
 * Held-out set (b23): written BEFORE the coverage experiment was run and never used to tune it. Same keyword-oracle caveat as above;
 * tasks whose oracle is empty on a given ledger are not scored (`p5: null`).
 */
export const EVAL_TASKS_HELDOUT: EvalTask[] = [
  { task: "sqlite wal checkpoint", all: [/\bwal\b/i, /checkpoint|sqlite/i] },
  { task: "telegram approval button", all: [/telegram/i, /button|approv/i] },
  { task: "supabase edge function deploy", all: [/supabase/i, /edge|function|deploy/i] },
  { task: "gate heredoc stripping", all: [/heredoc/i] },
  { task: "node sqlite experimental flag", all: [/sqlite/i, /node/i] },
  { task: "cron timezone schedule", all: [/cron|schedul/i, /timezone|\butc\b|\btz\b/i] },
  { task: "policy cedar compile", all: [/cedar/i, /compile|polic/i] },
  { task: "hermes plugin hook", all: [/hermes/i, /plugin|hook/i] },
  { task: "skill forge promote", all: [/skill/i, /promote|forge/i] },
  { task: "launchd service install", all: [/launchd|systemd/i, /install|service/i] },
  { task: "release npm publish tag", all: [/release|publish/i, /\btag\b|npm/i] },
  { task: "stripe checkout session", all: [/stripe/i, /checkout|session/i] },
];

export type EvalRow ={ task: string; expected: number; p5: number | null; hits5: number; got: number; ms: number; ranked: string[]; ranking: string; keptHits: number };

/** Every item the compiler could be asked about, as `ref -> text`, straight from the tables (no compiler code). */
export function oracleCorpus(ledger: Ledger): Map<string, string> {
  const db = ledger.database;
  const out = new Map<string, string>();
  for (const r of db.prepare("SELECT id, content FROM memories WHERE superseded_by IS NULL").all() as Array<{ id: number; content: string }>) out.set(`m#${r.id}`, r.content);
  for (const r of db.prepare("SELECT id, kind, content FROM notes").all() as Array<{ id: number; kind: string; content: string }>) out.set(`n#${r.id}`, `${r.kind} — ${r.content}`);
  for (const r of db.prepare("SELECT id, content FROM tasks WHERE closed_at IS NULL").all() as Array<{ id: number; content: string }>) out.set(`t#${r.id}`, r.content);
  for (const r of db.prepare("SELECT id, content FROM goals WHERE closed_at IS NULL").all() as Array<{ id: number; content: string }>) out.set(`g#${r.id}`, r.content);
  return out;
}

export async function runContextEval(ledgerPath: string, budget = 1500, tasks: EvalTask[] = EVAL_TASKS, extra: { coverageWeight?: number } = {}): Promise<EvalRow[]> {
  const ledger = new Ledger(ledgerPath);
  try {
    const corpus = oracleCorpus(ledger);
    const deps = { store: new MemoryStore(ledger), tasks: new TaskStore(ledger), goals: new GoalStore(ledger), ledger, db: ledger.database };
    const rows: EvalRow[] = [];
    for (const t of tasks) {
      const expected = new Set([...corpus].filter(([, text]) => t.all.every((re) => re.test(text))).map(([ref]) => ref));
      const t0 = performance.now();
      const out = await compileTaskContext(deps, { scope: EVAL_SCOPE, task: t.task, budget, ...extra });
      const ms = performance.now() - t0;
      const top = out.report.ranked.slice(0, 5);
      const hits5 = top.filter((r) => expected.has(r)).length;
      rows.push({ task: t.task, expected: expected.size, p5: t.negative || expected.size === 0 ? null : hits5 / 5, hits5, got: out.report.ranked.length, ms, ranked: top, ranking: out.report.ranking, keptHits: out.report.ranked.filter((r) => expected.has(r)).length });
    }
    return rows;
  } finally {
    ledger.close();
  }
}

export const meanP5 = (rows: EvalRow[]): number => {
  const scored = rows.filter((r) => r.p5 !== null);
  return scored.reduce((s, r) => s + r.p5!, 0) / (scored.length || 1);
};
/** Everything kept, not only the top 5: share of kept items that are oracle items, and share of the oracle that was kept (scored tasks only). */
export const keptPrecision = (rows: EvalRow[]): number => {
  const s = rows.filter((r) => r.p5 !== null);
  return s.reduce((a, r) => a + r.keptHits, 0) / (s.reduce((a, r) => a + r.got, 0) || 1);
};
export const keptRecall = (rows: EvalRow[]): number => {
  const s = rows.filter((r) => r.p5 !== null);
  return s.reduce((a, r) => a + Math.min(r.keptHits, r.expected), 0) / (s.reduce((a, r) => a + r.expected, 0) || 1);
};
export const medianMs = (rows: EvalRow[]): number => [...rows].map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)] ?? 0;
