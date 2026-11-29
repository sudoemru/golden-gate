/**
 * Discord approval bridge: Approve/Deny buttons (message components) answered through the signed-callback path.
 *
 * Out: `POST /channels/{id}/messages` with `Authorization: Bot <token>` (OPENGATE_DISCORD_BOT_TOKEN, env or
 * keychain) into ONE channel (OPENGATE_DISCORD_CHANNEL). Each button's `custom_id` is the signed `og2:` string (51 chars,
 * under Discord's 100). Closing PATCHes the message (components removed).
 * In: Discord POSTs the click to the Interactions Endpoint URL → `bridge serve` → `handleDiscordInteraction`, which first
 * verifies Discord's Ed25519 request signature with the application's public key (OPENGATE_DISCORD_PUBLIC_KEY, not a
 * secret), then runs `answerSigned`. The HTTP reply itself updates the message (type 7) — no second API call needed.
 */
import { createPublicKey, verify } from "node:crypto";
import type { ApprovalChannel, ChannelRequest } from "./approval-channels.ts";
import { OUTCOME, answerSigned, scrub, type BridgeConfig } from "./bridge-core.ts";
import type { HttpAnswer } from "./bridge-slack.ts";
import type { Ledger } from "./ledger.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const API = "https://discord.com/api/v10";
const SNOWFLAKE = /^\d{5,25}$/;
const FRESH_S = 300;
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/** Ed25519 over `timestamp + body` with the application's public key (64 hex chars). */
export function verifyDiscordSignature(publicKeyHex: string, timestamp: string | undefined, signatureHex: string | undefined, rawBody: string, nowMs = Date.now()): boolean {
  try {
    if (!/^[0-9a-f]{64}$/i.test(publicKeyHex) || !timestamp || !/^\d{9,12}$/.test(timestamp) || !signatureHex || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
    if (Math.abs(nowMs / 1000 - Number(timestamp)) > FRESH_S) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
    return verify(null, Buffer.from(timestamp + rawBody), key, Buffer.from(signatureHex, "hex"));
  } catch { return false; }
}

const content = (req: ChannelRequest): string =>
  `**Golden Gate is asking**\n\`\`\`\n${req.text.replace(/\n\nApprove this call\?$/, "").replace(/```/g, "'''").slice(0, 1700)}\n\`\`\`${req.signed ? "" : `\nAnswer in the terminal: \`opengate approve ${req.nonce.slice(0, 8)}\``}`;

export function discordBotChannel(cfg: BridgeConfig, f: Fetch = (u, i) => globalThis.fetch(u, i)): ApprovalChannel {
  const headers = { "content-type": "application/json", authorization: `Bot ${cfg.token}`, "user-agent": "opengate-bridge (https://github.com/sudoemru/opengate, 1)" };
  return {
    id: "discord-bot",
    async send(req) {
      const components = req.signed ? [{ type: 1, components: [
        { type: 2, style: 3, label: "Approve once", custom_id: req.signed.approve },
        { type: 2, style: 4, label: "Deny", custom_id: req.signed.deny },
      ] }] : [];
      try {
        const res = await f(`${API}/channels/${cfg.channel}/messages`, { method: "POST", headers, body: JSON.stringify({ content: content(req), components, allowed_mentions: { parse: [] } }) });
        if (!res.ok) return null;
        const j = (await res.json().catch(() => ({}))) as { id?: unknown };
        return typeof j.id === "string" && SNOWFLAKE.test(j.id) ? { channel: "discord-bot", ref: j.id } : { channel: "discord-bot" };
      } catch (e) { throw new Error(scrub(e instanceof Error ? e.message : "send failed", cfg.token)); }
    },
    async close(h, o) {
      if (!h.ref || !SNOWFLAKE.test(h.ref)) return;
      await f(`${API}/channels/${cfg.channel}/messages/${h.ref}`, { method: "PATCH", headers, body: JSON.stringify({ content: `~~Golden Gate asked~~ — ${OUTCOME[o.status]}${o.via ? ` (${o.via})` : ""}`, components: [], allowed_mentions: { parse: [] } }) }).catch(() => undefined);
    },
  };
}

export type DiscordDeps = { ledger: Ledger; home: string; cfg: BridgeConfig; publicKey: string; now?: () => number };
const json = (status: number, v: unknown): HttpAnswer => ({ status, body: JSON.stringify(v), type: "application/json" });

export type DiscordInteraction = { id?: string; token?: string; type?: number; data?: { custom_id?: string }; member?: { user?: { id?: string } }; user?: { id?: string }; channel_id?: string };
export type DiscordReply = { type: number; data?: Record<string, unknown> };

/** The reply to one already-authenticated interaction (HTTPS endpoint after its Ed25519 check, or the Gateway's INTERACTION_CREATE). */
export function discordReply(p: DiscordInteraction, deps: Pick<DiscordDeps, "ledger" | "home" | "cfg">, now: number): DiscordReply {
  if (p.type === 1) return { type: 1 };
  if (p.type !== 3 || typeof p.data?.custom_id !== "string" || !p.data.custom_id) return { type: 4, data: { content: "Not a Golden Gate button.", flags: 64 } };
  const r = answerSigned(deps.ledger, deps.home, { platform: "discord", user: String(p.member?.user?.id ?? p.user?.id ?? ""), channel: String(p.channel_id ?? ""), data: p.data.custom_id }, deps.cfg, now);
  if (r.ok) return { type: 7, data: { content: `~~Golden Gate asked~~ — ${OUTCOME[r.decision]} (discord)`, components: [], allowed_mentions: { parse: [] } } };
  if (r.reason === "unknown" || r.reason === "expired") return { type: 7, data: { content: `~~Golden Gate asked~~ — ${OUTCOME.expired}`, components: [], allowed_mentions: { parse: [] } } };
  return { type: 4, data: { content: r.message, flags: 64 } };
}

export function handleDiscordInteraction(rawBody: string, headers: Record<string, string | undefined>, deps: DiscordDeps): HttpAnswer {
  const now = deps.now?.() ?? Date.now();
  if (!verifyDiscordSignature(deps.publicKey, headers["x-signature-timestamp"], headers["x-signature-ed25519"], rawBody, now)) return { status: 401, body: "bad signature" };
  let p: DiscordInteraction;
  try { p = JSON.parse(rawBody) as DiscordInteraction; } catch { return { status: 400, body: "bad payload" }; }
  return json(200, discordReply(p, deps, now));
}
