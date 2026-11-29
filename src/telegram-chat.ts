/**
 * The brain on the phone — a Telegram conversation over the ledger.
 *
 * The operator's idea (26.09): something Hermes-like, a chat you reach from
 * anywhere. Built on what already works: the bot each operator connects
 * (`telegram setup`), away mode's approvals, and the ledger's receipts. Ask
 * "bugün ne oldu", "neden reddedildi", "bekleyen onay var mı", or just ask a
 * question — the answer is the digest, the gate's own reason, the pending
 * list, or recall with its receipts. No model is called: every answer is read
 * from the ledger, so it is as true as the ledger and costs nothing.
 *
 * ONE LISTENER. Telegram hands each update to one `getUpdates` caller, and
 * `allowed_updates` is a per-bot setting. The gate's Telegram approver used to
 * poll for its own button clicks; with a chat loop running too, one would
 * swallow the other's updates. So while this loop runs (a presence file it
 * stamps every pass), the approver only SENDS its question, records it, and
 * waits on the ledger; this loop turns the click into an `ApprovalDecision`
 * — the same handoff the panel and SMTP approvers use.
 *
 * AUTHORITY is the chat id, exactly as for approvals: a message from any other
 * chat gets no reply at all (a reply would confirm the bot is live) and leaves
 * a contentless `ChatRefused` receipt. From the phone you can read — redacted —
 * and switch away mode; nothing here runs a command.
 */
import { can } from "./team-roles.ts";
import { cachedOffer, currentVersion, updateLine } from "./update-check.ts";
import type { Ledger } from "./ledger.ts";
import { markInbox } from "./telegram-inbox.ts";
import { approvalSecret, verifyCallback } from "./approval-sign.ts";
import { findLive } from "./approval-state.ts";
import { reconcileMessages } from "./approval-notify.ts";
import { TelegramConflict, fromAllowed, makeApi } from "./approver-telegram.ts";
import { redact } from "./redact.ts";
import { digest, renderDigest } from "./digest.ts";
import type { MemoryStore } from "./memory.ts";
import { fitBudgetReport, historyIntent, recallPool, recallReceipt } from "./recall.ts";
import { search, renderSearch } from "./search.ts";
import { TaskStore, renderTasks } from "./tasks.ts";
import { awayState, parseDuration, setAway } from "./away.ts";
import { handleSecretMessage, onIntakeDecision, type IntakeDeps, type SecretIntakeConfig } from "./secret-intake.ts";
import { loadPolicy } from "./policy.ts";
import { opengateHome } from "./ledger.ts";

/** Long-poll length. The presence stamp (telegram-inbox.ts) is refreshed every pass. */
export const LONG_POLL_S = 25;
/** Telegram's limit is 4096 characters; stay under it with room for the clip mark. */
const MAX_REPLY = 3_800;

export type Kind = "help" | "today" | "pending" | "why" | "todo" | "away" | "back" | "recall";

const fold = (s: string) => s.toLocaleLowerCase("tr").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ı/g, "i");

/** What a message asks for. Slash commands and plain Turkish/English both work; anything else is a question for recall. */
export function route(text: string): { kind: Kind; arg: string } {
  const t = text.trim();
  const m = /^\/?(\S+)\s*([\s\S]*)$/.exec(t);
  const head = fold(m?.[1] ?? "").replace(/@\S+$/, "");
  const rest = (m?.[2] ?? "").trim();
  const whole = fold(t);
  if (["start", "help", "yardim", "?", "komutlar"].includes(head)) return { kind: "help", arg: "" };
  if (["today", "bugun", "ozet", "digest"].includes(head) || /^(bugun )?ne oldu\??$/.test(whole)) return { kind: "today", arg: rest };
  if (["pending", "bekleyen", "onaylar", "bekleyenler"].includes(head)) return { kind: "pending", arg: "" };
  if (["why", "neden", "niye", "niçin", "nicin"].includes(head)) return { kind: "why", arg: rest };
  if (["todo", "todos", "isler", "is"].includes(head)) return { kind: "todo", arg: "" };
  if (head === "away" || head === "uzaktayim" || head === "uzakta") {
    if (fold(rest).startsWith("off") || fold(rest).startsWith("kapat")) return { kind: "back", arg: "" };
    return { kind: "away", arg: rest.replace(/^on\s*/i, "") };
  }
  if (["back", "dondum", "geldim", "masadayim"].includes(head)) return { kind: "back", arg: "" };
  if (["recall", "hatirla", "sor", "ask"].includes(head)) return { kind: "recall", arg: rest };
  return { kind: "recall", arg: t };
}

