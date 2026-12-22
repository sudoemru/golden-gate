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
import { DEFAULT_HUB, hubForDir, hubHome, hubMapFile, namedHubs } from "./team-hub-map.ts";
import { openHub } from "./team-hubs.ts";

export { raceTeamAndLocal, ruleKeysOf } from "./team-race.ts";

/** `hub`: the NAMED hub that routed this ask (the project directory is mapped to it); absent = the default hub. */
export type TeamRouteHit = { route: TeamRoute; ruleId: string; local: boolean; unreachable: "deny" | "local"; hub?: string };
export type TeamGate = {
  /** null: this ask is not routed to the team. */
  route(ruleKeys: readonly string[], toolName: string): TeamRouteHit | null;
  /** Files the team ask and waits for the verdict (never throws; failures answer via "team-unreachable"). */
  decide(hit: TeamRouteHit, q: { toolName: string; summary: string; reason: string }, budgetMs: number): Promise<Approval>;
  /** Hermes: a team ask beside the local deferred request. Best effort. */
  fileDeferred(hit: TeamRouteHit, q: { nonce: string; toolName: string; summary: string; ttlMs: number }): Promise<void>;
};

export function teamGateFor(home: string, ledger: Ledger, deps: { hub?: SyncHub; hubFor?: (name: string) => SyncHub | undefined; now?: () => Date; pollMs?: number; cwd?: string } = {}): TeamGate | null {
  const hasDefault = existsSync(teamConfigFile(home));
  // A home with only NAMED hubs still has a gate when a directory is mapped to one (team-hub-map.ts).
  if (!hasDefault && !existsSync(hubMapFile(home))) return null;
  const ctxs = new Map<string, Ctx>();
  const open = (name?: string): Ctx => {
    const key = name ?? DEFAULT_HUB;
    let c = ctxs.get(key);
    if (!c) {
      c = name === undefined ? openTeam(home, ledger, { hub: deps.hub, now: deps.now }) : openHub(home, name, ledger, { ...(deps.hubFor?.(name) ? { hub: deps.hubFor(name)! } : {}), ...(deps.now ? { now: deps.now } : {}) });
      ctxs.set(key, c);
    }
    return c;
  };
  return {
    route(ruleKeys, toolName) {
      // The hub the working directory is mapped to speaks first (its approvers are the client's); then the default hub's route, as before.
      const mapped = existsSync(hubMapFile(home)) ? hubForDir(home, deps.cwd ?? process.cwd()) : { state: "none" as const };
      for (const name of [...(mapped.state === "hub" ? [mapped.name] : []), undefined]) {
        const p = readTeamPolicy(hubHome(home, name));
        if (p.state !== "ok" || !routeMatches(p.route, ruleKeys, toolName)) continue;
        const r = p.route!;
        const quorumRule = ruleKeys.find((k) => p.quorum?.rules?.[k] !== undefined);
        const ruleId = quorumRule ?? ruleKeys.find((k) => r.rules?.includes(k)) ?? ruleKeys.at(-1) ?? "";
        return { route: r, ruleId, local: r.local === true, unreachable: r.unreachable === "local" ? "local" : "deny", ...(name ? { hub: name } : {}) };
      }
      return null;
    },
    async decide(hit, q, budgetMs) {
      try {
        const ttlSec = Math.max(10, Math.ceil(budgetMs / 1000));
        const approver: Approver = teamApprover(open(hit.hub), { ruleId: hit.ruleId, ttlSec, timeoutMs: Math.max(1000, budgetMs - 1500), ...(deps.pollMs ? { pollMs: deps.pollMs } : {}) });
        return await approver.ask({ ...q, summary: redact(q.summary) });
      } catch (e) {
        return { approved: false, via: "team-unreachable", detail: redact(e instanceof Error ? e.message : String(e)).slice(0, 200) };
      }
    },
    async fileDeferred(hit, q) {
      try {
        await fileDeferred(open(hit.hub), { nonce: q.nonce, toolName: q.toolName, summary: q.summary, ruleId: hit.ruleId, ttlSec: Math.max(30, Math.round(q.ttlMs / 1000)) });
      } catch { /* the local request stands on its own */ }
    },
  };
}

/**
 * What `opengate telegram chat` needs to let a phone button answer a team ask (telegram-chat.ts TeamSeam): this device's
 * member and role as of the last sync (the hub re-checks the role when the verdict is signed), and a bridge pass that
 * signs the recorded decision and sends it to the hub. null when this home is in no team.
 */
export function telegramTeamSeam(home: string, ledger: Ledger, deps: { hub?: SyncHub; hubFor?: (name: string) => SyncHub | undefined; now?: () => Date } = {}): TeamSeam | null {
  if (!existsSync(teamConfigFile(home)) && namedHubs(home).length === 0) return null;
  // `hub`: the named hub an ask came from (its mirrored request carries the name); absent = the default hub.
  const homeOf = (hub?: string): string | null => { try { return hubHome(home, hub); } catch { return null; } };
  return {
    member(hub) {
      const hh = homeOf(hub);
      const me = (hh ? readView(hh) as { me?: { name?: unknown; role?: unknown } } | null : null)?.me;
      return me && typeof me.name === "string" && typeof me.role === "string" ? { name: me.name, role: me.role } : null;
    },
    forward: (hub) => !hub || hub === DEFAULT_HUB
      ? bridge(openTeam(home, ledger, { hub: deps.hub, now: deps.now }))
      : bridge(openHub(home, hub, ledger, { ...(deps.hubFor?.(hub) ? { hub: deps.hubFor(hub)! } : {}), ...(deps.now ? { now: deps.now } : {}) }), { hub }),
  };
}
