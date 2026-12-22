/**
 * "Her şeye onay" on the phone — the card that opens it, and the taps on it.
 *
 * The operator writes `güven` (or `/trust`, `her şeye onay`) in the registered chat; the chat loop answers with ONE card:
 *
 *   [ 1 saat ] [ 1 gün ] [ 1 hafta ]
 *   [ Kritikler dahil ]
 *   [ Vazgeç ]
 *
 * "Kritikler dahil" decides nothing: it swaps the card for the red one (a warning in the text, 🔴 on every span button), whose
 * span buttons carry a DIFFERENT signed code. Only a span button opens the mode (standing.ts `createTrustAll`). The card is a
 * ledger record (`TrustCardIssued`), lives 10 minutes, and is spent by its first open or cancel (`TrustCardClosed`): a replay of
 * any button afterwards finds no live card. Buttons are HMAC-signed over the card and their code (approval-sign.ts `signTrust`),
 * so nothing an agent can print or send is a button; a press from another chat than the primary one, or from a user outside
 * OPENGATE_TG_USERS, opens nothing.
 *
 * The opened card, each digest and the expiry warning carry "Kapat" (`signTrustOff`): one tap ends the mode. It only tightens.
 */
import { randomBytes } from "node:crypto";
import type { Api } from "./approver-telegram.ts";
import { isTrustOff, signTrust, signTrustOff, verifyTrust, verifyTrustOff, type TrustCard, type TrustCode } from "./approval-sign.ts";
import { blanketEnabled, parseTrustSpan, standingMaxMs, TRUST_BUTTON_SPANS, type TrustButtonSpan } from "./approval-ttl.ts";
import { createTrustAll, endTrustAll, type GrantView, type StandingPolicy } from "./standing.ts";
import type { Ledger } from "./ledger.ts";

/** How long a card's buttons work. */
export const TRUST_CARD_MS = 10 * 60_000;

export const TRUST_SPAN_TR: Record<TrustButtonSpan, string> = { "1h": "1 saat", "1d": "1 gün", "1w": "1 hafta" };
const CODE: Record<TrustButtonSpan, TrustCode> = { "1h": "h", "1d": "d", "1w": "w" };
export const TRUST_CRITICAL_ON = "Kritikler dahil";
export const TRUST_CRITICAL_OFF = "Kritikler hariç";
export const TRUST_OFF_BUTTON = "Kapat";
export const TRUST_RED_WARNING = "🔴 UYARI — KRİTİKLER DAHİL: silme / yıkıcı komutlar, veritabanı yazımı ve dağıtım da SORULMADAN çalışır.";

/** "2 gün 3 saat", "5 saat 10 dk", "12 dk". */
export function leftTr(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m >= 1440) return `${Math.floor(m / 1440)} gün${m % 1440 >= 60 ? ` ${Math.floor((m % 1440) / 60)} saat` : ""}`;
  if (m >= 60) return `${Math.floor(m / 60)} saat${m % 60 ? ` ${m % 60} dk` : ""}`;
  return `${m} dk`;
}
const clockTr = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function trustCardText(critical: boolean): string {
  return [
    "Her şeye onay",
    "Seçtiğin süre boyunca kapının soruları sorulmadan geçer (bütün ajanlar). Her geçiş makbuzlanır; saat başı özet ve bitişten 10 dk önce uyarı gelir.",
    critical ? TRUST_RED_WARNING : "Kritik sınıflar (silme / yıkıcı, veritabanı yazımı, dağıtım) sormaya devam eder.",
    "Hiçbir zaman kapsanmaz: kapının kendi yönetimi (ayar, politika, kayıtlar) ve yerleşik yasaklar.",
  ].join("\n");
}

/** The spans this policy's cap (approvals.standingMax) still allows on a button. */
export const trustSpansFor = (policy: StandingPolicy): TrustButtonSpan[] => TRUST_BUTTON_SPANS.filter((s) => (parseTrustSpan(s) ?? Infinity) <= standingMaxMs(policy));