const HELP = [
  "Golden Gate — what I can read for you (every answer comes from the ledger):",
  "bugün / ne oldu — the last 24 hours, counted (bugün 72 for three days)",
  "neden <word or #id> — why the gate refused or asked",
  "bekleyen — approvals waiting for an answer",
  "işler — unfinished work",
  "uzaktayım [2h] / döndüm — route permission dialogs here, or stop",
  "/secret NAME — hand over a secret (only when the owner policy enables it)",
  "anything else — a question for the brain (recall, with receipts)",
].join("\n");

const clip = (s: string) => (s.length <= MAX_REPLY ? s : `${s.slice(0, MAX_REPLY)}\n…`);
const hm = (ts: string) => new Date(ts).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export type AnswerDeps = { ledger: Ledger; store: MemoryStore; home?: string; now?: () => number };

/** The reply to one message from the operator. Every string leaves redacted. */
export function answer(text: string, deps: AnswerDeps): { kind: Kind; reply: string } {
  const { kind, arg } = route(text);
  const db = deps.ledger.database;
  const now = deps.now?.() ?? Date.now();
  switch (kind) {
    case "help":
      return { kind, reply: HELP };
    case "today": {
      const hours = Math.min(24 * 14, Math.max(1, Number(arg) || 24));
      const offer = cachedOffer(currentVersion(), { home: deps.home });
      return { kind, reply: renderDigest(digest(deps.ledger, { hours, now })) + (offer ? `\n\n${updateLine(offer)}` : "") };
    }
    case "pending": {
      const waiting = pendingAll(deps.ledger, now);
      if (!waiting.length) return { kind, reply: "Nothing is waiting for an answer." };
      return { kind, reply: waiting.map((w) => `${w.via} · ${w.toolName}: ${w.summary}\n  ${w.reason}\n  ${Math.max(0, Math.round((w.expiresAt - now) / 1000))}s left`).join("\n\n") };
    }
    case "why": {
      const id = /^#?(\d+)$/.exec(arg)?.[1];
      const since = new Date(now - 7 * 86_400_000).toISOString();
      const rows = (id
        ? db.prepare("SELECT id, ts FROM events WHERE id = ? AND event_type = 'GateDecision'").all(Number(id))
        : db.prepare("SELECT id, ts FROM events WHERE event_type = 'GateDecision' AND ts >= ? ORDER BY id DESC LIMIT 2000").all(since)) as Array<{ id: number; ts: string }>;
      const want = fold(arg);
      const hits: string[] = [];
      for (const e of deps.ledger.getMany(rows.map((r) => r.id)).reverse()) {
        let p: { decision?: string; policy_action?: string; reason?: string; summary?: string };
        try { p = JSON.parse(e.payload ?? "{}"); } catch { continue; }
        if (!id && p.decision === "allow" && p.policy_action === "allow") continue;
        if (!id && want && !fold(`${p.summary ?? ""} ${p.reason ?? ""}`).includes(want)) continue;
        hits.push(`#${e.id} ${hm(e.ts)} ${String(p.decision ?? "?").toUpperCase()} — ${(p.summary ?? "").slice(0, 160)}\n  ${(p.reason ?? "").slice(0, 300)}`);
        if (hits.length >= 5) break;
      }
      return { kind, reply: hits.length ? hits.join("\n\n") : id ? `#${id} is not a gate decision.` : `No refusal or ask in the last 7 days${arg ? ` mentioning "${arg}"` : ""}.` };
    }
    case "todo": {
      const open = new TaskStore(deps.ledger).open(undefined, undefined);
      return { kind, reply: open.length ? renderTasks(open.slice(0, 12)) : "No unfinished work on record." };
    }
    case "away": {
      const forMs = arg ? parseDuration(arg.replace(/\s+/g, "")) : null;
      if (arg && !forMs) return { kind, reply: "Say it like: uzaktayım 2h (or 45m)." };
      const s = setAway(true, { home: deps.home, ...(forMs ? { forMs } : {}), now });
      deps.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "AwayOn", payload: { until: s.until ?? null, via: "telegram" } });
      return { kind, reply: `Away mode ON${s.until ? ` until ${new Date(s.until).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}` : ""}. Permission dialogs come here; silence keeps the dialog on screen.` };
    }
    case "back": {
      const was = awayState(deps.home, now).on;
      setAway(false, { home: deps.home });
      deps.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "AwayOff", payload: { via: "telegram" } });
      return { kind, reply: was ? "Welcome back — dialogs stay on the screen again." : "Away mode was already off." };
    }
    case "recall": {
      if (!arg) return { kind, reply: HELP };
      const facts = historyIntent(arg) ? deps.store.all() : deps.store.current();
      const events = [...deps.ledger.writeEvents(), ...deps.ledger.getMany(facts.flatMap((f) => f.sourceEventIds))];
      const fit = fitBudgetReport(recallPool(deps.store, events, arg, {}));
      recallReceipt(deps.ledger, { sessionId: "telegram", query: arg, fit, via: "telegram", cwd: null });
      if (fit.kept.length) return { kind, reply: fit.kept.map((r) => `• ${r.content}\n  receipts ${r.sources.slice(0, 6).join(", ")}${r.superseded ? " · superseded" : ""}${r.stale ? " · stale" : ""}`).join("\n") };
      const hits = search(db, arg, { any: true, limit: 3 });
      return { kind, reply: hits.length ? `No fact on that. The ledger mentions it:\n${renderSearch(hits)}` : "Nothing recalled, and nothing in the ledger mentions it." };
    }
  }
}

