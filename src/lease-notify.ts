/**
 * Telling the phone about a lease: one plain Telegram message when it is granted or revoked, and one when it runs out.
 * Reuses the approval Telegram settings (token + chat, `telegramEnv`) and sends with the same Bot API caller; best-effort, never
 * throws, never changes a lease. No Telegram configured → nothing is sent and the caller says so.
 *
 * The expiry message comes from a small detached timer process (`opengate lease watch <id>`) started at grant time — there is
 * no resident daemon to do it. It does not survive a reboot or a kill; the lease itself still expires on the clock either way
 * (the gate reads `expires`, not the timer).
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { redact } from "./redact.ts";
import { readTelegramEnvValues } from "./telegram-env.ts";
import type { VaultDeps } from "./vault.ts";
import { approvalChats, makeApi, telegramEnv, type TelegramEnv } from "./approver-telegram.ts";
import type { Lease } from "./policy.ts";

export type NotifyDeps = {
  env?: TelegramEnv; fetch?: (url: string, init?: RequestInit) => Promise<Response>; home?: string;
  /** Test seams: the process environment, the vault backend, the user's HOME and the file reader behind the env-file lookup. */
  processEnv?: NodeJS.ProcessEnv; vault?: VaultDeps; userHome?: string; readFile?: (p: string) => string | null;
};

/**
 * Same settings the approval listener has: process env, then the vault (`telegramEnv`), then the env files the
 * opengate-telegram unit loads (EnvironmentFile= / ~/.hermes/.env) — a normal terminal has none of them exported.
 */
export function resolveTelegramSettings(deps: NotifyDeps = {}): TelegramEnv {
  const base = telegramEnv(deps.processEnv ?? process.env, deps.vault ?? {});
  if (base.token?.trim() && base.chat?.trim()) return base;
  let file: Record<string, string> = {};
  try { file = readTelegramEnvValues(deps.userHome ?? homedir(), deps.readFile); } catch { /* fall back to env only */ }
  return {
    token: base.token || file["OPENGATE_TG_TOKEN"],
    chat: base.chat || file["OPENGATE_TG_CHAT"],
    chat2: base.chat2 || file["OPENGATE_TG_CHAT2"],
    apiBase: base.apiBase || file["OPENGATE_TG_API_BASE"],
    users: base.users || file["OPENGATE_TG_USERS"],
  };
}

export async function notifyLease(text: string, deps: NotifyDeps = {}): Promise<{ sent: number; detail: string }> {
  try {
    const env = deps.env ?? resolveTelegramSettings(deps);
    if (!env.token?.trim() || !env.chat?.trim()) return { sent: 0, detail: "telegram not configured" };
    const api = makeApi(env, deps.fetch ?? ((u, i) => globalThis.fetch(u, i)), deps.home);
    let sent = 0, err = "";
    for (const c of approvalChats(env)) {
      try { await api("sendMessage", { chat_id: c.id, text: redact(text) }); sent++; } catch (e) { err ||= e instanceof Error ? e.message : String(e); }
    }
    return { sent, detail: sent ? "sent" : err || "not sent" };
  } catch (e) {
    return { sent: 0, detail: e instanceof Error ? e.message : String(e) };
  }
}

export const grantedText = (l: Lease): string =>
  `Lease ${l.id} granted by ${l.actor}: level ${l.level}${l.agent ? ` for ${l.agent}` : ""} until ${l.expires}. The gate stops asking for what that level covers; revoke: opengate lease revoke`;
export const expiredText = (l: Lease): string => `Lease ${l.id} (level ${l.level}) expired — the gate asks again.`;
export const revokedText = (l: Lease[]): string => `Lease ${l.map((x) => x.id).join(", ")} revoked — the gate asks again.`;

/** Start the detached expiry timer. Fail-open: no timer just means no expiry message. */
export function startExpiryWatch(l: Lease, cliPath: string | undefined = process.argv[1]): boolean {
  if (!cliPath || process.env.OPENGATE_LEASE_NO_WATCH === "1") return false;
  try {
    const child = spawn(process.execPath, [cliPath, "lease", "watch", l.id], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
    return true;
  } catch { return false; }
}
