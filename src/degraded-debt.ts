/**
 * Degraded-mode audit debt (todo 27.2, decision #591).
 *
 * The gate is fail-open on its recorder and on an advisory judge: a call can be ALLOWED while a part of the gate was not
 * working (the judge was down in enforce mode, the counters could not be read, the lease overlay failed, the ledger could not
 * be opened or the receipt could not be written). Those allows are audit debt: nobody checked them with the full gate.
 *
 *   - the GateDecision receipt of such a call carries `degraded: [reason…]` (gate.ts);
 *   - when there is no ledger to hold a receipt, one JSON line goes to `debt-spool.jsonl` (0600, bounded) instead;
 *   - `opengate status` / `doctor` show the open count; `opengate debt review` lists the items;
 *   - `opengate debt review --ack [--note …]` is the operator's acknowledgment: the spool is imported into the ledger as
 *     `DegradedAllowSpooled` events first, then ONE `DebtAcknowledged` receipt covers everything up to the newest listed id.
 *
 * Read paths never write. Acknowledging is the operator's (refused for an agent identity, asked by the gate).
 */
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { agentRefusal } from "./actor.ts";
import { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { debtSpoolPath, readSpool, type DebtReason, type SpoolRecord } from "./debt-spool.ts";

export { DEBT_REASONS, DEBT_SPOOL_MAX_BYTES, DEBT_SPOOL_MAX_LINES, debtSpoolPath, readSpool, spoolDebt, type DebtReason, type SpoolRecord } from "./debt-spool.ts";

export type DebtItem = { id: number | null; ts: string; agent: string; tool: string; summary: string; reasons: string[]; source: "ledger" | "spool" };
export type DebtState = { open: DebtItem[]; acknowledgedThrough: number; acknowledgedCount: number };

type Row = { id: number | bigint; ts: string; agent: string; tool_name: string | null; p: string | null };

/** Read-only. Open debt = allowed degraded GateDecisions newer than the last acknowledgment, plus spool lines not yet imported. */
export function collectDebt(ledger: Ledger | null, home: string): DebtState {
  const open: DebtItem[] = [];
  let through = 0, ackCount = 0;
  if (ledger) {
    const db = ledger.database;
    const acks = db.prepare("SELECT payload AS p FROM events WHERE event_type = 'DebtAcknowledged' ORDER BY id").all() as Array<{ p: string | null }>;
    for (const a of acks) { try { const p = JSON.parse(a.p ?? "{}") as { through?: unknown; count?: unknown }; if (Number.isSafeInteger(p.through) && (p.through as number) > through) through = p.through as number; if (Number.isSafeInteger(p.count)) ackCount += p.count as number; } catch { /* skip */ } }
    const rows = db.prepare(
      `SELECT id, ts, agent, tool_name, payload AS p FROM events
        WHERE id > ? AND event_type IN ('GateDecision', 'DegradedAllowSpooled') AND json_valid(payload)
          AND json_type(payload, '$.degraded') = 'array' ORDER BY id`,
    ).all(through) as Row[];
    for (const r of rows) {
      let p: { decision?: unknown; degraded?: unknown; summary?: unknown };
      try { p = JSON.parse(r.p ?? "{}"); } catch { continue; }
      if (p.decision !== undefined && p.decision !== "allow") continue;
      const reasons = (Array.isArray(p.degraded) ? p.degraded : []).filter((x): x is string => typeof x === "string");
      if (!reasons.length) continue;
      open.push({ id: Number(r.id), ts: r.ts, agent: r.agent, tool: r.tool_name ?? "?", summary: String(p.summary ?? ""), reasons, source: "ledger" });
    }
  }
  for (const s of readSpool(home)) open.push({ id: null, ts: s.at, agent: s.agent, tool: s.tool, summary: s.summary, reasons: s.reasons, source: "spool" });
  return { open, acknowledgedThrough: through, acknowledgedCount: ackCount };
}

/** One status/doctor line; null when nothing is open (a healthy install says nothing). */
export function debtLine(open: number): string | null {
  return open > 0 ? `${open} call(s) were allowed while the gate ran degraded (judge/ledger/counters down) and are not acknowledged — opengate debt review` : null;
}

/** Read-only count for `status`/`doctor`; a missing or unreadable ledger still counts the spool. */
export function openDebtCount(home: string, ledger: Ledger | null): number {
  try { return collectDebt(ledger, home).open.length; } catch { return readSpool(home).length; }
}

export type DebtCtx = { home: string; actor?: string; session?: string | null; cwd?: string | null; env?: Record<string, string | undefined>; tty?: boolean; now?: number };
const USAGE = "Usage: opengate debt review [--json] [--ack [--note \"…\"]] | status";

export function cmdDebt(args: string[], ctx: DebtCtx): number {
  const sub = args[0] ?? "status";
  const rest = args.slice(1);
  const json = rest.includes("--json");
  const ack = rest.includes("--ack");
  const ni = rest.indexOf("--note");
  const note = ni >= 0 ? rest[ni + 1] : undefined;
  const known = new Set(["--json", "--ack", "--note", note ?? "\0"]);
  const stray = rest.find((a) => !known.has(a));
  if ((sub !== "review" && sub !== "status") || stray || (ni >= 0 && (note === undefined || note.startsWith("--"))) || (sub === "status" && (ack || ni >= 0))) { console.error(`opengate: ${USAGE}`); return 2; }
  if (sub === "review" && ack) {
    const refusal = agentRefusal("`opengate debt review --ack`", ctx.env, ctx.tty);
    if (refusal) { console.error(refusal); return 2; }
  }
  let ledger: Ledger | null = null;
  try { if (existsSync(join(ctx.home, "ledger.db"))) ledger = new Ledger(join(ctx.home, "ledger.db")); } catch { ledger = null; }
  try {
    const st = collectDebt(ledger, ctx.home);
    if (sub === "status" || !ack) {
      if (json) { console.log(JSON.stringify({ open: st.open.length, acknowledged: st.acknowledgedCount, acknowledgedThrough: st.acknowledgedThrough, items: sub === "review" ? st.open : undefined }, null, 2)); return 0; }
      if (!st.open.length) { console.log(`No unacknowledged degraded-mode allows${st.acknowledgedCount ? ` (${st.acknowledgedCount} acknowledged before)` : ""}.`); return 0; }
      console.log(debtLine(st.open.length));
      if (sub === "status") return 0;
      const by = new Map<string, number>();
      for (const i of st.open) for (const r of i.reasons) by.set(r, (by.get(r) ?? 0) + 1);
      console.log(`  by cause: ${[...by].map(([r, n]) => `${r} ${n}`).join(", ")}`);
      for (const i of st.open.slice(0, 50)) console.log(redact(`  ${i.id === null ? "spool" : `#${i.id}`}  ${i.ts.slice(0, 19).replace("T", " ")}Z  ${i.agent}  ${i.tool}  [${i.reasons.join(",")}]  ${i.summary.slice(0, 90)}`));
      if (st.open.length > 50) console.log(`  … ${st.open.length - 50} more (--json lists all)`);
      console.log("Acknowledge after you have looked: opengate debt review --ack [--note \"…\"]   (your own terminal)");
      return 0;
    }
    // --ack: import the spool as receipts, then one acknowledgment through the newest id.
    if (!st.open.length) { console.log("Nothing to acknowledge."); return 0; }
    if (!ledger) { console.error("opengate: the ledger cannot be opened, so an acknowledgment cannot be receipted; nothing changed."); return 1; }
    const spool = readSpool(ctx.home);
    let through = Math.max(0, ...st.open.map((i) => i.id ?? 0));
    for (const s of spool) {
      const e = ledger.append({ agent: s.agent, sessionId: s.sessionId, eventType: "DegradedAllowSpooled", toolName: s.tool, cwd: s.cwd ?? null, payload: { decision: "allow", degraded: s.reasons, summary: s.summary, spooledAt: s.at } });
      through = Math.max(through, e.id);
    }
    const count = st.open.length;
    const e = ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType: "DebtAcknowledged", cwd: ctx.cwd ?? process.cwd(), payload: { by: ctx.actor ?? "operator", through, count, spooled: spool.length, ...(note ? { note: redact(note).slice(0, 300) } : {}) } });
    try { if (spool.length) unlinkSync(debtSpoolPath(ctx.home)); } catch { /* an imported spool that cannot be removed would be counted twice only if acks reset; ids make that harmless */ }
    console.log(`Acknowledged ${count} degraded-mode allow(s) through event #${through} (receipt #${e.id}).`);
    return 0;
  } finally { try { ledger?.close(); } catch { /* */ } }
}
