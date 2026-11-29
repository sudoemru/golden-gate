/**
 * Which approval channels are live, and are they healthy? (ADR-021)
 *
 * Telegram fails silently in one common way: the Bot API lets exactly ONE
 * process consume `getUpdates` for a token, so when the Hermes gateway (or
 * anything else) polls the same bot, ours gets `409 Conflict` and a button
 * press never reaches the gate. Every Telegram code path now records what
 * getUpdates last said in `telegram-health.json`; doctor and status read it.
 * Nothing here calls the network except `probeTelegram`, which only
 * `opengate telegram check` runs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opengateHome } from "./ledger.ts";
import { panelWatched } from "./approver-panel.ts";
import { inboxLive } from "./telegram-inbox.ts";
import { totpConfigured } from "./totp.ts";
import { smtpEnv } from "./approver-smtp.ts";
import type { TelegramEnv } from "./approver-telegram.ts";

export type TgState = "ok" | "conflict" | "webhook" | "unauthorized" | "error";
export type TgHealth = { state: TgState; at: number; detail: string };

export const CONFLICT_FIX = "this bot token is used by another poller (e.g. the Hermes gateway) — create a dedicated bot with @BotFather and run `opengate telegram setup` with its token";

const hfile = (home: string) => join(home, "telegram-health.json");

export function recordTelegramHealth(state: TgState, detail: string, home = opengateHome(), now = Date.now()): void {
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(hfile(home), JSON.stringify({ state, at: now, detail: detail.slice(0, 300) } satisfies TgHealth), { mode: 0o600 });
  } catch { /* health is best-effort */ }
}
export function readTelegramHealth(home = opengateHome()): TgHealth | null {
  try { const h = JSON.parse(readFileSync(hfile(home), "utf8")) as TgHealth; return typeof h.at === "number" && typeof h.state === "string" ? h : null; } catch { return null; }
}

/** Classify a failed Bot API getUpdates answer. */
export function classifyGetUpdates(status: number, description: string | undefined): TgState {
  const d = description ?? "";
  if (/webhook/i.test(d)) return "webhook"; // "can't use getUpdates method while webhook is active" is also a 409
  if (status === 409 || /terminated by other getUpdates/i.test(d)) return "conflict";
  if (status === 401 || status === 403 || /unauthori[sz]ed/i.test(d)) return "unauthorized";
  return "error";
}

/**
 * One non-destructive getUpdates (timeout 0, limit 1, no offset: nothing is
 * confirmed, so no update is consumed). Records and returns the result.
 */
