/**
 * The gate's seam to the team (ADR-029): an `ask` that the owner's signed policy routes to team approval.
 *
 *   route      from the owner-signed policy (re-verified on every read, team-policy-layer.ts). Absent = nothing changes.
 *   decide     files an encrypted, signed team ask and waits within the gate's deadline for the quorum.
 *              Hub unreachable / not a member / owner log inconsistent -> `unreachable`, never an approval:
 *              the policy's `unreachable` says "deny" (default, fail-closed) or "local" (the usual local path).
 *   local      route.local lets the local approver (Telegram/SMTP/panel) answer too: first answer wins, any denial wins.
 *   deferred   Hermes never waits in the hook: the team ask is filed beside the local request and `team hub sync`
 *              turns the team's verdict into that request's decision (team-bridge.ts).
 */
import { existsSync } from "node:fs";
import type { Approval, Approver } from "./approver.ts";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { fileDeferred } from "./team-bridge.ts";
import { openTeam, readView, teamApprover, type Ctx } from "./team-hub.ts";
import { bridge } from "./team-bridge.ts";
import type { TeamSeam } from "./telegram-chat.ts";
import { readTeamPolicy, routeMatches, teamConfigFile, type TeamRoute } from "./team-policy-layer.ts";
import type { SyncHub } from "./sync-hub.ts";

export type TeamRouteHit = { route: TeamRoute; ruleId: string; local: boolean; unreachable: "deny" | "local" };
export type TeamGate = {
  /** null: this ask is not routed to the team. */
  route(ruleKeys: readonly string[], toolName: string): TeamRouteHit | null;
  /** Files the team ask and waits for the verdict (never throws; failures answer via "team-unreachable"). */
  decide(hit: TeamRouteHit, q: { toolName: string; summary: string; reason: string }, budgetMs: number): Promise<Approval>;
  /** Hermes: a team ask beside the local deferred request. Best effort. */
  fileDeferred(hit: TeamRouteHit, q: { nonce: string; toolName: string; summary: string; ttlMs: number }): Promise<void>;
};

/** Every name a rule goes by in a team policy's route/quorum: its reason text and the first 12 hex of its identity hash. */
export function ruleKeysOf(rule: { reason?: string } | null, idHash: string | null): string[] {
  return [...(rule?.reason ? [rule.reason] : []), ...(idHash ? [idHash.slice(0, 12)] : [])];
}

export function teamGateFor(home: string, ledger: Ledger, deps: { hub?: SyncHub; now?: () => Date; pollMs?: number } = {}): TeamGate | null {
  if (!existsSync(teamConfigFile(home))) return null;
  let ctx: Ctx | undefined;
  const open = (): Ctx => (ctx ??= openTeam(home, ledger, { hub: deps.hub, now: deps.now }));
  return {
    route(ruleKeys, toolName) {
      const p = readTeamPolicy(home);
      if (p.state !== "ok" || !routeMatches(p.route, ruleKeys, toolName)) return null;
      const r = p.route!;
      const quorumRule = ruleKeys.find((k) => p.quorum?.rules?.[k] !== undefined);
      const ruleId = quorumRule ?? ruleKeys.find((k) => r.rules?.includes(k)) ?? ruleKeys.at(-1) ?? "";
      return { route: r, ruleId, local: r.local === true, unreachable: r.unreachable === "local" ? "local" : "deny" };
    },
    async decide(hit, q, budgetMs) {
      try {
        const ttlSec = Math.max(10, Math.ceil(budgetMs / 1000));
        const approver: Approver = teamApprover(open(), { ruleId: hit.ruleId, ttlSec, timeoutMs: Math.max(1000, budgetMs - 1500), ...(deps.pollMs ? { pollMs: deps.pollMs } : {}) });
        return await approver.ask({ ...q, summary: redact(q.summary) });
      } catch (e) {
        return { approved: false, via: "team-unreachable", detail: redact(e instanceof Error ? e.message : String(e)).slice(0, 200) };
      }
    },
    async fileDeferred(hit, q) {
      try {
        await fileDeferred(open(), { nonce: q.nonce, toolName: q.toolName, summary: q.summary, ruleId: hit.ruleId, ttlSec: Math.max(30, Math.round(q.ttlMs / 1000)) });
      } catch { /* the local request stands on its own */ }
    },
  };
}

/**
 * Team and local approver answer the same ask. An approval wins at once, and so does a real denial; an answer that is
 * not a verdict (the team unreachable, a local approver that errored) is set aside for the other side's answer.
 */
export async function raceTeamAndLocal(team: Promise<Approval>, local: Promise<Approval>): Promise<{ answer: Approval; teamDown: boolean }> {
  const noVerdict = (a: Approval): boolean => a.via === "team-unreachable" || a.via === "error" || a.via === "none";
  let teamDown = false;
  const t = team.then((a) => { if (a.via === "team-unreachable") teamDown = true; return a; });
  const first = await Promise.race([t.then((a) => ({ a, i: 0 })), local.then((a) => ({ a, i: 1 }))]);
  if (!noVerdict(first.a)) return { answer: first.a, teamDown };
  const other = await (first.i === 0 ? local : t);
  return { answer: noVerdict(other) ? (first.i === 0 ? other : first.a) : other, teamDown };
}

/**
 * What `opengate telegram chat` needs to let a phone button answer a team ask (telegram-chat.ts TeamSeam): this device's
 * member and role as of the last sync (the hub re-checks the role when the verdict is signed), and a bridge pass that
 * signs the recorded decision and sends it to the hub. null when this home is in no team.
 */
export function telegramTeamSeam(home: string, ledger: Ledger, deps: { hub?: SyncHub; now?: () => Date } = {}): TeamSeam | null {
  if (!existsSync(teamConfigFile(home))) return null;
  return {
    member() {
      const me = (readView(home) as { me?: { name?: unknown; role?: unknown } } | null)?.me;
      return me && typeof me.name === "string" && typeof me.role === "string" ? { name: me.name, role: me.role } : null;
    },
    forward: () => bridge(openTeam(home, ledger, { hub: deps.hub, now: deps.now })),
  };
}
