/**
 * Chat approval bridges (Slack, Discord) — the Telegram design, reused.
 *
 * A bridge carries the question out and a signed answer back. It never decides anything itself:
 *  - the button's payload is the SAME `og2:` HMAC string a Telegram button carries (approval-sign.ts), bound to the
 *    request nonce, the command hash, the expiry and the decision, keyed with the local `approval-secret`;
 *  - the answer is checked against the LEDGER's record of that request, not against anything the sender supplies;
 *  - OWNER-ONLY: the pressing user must be in the platform's allowlist (OPENGATE_SLACK_USERS / OPENGATE_DISCORD_USERS)
 *    and the press must come from the configured channel. An empty allowlist answers nothing — stricter than
 *    Telegram, whose chat id alone authorises, because a Slack/Discord channel is usually shared;
 *  - TTL: the signature binds `expiresAt`; a stale button is refused and receipted;
 *  - SPENT-ONCE: a decided nonce is no longer live (liveApprovals), and the earliest ApprovalDecision row wins a race;
 *  - team asks are not answerable here (they need the device key + role check of the Telegram/terminal path);
 *  - the platform's own request signature (Slack signing secret, Discord Ed25519 key) is verified before anything is read.
 *
 * Tokens come from the environment or the OS keychain (`vault:NAME`) and are never printed, logged or put in a
 * ledger row; every error that could echo one passes through `scrub`. Off by default: no token, no bridge.
 */
import { approvalSecret, verifyCallback } from "./approval-sign.ts";
import { liveApprovals } from "./approval-state.ts";
import { opengateHome, type Ledger } from "./ledger.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./redact.ts";
import { secretRef, type VaultDeps } from "./vault.ts";

export type Platform = "slack" | "discord";
export type BridgeConfig = {
  platform: Platform;
  /** The bot token (never printed). */
  token: string;
  channel: string;
  /** Platform user ids allowed to answer. Empty = nobody. */
  users: string[];
};

const csv = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Read one platform's settings. Null unless the token AND the channel are present — a half-configured bridge stays off. */
export function bridgeConfig(platform: Platform, env: NodeJS.ProcessEnv = process.env, vaultDeps: VaultDeps = {}): BridgeConfig | null {
  const P = platform.toUpperCase();
  const pull = (name: string): string | undefined => env[name] || secretRef(`vault:${name}`, { ...vaultDeps, env });
  const token = pull(`OPENGATE_${P}_BOT_TOKEN`)?.trim();
  const channel = pull(`OPENGATE_${P}_CHANNEL`)?.trim();
  if (!token || !channel) return null;
  return { platform, token, channel, users: csv(pull(`OPENGATE_${P}_USERS`)) };
}

/** Remove a token from any text before it can reach a log, an error or a receipt. */
export const scrub = (text: string, token: string): string => redact(token ? text.split(token).join("[token]") : text);

export type BridgeAnswer =
  | { ok: true; decision: "approve" | "deny"; nonce: string; message: string }
  | { ok: false; status: number; reason: string; message: string; nonce?: string };

/**
 * One press, end to end. Every refusal that is evidence (wrong channel, wrong user, forged, stale, replayed, team) leaves
 * an `ApprovalCallbackRefused` receipt and changes no decision.
 */
export function answerSigned(
  ledger: Ledger, home: string,
  press: { platform: Platform; user: string; channel: string; data: string },
  cfg: Pick<BridgeConfig, "channel" | "users">, now = Date.now(),
): BridgeAnswer {
  const via = press.platform;
  const refuse = (status: number, reason: string, message: string, nonce?: string): BridgeAnswer => {
    ledger.append({ agent: "opengate", sessionId: `${via}-approval`, eventType: "ApprovalCallbackRefused", payload: { reason, via, ...(nonce ? { nonce } : {}) } });
    return { ok: false, status, reason, message, ...(nonce ? { nonce } : {}) };
  };
  if (press.channel !== cfg.channel) return refuse(403, "wrong-channel", "Not the approval channel.");
  if (!cfg.users.length) return refuse(403, "no-owner-configured", `No owner is configured (OPENGATE_${via.toUpperCase()}_USERS): nobody may answer here.`);
  if (!cfg.users.includes(press.user)) return refuse(403, "wrong-user", "Not allowed: you are not the owner.");
  const v = verifyCallback(String(press.data), approvalSecret(home), (n) => liveApprovals(ledger, now).find((a) => a.nonce === n) ?? null, now);
  if (!v.ok) {
    const gone = v.reason === "unknown" || v.reason === "expired";
    return refuse(gone ? 409 : v.reason === "malformed" ? 400 : 403, v.reason, gone ? "No longer waiting — answered, or it ran out (silence is a deny)." : "Refused — this button is not valid.", v.nonce);
  }
  const live = liveApprovals(ledger, now).find((a) => a.nonce === v.nonce);
  if (!live) return refuse(409, "unknown", "No longer waiting — answered, or it ran out (silence is a deny).", v.nonce);
  if (live.team) return refuse(403, "team-not-answerable-here", "A team ask is answered with your device key — use Telegram or `opengate approve`.", v.nonce);
  const mine = ledger.append({ agent: "opengate", sessionId: `${via}-approval`, eventType: "ApprovalDecision", payload: { nonce: v.nonce, decision: v.decision, via, from: press.user } }).id;
  // First answer wins: two surfaces can pass the liveness check in the same instant. The earliest row is the verdict.
  const first = ledger.database.prepare("SELECT id FROM events WHERE event_type = 'ApprovalDecision' AND payload LIKE ? ORDER BY id LIMIT 1").get(`%"nonce":"${v.nonce}"%`) as { id: number } | undefined;
  if (first && first.id !== mine) return { ok: false, status: 409, reason: "lost-race", message: "Someone answered first — that answer stands.", nonce: v.nonce };
  return { ok: true, decision: v.decision, nonce: v.nonce, message: `${v.decision === "approve" ? "Approved once" : "Denied"}: ${v.nonce.slice(0, 8)}` };
}

export const OUTCOME: Record<"approve" | "deny" | "expired", string> = { approve: "✅ Approved once", deny: "⛔ Denied", expired: "⏱ Expired — silence is a deny" };

// ── liveness: buttons are only offered while something can read the press back ──────────────────────────────

const liveFile = (home: string): string => join(home, "bridge-live.json");
/** `bridge serve` stamps this every 30 s; the notifier reads it so a button is never sent to a dead endpoint. */
export function markBridgeLive(home = opengateHome(), now = Date.now()): void {
  try { mkdirSync(home, { recursive: true }); writeFileSync(liveFile(home), JSON.stringify({ at: now }), { mode: 0o600 }); } catch { /* health only */ }
}
export function bridgeLive(home = opengateHome(), now = Date.now()): boolean {
  try { const j = JSON.parse(readFileSync(liveFile(home), "utf8")) as { at?: unknown }; return typeof j.at === "number" && now - j.at < 90_000; } catch { return false; }
}
