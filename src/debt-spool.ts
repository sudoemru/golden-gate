/**
 * The gate-side half of degraded-mode audit debt (degraded-debt.ts has the readers and the CLI): reason names and the
 * spool file. Kept lean on purpose — the gate's entry loads this on every call (gate-latency-fixes.test.ts caps its graph).
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { redact } from "./redact.ts";

export type DebtReason = "judge-unavailable" | "counters-unavailable" | "lease-overlay-failed" | "taint-unavailable" | "ledger-unavailable" | "receipt-failed";
export const DEBT_REASONS: readonly DebtReason[] = ["judge-unavailable", "counters-unavailable", "lease-overlay-failed", "taint-unavailable", "ledger-unavailable", "receipt-failed"];
const REASON_SET = new Set<string>(DEBT_REASONS);

export const DEBT_SPOOL_MAX_LINES = 2000;
export const DEBT_SPOOL_MAX_BYTES = 1024 * 1024;
export const debtSpoolPath = (home: string): string => join(home, "debt-spool.jsonl");

export type SpoolRecord = { at: string; agent: string; sessionId: string; tool: string; summary: string; reasons: DebtReason[]; cwd?: string | null };

/** Never throws: a failing spool must not change a decision. Over the cap the record is dropped and counted by the caller's silence — the cap is far above a day of a stuck ledger. */
export function spoolDebt(home: string, rec: SpoolRecord): boolean {
  try {
    const f = debtSpoolPath(home);
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    if (existsSync(f) && statSync(f).size >= DEBT_SPOOL_MAX_BYTES) return false;
    const line = JSON.stringify({ ...rec, summary: redact(rec.summary).slice(0, 300) });
    const fresh = !existsSync(f);
    appendFileSync(f, `${line}\n`, { mode: 0o600 });
    if (fresh) chmodSync(f, 0o600);
    return true;
  } catch { return false; }
}

export function readSpool(home: string): SpoolRecord[] {
  let text = "";
  try { text = readFileSync(debtSpoolPath(home), "utf8"); } catch { return []; }
  const out: SpoolRecord[] = [];
  for (const line of text.split("\n").slice(0, DEBT_SPOOL_MAX_LINES)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<SpoolRecord>;
      const reasons = (Array.isArray(r.reasons) ? r.reasons : []).filter((x): x is DebtReason => typeof x === "string" && REASON_SET.has(x));
      if (typeof r.at !== "string" || !reasons.length) continue;
      out.push({ at: r.at, agent: String(r.agent ?? "?").slice(0, 60), sessionId: String(r.sessionId ?? "?").slice(0, 80), tool: String(r.tool ?? "?").slice(0, 60), summary: String(r.summary ?? "").slice(0, 300), reasons, cwd: typeof r.cwd === "string" ? r.cwd : null });
    } catch { /* a torn line is skipped */ }
  }
  return out;
}

