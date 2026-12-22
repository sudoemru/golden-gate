/**
 * `opengate mode` · `opengate mode status [--json]` · `opengate mode incident [--reason "…"]` · `opengate mode normal`
 *
 * The operating mode (mode.ts). `mode incident` only tightens, so any actor may run it — an agent that sees
 * something wrong can pull it. `mode normal` is a person's decision: refused, with a receipt, for an agent
 * identity and for anything without a terminal (actor.ts). Each change sends ONE notice to the approval
 * Telegram chats and leaves a `ModeNoticeSent` receipt saying how many chats got it.
 */
import type { Ledger } from "./ledger.ts";
import { actorFromEnv } from "./actor.ts";
import { changeMode, currentMode, modeLine, modeNotice } from "./mode.ts";

export const MODE_USAGE = "Usage: opengate mode [status] [--json]   |   opengate mode incident [--reason \"…\"]   |   opengate mode normal   (normal: your own terminal only)";

export type ModeCmdDeps = {
  ledger: Ledger;
  env?: Record<string, string | undefined>; tty?: boolean;
  sessionId?: string; cwd?: string;
  /** Sends the notice; absent = no notice is attempted (and none is receipted). */
  notify?: (text: string) => Promise<{ sent: number; detail: string }>;
  out: (line: string) => void; err: (line: string) => void;
};

const value = (args: string[], name: string): string | undefined => {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};

/** Returns the exit code. */
export async function cmdMode(args: string[], d: ModeCmdDeps): Promise<number> {
  const sub = args[0] === undefined || args[0].startsWith("--") ? "status" : args[0];
  if (sub === "status") {
    const v = currentMode(d.ledger);
    if (args.includes("--json")) { d.out(JSON.stringify(v, null, 2)); return 0; }
    d.out(modeLine(v) ?? `Mode: normal${v.since ? ` (since ${v.since.slice(0, 16).replace("T", " ")}Z, by ${v.by ?? "?"})` : ""}. \`opengate mode incident\` suspends blanket and trust-all approvals and refuses remote model calls.`);
    return 0;
  }
  if (sub !== "incident" && sub !== "normal") { d.err(MODE_USAGE); return 2; }

  const r = changeMode(d.ledger, { to: sub, actor: actorFromEnv(d.env, d.tty), via: "cli", reason: value(args, "reason") ?? null, ...(d.sessionId ? { sessionId: d.sessionId } : {}), ...(d.cwd ? { cwd: d.cwd } : {}) });
  if (!r.ok) { d.err(`opengate: ${r.message}`); return r.code === "ledger" ? 1 : 2; }
  if (!r.changed) { d.out(`Already in ${r.view.mode} mode — nothing changed.`); return 0; }
  d.out(r.view.mode === "incident"
    ? "INCIDENT mode is ON: blanket and trust-all approvals are suspended (not revoked), remote model calls are refused, every ask goes to a person. End it in your own terminal: opengate mode normal"
    : "Back to NORMAL mode: blanket and trust-all approvals that have not expired work again; remote model calls follow their limits.");
  if (d.notify) {
    let sent = { sent: 0, detail: "not sent" };
    try { sent = await d.notify(modeNotice(r.view, r.from)); } catch (e) { sent = { sent: 0, detail: e instanceof Error ? e.message : String(e) }; }
    try { d.ledger.append({ agent: "opengate", sessionId: d.sessionId ?? "cli-mode", eventType: "ModeNoticeSent", payload: { mode: r.view.mode, change: r.view.event, chats: sent.sent, detail: sent.detail.slice(0, 120) } }); } catch { /* the mode changed; the notice's receipt could not be written */ }
    d.err(sent.sent ? `Telegram: notice sent to ${sent.sent} chat(s).` : `Telegram: no notice sent (${sent.detail}).`);
  }
  return 0;
}
