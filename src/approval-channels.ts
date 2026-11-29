/**
 * Extra approval channels — where an ask can ALSO go besides the first Telegram chat.
 *
 * The rule every channel obeys: it carries the question out and, at most, a way back that the ledger
 * can check. It never decides anything itself. The answer is an `ApprovalDecision` row (signed Telegram
 * callback, or the one-time `/a/<token>` page with its command hash and optional TOTP), the first row
 * for a nonce wins, and the other channels are closed. A channel that fails is receipted
 * (`ApprovalChannelFailed`) and the ask still goes to the rest; silence is still a deny.
 *
 * What exists today:
 *   - second Telegram chat (OPENGATE_TG_CHAT2) — wired inside approver-telegram.ts, full signed buttons.
 *   - Slack / Discord incoming webhooks (below) — NOTIFY + LINK. An incoming webhook cannot receive a
 *     button press, so the message carries the one-time approval link (needs `opengate approve-web url`,
 *     docs/telefon-onayi.md) and the terminal fallback `opengate approve <id>`.
 *
 * Not built: interactive Slack/Discord buttons. They need a public HTTPS endpoint that verifies the
 * platform's request signature (Slack signing secret / Discord Ed25519 key), maps the click to
 * `signCallback`'s MAC and calls the same `recordDecision`. The interface below already has the seam
 * (`ApprovalChannel.send` returns a handle, `close` edits the message); docs/guides/approvers.md has the design.
 */
import type { VaultDeps } from "./vault.ts";
import { secretRef } from "./vault.ts";
import { bridgeConfig } from "./bridge-core.ts";
import { slackBotChannel } from "./bridge-slack.ts";
import { discordBotChannel } from "./bridge-discord.ts";

export type ChannelRequest = {
  nonce: string; expiresAt: number; cmdHash: string; text: string; linkUrl?: string;
  /** The signed `og2:` answers (approval-sign.ts), present only when something can read them back (the chat loop / `bridge serve`). Bot bridges render them as buttons. */
  signed?: { approve: string; deny: string };
};
export type ChannelHandle = { channel: string; ref?: string };
export type ChannelOutcome = { status: "approve" | "deny" | "expired"; via?: string };

export interface ApprovalChannel {
  /** Stable name used in receipts: "slack", "discord". */
  readonly id: string;
  send(req: ChannelRequest): Promise<ChannelHandle | null>;
  close(handle: ChannelHandle, outcome: ChannelOutcome): Promise<void>;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Only the vendors' own webhook hosts: a mistyped or hostile URL must not turn the gate into an SSRF cannon. */
const HOSTS: Record<"slack" | "discord", RegExp> = {
  slack: /^hooks\.slack\.com$/,
  discord: /^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/,
};

export function webhookUrlOk(kind: "slack" | "discord", url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    if (!HOSTS[kind].test(u.hostname)) return false;
    return kind === "slack" ? u.pathname.startsWith("/services/") : u.pathname.startsWith("/api/webhooks/");
  } catch { return false; }
}

const OUTCOME: Record<ChannelOutcome["status"], string> = { approve: "✅ Approved", deny: "⛔ Denied", expired: "⏱ Expired — silence is a deny" };
const tail = (r: ChannelRequest): string =>
  r.linkUrl ? `\nOpen to answer (one use): ${r.linkUrl}` : `\nAnswer in the terminal: opengate approve ${r.nonce.slice(0, 8)}`;

export function slackChannel(url: string, f: Fetch = (u, i) => globalThis.fetch(u, i)): ApprovalChannel {
  if (!webhookUrlOk("slack", url)) throw new Error("not a Slack incoming-webhook URL (https://hooks.slack.com/services/…)");
  return {
    id: "slack",
    async send(req) {
      const text = `${req.text.replace(/\n\nApprove this call\?$/, "")}${tail(req)}`;
      const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: `*Golden Gate is asking*\n\`\`\`${text.replace(/```/g, "'''").slice(0, 2800)}\`\`\`` } }];
      if (req.linkUrl) blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open to answer" }, url: req.linkUrl }] });
      const res = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Golden Gate is asking", blocks }) });
      return res.ok ? { channel: "slack" } : null;
    },
    // An incoming webhook cannot edit what it posted; the link is spent once answered, which is the safety that matters.
    async close() {},
  };
}

export function discordChannel(url: string, f: Fetch = (u, i) => globalThis.fetch(u, i)): ApprovalChannel {
  if (!webhookUrlOk("discord", url)) throw new Error("not a Discord webhook URL (https://discord.com/api/webhooks/…)");
  const base = url.split("?")[0]!.replace(/\/+$/, "");
  const body = (content: string) => JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } });
  return {
    id: "discord",
    async send(req) {
      const res = await f(`${base}?wait=true`, { method: "POST", headers: { "content-type": "application/json" }, body: body(`**Golden Gate is asking**\n\`\`\`\n${req.text.replace(/```/g, "'''").replace(/\n\nApprove this call\?$/, "")}\n\`\`\`${tail(req)}`) });
      if (!res.ok) return null;
      const j = (await res.json().catch(() => ({}))) as { id?: unknown };
      return typeof j.id === "string" ? { channel: "discord", ref: j.id } : { channel: "discord" };
    },
    async close(h, o) {
      if (!h.ref || !/^\d{5,25}$/.test(h.ref)) return;
      await f(`${base}/messages/${h.ref}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: body(`~~Golden Gate asked~~ — ${OUTCOME[o.status]}${o.via ? ` (${o.via})` : ""}. The link is spent.`) }).catch(() => {});
    },
  };
}

/** The channels the environment names. A bad URL is skipped and returned as a problem, never thrown into the gate. */
export function channelsFromEnv(env: NodeJS.ProcessEnv = process.env, vaultDeps: VaultDeps = {}, f?: Fetch): { channels: ApprovalChannel[]; problems: string[] } {
  const channels: ApprovalChannel[] = [], problems: string[] = [];
  const pull = (name: string): string | undefined => env[name] || secretRef(`vault:${name}`, { ...vaultDeps, env });
  for (const [name, make] of [["OPENGATE_SLACK_WEBHOOK", slackChannel], ["OPENGATE_DISCORD_WEBHOOK", discordChannel]] as const) {
    const v = pull(name)?.trim();
    if (!v) continue;
    try { channels.push(make(v, f)); } catch (e) { problems.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  // Interactive bot bridges (off unless the bot token AND channel are set; docs/guides/bridges.md).
  for (const [platform, make] of [["slack", slackBotChannel], ["discord", discordBotChannel]] as const) {
    const cfg = bridgeConfig(platform, env, vaultDeps);
    if (cfg) channels.push(make(cfg, f));
  }
  return { channels, problems };
}
