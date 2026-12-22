/**
 * CLI front for the web panel, the chat bridges and sealed resume. Kept out of cli-main.ts so the three verbs
 * arrive as new modules: cli-main only dispatches here.
 *
 *   opengate panel serve [--port N] [--host H] [--share] [--allow-host a,b] [--secure-cookies]
 *   opengate bridge serve [--port N] [--host H]      |  opengate bridge status
 *   opengate sealed enable|disable|status|list|run <handle> [--json] [--run]
 */
import { spawnSync } from "node:child_process";
import { agentRefusal } from "./actor.ts";
import { Ledger, opengateHome } from "./ledger.ts";
import { totpConfigured } from "./totp.ts";
import { PanelBindError, WEB_DEFAULT_PORT, serveWebPanel } from "./panel-web.ts";
import { BRIDGE_DEFAULT_PORT, serveBridge } from "./bridge-serve.ts";
import { bridgeConfig } from "./bridge-core.ts";
import { listReady, redeem, resumeSettingLine, setResumeEnabled, sweepSeals } from "./sealed-resume.ts";
import { deferredWindows } from "./deferred-approval.ts";
import { HERMES_TOOLS } from "./adapters.ts";
import { redact } from "./redact.ts";

const flagOf = (args: string[], name: string): string | undefined => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const hasFlag = (args: string[], name: string): boolean => args.includes(`--${name}`);
const refused = (what: string): boolean => {
  const m = agentRefusal(what);
  if (!m) return false;
  console.error(m);
  process.exitCode = 2;
  return true;
};