export function trustCardKeyboard(secret: Buffer, card: TrustCard, critical: boolean, spans: readonly TrustButtonSpan[]): { inline_keyboard: Array<Array<Record<string, string>>> } {
  const rows: Array<Array<Record<string, string>>> = [];
  if (spans.length) rows.push(spans.map((s) => ({ text: `${critical ? "🔴 " : ""}${TRUST_SPAN_TR[s]}`, callback_data: signTrust(secret, card, (critical ? CODE[s].toUpperCase() : CODE[s]) as TrustCode) })));
  rows.push([{ text: critical ? TRUST_CRITICAL_OFF : TRUST_CRITICAL_ON, callback_data: signTrust(secret, card, critical ? "u" : "k") }]);
  rows.push([{ text: "Vazgeç", callback_data: signTrust(secret, card, "c") }]);
  return { inline_keyboard: rows };
}

export const trustOffKeyboard = (secret: Buffer, grant: string): { inline_keyboard: Array<Array<Record<string, string>>> } =>
  ({ inline_keyboard: [[{ text: TRUST_OFF_BUTTON, callback_data: signTrustOff(secret, grant) }]] });

const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

/** The LIVE card for a nonce: issued by the chat loop and not yet opened or cancelled. Its deadline is checked by the verifier. */
export function liveTrustCard(ledger: Ledger, nonce: string): TrustCard | null {
  for (const e of ledger.ofTypeAfter("TrustCardClosed", 0)) if (parse(e.payload).nonce === nonce) return null;
  for (const e of ledger.ofTypeAfter("TrustCardIssued", 0)) {
    const p = parse(e.payload);
    if (p.nonce === nonce && typeof p.expiresAt === "number") return { nonce, expiresAt: p.expiresAt };
  }
  return null;
}

/** Send the card to the chat that asked for it (the registered primary chat; the caller checked). Never throws. */
export async function issueTrustCard(a: { api: Api; ledger: Ledger; secret: Buffer; chat: string; policy: StandingPolicy; now?: number }): Promise<{ sent: boolean; nonce?: string }> {
  const now = a.now ?? Date.now();
  const say = (text: string): Promise<unknown> => a.api("sendMessage", { chat_id: a.chat, text }).catch(() => {});
  if (!blanketEnabled(a.policy)) { await say("Her şeye onay kapalı: politika (approvals.blanket / approvals.standing: false) buna izin vermiyor."); return { sent: false }; }
  const spans = trustSpansFor(a.policy);
  if (!spans.length) { await say("Her şeye onay bu politikada açılamıyor: süre tavanı (approvals.standingMax) 1 saatten kısa. Terminalden: opengate trust all --for <süre>"); return { sent: false }; }
  const card: TrustCard = { nonce: randomBytes(12).toString("hex"), expiresAt: now + TRUST_CARD_MS };
  // Recorded BEFORE it is sent: a button is valid the moment it is visible, and never without a ledger record.
  a.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "TrustCardIssued", payload: { nonce: card.nonce, expiresAt: card.expiresAt, chat: a.chat } });
  try {
    await a.api("sendMessage", { chat_id: a.chat, text: trustCardText(false), reply_markup: trustCardKeyboard(a.secret, card, false, spans) });
    return { sent: true, nonce: card.nonce };
  } catch {
    try { a.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "TrustCardClosed", payload: { nonce: card.nonce, why: "send-failed" } }); } catch { /* it runs out by itself */ }
    return { sent: false };
  }
}

/** The text an opened card turns into. */
export function trustOpenedText(g: GrantView, now: number): string {
  return [
    `✅ Her şeye onay AÇIK — ${leftTr(g.expiresAt - now)} (bitiş ${clockTr(g.expiresAt)}).`,
    g.includeCritical ? TRUST_RED_WARNING : "Kritik sınıflar (silme / yıkıcı, veritabanı yazımı, dağıtım) sormaya devam eder.",
    "Kapının kendi yönetimi ve yerleşik yasaklar kapsam dışı. Saat başı özet gelir.",
    `Kapatmak: "${TRUST_OFF_BUTTON}" düğmesi ya da "güven kapat".`,
  ].join("\n");
}

export type TrustPress = {
  data: string; api: Api; ledger: Ledger; secret: Buffer; policy: StandingPolicy;
  /** The chat the press came from, and whether that is the registered primary chat (only it may open the mode). */
  chat: string; primary: boolean; messageId?: number | undefined; cqId: string; from?: number | undefined; now?: number;
  /** An operator halt is in force (incident mode): nothing opens. */
  halted?: boolean;
};

