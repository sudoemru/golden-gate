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
 * and switch away mode. ONE thing here runs a command: the signed "Onayla ve çalıştır" button of an approval card
 * (phone-run.ts) runs the sealed, approved shell call of that very request, once. No message text ever does.
 */
import { can } from "./team-roles.ts";
import { cachedOffer, currentVersion, updateLine } from "./update-check.ts";
import type { Ledger } from "./ledger.ts";
import { approvalDuties } from "./duties.ts";
import { markInbox } from "./telegram-inbox.ts";
import { approvalSecret, isReask, isTrust, verifyCallback, verifyReask } from "./approval-sign.ts";
import { handleTrustPress, issueTrustCard, leftTr } from "./trust-telegram.ts";
import { trustTick } from "./trust-notify.ts";
import { activeHalt } from "./halt.ts";
import { reissue, storedRequest } from "./approval-reask.ts";
import { approveAndRun, runLine, runOfferedFor, type Exec } from "./phone-run.ts";
import { resealCall } from "./sealed-resume.ts";
import { deferredWindowsFor } from "./deferred-approval.ts";
import { blanketTap } from "./blanket-telegram.ts";
import { findLive } from "./approval-state.ts";
import { noticeText, reconcileMessages, type Notice } from "./approval-notify.ts";
import { TelegramConflict, fromAllowed, makeApi, sendApprovalMessage } from "./approver-telegram.ts";
import { redact } from "./redact.ts";
import { digest, renderDigest } from "./digest.ts";
import type { MemoryStore } from "./memory.ts";
import { fitBudgetReport, historyIntent, recallPool, recallReceipt } from "./recall.ts";
import { search, renderSearch } from "./search.ts";
import { TaskStore, renderTasks, todoCountLine } from "./tasks.ts";
import { awayState, parseDuration, setAway } from "./away.ts";
import { changeMode, currentMode, modeLine, modeNotice } from "./mode.ts";
import { handleSecretMessage, onIntakeDecision, type IntakeDeps, type SecretIntakeConfig } from "./secret-intake.ts";
import { loadPolicy } from "./policy.ts";
import { blanketFromRequest, blanketSpanMs, endTrustAll, grantFromRequest, offerOfRequest, spanLabelTr, trustAllActive } from "./standing.ts";
import { parseStandingSpan, standingSpanText } from "./approval-ttl.ts";
import { opengateHome } from "./ledger.ts";

/** Long-poll length. The presence stamp (telegram-inbox.ts) is refreshed every pass. */
export const LONG_POLL_S = 25;
/** Telegram's limit is 4096 characters; stay under it with room for the clip mark. */
const MAX_REPLY = 3_800;

export type Kind = "help" | "today" | "pending" | "why" | "todo" | "away" | "back" | "recall" | "trust" | "incident";

const fold = (s: string) => s.toLocaleLowerCase("tr").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ı/g, "i");

/** `olay` / `/incident` [kipi|aç|on <reason> | bitti|kapat|off | durum]: "on", "off", "status" — or "" for words that are not a command. */
function incidentArg(rest: string): "on" | "off" | "status" | "" {
  const r = fold(rest);
  return /^(off|kapat|kapa|bitti|bitir|normal)\b/.test(r) ? "off" : /^(status|durum)\b/.test(r) ? "status" : /^(on|ac|kipi|baslat|var)\b/.test(r) ? "on" : "";
}

/** `güven` / `/trust` / `her şeye onay` [kapat|durum]: the arg is "off", "status" or "" (send the card). */
function trustArg(rest: string): string {
  const r = fold(rest);
  return /^(off|kapat|kapa|bitir)\b/.test(r) ? "off" : /^(status|durum)\b/.test(r) ? "status" : "";
}