export type Pending = { nonce: string; via: string; toolName: string; summary: string; reason: string; expiresAt: number };

/** Approval requests not yet answered and not expired, from any channel that records them. */
export function pendingAll(ledger: Ledger, now = Date.now()): Pending[] {
  const since = new Date(now - 15 * 60_000).toISOString();
  const rows = ledger.database.prepare("SELECT id FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id").all(since) as Array<{ id: number }>;
  const decided = new Set<string>();
  const asked: Pending[] = [];
  for (const e of ledger.getMany(rows.map((r) => r.id))) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(e.payload ?? "{}"); } catch { continue; }
    if (typeof p.nonce !== "string") continue;
    if (e.eventType === "ApprovalDecision") { decided.add(p.nonce); continue; }
    if (typeof p.expiresAt !== "number") continue;
    asked.push({ nonce: p.nonce, via: String(p.via ?? "?"), toolName: String(p.toolName ?? ""), summary: redact(String(p.summary ?? "")).slice(0, 200), reason: redact(String(p.reason ?? "")).slice(0, 200), expiresAt: p.expiresAt });
  }
  return asked.filter((a) => !decided.has(a.nonce) && a.expiresAt > now);
}

export type Api = <T>(method: string, body: Record<string, unknown>) => Promise<T>;
export type Update = {
  update_id: number;
  message?: { message_id?: number; chat?: { id?: number | string }; text?: string };
  callback_query?: { id: string; data?: string; from?: { first_name?: string; username?: string; id?: number }; message?: { chat?: { id?: number | string }; message_id?: number } };
};

/**
 * The team seam of the phone buttons (beta.10). A team ask mirrored onto this device is answered AS the member this
 * device is (its key signs the verdict), so the press must come from an explicitly allowlisted Telegram user and this
 * device's member must hold a role that may approve. `forward` pushes the decision to the hub at once.
 */
export type TeamSeam = {
  member(): { name: string; role: string } | null;
  forward(): Promise<unknown>;
};
export type ChatDeps = AnswerDeps & { api: Api; chat: string; /** A second chat that may press approval buttons (never ask questions). */ chat2?: string; users?: string; team?: TeamSeam; /** Secret intake settings; default: the home policy's `secretIntake` (off unless the owner enabled it). */ secretIntake?: () => SecretIntakeConfig | undefined; envHome?: string };

const intakeDeps = (deps: ChatDeps): IntakeDeps => ({
  ledger: deps.ledger, api: deps.api, chat: deps.chat, home: deps.home ?? opengateHome(), ...(deps.now ? { now: deps.now } : {}),
  config: deps.secretIntake ?? (() => loadPolicy({ home: deps.home }).secretIntake), ...(deps.envHome ? { envHome: deps.envHome } : {}),
});

