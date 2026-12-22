/**
 * `opengate trust all --for 1h|1d|1w|<span> [--critical]` · `opengate trust off` · `opengate trust status [--json]`
 *
 * "Her şeye onay" (standing.ts kind "all"): for the chosen span every ask of every agent passes unasked — except the gate's
 * own governance and built-in denies (never), and deletes / database writes / deploys unless `--critical` was given.
 *
 * `trust all` is the operator's authority: refused for an agent identity and for anything without a terminal (actor.ts),
 * and the gate asks about the command text when an agent types it (policy.ts governance verbs). `trust off` only tightens,
 * so anyone may run it; `trust status` only reads.
 */
import type { Ledger } from "./ledger.ts";
import { actorFromEnv, agentRefusal } from "./actor.ts";
import { parseTrustSpan, standingMaxMs, standingSpanText, TRUST_CRITICAL } from "./approval-ttl.ts";
import { createTrustAll, endTrustAll, trustAllActive, trustLine, type StandingPolicy } from "./standing.ts";
import { activeHalt } from "./halt.ts";

export const TRUST_USAGE = "Usage: opengate trust all --for 1h|1d|1w|<span> [--critical]   |   opengate trust off   |   opengate trust status [--json]";

export type TrustCmdDeps = {
  ledger: Ledger; policy: StandingPolicy; home: string;
  env?: Record<string, string | undefined>; tty?: boolean; now?: number;
  out: (line: string) => void; err: (line: string) => void;
};

const value = (args: string[], name: string): string | undefined => {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};

/** Returns the exit code. */
export function cmdTrust(args: string[], d: TrustCmdDeps): number {
  const now = d.now ?? Date.now();
  const sub = args[0];
  if (sub === "status" || sub === undefined) {
    const g = trustAllActive(d.ledger, d.policy, now);
    if (args.includes("--json")) {
      d.out(JSON.stringify(g ? { on: true, id: g.id, until: g.expiresAt, span: standingSpanText(g.spanMs), includeCritical: g.includeCritical, uses: g.uses, via: g.via } : { on: false }, null, 2));
      return 0;
    }
    d.out(trustLine(g, now) ?? "Trust-all (\"Her şeye onay\") is OFF: the gate asks as the policy says. Open it in your own terminal with `opengate trust all --for 1h|1d|1w [--critical]`, or write \"güven\" to the Telegram bot.");
    return 0;
  }
  if (sub === "off") {
    const ended = endTrustAll(d.ledger, d.policy, { by: actorFromEnv(d.env, d.tty), why: "trust off", now });
    d.out(ended.length ? `Trust-all ended (${ended.map((g) => `${g.id}, ${g.uses} pass${g.uses === 1 ? "" : "es"}`).join("; ")}): the gate asks again from the next call.` : "Trust-all was not on.");
    return 0;
  }
  if (sub !== "all") { d.err(TRUST_USAGE); return 2; }

  const refusal = agentRefusal("`opengate trust all` (it lets every ask pass unasked)", d.env, d.tty);
  if (refusal) { d.err(refusal); return 2; }
  const raw = value(args, "for");
  if (raw === undefined) { d.err(`opengate: say for how long: --for 1h, 1d, 1w or another span (1m–${standingSpanText(standingMaxMs(d.policy))}).\n${TRUST_USAGE}`); return 2; }
  const forMs = parseTrustSpan(raw);
  if (forMs === null) { d.err(`opengate: --for "${raw.slice(0, 20)}" is not a span like 90m, 1h, 1d or 1w (1m–30d)`); return 2; }
  const critical = args.includes("--critical");
  const made = createTrustAll(d.ledger, { forMs, critical, via: "cli", policy: d.policy, now, halted: activeHalt(d.home, now) !== null });
  if (!made.ok) { d.err(`opengate: ${made.message}`); return 1; }
  const g = made.grant;
  d.out(`TRUST-ALL ${g.id} is ON until ${new Date(g.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC (${standingSpanText(g.spanMs)}): every ask of every agent passes without asking. Never covered: the gate's own governance, built-in denies. ${critical ? `⚠ CRITICAL INCLUDED: ${TRUST_CRITICAL.join(", ")} asks pass unasked too.` : `${TRUST_CRITICAL.join(", ")} asks still ask (open with --critical to include them).`}`);
  d.out("Each pass is a StandingGrantUsed receipt (kind \"all\"). While the Telegram chat loop runs the phone gets an hourly digest and a warning 10 minutes before the end. End it now: opengate trust off (an operator halt ends it too).");
  return 0;
}
