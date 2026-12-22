/**
 * "Genel onay" on the phone — the two-tap flow. A tap on "Genel 7 gün" decides NOTHING: it swaps the message's keyboard for a
 * confirmation ("Emin misin? Tüm sorular 7 gün sormadan geçer" / "Vazgeç"), because a blanket is broad. Only the signed confirm
 * button approves this call and makes the blanket (standing.ts `blanketFromRequest`). The confirm data exists only in that second
 * keyboard (it is never in the message as sent), is signed over its step, and the request must still be live: a replay of any
 * tap after the answer finds nothing waiting.
 */
import type { Api } from "./approver-telegram.ts";
import { approvalKeyboard } from "./approver-telegram.ts";
import { signBlanket, type Bound } from "./approval-sign.ts";
import { blanketOfferOf, spanLabelTr, type StandingPolicy } from "./standing.ts";
import { blanketExclude } from "./approval-ttl.ts";
import type { Ledger } from "./ledger.ts";

export const BLANKET_BUTTON = (span: string): string => `Genel ${spanLabelTr(span)}`;
export const BLANKET_CONFIRM = (span: string): string => `Emin misin? Tüm sorular ${spanLabelTr(span)} sormadan geçer`;

/** The second keyboard: one wide confirm button, and a way back. */
export function blanketConfirmKeyboard(secret: Buffer, rec: Bound, span: string): { inline_keyboard: Array<Array<Record<string, string>>> } {
  return { inline_keyboard: [
    [{ text: BLANKET_CONFIRM(span), callback_data: signBlanket(secret, rec, "confirm") }],
    [{ text: "Vazgeç", callback_data: signBlanket(secret, rec, "cancel") }],
  ] };
}

/** Handle an `arm` or `cancel` tap (neither decides anything). Never throws; the caller has already verified the signature and the live request. */
export async function blanketTap(a: { step: "arm" | "cancel"; api: Api; ledger: Ledger; secret: Buffer; rec: Bound; policy: StandingPolicy; chat: string; messageId?: number | undefined; cqId: string; now?: number }): Promise<void> {
  const say = (text: string, alert = false): Promise<unknown> => a.api("answerCallbackQuery", { callback_query_id: a.cqId, text, ...(alert ? { show_alert: true } : {}) }).catch(() => {});
  const edit = (kb: { inline_keyboard: unknown[] }): Promise<unknown> => a.messageId === undefined ? Promise.resolve() : a.api("editMessageReplyMarkup", { chat_id: a.chat, message_id: a.messageId, reply_markup: kb }).catch(() => {});
  const offer = blanketOfferOf(a.ledger, a.rec.nonce, a.policy, a.now ?? Date.now());
  if (a.step === "arm") {
    if (!offer?.blanket) { await say("Genel onay bu soru için kapalı."); return; }
    await edit(blanketConfirmKeyboard(a.secret, a.rec, offer.blanket));
    await say(`Emin misin? ${offer.agent}: tüm sorular ${spanLabelTr(offer.blanket)} sormadan geçer (hariç: ${blanketExclude(a.policy).join(", ") || "hiçbiri"}; yasaklar yasak kalır).`, true);
    return;
  }
  await edit(approvalKeyboard(a.secret, a.rec, { callbacks: true, spans: offer?.spans ?? [], blanket: offer?.blanket }));
  await say("Vazgeçildi — soru hâlâ bekliyor.");
}