export async function probeTelegram(env: TelegramEnv, f: typeof fetch = fetch, home = opengateHome()): Promise<TgHealth> {
  const done = (state: TgState, detail: string): TgHealth => { recordTelegramHealth(state, detail, home); return { state, at: Date.now(), detail }; };
  if (!env.token) return done("error", "no token configured");
  const base = (env.apiBase?.trim().replace(/\/+$/, "")) || "https://api.telegram.org";
  try {
    const res = await f(`${base}/bot${env.token.trim()}/getUpdates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeout: 0, limit: 1, allowed_updates: [] }) });
    const j = (await res.json()) as { ok: boolean; description?: string };
    if (j.ok) return done("ok", "getUpdates answered");
    const s = classifyGetUpdates(res.status, j.description);
    return done(s, s === "conflict" ? CONFLICT_FIX : (j.description ?? `HTTP ${res.status}`));
  } catch (e) {
    return done("error", e instanceof Error ? e.message : String(e));
  }
}

// ── channel summary ─────────────────────────────────────────────────────────

export type Channel = { id: "terminal" | "panel" | "telegram" | "web" | "smtp"; live: boolean; healthy: boolean; detail: string; fix?: string };

const wfile = (home: string) => join(home, "approval-web.json");
const WEB_PRESENCE_MS = 90_000;

export function markWebServer(info: { host: string; port: number; totp: boolean }, home = opengateHome(), now = Date.now()): void {
  try { mkdirSync(home, { recursive: true }); writeFileSync(wfile(home), JSON.stringify({ pid: process.pid, seenAt: now, ...info }), { mode: 0o600 }); } catch { /* best effort */ }
}
export function webServerLive(home = opengateHome(), now = Date.now()): { host: string; port: number; totp: boolean } | null {
  try {
    const p = JSON.parse(readFileSync(wfile(home), "utf8")) as { pid?: number; seenAt?: number; host: string; port: number; totp: boolean };
    if (typeof p.seenAt !== "number" || now - p.seenAt > WEB_PRESENCE_MS) return null;
    if (typeof p.pid === "number") process.kill(p.pid, 0);
    return { host: p.host, port: p.port, totp: p.totp };
  } catch { return null; }
}

const cfile = (home: string) => join(home, "approval-web-config.json");
/** The externally reachable base URL of the approval page (set by the human-only `approve-web url`). Env wins. */
export function publicApprovalUrl(env: NodeJS.ProcessEnv = process.env, home = opengateHome()): string | undefined {
  const e = env["OPENGATE_APPROVE_URL"]?.trim();
  if (e) return e.replace(/\/+$/, "");
  try { const c = JSON.parse(readFileSync(cfile(home), "utf8")) as { publicUrl?: string }; return c.publicUrl?.replace(/\/+$/, "") || undefined; } catch { return undefined; }
}
export function setPublicApprovalUrl(url: string | null, home = opengateHome()): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(cfile(home), JSON.stringify(url ? { publicUrl: url } : {}), { mode: 0o600 });
}

export function approvalChannels(input: { env?: NodeJS.ProcessEnv; home?: string; telegram: TelegramEnv; now?: number }): Channel[] {
  const env = input.env ?? process.env, home = input.home ?? opengateHome(), now = input.now ?? Date.now();
  const out: Channel[] = [{ id: "terminal", live: true, healthy: true, detail: "opengate approve <id> in a terminal on this machine" }];
  out.push(panelWatched(home, now)
    ? { id: "panel", live: true, healthy: true, detail: "panel is open and watched" }
    : { id: "panel", live: false, healthy: true, detail: "panel not open (optional)" });

  const url = publicApprovalUrl(env, home);
  const web = webServerLive(home, now);
  const tgConfigured = Boolean(input.telegram.token && input.telegram.chat);
  if (!tgConfigured) {
    out.push({ id: "telegram", live: false, healthy: true, detail: "not configured", fix: "opengate telegram setup   (use a dedicated bot — see docs/telefon-onayi.md)" });
  } else {
    const h = readTelegramHealth(home);
    const loop = inboxLive(home, now);
    if (h && h.state !== "ok" && now - h.at < 24 * 3600_000) {
      const fix = h.state === "conflict" ? CONFLICT_FIX
        : h.state === "webhook" ? "a webhook is set on this bot; delete it, or use a dedicated bot"
        : h.state === "unauthorized" ? "the bot token is rejected — run `opengate telegram setup` again" : "run `opengate telegram check`";
      out.push({ id: "telegram", live: false, healthy: false, detail: `${h.state}: ${h.detail}`, fix });
    } else if (loop) {
      out.push({ id: "telegram", live: true, healthy: true, detail: "chat loop listening — signed buttons work" });
    } else if (url && web) {
      out.push({ id: "telegram", live: true, healthy: true, detail: "send-only: messages carry a one-time web link (no getUpdates needed)" });
    } else {
      out.push({ id: "telegram", live: true, healthy: true, detail: "configured; buttons are answered only while a gate ask polls (not for Hermes deferred asks) — run `opengate telegram chat` or enable the web link", fix: "opengate telegram service install" });
    }
  }
  if (!url) out.push({ id: "web", live: false, healthy: true, detail: "off (opt-in) — one-time mobile approval links", fix: "opengate approve-web url <https://…> && opengate approve-web serve" });
  else if (!web) out.push({ id: "web", live: false, healthy: false, detail: `link base ${url} is set, but no approve-web server is running`, fix: "opengate approve-web serve" });
  else out.push({ id: "web", live: true, healthy: true, detail: `serving on ${web.host}:${web.port}, base ${url}, second factor ${web.totp ? "TOTP" : "none"}` });

  const s = smtpEnv(env);
  out.push({ id: "smtp", live: Boolean(s.host && s.port && s.from && s.to), healthy: true, detail: s.host && s.to ? "configured" : "not configured" });
  return out;
}
