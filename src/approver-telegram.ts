/**
 * Telegram approver — the first real `Approver`, for when nobody is at the keyboard.
 *
 * The gate hands `ask` to the harness's own dialog when the mode can show one.
 * In `auto` and `bypassPermissions` it cannot, and until now every ask there
 * became a silent deny (seven in the last thirty days, per `gate --report`).
 * This sends the question to a chat and waits. No answer is a deny.
 *
 * Zero dependencies: the Bot API over `fetch`. Secrets from the environment
 * only. The message text passes redact() — a summary can carry the very key
 * the rule fired on, and a chat is outside the machine.
 *
 * The chat id is the authorisation. A click from any other chat is ignored,
 * and a click carrying another question's nonce is ignored, so a stale button
 * from an earlier ask cannot approve this one.
 */

import { randomBytes } from "node:crypto";
import type { Approval, Approver } from "./approver.ts";
import { approvalSecret, commandHash, newLinkToken, signCallback, verifyCallback } from "./approval-sign.ts";
import { CONFLICT_FIX, classifyGetUpdates, recordTelegramHealth } from "./approval-health.ts";
import { opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { secretRef, type VaultDeps } from "./vault.ts";
import { Ledger } from "./ledger.ts";
import { pollAnswer } from "./approver-smtp.ts";
import { findLive } from "./approval-state.ts";
import { join } from "node:path";
import type { ApprovalChannel, ChannelHandle } from "./approval-channels.ts";
import { bridgeLive } from "./bridge-core.ts";

export type TelegramEnv = {
  token?: string | undefined;
  chat?: string | undefined;
  /**
   * A second chat on the SAME bot (another phone, a partner, a group) that gets the same message with the same
   * signed buttons. First answer wins; the other message is closed with who answered. Approve/deny only: this
   * chat cannot talk to the brain. OPENGATE_TG_CHAT2.
   */
  chat2?: string | undefined;
  /**
   * Test-only override of the Bot API's base URL. Absent means the real
   * `https://api.telegram.org` — production never sets this. It exists so
   * `scripts/gate-e2e.py` can run the actual built CLI, as a real process,
   * against a local fake Telegram server rather than the network (2.43's
   * "scope A approves" case): a unit test injects `deps.fetch` instead, and
   * has no need for this at all.
   */
  apiBase?: string | undefined;
  /** Optional comma-separated Telegram user ids allowed to answer (matters in group chats). Empty = anyone in the chat. */
  users?: string | undefined;
};
export type TelegramDeps = {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Under gate.ts's DEADLINE_MS, so the gate decides before the harness gives up on it. */
  deadlineMs?: number;
  /**
   * Is a chat loop (telegram-chat.ts) listening? Then it owns getUpdates: this
   * approver only sends the question, records it, and waits for the loop's
   * `ApprovalDecision` in the ledger — two pollers would swallow each other's
   * updates. Absent = false, so tests and a machine without the loop keep
   * today's behaviour.
   */
  inboxLive?: () => boolean;
  /** The ledger the handoff goes through (default: the real one). */
  dbPath?: string;
  pollMs?: number;
  /** The opengate home (signing secret, health file). Default: the real one. */
  home?: string;
  /** Base URL of the one-time approval page. Present = link mode: the question travels through the ledger and carries a URL button. */
  publicUrl?: string | undefined;
  /** Extra notify channels (Slack/Discord webhooks, approval-channels.ts). They carry the one-time link; the answer comes back through the ledger. */
  channels?: ApprovalChannel[];
};

export const DEFAULT_DEADLINE_MS = 110_000;
const DEFAULT_POLL_MS = 1_500;

/** Telegram answered 409 to getUpdates: another consumer of the same bot token is polling. */
export class TelegramConflict extends Error {
  constructor() {
    super(`Telegram refused getUpdates (409 Conflict): ${CONFLICT_FIX}.`);
    this.name = "TelegramConflict";
  }
}

/**
 * Read the two values — the environment first (today's behaviour, unchanged),
 * then the vault under the same name (K2.2) when the environment has nothing.
 * An operator who never touches the vault sees no change at all. `vaultDeps`
 * is test-only: production never passes it, so `secretRef` uses the real
 * keychain; a test injects a fake backend so it never touches one.
 */
export const telegramEnv = (env: NodeJS.ProcessEnv = process.env, vaultDeps: VaultDeps = {}): TelegramEnv => ({
  token: env["OPENGATE_TG_TOKEN"] || secretRef("vault:OPENGATE_TG_TOKEN", { ...vaultDeps, env }),
  chat: env["OPENGATE_TG_CHAT"] || secretRef("vault:OPENGATE_TG_CHAT", { ...vaultDeps, env }),
  chat2: env["OPENGATE_TG_CHAT2"] || secretRef("vault:OPENGATE_TG_CHAT2", { ...vaultDeps, env }),
  apiBase: env["OPENGATE_TG_API_BASE"],
  users: env["OPENGATE_TG_USERS"],
});

type Update = {
  update_id: number;
  callback_query?: {
    id: string;
    data?: string;
    from?: { id?: number; first_name?: string; username?: string };
    message?: { chat?: { id?: number | string } };
  };
};

type ApprovalQuestion = Parameters<Approver["ask"]>[0];

export function approvalText(q: ApprovalQuestion): string {
  return redact(`${q.toolName}: ${q.summary}\n${q.reason}${q.risk ? `\nJudge: ${q.risk} (advisory)` : ""}\n\nApprove this call?`);
}

/** Who may press: with `users` set, only those Telegram user ids; otherwise anyone in the (already matched) chat. */
export function fromAllowed(users: string | undefined, fromId: number | string | undefined): boolean {
  const list = (users ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return list.length === 0 || (fromId !== undefined && list.includes(String(fromId)));
}

/** The chats that receive an approval, primary first. Deduplicated: the same id twice is one chat. */
export function approvalChats(env: Pick<TelegramEnv, "chat" | "chat2">): Array<{ id: string; label: "primary" | "second" }> {
  const a = env.chat?.trim(), b = env.chat2?.trim();
  const out: Array<{ id: string; label: "primary" | "second" }> = [];
  if (a) out.push({ id: a, label: "primary" });
  if (b && b !== a) out.push({ id: b, label: a ? "second" : "primary" });
  return out;
}

/** The surface an `ApprovalDecision.via` names, as the gate reports it. */
export function surfaceOf(via: string): string { return via === "web" ? "web" : via === "cli" ? "cli" : via === "panel" || via === "live" ? "panel" : "telegram"; }
const WHERE: Record<string, string> = { web: "on the approval page", cli: "in the terminal", panel: "in the panel", telegram: "in the chat" };

export type Posted = { nonce: string; expiresAt: number; cmdHash: string };

/**
 * The keyboard of one approval message. Signed callback buttons exist only
 * when something will actually read them (`callbacks`); a URL button needs
 * nobody to poll Telegram at all, which is why it survives a 409 conflict.
 */
export function approvalKeyboard(secret: Buffer, rec: Posted, opts: { callbacks: boolean; linkUrl?: string | undefined }): { inline_keyboard: Array<Array<Record<string, string>>> } {
  const rows: Array<Array<Record<string, string>>> = [];
  if (opts.callbacks) rows.push([
    { text: "Approve", callback_data: signCallback(secret, rec, "approve") },
    { text: "Deny", callback_data: signCallback(secret, rec, "deny") },
  ]);
  if (opts.linkUrl) rows.push([{ text: "Open to approve", url: opts.linkUrl }]);
  return { inline_keyboard: rows };
}

export type Api = <T>(method: string, body: Record<string, unknown>) => Promise<T>;

/** A Bot API caller over fetch. 409 on getUpdates throws TelegramConflict and is recorded. */
export function makeApi(env: TelegramEnv, f: (url: string, init?: RequestInit) => Promise<Response>, home?: string): Api {
  const token = env.token?.trim();
  const apiBase = env.apiBase?.trim().replace(/\/+$/, "") || "https://api.telegram.org";
  return async <T,>(method: string, body: Record<string, unknown>): Promise<T> => {
    const res = await f(`${apiBase}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await res.json()) as { ok: boolean; result?: T; description?: string; error_code?: number };
    if (!j.ok) {
      if (method === "getUpdates") {
        const state = classifyGetUpdates(j.error_code ?? res.status, j.description);
        if (state === "conflict") {
          // Another process long-polls this bot token (typically the Hermes gateway); waiting cannot succeed.
          recordTelegramHealth("conflict", CONFLICT_FIX, home);
          throw new TelegramConflict();
        }
        recordTelegramHealth(state, j.description ?? `HTTP ${res.status}`, home);
      }
      throw new Error(j.description ?? `${method} failed (${res.status})`);
    }
    if (method === "getUpdates") recordTelegramHealth("ok", "getUpdates answered", home);
    return j.result as T;
  };
}

/** Send one approval message; returns its message id. */
export async function sendApprovalMessage(api: Api, a: { chat: string; text: string; rec: Posted; secret: Buffer; callbacks: boolean; linkUrl?: string | undefined }): Promise<number | undefined> {
  const kb = approvalKeyboard(a.secret, a.rec, { callbacks: a.callbacks, linkUrl: a.linkUrl });
  const r = await api<{ message_id?: number }>("sendMessage", { chat_id: a.chat, text: a.text, ...(kb.inline_keyboard.length ? { reply_markup: kb } : {}) });
  return r?.message_id;
}

export const STATUS_LINE: Record<string, string> = { approve: "✅ Approved", deny: "⛔ Denied", expired: "⏱ Expired — silence is a deny", superseded: "↪ Superseded — the agent asked again; answer the newer message", error: "⚠ Could not read the answer — denied" };

/** Replace the buttons with the outcome. Best effort and bounded: it never delays the gate by more than a second. */
export async function closeMessage(api: Api, chat: string, messageId: number | undefined, text: string, status: keyof typeof STATUS_LINE, via?: string): Promise<void> {
  if (messageId === undefined) return;
  const line = `${STATUS_LINE[status]}${via ? ` (${via})` : ""}`;
  await Promise.race([
    api("editMessageText", { chat_id: chat, message_id: messageId, text: `${text.replace(/\n\nApprove this call\?$/, "")}\n\n${line}`, reply_markup: { inline_keyboard: [] } }).catch(() => {}),
    new Promise((r) => setTimeout(r, 1000)),
  ]);
}

export function telegramApprover(env: TelegramEnv, deps: TelegramDeps = {}): Approver {
  const f = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const deadline = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const poll = deps.pollMs ?? DEFAULT_POLL_MS;
  const token = env.token?.trim();
  const chat = env.chat?.trim();
  const home = deps.home ?? opengateHome();
  const api = makeApi(env, f, home);

  return {
    available: () => Boolean(token && chat),

    async ask(q): Promise<Approval> {
      if (!token || !chat) return { approved: false, via: "none", detail: "telegram not configured" };
      const nonce = randomBytes(12).toString("hex");
      const text = approvalText(q);
      const until = Date.now() + deadline;
      const summary = redact(q.summary).slice(0, 400);
      const rec: Posted = { nonce, expiresAt: until, cmdHash: commandHash(q.toolName, summary) };
      const secret = approvalSecret(home);
      const chats = approvalChats(env);
      const extra = deps.channels ?? [];
      const dbPath = deps.dbPath ?? join(home, "ledger.db");
      const record = (ledger: Ledger, linkHash?: string): number => ledger.append({
        agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalRequested",
        payload: { via: "telegram", nonce, expiresAt: until, toolName: q.toolName, summary, reason: redact(q.reason).slice(0, 300), cmdHash: rec.cmdHash, ...(linkHash ? { linkHash } : {}), ...(chats.length > 1 || extra.length ? { channels: [...chats.map((c) => `telegram:${c.label}`), ...extra.map((c) => c.id)] } : {}) },
      }).id;
      const note = (ledger: Ledger | null, eventType: string, payload: Record<string, unknown>): void => {
        try { ledger?.append({ agent: "opengate", sessionId: "telegram-approval", eventType, payload: { nonce, ...payload } }); } catch { /* a receipt that cannot be written never changes the decision */ }
      };
      /** One message per chat, then the extra channels. A chat that fails is receipted; the others still ask. */
      const fanOut = async (ledger: Ledger | null, callbacks: boolean, link: { token: string; hash: string } | null, handoff: boolean): Promise<{ sent: Array<{ chat: string; label: string; messageId: number | undefined }>; handles: ChannelHandle[] }> => {
        const sent: Array<{ chat: string; label: string; messageId: number | undefined }> = [];
        const linkUrl = link && deps.publicUrl ? `${deps.publicUrl.replace(/\/+$/, "")}/a/${link.token}` : undefined;
        for (const c of chats) {
          try {
            const messageId = await sendApprovalMessage(api, { chat: c.id, text, rec, secret, callbacks, linkUrl });
            sent.push({ chat: c.id, label: c.label, messageId });
            // Only the ledger handoff records the message: the chat loop closes it later. Direct mode closes its own.
            if (messageId !== undefined && ledger && handoff) note(ledger, "ApprovalNotified", { chat: c.id, messageId, text: text.slice(0, 900) });
          } catch (e) {
            note(ledger, "ApprovalChannelFailed", { channel: `telegram:${c.label}`, detail: e instanceof Error ? e.message.slice(0, 200) : "send failed" });
            if (c === chats[0]) throw e; // the primary chat failing is the old behaviour: the ask fails closed
          }
        }
        const handles: ChannelHandle[] = [];
        for (const ch of extra) {
          try {
            const h = await ch.send({ nonce, expiresAt: until, cmdHash: rec.cmdHash, text, ...(linkUrl ? { linkUrl } : {}), ...(handoff && bridgeLive(home) ? { signed: { approve: signCallback(secret, rec, "approve"), deny: signCallback(secret, rec, "deny") } } : {}) });
            if (h) handles.push(h);
            note(ledger, "ApprovalChannelSent", { channel: ch.id, ok: Boolean(h) });
          } catch (e) {
            note(ledger, "ApprovalChannelFailed", { channel: ch.id, detail: e instanceof Error ? e.message.slice(0, 200) : "send failed" });
          }
        }
        return { sent, handles };
      };
      const closeAll = async (sent: Array<{ chat: string; messageId: number | undefined }>, handles: ChannelHandle[], status: keyof typeof STATUS_LINE, via?: string): Promise<void> => {
        await Promise.all([
          ...sent.map((m) => closeMessage(api, m.chat, m.messageId, text, status, via)),
          ...handles.map((h) => extra.find((c) => c.id === h.channel)?.close(h, { status: status === "approve" || status === "deny" ? status : "expired", ...(via ? { via } : {}) }).catch(() => {})),
        ]);
      };

      if (deps.inboxLive?.() || deps.publicUrl) {
        // Ledger handoff: the chat loop (signed buttons) and/or the web page (one-time link) writes the
        // ApprovalDecision; this process never polls getUpdates, so it cannot steal anyone's updates.
        const loop = Boolean(deps.inboxLive?.());
        const link = deps.publicUrl ? newLinkToken() : null;
        let ledger: Ledger | null = null;
        let sent: Array<{ chat: string; messageId: number | undefined }> = [];
        let handles: ChannelHandle[] = [];
        try {
          ledger = new Ledger(dbPath);
          const requestId = record(ledger, link?.hash);
          const out = await fanOut(ledger, loop, link ?? null, true);
          sent = out.sent; handles = out.handles;
          const answer = await pollAnswer(ledger, nonce, until, Math.min(poll, 700), requestId);
          if (!answer) {
            await closeAll(sent, handles, "expired");
            return { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` };
          }
          const yes = answer.decision === "approve";
          const surface = surfaceOf(answer.via);
          return { approved: yes, via: surface, detail: `${yes ? "approved" : "denied"} ${WHERE[surface]}` };
        } catch (e) {
          return { approved: false, via: "error", detail: e instanceof Error ? e.message : String(e) };
        } finally {
          ledger?.close();
        }
      }

      // Direct mode: no chat loop, so this process reads the callbacks itself. The request and the answer are
      // ALSO written to the ledger (best effort) so the panel can show the ask and answer it, and so every
      // answer has a receipt of who gave it.
      let ledger: Ledger | null = null;
      let requestId = 0;
      try { ledger = new Ledger(dbPath); requestId = record(ledger); } catch { ledger?.close(); ledger = null; }
      let sent: Array<{ chat: string; label: string; messageId: number | undefined }> = [];
      let handles: ChannelHandle[] = [];
      try {
        const out = await fanOut(ledger, true, null, false);
        sent = out.sent; handles = out.handles;
        let offset = 0;
        while (Date.now() < until) {
          if (ledger) {
            const other = await pollAnswer(ledger, nonce, Date.now(), 0, requestId);
            if (other) {
              const surface = surfaceOf(other.via);
              await closeAll(sent, handles, other.decision, surface);
              return { approved: other.decision === "approve", via: surface, detail: `${other.decision === "approve" ? "approved" : "denied"} ${WHERE[surface]}` };
            }
          }
          const updates = await api<Update[]>("getUpdates", { offset, timeout: 0, allowed_updates: ["callback_query"] });
          for (const u of updates) {
            // Consumed or not, an update is not read twice.
            offset = Math.max(offset, Number(u.update_id) + 1);
            const cq = u.callback_query;
            if (!cq) continue;
            const from = chats.find((c) => c.id === String(cq.message?.chat?.id));
            if (!from) continue;
            if (!fromAllowed(env.users, cq.from?.id)) continue;
            const v = verifyCallback(String(cq.data ?? ""), secret, (n) => (n === nonce ? { nonce, cmdHash: rec.cmdHash, expiresAt: until, toolName: q.toolName, summary } : null));
            if (!v.ok) continue;
            // First answer wins: if another surface got in first, that answer stands.
            if (ledger && !findLive(ledger, nonce)) {
              const other = await pollAnswer(ledger, nonce, Date.now(), 0, requestId);
              if (other) {
                void api("answerCallbackQuery", { callback_query_id: cq.id, text: "Already answered" }).catch(() => {});
                const surface = surfaceOf(other.via);
                await closeAll(sent, handles, other.decision, surface);
                return { approved: other.decision === "approve", via: surface, detail: `${other.decision === "approve" ? "approved" : "denied"} ${WHERE[surface]}` };
              }
            }
            const yes = v.decision === "approve";
            void api("answerCallbackQuery", { callback_query_id: cq.id, text: yes ? "Approved" : "Denied" }).catch(() => {});
            const who = cq.from?.first_name ?? cq.from?.username ?? String(cq.from?.id ?? "someone");
            if (ledger) ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalDecision", payload: { nonce, decision: v.decision, via: "telegram", chat: from.label, ...(cq.from?.id !== undefined ? { from: cq.from.id } : {}) } });
            await closeAll(sent, handles, v.decision, `${who}${chats.length > 1 ? `, ${from.label} chat` : ""}`);
            return { approved: yes, via: "telegram", detail: `${yes ? "approved" : "denied"} by ${who}${chats.length > 1 ? ` (${from.label} chat)` : ""}` };
          }
          await new Promise((r) => setTimeout(r, poll));
        }
        await closeAll(sent, handles, "expired");
        return { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` };
      } catch (e) {
        await closeAll(sent, handles, "error");
        return { approved: false, via: "error", detail: e instanceof Error ? e.message : String(e) };
      } finally {
        ledger?.close();
      }
    },
  };
}
