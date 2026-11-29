/**
 * The waste report as a human reads it.
 *
 * Every token number carries a `~`. The ledger measures BYTES; tokens are a
 * division by four. Printing an unmarked figure would be a claim we cannot
 * support, and this product's whole pitch rests on numbers people believe.
 *
 * The dollar line is labelled "at API list price" for the same reason: on a
 * subscription that money was never paid, and saying otherwise would be the
 * kind of small exaggeration that costs the rest of the report its credit.
 */
import type { WasteReport, WasteItem } from "./waste.ts";
import type { Advice } from "./advice.ts";

/**
 * Conservative input-token list price, USD per million. Tool output is read by
 * the model, so input pricing is the right side of the sheet. Kept low on
 * purpose and overridable, because a stale high number would flatter us.
 */
export const USD_PER_MTOK = Number(process.env.OPENGATE_USD_PER_MTOK) || 3;

const n = (v: number) => (v >= 1000 ? `${Math.round(v / 1000)}k` : `${v}`);
const usd = (tokens: number) => ((tokens / 1_000_000) * USD_PER_MTOK).toFixed(2);
const pad = (s: string, w: number) => (s.length > w ? "…" + s.slice(-(w - 1)) : s.padEnd(w));

function line(i: WasteItem): string {
  const where = i.agents.length > 1 ? i.agents.join(" + ") : `${i.sessions.length} sessions`;
  return `  ${pad(i.target, 42)} ${String(i.total).padStart(3)}× across ${pad(where, 24)} ~${n(i.estTokens)}`;
}

/**
 * Advice, printed apart from the waste total on purpose.
 *
 * None of these numbers are added to `estWastedTokens`: the waste figure has
 * to stay one defensible number (ADR-008), and "you ran a read at high effort"
 * is a suggestion, not a cost.
 */
export function renderAdvice(a: Advice): string {
  const out: string[] = [];
  if (a.medianOpeningBytes > 0) {
    out.push(`  Session opening   median ~${n(Math.round(a.medianOpeningBytes / 4))} tokens over the first calls of ${a.openings.length} session(s)`);
  }
  const readers = a.byAgentBytes.filter((x) => x.readBytes > 0);
  if (readers.length > 1) {
    out.push(`  Reading ran on    ${readers.map((x) => `${x.agent} ~${n(Math.round(x.readBytes / 4))}`).join(" · ")}`);
  }
  for (const m of a.effortMismatch) {
    out.push(`  Effort            ${m.n} ${m.toolName} call(s) at ${m.level} effort — mechanical work rarely needs it`);
  }
  if (a.skillUse.length) {
    out.push(`  Skills invoked    ${a.skillUse.map((s) => `${s.skill} ${s.n}`).join(" · ")}   (installed-but-unused not visible)`);
  }
  if (a.compactions > 0) {
    out.push(`  Compactions       ${a.compactions} — context re-summarised, pure loss`);
  }
  return out.length ? ["", "", "Worth a look (not counted as waste)", ...out].join("\n") : "";
}

export function renderWaste(r: WasteReport): string {
  const out: string[] = [];
  const window = r.windowDays ? `Last ${r.windowDays} days` : "All time";
  out.push(`${window} · ${r.agents.length} agent(s) · ${r.events} events`, "");

  if (!r.items.length) {
    out.push(
      r.events
        ? "No repeated work found in this window. Either your agents are efficient, or the window is too short — try --days 30."
        : r.olderEvents
          ? `No events in this window, but ${r.olderEvents} older event(s) are in the ledger (imported history keeps its real dates) — try --days 30 or --days 90.`
          : "No events in this window. Run `opengate init`, use your agents, then come back.",
    );
    return out.join("\n");
  }

  out.push("Repeated work (the first call is free; repeats are counted)");
  for (const i of r.items) out.push(line(i));

  if (r.crossAgent.length) {
    out.push("", "Cross-agent duplication (the same work done by different agents)");
    for (const i of r.crossAgent) out.push(line(i));
  }

  const share = r.measuredOutputTokens > 0
    ? Math.round((r.estWastedTokens / r.measuredOutputTokens) * 100)
    : 0;
  const rate = Math.round(r.redundancyRate * 100);

  out.push(
    "",
    `Repeat rate      ${rate}%  (${r.redundantCalls} of ${r.analysable} analysable calls)`,
    `Estimated waste  ~${n(r.estWastedTokens)} tokens — ${share}% of ~${n(r.measuredOutputTokens)} tokens of tool output`,
    `                 ≈ $${usd(r.estWastedTokens)} at API list price (a subscription does not bill this)`,
    "",
    "Token figures are bytes ÷ 4, not a measured token count. Method: docs/measurement.md",
  );
  return out.join("\n");
}
