/**
 * `opengate telegram setup` — each operator connects their OWN bot, in one step.
 *
 * Operator decision 26.09: Telegram is the approval channel away from the desk,
 * and every user sets up their own. Doing it by hand meant: create a bot, copy a
 * token, find a chat id through a raw getUpdates URL, store two secrets. This
 * does the last three: it checks the token (getMe), waits for the operator to
 * message the bot once and reads the chat id from that message (getUpdates),
 * stores both in the OS keychain (vault.ts) under the names the approver
 * already reads, and sends a confirmation to the chat.
 *
 * Neither value is printed, logged, or written to the ledger; the receipt names
 * only the bot's public username.
 */
import type { Ledger } from "./ledger.ts";

export type TelegramSetupDeps = {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  apiBase?: string;
  /** How long to wait for the operator's first message. */
  waitMs?: number;
  pollMs?: number;
  /** Where the two secrets go (default: the OS keychain via vault.ts). */
  store: (name: string, value: string) => void;
  say?: (line: string) => void;
};

export type TelegramSetupResult =
  | { ok: true; bot: string; chatName: string }
  | { ok: false; why: string };

export async function setupTelegram(token: string, deps: TelegramSetupDeps, ledger?: Ledger): Promise<TelegramSetupResult> {
  const f = deps.fetch ?? fetch;
  const base = (deps.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
  const say = deps.say ?? ((l: string) => console.log(l));
  const call = async <T,>(method: string, body: Record<string, unknown> = {}): Promise<T> => {
    const res = await f(`${base}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!j.ok) throw new Error(j.description ?? `${method} failed (${res.status})`);
    return j.result as T;
  };
  const t = token.trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) return { ok: false, why: "that does not look like a bot token (it should look like 123456789:AA…) — copy it from @BotFather" };

  let bot: string;
  try {
    const me = await call<{ username?: string }>("getMe");
    bot = me.username ?? "your bot";
  } catch (err) {
    return { ok: false, why: `Telegram refused the token: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Skip anything already queued, so an old message cannot pick the chat.
  let offset = 0;
  try {
    const old = await call<Array<{ update_id: number }>>("getUpdates", { timeout: 0 });
    if (old.length) offset = old[old.length - 1]!.update_id + 1;
  } catch { /* an empty queue is fine */ }

  say(`Now open Telegram and send any message to @${bot} (waiting ${Math.round((deps.waitMs ?? 120_000) / 1000)} s)…`);
  const until = Date.now() + (deps.waitMs ?? 120_000);
  let chat: { id: number; name: string } | null = null;
  while (!chat && Date.now() < until) {
    try {
      const ups = await call<Array<{ update_id: number; message?: { chat?: { id: number; type?: string; first_name?: string; title?: string } } }>>("getUpdates", { offset, timeout: 0, allowed_updates: ["message"] });
      for (const u of ups) {
        offset = u.update_id + 1;
        const c = u.message?.chat;
        if (c && typeof c.id === "number") { chat = { id: c.id, name: c.first_name ?? c.title ?? "your chat" }; break; }
      }
    } catch { /* keep waiting until the deadline */ }
    if (!chat) await new Promise((r) => setTimeout(r, deps.pollMs ?? 1500));
  }
  if (!chat) return { ok: false, why: `no message reached @${bot} in time — send it one and run setup again` };

  try {
    deps.store("OPENGATE_TG_TOKEN", t);
    deps.store("OPENGATE_TG_CHAT", String(chat.id));
  } catch (err) {
    return { ok: false, why: `could not store the secrets: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    await call("sendMessage", { chat_id: chat.id, text: "Golden Gate is connected. When an agent in auto mode hits a gate 'ask', the question will arrive here — silence is a deny." });
  } catch { /* stored anyway; the approver will surface a send failure itself */ }
  try {
    ledger?.append({ agent: "opengate", sessionId: "telegram-setup", eventType: "TelegramConfigured", payload: { bot, store: "vault" } });
  } catch { /* the setup stands without its receipt */ }
  return { ok: true, bot, chatName: chat.name };
}
