/**
 * "Her şeye onay" — what the phone hears while it is open (standing.ts kind "all"):
 *
 *   - an hourly digest of the calls it let through (counted from the StandingGrantUsed receipts: tools, agents, how many were
 *     in a critical class). An hour in which nothing passed sends nothing, but is still receipted;
 *   - one warning 10 minutes before it runs out (not for a span of 10 minutes or less: the operator just chose that);
 *   - one closing summary when it ended — ran out, `trust off` / "Kapat", replaced, or incident mode.
 *
 * `dueTrustNotices` is pure over the ledger and a clock; `markTrustNotice` writes the `TrustAllNotice` receipt that makes each
 * one go out once (written only after the message was sent, so a failed send is retried on the next pass). `trustTick` is the
 * chat loop's pass (telegram-chat.ts `runChat`): it also ends the mode when an operator halt is in force. No message carries a
 * command or its text: tool names and counts only.
 */
import type { Api } from "./approver-telegram.ts";
import type { Ledger } from "./ledger.ts";
import { activeHalt } from "./halt.ts";
import { endTrustAll, grantViews, INCIDENT_WHY, type GrantView, type StandingPolicy } from "./standing.ts";
import { leftTr, trustOffKeyboard } from "./trust-telegram.ts";

export const TRUST_DIGEST_MS = 3_600_000;
export const TRUST_WARN_MS = 10 * 60_000;

export type TrustNotice = {
  grant: string; kind: "digest" | "expiry-warning" | "ended"; text: string;
  /** Nothing to say (an hour with no pass): receipted, not sent. */
  silent: boolean;
  /** The message carries the signed "Kapat" button (only while the mode is still open). */
  off: boolean;
  receipt: Record<string, unknown>;
};

const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

type Use = { id: number; tool: string; agent: string; critical: boolean; klass: string };

