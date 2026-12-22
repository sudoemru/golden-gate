/**
 * What each lane cost — read from the receipts the lanes left, never estimated.
 *
 * Two sources, both already in the ledger:
 *   WorkflowStepRan.usage — what a runner lane printed about itself (laneUsage,
 *                           measurement.md 5.48)
 *   DistillRun            — the brain's own model spend; it is a lane too, and
 *                           the one that runs every day unattended
 * A field no receipt carried stays unknown ("—"), it is not summed as zero: a
 * lane on a subscription reports tokens and no dollars, and that is the fact.
 */
import type { LedgerEvent } from "./ledger.ts";

export type LaneSpend = {
  lane: string;
  runs: number;
  failed: number;
  tokens: number | null;
  costUsd: number | null;
  providers: string[];
};

const add = (a: number | null, b: unknown): number | null =>
  typeof b === "number" && Number.isFinite(b) ? (a ?? 0) + b : a;

export function laneSpend(events: LedgerEvent[], opts: { days: number; now?: number }): LaneSpend[] {
  const cutoff = (opts.now ?? Date.now()) - opts.days * 86_400_000;
  const by = new Map<string, LaneSpend>();
  const row = (lane: string): LaneSpend => {
    let r = by.get(lane);
    if (!r) by.set(lane, (r = { lane, runs: 0, failed: 0, tokens: null, costUsd: null, providers: [] }));
    return r;
  };
  for (const e of events) {
    if (e.eventType !== "WorkflowStepRan" && e.eventType !== "DistillRun" && e.eventType !== "ModelCall") continue;
    if (Date.parse(e.ts) < cutoff) continue;
    let p: Record<string, unknown>;
    try { p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    if (e.eventType === "ModelCall") {
      // `opengate ask` (src/models/ask.ts): one row for the model layer. Tokens are summed only when the provider REPORTED
      // them (an estimate is not a receipt); a local provider's cost is a known 0, anything else stays unknown.
      const r = row("ask");
      r.runs++;
      if (p.status !== "done") r.failed++;
      if (p.tokensEstimated === false) { r.tokens = add(r.tokens, p.inputTokens); r.tokens = add(r.tokens, p.outputTokens); }
      if (p.costBasis === "local" && p.status === "done") r.costUsd = add(r.costUsd, 0);
      // A remote call: a cost computed from the operator's price table, or a provider's refusal (a known 0). Unknown stays out.
      else if ((p.costBasis === "table" || p.costBasis === "provider-refused") && typeof p.costUsd === "number") r.costUsd = add(r.costUsd, p.costUsd);
      const prov = [p.provider, p.model].filter((x) => typeof x === "string").join("/");
      if (prov && !r.providers.includes(prov)) r.providers.push(prov);
      continue;
    }
    if (e.eventType === "DistillRun") {
      const r = row("distill");
      r.runs++;
      if (typeof p.failed === "number" && p.failed > 0 && !(typeof p.accepted === "number" && p.accepted > 0)) r.failed++;
      const inT = typeof p.inputTokens === "number" ? p.inputTokens : 0;
      const outT = typeof p.outputTokens === "number" ? p.outputTokens : 0;
      if (inT + outT > 0) r.tokens = (r.tokens ?? 0) + inT + outT;
      r.costUsd = add(r.costUsd, p.costUsd);
      const model = typeof p.model === "string" ? p.model.split(" ")[0]! : null;
      if (model && !r.providers.includes(model)) r.providers.push(model);
      continue;
    }
    const lane = typeof p.lane === "string" ? p.lane : "unknown";
    const r = row(lane);
    r.runs++;
    if (typeof p.exit_code === "number" && p.exit_code !== 0) r.failed++;
    const u = (p.usage ?? null) as Record<string, unknown> | null;
    if (u) {
      r.tokens = add(r.tokens, u.totalTokens);
      r.costUsd = add(r.costUsd, u.costUsd);
      const prov = [u.provider, u.model].filter((x) => typeof x === "string").join("/");
      if (prov && !r.providers.includes(prov)) r.providers.push(prov);
    }
  }
  return [...by.values()].sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || (b.tokens ?? 0) - (a.tokens ?? 0) || a.lane.localeCompare(b.lane));
}

export function renderLaneSpend(rows: LaneSpend[], days: number): string {
  if (!rows.length) return "";
  const fmt = (n: number | null, f: (n: number) => string) => (n === null ? "—" : f(n));
  const lines = rows.map((r) =>
    `  ${r.lane.padEnd(10)} ${String(r.runs).padStart(4)} run(s)${r.failed ? ` (${r.failed} failed)` : ""}` +
    `  ${fmt(r.tokens, (n) => `${n.toLocaleString("en-US")} tok`).padStart(14)}` +
    `  ${fmt(r.costUsd, (n) => `$${n.toFixed(2)}`).padStart(8)}` +
    `${r.providers.length ? `  ${r.providers.slice(0, 3).join(", ")}` : ""}`);
  return `\n\nWhat each lane cost (last ${days} days, from its own receipts; — = not reported)\n${lines.join("\n")}`;
}
