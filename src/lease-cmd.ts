/**
 * `opengate lease grant --level <1|2|3> --for <dur> [--agent <name>] [--note …] [--max-ok]` · `lease status` · `lease revoke [<id>]`.
 * Argv parsing, printing, receipts and the phone notice only; the rules live in lease.ts. The actor comes from the environment
 * (src/actor.ts), never from a flag: the agent runs this same command, and the gate's built-in rule asks the operator when it does.
 */
import { Ledger } from "./ledger.ts";
import { policyPath, readPolicyFile } from "./policy.ts";
import { redact } from "./redact.ts";
import { LEASE_DEFAULT_MAX_MS, activeLeases, addLease, describeLease, leaseState, parseLeaseDuration, revokeLeases, type LeaseLevel } from "./lease.ts";
import { expiredText, grantedText, notifyLease, revokedText, startExpiryWatch } from "./lease-notify.ts";

const USAGE = `usage:
  opengate lease grant --level <1|2|3> --for <30m|6h|1d> [--agent <name>] [--note "…"] [--max-ok]
  opengate lease status
  opengate lease revoke [<id>]
Level 1 routine asks (deploy, remote ssh, installs) · 2 + risky-but-recoverable (remote/db writes, secrets to your own hosts) ·
3 + everything else a built-in rule stops except the never-relaxed set. Max 24h (--max-ok up to 7d). docs/reference/policy.md has the table.`;

export type LeaseCtx = { actor: string; session: string | null; home?: string };

function receipt(type: string, ctx: LeaseCtx, payload: Record<string, unknown>): void {
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger();
    ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType: type, cwd: null, payload });
  } catch { /* the lease is written; a failed receipt must not undo it */ } finally { try { ledger?.close(); } catch { /* */ } }
}

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function cmdLease(args: string[], ctx: LeaseCtx): Promise<number> {
  const sub = args[0];
  const fail = (msg: string): number => { console.error(`opengate: ${msg}`); return 2; };
  const home = ctx.home;
  if (sub === "grant") {
    const lv = Number(opt(args, "level"));
    const dur = opt(args, "for");
    if (!opt(args, "level") || !dur) return fail(`--level and --for are both required\n${USAGE}`);
    if (lv !== 1 && lv !== 2 && lv !== 3) return fail("--level takes 1, 2 or 3");
    const forMs = parseLeaseDuration(dur);
    if (forMs === null) return fail("--for takes 30m, 6h or 1d");
    let granted;
    try {
      granted = addLease({ ...(home ? { home } : {}), forMs, level: lv as LeaseLevel, actor: ctx.actor, maxOk: args.includes("--max-ok"), ...(opt(args, "agent") ? { agent: opt(args, "agent")! } : {}), ...(opt(args, "note") ? { note: opt(args, "note")! } : {}) });
    } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
    const l = granted.lease;
    console.log(`Lease ${l.id}: level ${l.level}${l.agent ? ` for ${l.agent}` : ""} until ${l.expires} (${dur}) — written to ${granted.path}.`);
    console.log("Until then the built-in asks that level covers are allowed (the receipt says `lease <id>`); your own deny rules and the never-relaxed set stay. `opengate lease revoke` ends it.");
    receipt("LeaseGranted", ctx, { id: l.id, level: l.level, actor: ctx.actor, expires: l.expires, for_ms: forMs, agent: l.agent ?? null, note: l.note ? redact(l.note) : null, over_24h: forMs > LEASE_DEFAULT_MAX_MS });
    const n = await notifyLease(grantedText(l), { ...(home ? { home } : {}) });
    console.log(n.sent ? "Phone notified." : `Phone not notified (${n.detail}).`);
    if (n.sent) startExpiryWatch(l);
    return 0;
  }
  if (sub === "status" || sub === undefined) {
    const file = readPolicyFile(policyPath(home));
    const now = Date.now();
    const all = file?.leases ?? [];
    const live = activeLeases(all, now, undefined);
    if (!live.length) console.log("No active lease — the gate asks as its rules say.");
    else { console.log(`${live.length} active lease(s):`); for (const l of live) console.log(`  ${describeLease(l, now)}`); }
    const gone = all.filter((l) => leaseState(l, now).state !== "active");
    if (gone.length) console.log(`${gone.length} expired (inert): opengate policy prune --expired`);
    return 0;
  }
  if (sub === "revoke") {
    const id = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
    const r = revokeLeases({ ...(home ? { home } : {}), ...(id ? { id } : {}) });
    if (!r.revoked.length) { console.log(id ? `No active lease ${id}.` : "No active lease."); return 0; }
    console.log(`Revoked ${r.revoked.map((l) => l.id).join(", ")} (backup ${r.backup}). The gate asks as its rules say.`);
    receipt("LeaseRevoked", ctx, { ids: r.revoked.map((l) => l.id), actor: ctx.actor });
    await notifyLease(revokedText(r.revoked), { ...(home ? { home } : {}) });
    return 0;
  }
  if (sub === "watch") { // internal: the detached expiry timer `grant` starts
    const id = args[1];
    const l = readPolicyFile(policyPath(home))?.leases?.find((x) => x.id === id);
    if (!l) return 0;
    const at = leaseState(l, Date.now()).at ?? 0;
    for (let left = at - Date.now(); left > 0; left = at - Date.now()) await new Promise((r) => setTimeout(r, Math.min(left + 500, 2_000_000_000)));
    if (readPolicyFile(policyPath(home))?.leases?.some((x) => x.id === id)) { // not revoked meanwhile
      receipt("LeaseExpired", ctx, { id });
      await notifyLease(expiredText(l), { ...(home ? { home } : {}) });
    }
    return 0;
  }
  return fail(USAGE);
}
