/**
 * Slack approval bridge: interactive Approve/Deny buttons (Block Kit) answered through the signed-callback path.
 *
 * Out: `chat.postMessage` with the bot token (OPENGATE_SLACK_BOT_TOKEN, env or keychain) into ONE channel
 * (OPENGATE_SLACK_CHANNEL). Each button's `value` is the signed `og2:` string. Closing edits the message with
 * `chat.update` (buttons removed, outcome shown).
 * In: Slack POSTs the click to the interactivity URL → `bridge serve` → `handleSlackInteraction`, which first verifies
 * Slack's request signature (signing secret, 5-minute window), then runs `answerSigned` (owner-only, TTL, spent-once).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApprovalChannel, ChannelRequest } from "./approval-channels.ts";
import { OUTCOME, answerSigned, scrub, type BridgeConfig } from "./bridge-core.ts";
import type { Ledger } from "./ledger.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const API = "https://slack.com/api";
const SLACK_ID = /^[A-Z0-9]{2,20}$/;
const FRESH_S = 300;

/** Slack's `v0` request signature. Constant-time; refuses a stale timestamp (replay). */
export function verifySlackSignature(signingSecret: string, timestamp: string | undefined, signature: string | undefined, rawBody: string, nowMs = Date.now()): boolean {
  if (!signingSecret || !timestamp || !signature || !/^\d{9,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > FRESH_S) return false;
  const want = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`);
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

const body = (req: ChannelRequest, status?: keyof typeof OUTCOME, via?: string): string => {
  const text = req.text.replace(/\n\nApprove this call\?$/, "").replace(/```/g, "'''").slice(0, 2600);
  return status ? `~Golden Gate asked~\n\`\`\`${text}\`\`\`\n${OUTCOME[status]}${via ? ` (${via})` : ""}` : `*Golden Gate is asking*\n\`\`\`${text}\`\`\``;
};

export function slackBotChannel(cfg: BridgeConfig, f: Fetch = (u, i) => globalThis.fetch(u, i)): ApprovalChannel & { send: (req: ChannelRequest) => Promise<{ channel: string; ref?: string } | null> } {
  const call = async (method: string, payload: Record<string, unknown>): Promise<{ ok?: boolean; ts?: string; channel?: string }> => {
    const res = await f(`${API}/${method}`, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${cfg.token}` }, body: JSON.stringify(payload) });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; channel?: string };
    return res.ok ? j : { ok: false };
  };
  return {
    id: "slack-bot",
    async send(req) {
      const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: body(req) } }];
      if (req.signed) {
        blocks.push({ type: "actions", block_id: "og_approval", elements: [
          { type: "button", action_id: "og_approve", style: "primary", text: { type: "plain_text", text: "Approve once" }, value: req.signed.approve },
          { type: "button", action_id: "og_deny", style: "danger", text: { type: "plain_text", text: "Deny" }, value: req.signed.deny },
        ] });
      } else blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Answer in the terminal: \`opengate approve ${req.nonce.slice(0, 8)}\`` }] });
      try {
        const j = await call("chat.postMessage", { channel: cfg.channel, text: "Golden Gate is asking", blocks });
        return j.ok && j.ts ? { channel: "slack-bot", ref: `${j.channel ?? cfg.channel}:${j.ts}` } : null;
      } catch (e) { throw new Error(scrub(e instanceof Error ? e.message : "send failed", cfg.token)); }
    },
    async close(h, o) {
      const [channel, ts] = (h.ref ?? "").split(":");
      if (!channel || !ts || !SLACK_ID.test(channel) || !/^\d+\.\d+$/.test(ts)) return;
      await call("chat.update", { channel, ts, text: `Golden Gate asked — ${OUTCOME[o.status]}`, blocks: [{ type: "section", text: { type: "mrkdwn", text: `~Golden Gate asked~ — ${OUTCOME[o.status]}${o.via ? ` (${o.via})` : ""}` } }] }).catch(() => undefined);
    },
  };
}

export type InteractionDeps = { ledger: Ledger; home: string; cfg: BridgeConfig; signingSecret: string; fetch?: Fetch; now?: () => number };
export type HttpAnswer = { status: number; body: string; type?: string };

/** The interactivity POST (form-encoded `payload=<json>`). 200 for everything that was a real, verified Slack request. */
export async function handleSlackInteraction(rawBody: string, headers: Record<string, string | undefined>, deps: InteractionDeps): Promise<HttpAnswer> {
  const now = deps.now?.() ?? Date.now();
  if (!verifySlackSignature(deps.signingSecret, headers["x-slack-request-timestamp"], headers["x-slack-signature"], rawBody, now)) return { status: 401, body: "bad signature" };
  let p: SlackPayload;
  try { p = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "") as SlackPayload; } catch { return { status: 400, body: "bad payload" }; }
  await handleSlackPayload(p, deps, now);
  return { status: 200, body: "" };
}

export type SlackPayload = { type?: string; user?: { id?: string }; channel?: { id?: string }; container?: { channel_id?: string; message_ts?: string }; message?: { ts?: string }; actions?: Array<{ value?: string }> };

/** One already-authenticated block_actions payload (from the HTTPS endpoint after its signature check, or from a Socket Mode envelope). */
export async function handleSlackPayload(p: SlackPayload, deps: Pick<InteractionDeps, "ledger" | "home" | "cfg" | "fetch">, now: number): Promise<void> {
  if (!p || typeof p !== "object" || p.type !== "block_actions" || typeof p.actions?.[0]?.value !== "string" || !p.actions[0].value) return;
  const channel = p.channel?.id ?? p.container?.channel_id ?? "";
  const r = answerSigned(deps.ledger, deps.home, { platform: "slack", user: String(p.user?.id ?? ""), channel, data: String(p.actions[0].value) }, deps.cfg, now);
  const ts = p.message?.ts ?? p.container?.message_ts;
  // Close the message for the owner's answer, and for a stale button (the question is over either way). Never for a foreign press.
  const closeIt = r.ok || r.reason === "unknown" || r.reason === "expired" || r.reason === "lost-race";
  if (closeIt && ts && SLACK_ID.test(channel)) {
    const status: keyof typeof OUTCOME = r.ok ? r.decision : "expired";
    const f = deps.fetch ?? ((u, i) => globalThis.fetch(u, i));
    await f(`${API}/chat.update`, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${deps.cfg.token}` }, body: JSON.stringify({ channel, ts, text: `Golden Gate asked — ${OUTCOME[status]}`, blocks: [{ type: "section", text: { type: "mrkdwn", text: `~Golden Gate asked~ — ${OUTCOME[status]} (slack)` } }] }) }).catch(() => undefined);
  }
}
