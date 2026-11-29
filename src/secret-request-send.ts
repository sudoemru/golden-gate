/**
 * Sending a secret request to the operator: label + one-time link, nothing else.
 *
 * The link goes to the approval channel (Telegram) and to no one else — not to
 * stdout, not into the ledger, not back to the agent that asked. The request
 * is created only after the page is known to be reachable, so an agent is
 * never left waiting on a link that nobody got.
 */
import { approvalChats, makeApi, telegramEnv, type Api, type TelegramEnv } from "./approver-telegram.ts";
import { publicApprovalUrl, webServerLive } from "./approval-health.ts";
import { opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { RequestError, cancelRequest, createRequest, recordMessages, type CreateInput, type Deps, type SecretRequest } from "./secret-request.ts";

/** Sends one message containing the label and the link; returns the chat/message ids so the link can be struck out later. */
export type Sender = (text: string, linkUrl: string) => Promise<Array<{ chat: string; id: number }>>;

export function telegramSender(env: TelegramEnv, f: (url: string, init?: RequestInit) => Promise<Response> = (u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(8000) }), home?: string): Sender | null {
  if (!env.token?.trim() || !env.chat?.trim()) return null;
  const api = makeApi(env, f, home);
  return async (text, linkUrl) => {
    const out: Array<{ chat: string; id: number }> = [];
    let firstError = "";
    for (const c of approvalChats(env)) {
      try {
        const r = await api<{ message_id?: number }>("sendMessage", {
          chat_id: c.id, text, disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [[{ text: "Open the secure form", url: linkUrl }]] },
        });
        if (r?.message_id !== undefined) out.push({ chat: c.id, id: r.message_id });
        else out.push({ chat: c.id, id: -1 });
      } catch (e) { firstError ||= e instanceof Error ? e.message : String(e); }
    }
    if (!out.length) throw new Error(firstError || "telegram did not accept the message");
    return out.filter((m) => m.id >= 0);
  };
}

/** Strike the link out of the chat once the request is over. Best effort; never carries a value. */
export async function closeMessages(env: TelegramEnv, req: SecretRequest, text: string, f?: (url: string, init?: RequestInit) => Promise<Response>): Promise<void> {
  if (!env.token?.trim() || !req.messages?.length) return;
  const api: Api = makeApi(env, f ?? ((u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(5000) })));
  for (const m of req.messages) {
    try { await api("editMessageText", { chat_id: m.chat, message_id: m.id, text, reply_markup: { inline_keyboard: [] } }); } catch { /* the link is dead anyway */ }
  }
}

export type RequestCtx = Deps & {
  /** Where phones reach the approval page, e.g. https://gate.example.net — absent means "not set up". */
  baseUrl: string | undefined;
  webLive: boolean;
  send: Sender | null;
};

export function defaultCtx(env: NodeJS.ProcessEnv = process.env, home = opengateHome()): RequestCtx {
  return { home, baseUrl: publicApprovalUrl(env, home), webLive: Boolean(webServerLive(home)), send: telegramSender(telegramEnv(env), undefined, home) };
}

export const START_HINT = "the secret page is not running. On the machine: `opengate approve-web url https://<where your phone reaches it>` once, then keep `opengate approve-web serve` running (docs/telefon-onayi.md). Nothing was sent.";
export const NO_CHANNEL_HINT = "no approval channel to send the link to — set up Telegram (`opengate telegram setup`, or OPENGATE_TG_TOKEN / OPENGATE_TG_CHAT). Nothing was sent.";

/** Create the request and put label + link on the operator's phone. The link is never returned. */
export async function requestSecret(input: CreateInput, ctx: RequestCtx): Promise<{ req: SecretRequest; delivered: number }> {
  if (!ctx.webLive || !ctx.baseUrl) throw new RequestError(START_HINT);
  if (!ctx.send) throw new RequestError(NO_CHANNEL_HINT);
  const { link, req } = createRequest(input, ctx);
  const url = `${ctx.baseUrl.replace(/\/+$/, "")}/s/${link}`;
  const mins = Math.max(1, Math.round((req.expiresAt - req.createdAt) / 60_000));
  try {
    const msgs = await ctx.send(`🔐 ${req.label}\nOne-time page to type it in — expires in ${mins} min:\n${url}`, url);
    recordMessages(link, msgs, ctx);
    return { req, delivered: msgs.length };
  } catch (e) {
    cancelRequest(req.name, ctx);
    throw new RequestError(`could not reach the approval channel (${redact(e instanceof Error ? e.message : String(e)).slice(0, 160)}). Nothing was stored.`);
  }
}