/** One update: a question answered, or a button click turned into an approval decision. Never throws. */
export async function handleUpdate(u: Update, deps: ChatDeps): Promise<void> {
  const t0 = Date.now();
  try {
    if (u.callback_query) {
      const cq = u.callback_query;
      const now = deps.now?.() ?? Date.now();
      const nope = (text: string): Promise<unknown> => deps.api("answerCallbackQuery", { callback_query_id: cq.id, text }).catch(() => {});
      const refuse = (reason: string, nonce?: string): void => {
        // A forged, stale or replayed press is evidence, not noise: one receipt, no decision.
        deps.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalCallbackRefused", payload: { reason, ...(nonce ? { nonce } : {}) } });
      };
      const pressedIn = String(cq.message?.chat?.id);
      const chatLabel = pressedIn === deps.chat ? "primary" : deps.chat2 && pressedIn === deps.chat2.trim() ? "second" : null;
      if (!chatLabel) { refuse("wrong-chat"); return; }
      if (!fromAllowed(deps.users, cq.from?.id)) { refuse("wrong-user"); await nope("Not allowed."); return; }
      const v = verifyCallback(String(cq.data ?? ""), approvalSecret(deps.home), (n) => findLive(deps.ledger, n, now), now);
      if (!v.ok) {
        refuse(v.reason, v.nonce);
        await nope(v.reason === "malformed" || v.reason === "bad-signature" || v.reason === "tampered"
          ? "Refused — this button is not valid."
          : "No longer waiting — answered, or it ran out (silence is a deny).");
        if ((v.reason === "unknown" || v.reason === "expired") && cq.message?.message_id) {
          await deps.api("editMessageReplyMarkup", { chat_id: pressedIn, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        }
        return;
      }
      const yes = v.decision === "approve";
      // A team ask: a bare chat (no user allowlist) is not an approver, and the device must be an approver member.
      const live = findLive(deps.ledger, v.nonce, now);
      let member: string | undefined;
      if (live?.team) {
        const gateRefuse = async (reason: string, text: string): Promise<void> => { refuse(reason, v.nonce); await nope(text); };
        if (!(deps.users ?? "").split(",").some((x) => x.trim())) { await gateRefuse("team-needs-user-allowlist", "Team approvals need an allowlisted Telegram user (OPENGATE_TG_USERS)."); return; }
        if (!deps.team) { await gateRefuse("team-not-configured", "This device is not set up for team approvals."); return; }
        const me = deps.team.member();
        if (!me || !can(me.role, "approve")) { await gateRefuse("not-a-team-approver", "Your team role may not approve."); return; }
        member = me.name;
      }
      deps.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalDecision", payload: { nonce: v.nonce, decision: v.decision, via: "telegram", chat: chatLabel, ...(cq.from?.id !== undefined ? { from: cq.from.id } : {}), ...(member ? { member } : {}) } });
      if (member && deps.team) {
        // The signed verdict goes to the hub now, so the button works without a separate `team hub watch`. Bounded: a slow hub
        // does not hold the loop, and the bridge retries on the next sync/watch anyway (the decision is already recorded).
        await Promise.race([deps.team.forward().catch(() => {}), new Promise((r) => setTimeout(r, 10_000).unref())]);
      }
      await nope(yes ? "Approved" : "Denied");
      if (live?.via === "secret-intake") await onIntakeDecision(intakeDeps(deps), v.nonce, v.decision);
      await reconcileMessages(deps.ledger, deps.api, now).catch(() => 0);
      if (cq.message?.message_id) {
        await deps.api("editMessageReplyMarkup", { chat_id: pressedIn, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      }
      return;
    }
    const msg = u.message;
    if (!msg || typeof msg.text !== "string") return;
    if (String(msg.chat?.id) !== deps.chat) {
      deps.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "ChatRefused", payload: { chars: msg.text.length } });
      return;
    }
    // Secret intake first: while one is open, the text may be the secret and must never reach answer()/recall.
    if (await handleSecretMessage({ text: msg.text, ...(typeof msg.message_id === "number" ? { message_id: msg.message_id } : {}) }, intakeDeps(deps))) return;
    const { kind, reply } = answer(msg.text, deps);
    const out = redact(clip(reply));
    await deps.api("sendMessage", { chat_id: deps.chat, text: out });
    deps.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "ChatAnswered", payload: { kind, in: msg.text.length, out: out.length, ms: Date.now() - t0 } });
  } catch {
    /* one bad update never stops the loop */
  }
}

/** Long-poll until stopped (or one pass with `once`). Owns getUpdates while it runs. */
export async function runChat(deps: ChatDeps & { once?: boolean; stop?: () => boolean; pollS?: number; conflictBackoffMs?: number; errorBackoffMs?: number }): Promise<number> {
  let offset = 0;
  let handled = 0;
  for (;;) {
    markInbox(deps.home);
    let updates: Update[] = [];
    try {
      updates = await deps.api<Update[]>("getUpdates", { offset, timeout: deps.once ? 0 : (deps.pollS ?? LONG_POLL_S), allowed_updates: ["message", "callback_query"] });
    } catch (e) {
      // 409: another process polls this bot token. Say so (the health file is already written), and back off
      // harder than for a network blip — hammering a contested token only prolongs the fight.
      const wait = e instanceof TelegramConflict ? (deps.conflictBackoffMs ?? 30_000) : (deps.errorBackoffMs ?? 3_000);
      if (deps.once) return handled;
      await new Promise((r) => setTimeout(r, wait));
    }
    try { await reconcileMessages(deps.ledger, deps.api, deps.now?.() ?? Date.now()); } catch { /* tidying is best effort */ }
    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      await handleUpdate(u, deps);
      handled++;
    }
    if (deps.once || deps.stop?.()) {
      // Confirm what was read, so the next run does not answer it again.
      if (updates.length) await deps.api("getUpdates", { offset, timeout: 0 }).catch(() => {});
      return handled;
    }
  }
}

/** The Bot API over fetch, for a token that never leaves this function's closure. Records getUpdates health (409 included). */
export function botApi(token: string, apiBase = "https://api.telegram.org", f: typeof fetch = fetch, home?: string): Api {
  return makeApi({ token, apiBase }, f, home);
}