function tally(uses: Use[]): string {
  const count = (key: (u: Use) => string): string => {
    const m = new Map<string, number>();
    for (const u of uses) m.set(key(u), (m.get(key(u)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`).join(", ");
  };
  const crit = uses.filter((u) => u.critical && ["destructive", "database", "deploy"].includes(u.klass)).length;
  return `${count((u) => u.tool || "?")} · ajan: ${count((u) => u.agent || "?")}${crit ? ` · 🔴 kritik sınıf: ${crit}` : ""}`;
}

const WHY_TR = (why: string): string =>
  why === INCIDENT_WHY ? "olay kipi (halt) kapattı" : why.startsWith("trust off") ? "kapatıldı" : why.startsWith("replaced") ? "yenisiyle değiştirildi" : "iptal edildi";

/** Every notice that is due at `now` and has no receipt yet. Reads only. */
export function dueTrustNotices(ledger: Ledger, policy: StandingPolicy, now = Date.now()): TrustNotice[] {
  const grants = grantViews(ledger, policy, now).filter((g) => g.kind === "all");
  if (!grants.length) return [];
  const first = Math.min(...grants.map((g) => g.eventId));
  const sent = new Map<string, Array<Record<string, unknown>>>();
  for (const e of ledger.ofTypeAfter("TrustAllNotice", first)) { const p = parse(e.payload); if (typeof p.grant === "string") sent.set(p.grant, [...(sent.get(p.grant) ?? []), p]); }
  const uses = new Map<string, Use[]>();
  for (const e of ledger.ofTypeAfter("StandingGrantUsed", first)) {
    const p = parse(e.payload);
    if (typeof p.grant !== "string" || p.kind !== "all") continue;
    uses.set(p.grant, [...(uses.get(p.grant) ?? []), { id: e.id, tool: String(e.toolName ?? ""), agent: String(e.agent ?? ""), critical: p.critical === true, klass: String(p.class ?? "") }]);
  }
  const whyRevoked = new Map<string, string>();
  for (const e of ledger.ofTypeAfter("StandingGrantRevoked", first)) { const p = parse(e.payload); if (typeof p.grant === "string" && !whyRevoked.has(p.grant)) whyRevoked.set(p.grant, String(p.why ?? "")); }

  const out: TrustNotice[] = [];
  for (const g of grants) {
    const mine = sent.get(g.id) ?? [];
    if (mine.some((n) => n.kind === "ended")) continue;
    const digests = mine.filter((n) => n.kind === "digest");
    const lastHour = Math.max(0, ...digests.map((n) => Number(n.hour) || 0));
    const upto = Math.max(g.eventId, ...digests.map((n) => Number(n.uptoEvent) || 0));
    const all = uses.get(g.id) ?? [];
    const fresh = all.filter((u) => u.id > upto);
    const uptoEvent = Math.max(upto, ...fresh.map((u) => u.id));
    if (g.state === "off") continue; // suspended by policy, not ended: it may come back, so nothing is summed up yet
    if (g.state !== "active") {
      const why = g.state === "expired" ? "süre doldu" : WHY_TR(whyRevoked.get(g.id) ?? "");
      out.push({
        grant: g.id, kind: "ended", silent: false, off: false,
        text: `Her şeye onay BİTTİ (${why}) — kapı yeniden soruyor.\nToplam ${all.length} çağrı sorulmadan geçti${all.length ? `: ${tally(all)}` : ""}.${fresh.length && fresh.length !== all.length ? `\nSon özetten beri: ${fresh.length} çağrı — ${tally(fresh)}.` : ""}\nMakbuzlar: opengate grants --all`,
        receipt: { grant: g.id, kind: "ended", count: all.length, uptoEvent, why: g.state === "expired" ? "expired" : whyRevoked.get(g.id) ?? "revoked" },
      });
      continue;
    }
    const hour = Math.floor((now - g.createdAt) / TRUST_DIGEST_MS);
    if (hour > lastHour) {
      out.push({
        grant: g.id, kind: "digest", silent: fresh.length === 0, off: true,
        text: `Her şeye onay — son özetten beri ${fresh.length} çağrı sorulmadan geçti: ${tally(fresh)}.\nKalan süre: ${leftTr(g.expiresAt - now)}${g.includeCritical ? " · 🔴 kritikler dahil" : ""}.`,
        receipt: { grant: g.id, kind: "digest", hour, count: fresh.length, uptoEvent },
      });
    }
    if (g.spanMs > TRUST_WARN_MS && g.expiresAt - now <= TRUST_WARN_MS && !mine.some((n) => n.kind === "expiry-warning")) {
      out.push({
        grant: g.id, kind: "expiry-warning", silent: false, off: true,
        text: `⏱ Her şeye onay ${leftTr(g.expiresAt - now)} sonra bitiyor (şimdiye dek ${all.length} çağrı geçti). Bitince kapı yeniden sorar; sürdürmek için yeniden aç: güven`,
        receipt: { grant: g.id, kind: "expiry-warning", count: all.length },
      });
    }
  }
  return out;
}

/** The receipt that makes a notice go out once. */
export function markTrustNotice(ledger: Ledger, n: TrustNotice, sent: boolean): void {
  ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "TrustAllNotice", payload: { ...n.receipt, sent } });
}

/**
 * One pass of the chat loop: end the mode if an operator halt is in force, then send what is due. Never throws. Returns the
 * number of messages sent. A message that could not be sent is not receipted and is tried again on the next pass.
 */
export async function trustTick(a: { ledger: Ledger; policy: StandingPolicy; api: Api; chat: string; secret: Buffer; home?: string; now?: number; /** Test seam: is a halt in force? Default: halt.json of `home`. */ halted?: () => boolean }): Promise<number> {
  const now = a.now ?? Date.now();
  let sent = 0;
  try {
    const halted = a.halted ? a.halted() : a.home !== undefined && activeHalt(a.home, now) !== null;
    if (halted) endTrustAll(a.ledger, a.policy, { by: "chat-loop", why: INCIDENT_WHY, now });
    for (const n of dueTrustNotices(a.ledger, a.policy, now)) {
      if (n.silent) { markTrustNotice(a.ledger, n, false); continue; }
      try {
        await a.api("sendMessage", { chat_id: a.chat, text: n.text, ...(n.off ? { reply_markup: trustOffKeyboard(a.secret, n.grant) } : {}) });
      } catch { continue; }
      markTrustNotice(a.ledger, n, true);
      sent++;
    }
  } catch { /* the loop goes on; the next pass tries again */ }
  return sent;
}

/** For tests and `trust status --json`: the notices already receipted for a grant. */
export function trustNoticesSent(ledger: Ledger, g: Pick<GrantView, "id" | "eventId">): Array<Record<string, unknown>> {
  return ledger.ofTypeAfter("TrustAllNotice", g.eventId).map((e) => parse(e.payload)).filter((p) => p.grant === g.id);
}
