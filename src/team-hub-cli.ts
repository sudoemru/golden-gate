/** `opengate team hub …` (ADR-028). Thin: every verb is a function of team-hub.ts. */
import { readFileSync } from "node:fs";
import { Ledger, opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { agentRefusal } from "./actor.ts";
import {
  answerApproval, createAcceptToken, createInvite, createTeam, joinTeam, loadState, openTeam, pendingAsks, publishPolicy, readView, requestApproval, revokeMember,
  setRole, sync, transferOwnership, waitForApproval, TEAM_ROLES, type Ctx, type QuorumConfig, type TeamRole,
} from "./team-hub.ts";
import { bridge, type BridgeResult, type MirrorNotice } from "./team-bridge.ts";
import { notifyApproval } from "./approval-notify.ts";
import { telegramEnv } from "./approver-telegram.ts";
import { inboxLive } from "./telegram-inbox.ts";
import type { TeamRoute } from "./team-policy-layer.ts";

export const TEAM_HUB_USAGE = [
  "Usage: opengate team hub <verb>",
  "  create --hub <address> --name <me> [--device <label>]   start a team; you are the owner",
  "  invite [--role admin|member|viewer] [--ttl-hours N]         one-time signed invite code (owner)",
  "  join <code> --name <me> [--device <label>] [--hub <address>]",
  "  sync [--stats]                                          fetch, verify, decrypt, apply policy; owner admits joiners; mirrors asks you may answer into the local approvals (panel/Telegram/`opengate approve`) and sends your answers back",
  "  watch [--interval <sec>] [--once]                       sync in a loop (default 5s) so panel/Telegram answers reach the team quickly",
  "  transfer accept [--ttl-hours N]                         (successor) print a signed acceptance code to hand to the owner",
  "  transfer give <code> [--demote-to admin|member|viewer]      (owner) hand ownership over; your log freezes, the successor's signed log continues",
  "  status [--json]                                         members, devices, last sync, pending, approval latency",
  "  revoke <name|fingerprint> [--device <label>]            remove + re-key (owner)",
  "  role <name> <admin|member|viewer>                           (owner)",
  "  policy publish <file> [--quorum-default N] [--quorum <ruleId>=N]… [--route-all | --route-rule <id>… | --route-tool <T>…] [--route-local] [--on-unreachable deny|local]",
  "                                                          sign the next policy version (owner). A route sends matching `ask` rules to team approvers; default is team-only, fail-closed",
  "  policy show",
  "  ask --tool <T> --summary <text> [--rule <id>] [--wait <sec>]   ask the team's approvers",
  "  pending                                                 asks you can answer",
  "  approve <requestId> | deny <requestId>                  answer as approver/owner",
  "  api token | serve [--port N]                            (owner, your terminal) read-only loopback HTTP API: /v1/members /v1/policies /v1/approvals; bearer token in the keychain",
].join("\n");

function parse(args: string[]): { pos: string[]; flags: Map<string, string[]> } {
  const pos: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const next = args[i + 1];
      const val = next === undefined || next.startsWith("--") ? "true" : (i++, next);
      flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), val]);
    } else pos.push(a);
  }
  return { pos, flags };
}

/** Phone notice for a mirrored team ask: Telegram with signed buttons when configured; otherwise the panel/CLI show it. */
async function bridgeOnce(c: Ctx, ledger: Ledger): Promise<BridgeResult> {
  const tg = telegramEnv();
  const timeout: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
  const notify = tg.token && tg.chat ? (n: MirrorNotice) => notifyApproval(n, { env: tg, ledger, fetch: timeout, inboxLive: inboxLive() }) : undefined;
  return bridge(c, { ...(notify ? { notify } : {}) });
}

