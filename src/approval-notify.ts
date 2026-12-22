/**
 * Telling the phone about an approval, and tidying the message afterwards.
 *
 * `notifyApproval` sends one Telegram message per request (signed buttons if a
 * chat loop will read them, a one-time URL button if the web page is on, and
 * always the `opengate approve <id>` fallback in the text). It records an
 * `ApprovalNotified` receipt carrying the message id. `reconcileMessages`
 * later edits every notified message whose request was decided (terminal, web,
 * chat) or expired — buttons removed, outcome stated — so a stale button never
 * sits in the chat. Both are best-effort: a failure here never changes a
 * decision.
 */
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { approvalSecret } from "./approval-sign.ts";
import { RUN_BUTTON, approvalChats, closeMessage, makeApi, sendApprovalMessage, type Api, type TelegramEnv } from "./approver-telegram.ts";
import { reaskButton } from "./approval-reask.ts";
import { signCallback } from "./approval-sign.ts";
import { bridgeLive } from "./bridge-core.ts";
import type { ApprovalChannel } from "./approval-channels.ts";
import { spanLabelTr, standingLinesTr, type StandingOffer } from "./standing.ts";

const LOOKBACK_MS = 2 * 3600_000;

export type Notice = { nonce: string; toolName: string; summary: string; reason: string; cmdHash: string; expiresAt: number; harness?: string; /** Durations on offer (standing.ts): the keyboard gains 1 gün / 7 gün and a critical class is warned about. */ standing?: StandingOffer; /** This request is a re-ask of an expired one (approval-reask.ts): said in the text. */ reaskOf?: string };

/** The text of one approval message. Everything in it was redacted when the request was recorded; it is redacted again here. */
export function noticeText(n: Notice, run = false): string {
  const id8 = n.nonce.slice(0, 8);
  const again = n.reaskOf ? `↻ Yeniden soruldu (süresi dolan ${n.reaskOf.slice(0, 8)} isteğinin aynısı)\n` : "";
  return redact(n.harness === "team"
    ? `${n.toolName}: ${n.summary}\n${n.reason}\n\nA teammate's agent is waiting. Your answer is signed with your device key and sent to the team hub. Terminal: opengate approve ${id8}`
    : `${again}${n.toolName}: ${n.summary}\n${n.reason}\n\n${n.harness ?? "agent"} is blocked and not waiting. Approving lets the identical call pass once.${run ? `\n${RUN_BUTTON}: onaylar ve mühürlenmiş komutun aynısını bu makinede BİR KEZ çalıştırır (ajanın tekrar denemesi gerekmez; çıktı makinede kalır).` : ""}${standingLinesTr(n.standing)}\n\nTerminal: opengate approve ${id8}${n.standing?.spans.length ? ` [--for ${n.standing.spans.join("|")}]` : ""}`);
}