export async function cmdPanelServe(args: string[]): Promise<void> {
  const share = hasFlag(args, "share");
  // A loopback read-only panel is harmless to start; a share link grants access to someone else, so it is the operator's call.
  if (share && refused("`opengate panel serve --share` (it mints access to your ledger)")) return;
  const approve = hasFlag(args, "approve");
  // Answering asks from a browser is the operator's call: an agent that could start it would never see the token, but it must not be able to try.
  if (approve && refused("`opengate panel serve --approve` (it lets the browser answer asks)")) return;
  const port = Number(flagOf(args, "port") ?? WEB_DEFAULT_PORT);
  const host = flagOf(args, "host") ?? "127.0.0.1";
  try {
    const allow = flagOf(args, "allow-host")?.split(",").map((s) => s.trim()).filter(Boolean);
    const h = await serveWebPanel({ port: Number.isFinite(port) ? port : WEB_DEFAULT_PORT, host, share, ...(allow ? { allowHosts: allow } : {}), secureCookies: hasFlag(args, "secure-cookies"), approve, allowUnresolvedPeer: hasFlag(args, "allow-unresolved-peer") });
    const loop = host === "127.0.0.1" || host === "localhost" || host === "::1";
    const lines = share
      ? [
        `Share link (one use, 15 min): ${h.shareUrl}`,
        "",
        "  Read-only. Opening it asks for your authenticator (TOTP) code; a valid code spends the link and starts a 30-minute session.",
        "  Five wrong codes burn the link. There is no write endpoint in this mode or any other.",
        loop
          ? "  Bound to loopback: front it with a TLS tunnel or proxy to share it (pass --allow-host <name> for the public hostname)."
          : "  This listens on the network over plain HTTP: put TLS in front of it (a reverse proxy or tunnel), and use --secure-cookies.",
      ]
      : [
        `Panel: ${h.url}`,
        "",
        ...(h.approveToken
          ? [
            `  Bound to 127.0.0.1. APPROVE IS ON for this run (policy approvals.panel).`,
            `  Approve token (shown once, only here): ${h.approveToken}`,
            "  Enter it on the Approvals page to open a 10-minute approve session; it can be spent once. Nothing else carries it.",
            "  Remote use: ssh -L 4714:127.0.0.1:4714 <host>  and open the printed URL on your machine. Never expose the port.",
          ]
          : [
            "  Read-only, bound to 127.0.0.1. The token is new for this run; opening the URL swaps it for a cookie and removes it from the address bar.",
            "  Approvals are not answered here: the Approvals page lists what waits and the secure channel that answers it. (Opt in: policy approvals.panel + --approve.)",
          ]),
        "  Pages: Overview · War Room · Approvals · Memory · Fleet · Friction · Team.",
      ];
    console.log([...lines, "", "  Ctrl-C to stop."].join("\n"));
    const stop = (): void => { void h.close().finally(() => process.exit(0)); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (err) {
    const e = err as { code?: string };
    console.error(err instanceof PanelBindError ? `opengate: ${err.message}` : e.code === "EADDRINUSE" ? `Port ${port} is busy. Try: opengate panel serve --port ${port + 1}` : redact(String(err instanceof Error ? err.message : err)));
    process.exitCode = 1;
  }
}

export async function cmdBridge(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === "status") {
    for (const p of ["slack", "discord"] as const) {
      const c = bridgeConfig(p);
      const P = p.toUpperCase();
      console.log(`${p}: ${c ? `configured (channel ${c.channel}, ${c.users.length} owner${c.users.length === 1 ? "" : "s"}${c.users.length ? "" : ` — NOBODY can answer: set OPENGATE_${P}_USERS`})` : `off (needs OPENGATE_${P}_BOT_TOKEN and OPENGATE_${P}_CHANNEL)`}`);
    }
    console.log("Tokens are read from the environment or the keychain and are never shown.");
    console.log("Socket mode (bridge serve --socket): Slack also needs OPENGATE_SLACK_APP_TOKEN (environment or keychain); Discord needs nothing more.");
    return;
  }
  if (sub !== "serve") { console.error("Usage: opengate bridge serve [--socket] [--port N] [--host H] | opengate bridge status"); process.exitCode = 2; return; }
  if (refused("`opengate bridge serve` (it carries approval answers)")) return;
  const socket = args.includes("--socket");
  const port = Number(flagOf(args, "port") ?? BRIDGE_DEFAULT_PORT);
  try {
    const h = await serveBridge({ socket, log: socket ? (l) => console.log(l) : undefined, port: Number.isFinite(port) ? port : BRIDGE_DEFAULT_PORT, host: flagOf(args, "host") ?? "127.0.0.1" });
    console.log(socket ? [
      `Bridge dialing out (socket mode) for: ${h.platforms.join(", ")}. No port is opened and no public HTTPS address is needed.`,
      ...(h.platforms.includes("slack") ? ["    Slack   → Socket Mode (app-level token, Interactivity enabled in the app settings)"] : []),
      ...(h.platforms.includes("discord") ? ["    Discord → Gateway (INTERACTION_CREATE)"] : []),
      "  Only the configured owner ids can answer; buttons are single-use and expire with the request.",
      "  Ctrl-C to stop.",
    ].join("\n") : [
      `Bridge listening on ${h.host}:${h.port} for: ${h.platforms.join(", ")}.`,
      "  Point your platform at it through HTTPS (tunnel or reverse proxy):",
      ...(h.platforms.includes("slack") ? ["    Slack   → Interactivity Request URL   https://<your-host>/slack/interact"] : []),
      ...(h.platforms.includes("discord") ? ["    Discord → Interactions Endpoint URL  https://<your-host>/discord/interact"] : []),
      "  Every request is verified with the platform's signature first; only the configured owner ids can answer; buttons are single-use and expire with the request.",
      "  Ctrl-C to stop.",
    ].join("\n"));
    const stop = (): void => { void h.close().finally(() => process.exit(0)); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (err) {
    console.error(redact(String(err instanceof Error ? err.message : err)));
    process.exitCode = 1;
  }
}

/** Run the approved input. Only a shell command is run by us; anything else is printed for the harness. */
function runIfShell(r: { toolName: string; toolInput: unknown; cwd: string | null }): number | null {
  const tool = HERMES_TOOLS[r.toolName] ?? r.toolName;
  const cmd = r.toolInput && typeof r.toolInput === "object" ? (r.toolInput as Record<string, unknown>).command : undefined;
  if (tool !== "Bash" || typeof cmd !== "string") return null;
  const out = spawnSync("bash", ["-c", cmd], { cwd: r.cwd ?? process.cwd(), stdio: "inherit" });
  return out.status ?? 1;
}

export function cmdSealed(args: string[]): void {
  const sub = args[0] ?? "status";
  if (refused(`\`opengate sealed ${sub}\` (sealed resume spends an approval)`)) return;
  const home = opengateHome();
  if (sub === "enable" || sub === "disable") {
    setResumeEnabled(home, sub === "enable");
    console.log(sub === "enable"
      ? "Sealed resume is ON for every harness. Each Hermes ask — and each Claude Code (auto/bypass) or Codex ask that ends in a deny — stores its exact call encrypted under ~/.opengate/resume/ (0600, removed after 2 h or on use). List and redeem with `opengate sealed list` / `opengate sealed run <handle>`."
      : "Sealed resume is OFF for every harness, Hermes included (it is on for Hermes by default). New asks store nothing, so the phone has no \"Onayla ve çalıştır\" and a re-asked request cannot be run from it; existing seals expire on their own. `opengate sealed enable` turns it back on.");
    return;
  }
  if (sub === "status") {
    console.log(`sealed resume: ${resumeSettingLine(home)} (TOTP ${totpConfigured(home) ? "set" : "not set"})`);
    return;
  }
  const ledger = new Ledger();
  try {
    if (sub === "list") {
      sweepSeals(home);
      const rows = listReady(ledger, home, Date.now(), deferredWindows().useMs);
      if (!rows.length) { console.log("No sealed calls."); return; }
      for (const r of rows) console.log(`${r.id8}  ${r.state.padEnd(17)} ${r.harness.padEnd(11)} ${r.tool}  ${r.summary.replace(/\s+/g, " ").slice(0, 90)}${r.handle ? `\n          handle: ${r.handle}  (${r.useLeftSec}s left, one use)` : ""}`);
      return;
    }
    if (sub === "run") {
      const handle = args[1];
      if (!handle) { console.error("Usage: opengate sealed run <handle> [--json] [--run]"); process.exitCode = 2; return; }
      const r = redeem(ledger, home, handle, { useMs: deferredWindows().useMs });
      if (!r.ok) { console.error(`opengate: not resumed — ${r.message}`); process.exitCode = 1; return; }
      if (hasFlag(args, "run")) {
        const code = runIfShell(r);
        if (code === null) { console.error(`opengate: the approval is spent but ${r.toolName} is not a shell command, so it was not run here. Input follows:`); console.log(JSON.stringify({ tool: r.toolName, input: r.toolInput, cwd: r.cwd })); process.exitCode = 3; return; }
        process.exitCode = code;
        return;
      }
      console.log(hasFlag(args, "json") ? JSON.stringify({ tool: r.toolName, input: r.toolInput, cwd: r.cwd }) : `approved call (spent):\n  tool: ${r.toolName}\n  cwd: ${r.cwd ?? "-"}\n  input: ${JSON.stringify(r.toolInput)}`);
      return;
    }
    console.error("Usage: opengate sealed enable|disable|status|list|run <handle> [--json] [--run]");
    process.exitCode = 2;
  } finally {
    ledger.close();
  }
}