export async function runTeamHubCommand(args: string[]): Promise<number> {
  const { pos, flags } = parse(args);
  const f = (n: string): string | undefined => flags.get(n)?.at(-1);
  const verb = pos[0];
  const out = (s: string): void => console.log(redact(s));
  if (!verb) { console.log(TEAM_HUB_USAGE); return 1; }
  const home = opengateHome();
  const ledger = new Ledger();
  try {
    switch (verb) {
      case "create": {
        if (!f("hub") || !f("name")) throw new Error("team hub create needs --hub <address> and --name <me>");
        const c = await createTeam(home, ledger, { hub: f("hub")!, name: f("name")!, device: f("device") });
        out(`Team ${c.cfg.teamId} created; you are the owner (${c.id.fingerprint}).\nNext: opengate team hub invite --role admin`);
        return 0;
      }
      case "join": {
        if (!pos[1] || !f("name")) throw new Error("team hub join <code> --name <me>");
        const c = await joinTeam(home, ledger, pos[1], { name: f("name")!, device: f("device"), hub: f("hub") });
        out(`Join request sent to ${c.cfg.ownerName}'s team ${c.cfg.teamId}. The owner's next \`team hub sync\` admits you; then run \`team hub sync\` here.`);
        return 0;
      }
    }
    const c = openTeam(home, ledger);
    switch (verb) {
      case "invite": {
        const role = (f("role") ?? "member") as TeamRole;
        if (!TEAM_ROLES.includes(role)) throw new Error("role must be admin, member or viewer (approver = admin)");
        console.log(createInvite(c, { role, ttlHours: f("ttl-hours") ? Number(f("ttl-hours")) : undefined }));
        console.error("Send this code over a channel you trust (it carries a one-time key). Valid once, 48h by default.");
        return 0;
      }
      case "watch": {
        const every = Math.max(1, Number(f("interval") ?? 5)) * 1000;
        for (;;) {
          try { const r = await sync(c); const b = await bridgeOnce(c, ledger); if (b.mirrored || b.forwarded || b.settled || r.admitted.length) out(`${new Date().toISOString()} mirrored ${b.mirrored} forwarded ${b.forwarded} settled ${b.settled}`); } catch (e) { console.error(redact(`watch: ${(e as Error).message}`)); }
          if (flags.has("once")) return 0;
          await new Promise((res) => setTimeout(res, every));
        }
      }
      case "transfer": {
        if (pos[1] === "accept") { console.log(await createAcceptToken(c, { ttlHours: f("ttl-hours") ? Number(f("ttl-hours")) : undefined })); console.error("Give this code to the current owner over a channel you trust."); return 0; }
        if (pos[1] === "give") {
          if (!pos[2]) throw new Error("team hub transfer give <code>");
          const r = await transferOwnership(c, pos[2], { demoteTo: (f("demote-to") ?? "approver") as TeamRole });
          out(`ownership handed to ${r.to} (log seq ${r.seq}). Your owner log is frozen; ${r.to}'s next sync makes them the owner on their device, every other member adopts it on theirs.`);
          return 0;
        }
        throw new Error("team hub transfer accept | give <code>");
      }
      case "sync": {
        const r = await sync(c, { stats: flags.has("stats") });
        const b = await bridgeOnce(c, ledger);
        if (b.mirrored || b.forwarded || b.settled) out(`team approvals: mirrored ${b.mirrored} (answer in the panel, Telegram or \`opengate approve\`), forwarded ${b.forwarded}, settled ${b.settled}`);
        for (const e of b.errors) out(`approval note: ${e}`);
        out(`members ${r.members}, epoch ${r.epoch}, keys ${r.keysHeld.join(",") || "none"}${r.admitted.length ? `, admitted ${r.admitted.join(",")}` : ""}${r.policyApplied ? `, policy v${r.policyApplied.version} applied (loosened ${r.policyApplied.loosened.length}, tightened ${r.policyApplied.tightened.length})` : ""}${r.pendingJoin ? " — waiting for the owner to admit you" : ""}`);
        if (Object.keys(r.refused).length) out(`refused records: ${JSON.stringify(r.refused)}`);
        for (const g of r.gaps) out(`WARNING: ${g}`);
        return 0;
      }
      case "api": {
        // The Owner API (owner-api.ts): read-only, loopback, token in the OS keychain. The owner's terminal only.
        const refusal = agentRefusal("`team hub api` (it mints or serves the owner's read-only token)");
        if (refusal) { console.error(refusal); return 2; }
        const o = await import("./owner-api.ts");
        if (pos[1] === "token") {
          const token = o.provisionOwnerToken();
          out(`Stored in the keychain as '${o.OWNER_API_SECRET}' (replaces any earlier token). Shown once — give it to your own tooling as 'Authorization: Bearer <token>':\n${token}`);
          return 0;
        }
        if (pos[1] === "serve") {
          const token = o.readOwnerToken();
          if (!token) throw new Error("no Owner API token in the keychain — run `opengate team hub api token` first");
          const port = f("port") ? Number(f("port")) : o.OWNER_API_PORT;
          const h = await o.serveOwnerApi({ port, token, view: o.ownerView(c), ledger });
          out(`Owner API (read-only) on ${h.url} — GET /v1/ping /v1/members /v1/policies /v1/approvals /v1/roles. Ctrl-C to stop.`);
          await new Promise<void>((done) => { process.once("SIGINT", () => done()); process.once("SIGTERM", () => done()); });
          await h.close();
          return 0;
        }
        throw new Error("team hub api token | serve [--port N]");
      }
      case "status": {
        const v = readView(home);
        if (!v) { out("No synced view yet — run `opengate team hub sync`."); return 1; }
        if (flags.has("json")) { out(JSON.stringify(v, null, 2)); return 0; }
        const m = v.members as Array<{ name: string; device: string; role: string; lastSeen: string | null; policyVersion: number; me: boolean }>;
        out(`team ${(v.team as { id: string }).id} · epoch ${(v.team as { epoch: number }).epoch} · policy v${(v.policy as { version: number }).version}`);
        for (const x of m) out(`  ${x.me ? "*" : " "} ${x.name.padEnd(14)} ${x.device.padEnd(10)} ${x.role.padEnd(9)} last seen ${x.lastSeen ?? "—"}  policy v${x.policyVersion}`);
        const a = v.approvals as { total: number; approved: number; denied: number; latency: { n: number; p50Ms: number | null; p90Ms: number | null } };
        out(`approvals: ${a.total} asked, ${a.approved} approved, ${a.denied} denied; latency p50 ${a.latency.p50Ms ?? "—"} ms, p90 ${a.latency.p90Ms ?? "—"} ms (n=${a.latency.n})`);
        out(`pending: ${(v.pending as unknown[]).length}`);
        return 0;
      }
      case "revoke": {
        if (!pos[1]) throw new Error("team hub revoke <name|fingerprint>");
        const r = await revokeMember(c, pos[1], f("device"));
        out(`revoked ${r.name} (${r.device}); new key epoch ${r.epoch} wrapped to the remaining members; records after seq ${r.upTo} from that key are refused.`);
        return 0;
      }
      case "role": {
        if (!pos[1] || !pos[2]) throw new Error("team hub role <name> <admin|member|viewer>");
        await setRole(c, pos[1], pos[2] as TeamRole);
        out(`${pos[1]} is now ${pos[2]}`);
        return 0;
      }
      case "policy": {
        if (pos[1] === "publish") {
          if (!pos[2]) throw new Error("team hub policy publish <file>");
          const q: QuorumConfig = {};
          if (f("quorum-default")) q.default = Number(f("quorum-default"));
          for (const kv of flags.get("quorum") ?? []) { const [k, n] = kv.split("="); if (!k || !n) throw new Error("--quorum <ruleId>=N"); (q.rules ??= {})[k] = Number(n); }
          const route: TeamRoute = {};
          if (flags.has("route-all")) route.all = true;
          const rr = (flags.get("route-rule") ?? []).filter((x) => x !== "true"), rt = (flags.get("route-tool") ?? []).filter((x) => x !== "true");
          if (rr.length) route.rules = rr;
          if (rt.length) route.tools = rt;
          if (flags.has("route-local")) route.local = true;
          if (f("on-unreachable")) route.unreachable = f("on-unreachable") as "deny" | "local";
          const routed = route.all || route.rules || route.tools;
          const r = await publishPolicy(c, readFileSync(pos[2], "utf8"), q.default !== undefined || q.rules ? q : undefined, routed ? route : undefined);
          out(`team policy v${r.version} signed and published.${r.loosened.length ? `\nLOOSENED: ${r.loosened.join("; ")}` : ""}${r.tightened.length ? `\ntightened: ${r.tightened.join("; ")}` : ""}`);
          return 0;
        }
        const st = await loadState(c);
        out(st.policy ? `v${st.policy.version} ${st.policy.hash.slice(0, 12)}\n${JSON.stringify(st.policy.body.policy, null, 2)}\nquorum: ${JSON.stringify(st.policy.body.quorum ?? { default: 1 })}` : "no team policy published yet");
        return 0;
      }
      case "ask": {
        if (!f("tool") || !f("summary")) throw new Error("team hub ask --tool <T> --summary <text>");
        const { requestId, needed } = await requestApproval(c, { toolName: f("tool")!, summary: f("summary")!, ruleId: f("rule") });
        out(`asked (need ${needed}): ${requestId}`);
        if (f("wait")) {
          const r = await waitForApproval(c, requestId, { timeoutMs: Number(f("wait")) * 1000 });
          out(`${r.state}${r.approvals.length ? ` by ${r.approvals.join(", ")}` : ""}${r.deniedBy ? ` (denied by ${r.deniedBy})` : ""}`);
          return r.state === "approved" ? 0 : 2;
        }
        return 0;
      }
      case "pending": {
        const rows = pendingAsks(await loadState(c), c.id.fingerprint, Date.now()).filter((a) => !a.mine);
        out(rows.length ? rows.map((a) => `${a.requestId}  ${a.requester.name} · ${a.toolName} · ${a.summary.slice(0, 100)} · ${a.have}/${a.needed}${a.answered ? " (you answered)" : ""}`).join("\n") : "nothing pending");
        return 0;
      }
      case "approve":
      case "deny": {
        if (!pos[1]) throw new Error(`team hub ${verb} <requestId>`);
        const r = await answerApproval(c, pos[1], verb === "approve");
        out(`${verb === "approve" ? "approved" : "denied"} — ask is now ${r.state} (${r.approvals.length}/${r.needed})`);
        return 0;
      }
      default:
        console.log(TEAM_HUB_USAGE);
        return 1;
    }
  } catch (err) {
    console.error(redact(`opengate team hub: ${(err as Error).message}`));
    return 1;
  } finally {
    ledger.close();
  }
}