export async function notifyApproval(n: Notice, deps: {
  env: TelegramEnv; ledger: Ledger; home?: string; fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  inboxLive: boolean; linkUrl?: string | undefined;
  /** Called once the request is on the phone: starts whatever edits the message when it expires (expiry-sweep.ts). */
  sweep?: (expiresAt: number) => void;
  /** Slack/Discord bridges (approval-channels.ts). They get the same question; signed buttons only while `bridge serve` is alive. */
  extra?: ApprovalChannel[];
  /** "Onayla ve çalıştır" (phone-run.ts): asked once the request exists; true only for a sealed shell call. The button also needs a chat loop. */
  runOffer?: (n: Notice) => boolean;
}): Promise<{ sent: boolean; detail: string }> {
  const chat = deps.env.chat?.trim();
  const extra = deps.extra ?? [];
  const tgOn = Boolean(deps.env.token?.trim() && chat);
  if (!tgOn && !extra.length) return { sent: false, detail: "telegram not configured" };
  const api = tgOn ? makeApi(deps.env, deps.fetch ?? ((u, i) => globalThis.fetch(u, i)), deps.home) : null;
  let run = false;
  try { run = Boolean(tgOn && deps.inboxLive && n.harness !== "team" && deps.runOffer?.(n)); } catch { run = false; }
  const text = noticeText(n, run);
  try {
    const secret = approvalSecret(deps.home);
    // Every configured chat gets the message; one failing (a second phone that blocked the bot) never hides it from the others.
    let sent = 0, firstError = "";
    for (const c of api ? approvalChats(deps.env) : []) {
      try {
        const messageId = await sendApprovalMessage(api as Api, { chat: c.id, text, rec: { nonce: n.nonce, expiresAt: n.expiresAt, cmdHash: n.cmdHash }, secret, callbacks: deps.inboxLive, linkUrl: deps.linkUrl, spans: n.standing?.spans, blanket: n.standing?.blanket, run });
        sent++;
        if (messageId !== undefined) deps.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalNotified", payload: { nonce: n.nonce, chat: c.id, messageId, text: text.slice(0, 900) } });
      } catch (e) { firstError ||= e instanceof Error ? e.message : String(e); }
    }
    const signed = bridgeLive(deps.home) ? { approve: signCallback(secret, { nonce: n.nonce, expiresAt: n.expiresAt, cmdHash: n.cmdHash }, "approve"), deny: signCallback(secret, { nonce: n.nonce, expiresAt: n.expiresAt, cmdHash: n.cmdHash }, "deny") } : undefined;
    for (const ch of extra) {
      try {
        const h = await ch.send({ nonce: n.nonce, expiresAt: n.expiresAt, cmdHash: n.cmdHash, text, ...(deps.linkUrl ? { linkUrl: deps.linkUrl } : {}), ...(signed ? { signed } : {}) });
        deps.ledger.append({ agent: "opengate", sessionId: "bridge-approval", eventType: h ? "ApprovalChannelSent" : "ApprovalChannelFailed", payload: { nonce: n.nonce, channel: ch.id, ok: Boolean(h) } });
        if (h?.ref) deps.ledger.append({ agent: "opengate", sessionId: "bridge-approval", eventType: "ApprovalNotified", payload: { nonce: n.nonce, channel: h.channel, ref: h.ref, text: text.slice(0, 900) } });
        if (h) sent++;
      } catch (e) {
        firstError ||= e instanceof Error ? e.message : String(e);
        try { deps.ledger.append({ agent: "opengate", sessionId: "bridge-approval", eventType: "ApprovalChannelFailed", payload: { nonce: n.nonce, channel: ch.id, detail: redact(firstError).slice(0, 200) } }); } catch { /* receipts never change a decision */ }
      }
    }
    if (!sent) return { sent: false, detail: firstError || "telegram not configured" };
    try { deps.sweep?.(n.expiresAt); } catch { /* the message just keeps its buttons until the chat loop tidies it */ }
    return { sent: true, detail: deps.inboxLive ? "buttons" : deps.linkUrl ? "link" : "text only" };
  } catch (e) {
    return { sent: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

type Row = { event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

/**
 * Close every notified message whose request is decided or expired. Returns how many were edited.
 * `reaskSecret` (the approval secret) is passed only by a caller that knows a chat loop will read the press: an EXPIRED,
 * re-askable request then keeps one signed "Yeniden iste" button (approval-reask.ts) instead of no keyboard at all.
 */
export async function reconcileMessages(ledger: Ledger, api: Api, now = Date.now(), opts: { reaskSecret?: Buffer | undefined } = {}): Promise<number> {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const rows = ledger.database
    .prepare("SELECT event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalNotified','ApprovalMessageClosed') ORDER BY id")
    .all(since) as Row[];
  const requests = new Map<string, Record<string, unknown>>();
  const expires = new Map<string, number>(), decision = new Map<string, { d: string; via: string; span?: string; blanket?: true }>(), closed = new Set<string>();
  const notified: Array<{ nonce: string; chat: string; messageId: number; text: string }> = [];
  for (const r of rows) {
    const p = parse(r.payload);
    const nonce = typeof p.nonce === "string" ? p.nonce : "";
    if (!nonce) continue;
    if (r.event_type === "ApprovalRequested" && typeof p.expiresAt === "number") { expires.set(nonce, p.expiresAt); requests.set(nonce, p); }
    else if (r.event_type === "ApprovalDecision") decision.set(nonce, { d: String(p.decision), via: String(p.via ?? ""), ...(typeof p.for === "string" ? { span: p.for } : {}), ...(p.blanket === true ? { blanket: true as const } : {}) });
    else if (r.event_type === "ApprovalMessageClosed") closed.add(nonce);
    else if (r.event_type === "ApprovalNotified" && typeof p.messageId === "number" && typeof p.chat === "string") notified.push({ nonce, chat: p.chat, messageId: p.messageId, text: String(p.text ?? "") });
  }
  let n = 0;
  for (const m of notified) {
    if (closed.has(m.nonce)) continue;
    const d = decision.get(m.nonce);
    const exp = expires.get(m.nonce);
    const status = d ? (d.d === "approve" ? "approve" : d.via === "superseded" ? "superseded" : "deny") : exp !== undefined && exp <= now ? "expired" : null;
    if (!status) continue;
    const reask = status === "expired" && opts.reaskSecret && requests.has(m.nonce) ? reaskButton(opts.reaskSecret, requests.get(m.nonce)!) : null;
    await closeMessage(api, m.chat, m.messageId, m.text, status, status === "superseded" ? undefined : `${d?.via ?? ""}${d?.span ? ` · ${d.blanket ? "genel " : ""}${spanLabelTr(d.span)}` : ""}` || undefined, reask);
    ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalMessageClosed", payload: { nonce: m.nonce, status, ...(reask ? { reask: true } : {}) } });
    closed.add(m.nonce);
    n++;
  }
  return n;
}