/** What a message asks for. Slash commands and plain Turkish/English both work; anything else is a question for recall. */
export function route(text: string): { kind: Kind; arg: string } {
  const t = text.trim();
  const m = /^\/?(\S+)\s*([\s\S]*)$/.exec(t);
  const head = fold(m?.[1] ?? "").replace(/@\S+$/, "");
  const rest = (m?.[2] ?? "").trim();
  const whole = fold(t);
  // Only the bare word or a known argument: "güven duvarı nedir" stays a question for the brain.
  const hso = /^\/?her seye onay\b\s*([\s\S]*)$/.exec(whole);
  if (hso && (!hso[1] || trustArg(hso[1]))) return { kind: "trust", arg: trustArg(hso[1] ?? "") };
  if ((head === "trust" || head === "guven") && (!rest || trustArg(rest))) return { kind: "trust", arg: trustArg(rest) };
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
  // Only the bare word or a known argument: "olay neydi dün" stays a question for the brain.
  if ((head === "incident" || head === "olay") && (!rest || incidentArg(rest))) return { kind: "incident", arg: rest };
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
  "güven (her şeye onay) — a card that lets every ask pass for 1 saat / 1 gün / 1 hafta; güven kapat ends it, güven durum shows it",
  "olay kipi [reason] — incident mode ON: blanket and trust-all approvals suspended, remote model calls refused; olay durum shows it (ending it: opengate mode normal in your terminal)",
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
      const tasks = new TaskStore(deps.ledger);
      const open = tasks.open(undefined, undefined);
      return { kind, reply: open.length ? `${renderTasks(open.slice(0, 12))}\n\n${todoCountLine(tasks, undefined, Math.min(12, open.length))}` : "No unfinished work on record." };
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
    case "incident": {
      // Incident mode (mode.ts). The phone can switch it ON (it only tightens); ending it is the operator's terminal.
      const want = incidentArg(arg);
      if (want === "" || want === "status") {
        const v = currentMode(deps.ledger);
        return { kind, reply: modeLine(v) ?? "Mode: normal. To switch incident mode on write: olay kipi <reason> (blanket and trust-all approvals are suspended, remote model calls refused)." };
      }
      const reason = want === "on" ? arg.replace(/^\S+\s*/, "").trim() : "";
      const r = changeMode(deps.ledger, { to: want === "on" ? "incident" : "normal", actor: "telegram", via: "telegram", reason: reason || null, sessionId: "telegram" });
      if (!r.ok) return { kind, reply: r.message };
      return { kind, reply: r.changed ? modeNotice(r.view, r.from) : `Already in ${r.view.mode} mode — nothing changed.` };
    }
    case "trust": {
      // "Her şeye onay". Ending it and reading it are plain text; OPENING it is never text — the bare word sends the signed
      // card (handleUpdate), and only a button on that card opens anything.
      const policy = loadPolicy({ home: deps.home });
      if (arg === "off") {
        const ended = endTrustAll(deps.ledger, policy, { by: "telegram", why: "trust off (phone)", now });
        return { kind, reply: ended.length ? `Her şeye onay kapatıldı (${ended.map((g) => `${g.uses} çağrı geçmişti`).join("; ")}) — kapı yeniden soruyor.` : "Her şeye onay zaten kapalı." };
      }
      const g = trustAllActive(deps.ledger, policy, now);
      return { kind, reply: g ? `Her şeye onay AÇIK — kalan ${leftTr(g.expiresAt - now)}, ${g.uses} çağrı geçti${g.includeCritical ? " · 🔴 kritikler dahil" : " · kritikler hariç"}. Kapatmak: güven kapat` : "Her şeye onay kapalı. Açmak için: güven" };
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
  // The longest a request can stay answerable is 60 minutes (approvals.pending); the default is 30.
  const since = new Date(now - 61 * 60_000).toISOString();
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
  /** `hub`: the named hub the ask came from (its mirrored request carries the name); absent = the default hub. */
  member(hub?: string): { name: string; role: string } | null;
  forward(hub?: string): Promise<unknown>;
};
export type ChatDeps = AnswerDeps & { api: Api; chat: string; /** A second chat that may press approval buttons (never ask questions). */ chat2?: string; users?: string; team?: TeamSeam; /** Secret intake settings; default: the home policy's `secretIntake` (off unless the owner enabled it). */ secretIntake?: () => SecretIntakeConfig | undefined; envHome?: string; /** Test seam: what runs an "Onayla ve çalıştır" command (default: bash, phone-run.ts). */ exec?: Exec; /** Test seam: handed the promise of a started run's end-of-run message. */ onRun?: (done: Promise<void>) => void };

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
      const home = deps.home ?? opengateHome();
      const strip = (): Promise<unknown> => cq.message?.message_id ? deps.api("editMessageReplyMarkup", { chat_id: pressedIn, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {}) : Promise.resolve();
      // "Her şeye onay": the card's own buttons and "Kapat" (trust-telegram.ts). Their own MAC domain and verifier; nothing
      // below reads them. Only the primary chat opens the mode; "Kapat" only tightens, so the second chat may press it.
      if (isTrust(String(cq.data ?? ""))) {
        await handleTrustPress({ data: String(cq.data), api: deps.api, ledger: deps.ledger, secret: approvalSecret(deps.home), policy: loadPolicy({ home: deps.home }), chat: pressedIn, primary: chatLabel === "primary", messageId: cq.message?.message_id, cqId: cq.id, from: cq.from?.id, now, halted: activeHalt(home, now) !== null });
        return;
      }
      // "Yeniden iste" on an expired request: approves nothing, only puts the identical question back (approval-reask.ts).
      if (isReask(String(cq.data ?? ""))) {
        const secret = approvalSecret(deps.home);
        const rv = verifyReask(String(cq.data), secret, (n) => storedRequest(deps.ledger, n, now));
        if (!rv.ok) { refuse(`reask-${rv.reason}`, rv.nonce); await nope(rv.reason === "unknown" ? "Bu istek artık yeniden sorulamaz (çok eski)." : "Refused — this button is not valid."); if (rv.reason === "unknown") await strip(); return; }
        const policy = loadPolicy({ home: deps.home });
        const r = reissue(deps.ledger, rv.nonce, { pendingMs: deferredWindowsFor(policy).pendingMs, via: "telegram", now, reseal: (o, n, h) => resealCall(home, o, n, h) });
        if (!r.ok) { refuse(`reask-${r.reason}`, rv.nonce); await nope(r.reason === "already-reasked" ? "Zaten yeniden soruldu." : r.reason === "answered" ? "Bu istek yanıtlanmış; yeniden sorulmaz." : r.reason === "still-waiting" ? "Bu istek hâlâ bekliyor." : "Bu istek artık yeniden sorulamaz."); await strip(); return; }
        if (!r.created) { await nope(`Aynı çağrı zaten yeniden bekliyor (${r.nonce.slice(0, 8)}).`); await strip(); return; }
        const q = r.request;
        const offer = offerOfRequest(deps.ledger, q.nonce, policy, now);
        const notice: Notice = { nonce: q.nonce, toolName: q.toolName, summary: q.summary, reason: q.reason, cmdHash: q.cmdHash, expiresAt: q.expiresAt, harness: q.harness, reaskOf: rv.nonce, ...(offer ? { standing: offer } : {}) };
        const run = runOfferedFor(deps.ledger, home, policy, q.nonce, now);
        const text = noticeText(notice, run);
        let sent = 0;
        for (const c of [deps.chat, ...(deps.chat2 && deps.chat2.trim() !== deps.chat ? [deps.chat2.trim()] : [])]) {
          try {
            const messageId = await sendApprovalMessage(deps.api, { chat: c, text, rec: { nonce: q.nonce, expiresAt: q.expiresAt, cmdHash: q.cmdHash }, secret, callbacks: true, spans: offer?.spans, blanket: offer?.blanket, run });
            sent++;
            if (messageId !== undefined) deps.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalNotified", payload: { nonce: q.nonce, chat: c, messageId, text: text.slice(0, 900) } });
          } catch { /* the other chat may still get it; the request is recorded either way (opengate approvals lists it) */ }
        }
        await nope(sent ? `Yeniden soruldu (${q.nonce.slice(0, 8)}) — yeni mesajı yanıtlayın.` : `Yeniden soruldu (${q.nonce.slice(0, 8)}) ama mesaj gönderilemedi: opengate approvals`);
        await strip();
        return;
      }
      const v = verifyCallback(String(cq.data ?? ""), approvalSecret(deps.home), (n) => findLive(deps.ledger, n, now), now, { blanket: true, run: true });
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
      // "Genel 7 gün": the first tap and "Vazgeç" decide nothing (a confirmation keyboard replaces the buttons); a team ask has no blanket.
      if (v.blanket === "arm" || v.blanket === "cancel") {
        const rec = findLive(deps.ledger, v.nonce, now);
        if (!rec || rec.team) { refuse(rec?.team ? "blanket-on-team-ask" : "unknown", v.nonce); await nope("Genel onay bu soru için yok."); return; }
        await blanketTap({ step: v.blanket, api: deps.api, ledger: deps.ledger, secret: approvalSecret(deps.home), rec, policy: loadPolicy({ home: deps.home }), chat: pressedIn, messageId: cq.message?.message_id, cqId: cq.id, now });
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
        const me = deps.team.member(live.hub);
        if (!me || !can(me.role, "approve")) { await gateRefuse("not-a-team-approver", "Your team role may not approve."); return; }
        member = me.name;
      }
      // A team ask is answered by the team's quorum: durations never apply to it (the buttons it carries are the plain pair anyway).
      if (v.blanket === "confirm" && live?.team) { refuse("blanket-on-team-ask", v.nonce); await nope("Genel onay bu soru için yok."); return; }
      // "Onayla ve çalıştır": checked BEFORE anything is decided — no seal, not a Hermes shell call, a team-routed ask, switched off:
      // nothing is approved.
      const runPolicy = v.run ? loadPolicy({ home: deps.home }) : null;
      if (v.run && (!live || live.team || !runOfferedFor(deps.ledger, home, runPolicy!, v.nonce, now))) {
        refuse("run-not-available", v.nonce);
        await nope("Burada çalıştırılamıyor (mühür yok, kapalı ya da takım onayı gerekiyor). Hiçbir şey onaylanmadı — onaylamak için diğer düğmeyi kullanın.");
        return;
      }
      const blanket = v.blanket === "confirm";
      const span = blanket ? standingSpanText(blanketSpanMs(loadPolicy({ home: deps.home }))) : yes && !live?.team ? v.span : undefined;
      deps.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalDecision", payload: { nonce: v.nonce, decision: v.decision, via: "telegram", chat: chatLabel, ...(span ? { for: span } : {}), ...(blanket ? { blanket: true } : {}), ...(cq.from?.id !== undefined ? { from: cq.from.id } : {}), ...(member ? { member } : {}), ...(v.run ? { run: true } : {}), ...approvalDuties(deps.ledger, v.nonce, `telegram:${chatLabel ?? "chat"}`) } });
      // "1 gün" / "7 gün": the grant is made from the fingerprint the gate recorded in this very request. A refusal (policy off,
      // over the cap, no fingerprint) leaves the ordinary one-time approval and says so.
      let grantNote = "";
      if (blanket) {
        const g = blanketFromRequest(deps.ledger, v.nonce, { via: "telegram", policy: loadPolicy({ home: deps.home }), now });
        grantNote = g.ok ? ` · genel ${spanLabelTr(span!)}` : " · bir kez (genel onay verilmedi)";
      } else if (span) {
        const g = grantFromRequest(deps.ledger, v.nonce, parseStandingSpan(span) ?? 0, { via: "telegram", policy: loadPolicy({ home: deps.home }), now });
        grantNote = g.ok ? ` · ${spanLabelTr(span)}` : " · bir kez (kalıcı onay verilmedi)";
      }
      if (member && deps.team) {
        // The signed verdict goes to the hub now, so the button works without a separate `team hub watch`. Bounded: a slow hub
        // does not hold the loop, and the bridge retries on the next sync/watch anyway (the decision is already recorded).
        await Promise.race([deps.team.forward(live?.hub).catch(() => {}), new Promise((r) => setTimeout(r, 10_000).unref())]);
      }
      await nope(yes ? (v.run ? "Onaylandı — çalıştırılıyor" : `Approved${grantNote}`) : "Denied");
      if (v.run && runPolicy) {
        // The approval just written is spent by this run (or by the agent's retry if that got there first — never both).
        const id8 = v.nonce.slice(0, 8);
        const say = (text: string): Promise<unknown> => deps.api("sendMessage", { chat_id: pressedIn, text: redact(clip(text)) }).catch(() => {});
        const pr = approveAndRun({ ledger: deps.ledger, home, nonce: v.nonce, policy: runPolicy, useMs: deferredWindowsFor(runPolicy).useMs, ...(deps.exec ? { exec: deps.exec } : {}) });
        if (!pr.ok) await say(`⚠ ${id8} onaylandı ama burada çalıştırılmadı: ${pr.message}`);
        else {
          const told = pr.done.then((o) => say(runLine(id8, o))).then(() => undefined, () => undefined);
          deps.onRun?.(told);
        }
      }
      if (live?.via === "secret-intake") await onIntakeDecision(intakeDeps(deps), v.nonce, v.decision);
      await reconcileMessages(deps.ledger, deps.api, now, { reaskSecret: approvalSecret(deps.home) }).catch(() => 0);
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
    // "güven" / "her şeye onay": the reply is the signed card, never an opened mode (trust-telegram.ts).
    const routed = route(msg.text);
    if (routed.kind === "trust" && routed.arg === "") {
      const r = await issueTrustCard({ api: deps.api, ledger: deps.ledger, secret: approvalSecret(deps.home), chat: deps.chat, policy: loadPolicy({ home: deps.home }), now: deps.now?.() ?? Date.now() });
      deps.ledger.append({ agent: "opengate", sessionId: "telegram", eventType: "ChatAnswered", payload: { kind: "trust", in: msg.text.length, out: 0, card: r.sent, ms: Date.now() - t0 } });
      return;
    }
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
    try { await reconcileMessages(deps.ledger, deps.api, deps.now?.() ?? Date.now(), { reaskSecret: approvalSecret(deps.home) }); } catch { /* tidying is best effort */ }
    // "Her şeye onay": the hourly digest, the 10-minute warning, the closing summary — and incident mode ends it (trust-notify.ts).
    try { await trustTick({ ledger: deps.ledger, policy: loadPolicy({ home: deps.home }), api: deps.api, chat: deps.chat, secret: approvalSecret(deps.home), home: deps.home ?? opengateHome(), now: deps.now?.() ?? Date.now() }); } catch { /* best effort; the next pass tries again */ }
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
