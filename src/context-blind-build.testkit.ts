/**
 * Builds the BLIND evaluation set for `context --task` from receipts, not from the ranker's tokens.
 *
 *   OG_CTX_EVAL_LEDGER=<ledger copy> OG_CTX_BLIND_OUT=<out.json> node src/context-blind-build.testkit.ts
 *
 * A fact is "relevant" to a question when the ledger's own receipts say so (memory_sources), never because it shares words with
 * the question; the question text comes from an event, never from a fact. Two construction strands:
 *   A  intent → derived fact: the question is the `description` a tool call carried (the agent's own statement of why it ran the call);
 *      relevant = standing facts that cite that event. One event (and so one question) per description.
 *   B  prompt → session facts: the question is a real prompt (operator or delegation brief); relevant = standing facts that cite events
 *      of the SAME session recorded AFTER the prompt (3..60 of them: a bigger set is a session, not a topic).
 * Sampling and the dev/blind split are functions of a hash of the event id: no ranker is consulted, nothing is tuned before the split.
 * Output: `[{id, q, split: "dev"|"heldout", method, relevant: ["m#12", ...]}]` — private ledger text, kept out of the repo.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type BlindQuestion = { id: string; q: string; split: "dev" | "heldout"; method: "intent" | "prompt"; relevant: string[] };

const h = (s: string): string => createHash("sha256").update(`og-blind-1|${s}`).digest("hex");
const MACHINE_PROMPT = /^\s*(<agent-message|<task-notification|<pasted_content|You are updating \d+ existing translations|You are a senior localisation|You translate|Translate each value|These strings were extracted)/;

type Ev = { sid: string; dev: string; oid: number; type: string; desc?: string; prompt?: string };

export function buildBlind(ledgerPath: string, opts: { perStrandA?: number; perSessionA?: number } = {}): BlindQuestion[] {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const cur = new Set((db.prepare("SELECT id FROM memories WHERE superseded_by IS NULL").all() as Array<{ id: number }>).map((r) => r.id));
    const factsOf = new Map<number, Set<number>>();
    const evOf = new Map<number, Set<number>>();
    for (const r of db.prepare("SELECT memory_id AS m, event_id AS e FROM memory_sources").all() as Array<{ m: number; e: number }>) {
      if (!cur.has(r.m)) continue;
      if (!factsOf.has(r.e)) factsOf.set(r.e, new Set());
      factsOf.get(r.e)!.add(r.m);
      if (!evOf.has(r.m)) evOf.set(r.m, new Set());
      evOf.get(r.m)!.add(r.e);
    }
    const ev = new Map<number, Ev>();
    for (const r of db.prepare("SELECT id, payload FROM events WHERE event_type = 'SyncEvent'").iterate() as Iterable<{ id: number; payload: string }>) {
      let p: { sessionId?: string; origin?: { device?: string; id?: number }; eventType?: string; payload?: { tool_input?: { description?: unknown }; prompt?: unknown } };
      try { p = JSON.parse(r.payload); } catch { continue; }
      const d = p.payload?.tool_input?.description, pr = p.payload?.prompt;
      ev.set(r.id, { sid: p.sessionId ?? "", dev: p.origin?.device ?? "", oid: p.origin?.id ?? 0, type: p.eventType ?? "", ...(typeof d === "string" ? { desc: d } : {}), ...(typeof pr === "string" ? { prompt: pr } : {}) });
    }
    const split = (id: string): "dev" | "heldout" => (parseInt(h(`split|${id}`).slice(0, 8), 16) % 2 === 0 ? "dev" : "heldout");
    const out: BlindQuestion[] = [];

    // Strand A
    const seenDesc = new Set<string>();
    const perSession = new Map<string, number>();
    const cands = [...factsOf.keys()].map((e) => ({ e, x: ev.get(e), key: h(`A|${e}`) })).filter((c) => c.x?.desc && c.x.desc.trim().split(/\s+/).length >= 5 && c.x.desc.length <= 240).sort((a, b) => a.key.localeCompare(b.key));
    const wantA = opts.perStrandA ?? 400, capA = opts.perSessionA ?? 4;
    for (const c of cands) {
      if (out.length >= wantA) break;
      const norm = c.x!.desc!.trim().toLowerCase();
      if (seenDesc.has(norm)) continue;
      const sk = `${c.x!.dev}|${c.x!.sid}`;
      if ((perSession.get(sk) ?? 0) >= capA) continue;
      seenDesc.add(norm);
      perSession.set(sk, (perSession.get(sk) ?? 0) + 1);
      out.push({ id: `a${c.e}`, q: c.x!.desc!.trim(), split: split(`a${c.e}`), method: "intent", relevant: [...factsOf.get(c.e)!].sort((a, b) => a - b).map((m) => `m#${m}`) });
    }

    // Strand B
    const sessFacts = new Map<string, Map<number, number>>();
    for (const [m, es] of evOf) for (const e of es) {
      const x = ev.get(e);
      if (!x) continue;
      const k = `${x.dev}|${x.sid}`;
      const mm = sessFacts.get(k) ?? new Map<number, number>();
      mm.set(m, Math.min(mm.get(m) ?? Infinity, x.oid));
      sessFacts.set(k, mm);
    }
    const seenPrompt = new Set<string>();
    const prompts = [...ev].filter(([, x]) => x.type === "UserPromptSubmit" && x.prompt && x.prompt.trim().length >= 40 && x.prompt.length <= 6000 && !MACHINE_PROMPT.test(x.prompt)).sort((a, b) => h(`B|${a[0]}`).localeCompare(h(`B|${b[0]}`)));
    for (const [id, x] of prompts) {
      const key = x.prompt!.trim().slice(0, 60).toLowerCase();
      if (seenPrompt.has(key)) continue;
      const sf = sessFacts.get(`${x.dev}|${x.sid}`);
      if (!sf) continue;
      const gold = [...sf].filter(([, o]) => o > x.oid).map(([m]) => m);
      if (gold.length < 3 || gold.length > 60) continue;
      seenPrompt.add(key);
      out.push({ id: `b${id}`, q: x.prompt!.trim().slice(0, 1200), split: split(`b${id}`), method: "prompt", relevant: gold.sort((a, b) => a - b).map((m) => `m#${m}`) });
    }
    return out;
  } finally {
    db.close();
  }
}

if (process.argv[1]?.endsWith("context-blind-build.testkit.ts")) {
  const ledger = process.env.OG_CTX_EVAL_LEDGER, outFile = process.env.OG_CTX_BLIND_OUT;
  if (!ledger || !outFile) { console.error("set OG_CTX_EVAL_LEDGER and OG_CTX_BLIND_OUT"); process.exit(2); }
  const qs = buildBlind(ledger);
  writeFileSync(outFile, JSON.stringify(qs, null, 1));
  const c = (f: (q: BlindQuestion) => boolean): number => qs.filter(f).length;
  console.log(`questions ${qs.length}: intent ${c((q) => q.method === "intent")}, prompt ${c((q) => q.method === "prompt")}; dev ${c((q) => q.split === "dev")}, heldout ${c((q) => q.split === "heldout")}`);
  console.log(`relevant per question: median ${[...qs].map((q) => q.relevant.length).sort((a, b) => a - b)[Math.floor(qs.length / 2)]}`);
}