/** One press on a trust card / "Kapat" button. The caller has matched the chat and the user allowlist. Never throws. */
export async function handleTrustPress(a: TrustPress): Promise<"opened" | "closed" | "view" | "cancelled" | "refused"> {
  const now = a.now ?? Date.now();
  const say = (text: string, alert = false): Promise<unknown> => a.api("answerCallbackQuery", { callback_query_id: a.cqId, text, ...(alert ? { show_alert: true } : {}) }).catch(() => {});
  const edit = (text: string, kb: { inline_keyboard: unknown[] }): Promise<unknown> => a.messageId === undefined ? Promise.resolve() : a.api("editMessageText", { chat_id: a.chat, message_id: a.messageId, text, reply_markup: kb }).catch(() => {});
  const strip = (): Promise<unknown> => a.messageId === undefined ? Promise.resolve() : a.api("editMessageReplyMarkup", { chat_id: a.chat, message_id: a.messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  const refuse = (reason: string, nonce?: string): void => {
    try { a.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "TrustCardRefused", payload: { reason, ...(nonce ? { nonce } : {}) } }); } catch { /* receipt only */ }
  };
  try {
    if (isTrustOff(a.data)) {
      const v = verifyTrustOff(a.data, a.secret);
      if (!v.ok) { refuse(`off-${v.reason}`); await say("Refused — this button is not valid."); return "refused"; }
      const ended = endTrustAll(a.ledger, a.policy, { by: "telegram", why: "trust off (phone)", now, only: v.grant });
      await say(ended.length ? "Her şeye onay kapatıldı — kapı yeniden soruyor." : "Zaten kapalı.");
      await strip();
      return "closed";
    }
    const v = verifyTrust(a.data, a.secret, (n) => liveTrustCard(a.ledger, n), now);
    if (!v.ok) {
      refuse(v.reason, v.nonce);
      await say(v.reason === "malformed" || v.reason === "bad-signature" ? "Refused — this button is not valid." : "Bu kart artık geçerli değil (kullanıldı ya da süresi doldu). Yenisi için: güven");
      if (v.reason === "unknown" || v.reason === "expired") await strip();
      return "refused";
    }
    if (!a.primary) { refuse("wrong-chat", v.nonce); await say("Her şeye onay yalnız ana sohbetten açılır."); return "refused"; }
    const card = liveTrustCard(a.ledger, v.nonce)!;
    if (v.action === "view") {
      await edit(trustCardText(v.critical), trustCardKeyboard(a.secret, card, v.critical, trustSpansFor(a.policy)));
      await say(v.critical ? "🔴 Kritikler dahil: silme, veritabanı yazımı ve dağıtım da sorulmadan geçer. Süreyi seçince açılır." : "Kritikler hariç: silme, veritabanı ve dağıtım sormaya devam eder.", v.critical);
      return "view";
    }
    const close = (why: string, extra: Record<string, unknown> = {}): void => { a.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "TrustCardClosed", payload: { nonce: v.nonce, why, ...(a.from !== undefined ? { from: a.from } : {}), ...extra } }); };
    if (v.action === "cancel") {
      close("cancelled");
      await edit("Vazgeçildi — her şeye onay açılmadı.", { inline_keyboard: [] });
      await say("Vazgeçildi.");
      return "cancelled";
    }
    // The card is spent first: whatever happens next, this button cannot open a second time.
    close("opened", { span: v.span, critical: v.critical });
    const made = createTrustAll(a.ledger, { forMs: parseTrustSpan(v.span) ?? 0, critical: v.critical, via: "telegram", policy: a.policy, now, nonce: v.nonce, ...(a.halted ? { halted: true } : {}) });
    if (!made.ok) {
      await edit(`Her şeye onay açılmadı: ${made.message}`, { inline_keyboard: [] });
      await say("Açılmadı.");
      return "refused";
    }
    await edit(trustOpenedText(made.grant, now), trustOffKeyboard(a.secret, made.grant.id));
    await say(`Açıldı: ${TRUST_SPAN_TR[v.span]}${v.critical ? " · 🔴 kritikler dahil" : ""}`, v.critical);
    return "opened";
  } catch {
    return "refused";
  }
}
