/**
 * Network boundary: only the files listed in NETWORK_ALLOWLIST may touch the network (fetch, node:http/https/net/tls/
 * dgram/dns, WebSocket, curl/wget child processes). A new file that does fails here until someone adds it WITH a reason,
 * which is the moment a reviewer is asked "should the gate's own code talk to this?". The scan reads source text; it is a
 * tripwire for a new call site, not a proof that no other path exists (a dynamic import of a computed name is invisible).
 *
 * Stale entries fail too: a file that no longer calls out must leave the list, so the list stays the true surface.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const SRC = new URL(".", import.meta.url);

/** file → why it may use the network. Keep one line each; "listens" means a server bound by the operator's config, not an outbound call. */
const NETWORK_ALLOWLIST: Record<string, string> = {
  // approval channels (the operator's own phone / chat / mail; opt-in, keys from env or the vault)
  "approval-channels.ts": "extra approval channels: Slack / Discord incoming webhooks the operator configured",
  "approval-health.ts": "probes the configured Telegram bot (getMe) so doctor can say whether the phone channel is alive",
  "approval-notify.ts": "tells the phone (Telegram) about an approval and tidies the message afterwards",
  "approval-web.ts": "listens: the mobile approval page, loopback or the operator's tunnel",
  "approver-smtp.ts": "SMTP approver: dials the operator's own mail server (node:net / node:tls)",
  "approver-telegram.ts": "Telegram approver: sends the ask and polls for the answer",
  "bridge-discord.ts": "Discord approval bridge: Approve/Deny buttons answered through the signed-callback path",
  "bridge-serve.ts": "listens: the chat bridges' callback endpoint",
  "bridge-slack.ts": "Slack approval bridge: interactive buttons answered through the signed-callback path",
  "bridge-socket.ts": "Slack Socket Mode / Discord Gateway: the bridge dials OUT over a WebSocket, nothing listens",
  "lease-notify.ts": "one Telegram message when a lease is granted, revoked or runs out",
  "secret-request-send.ts": "sends the operator a one-time secret-request link (label only, never a value)",
  "team-hub-cli.ts": "phone notice for a mirrored team ask (Telegram with signed buttons)",
  "telegram-chat.ts": "the brain on the phone: Telegram bot API conversation",
  "telegram-setup.ts": "Telegram setup wizard: getMe / getUpdates with the operator's own token",
  // local servers and clients on loopback or the operator's own host
  "gated-proto.ts": "warm decision daemon client: a unix socket via node:net, no remote host",
  "gated.ts": "listens: the warm decision daemon on a local unix socket",
  "live-page.ts": "browser-side fetch to the page's own origin (the live panel)",
  "live.ts": "listens: the live panel; its Telegram link is the same opt-in notifier as above",
  "owner-api.ts": "listens: read-only local HTTP view of the team for the owner's tooling",
  "panel-page.ts": "browser-side fetch to the panel's own origin",
  "panel-web-assets.ts": "browser-side fetch to the panel's own origin (static assets)",
  "panel-web.ts": "listens: the web panel",
  "panel.ts": "listens: the local panel",
  "serve.ts": "listens: MCP over HTTP (POST /mcp) for clients that cannot spawn a process",
  "sync-fake-s3.ts": "test double: an in-memory S3 on 127.0.0.1 (listens)",
  "sync-fake-webdav.ts": "test double: an in-memory WebDAV on 127.0.0.1 (listens)",
  "sync-hub-serve.ts": "listens: `opengate hub serve` over the operator's own folder",
  // sync hubs (the operator names the host; nothing is sent until a hub is configured)
  "sync-hub-http.ts": "client of `opengate hub serve`: every request goes to the hub the operator named",
  "sync-hub-s3.ts": "s3:// hub (S3, R2, B2, MinIO) with SigV4: the bucket the operator named",
  "sync-hub-webdav.ts": "webdav(s):// hub: the server the operator named",
  // model providers (loopback by default; remote ones only behind a key and the egress map)
  "claude.ts": "distillation through the Anthropic API: opt-in, key from env",
  "embed-deadline.ts": "bounded wait on the local embedder over node:http(s) so a cold model cannot stall an agent",
  "embed-local.ts": "in-process opt-in embedder: may fetch a model file the operator asked for",
  "embed.ts": "optional local embedding layer: JSON POST to the operator's Ollama host (loopback default)",
  "judge-jev.ts": "optional judge (Jev) through OpenRouter: opt-in, key from env, shadow by default",
  "judge-ollama.ts": "optional local judge over Ollama (loopback default)",
  "managed-agent.ts": "recorder for Anthropic's Managed Agents event stream: opt-in, key from env",
  "ollama.ts": "default distiller: local model over plain HTTP to the operator's Ollama host",
  // reporting and updates
  "otel-export.ts": "ledger to OpenTelemetry spans: only to an OTLP endpoint the operator set",
  "self-update.ts": "opengate update: fetches the new package (operator-run command, never from the gate)",
  "update-check.ts": "update notifier: asks npm / GitHub rarely, answered from a cache, off with OPENGATE_UPDATE_CHECK=off",
  // CLI entry points that probe a configured endpoint with a short timeout
  "cli-main.ts": "CLI: doctor / status probes of the configured channels, 3 s timeout",
  "gate-cmd.ts": "gate: the Telegram ask path (3 s timeout), only when the policy asks and a phone channel is configured",
  "engagement.ts": "string parsing only: node:net isIP() validates IP literals in the scope file; it opens no socket and resolves no name",
  "distill-due.ts": "TCP connect probe (node:net, 3 s) to the model endpoint before a scheduled distill: is there a network at all",
};

const PATTERNS: Array<[string, RegExp]> = [
  ["fetch", /(?<![.\w"'-])fetch\s*\(|globalThis\.fetch|[=?]\s*fetch\b(?!\s*[:(])/],
  ["node:http/https/net/tls/dgram/dns", /["']node:(?:https?|http2|net|tls|dgram|dns)["']/],
  ["WebSocket", /\bWebSocket\b/],
  ["curl/wget child process", /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`](?:curl|wget)\b/],
];

/** Source lines without comment-only lines (a doc comment that says "fetch" is not a call site) and without type-only imports. */
function codeOf(text: string): string {
  return text.split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*|import\s+type\b)/.test(l)).join("\n");
}

function sourceFiles(): string[] {
  return readdirSync(SRC)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".testkit.ts"))
    .sort();
}

function networkFiles(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of sourceFiles()) {
    const code = codeOf(readFileSync(new URL(f, SRC), "utf8"));
    const hits = PATTERNS.filter(([, re]) => re.test(code)).map(([name]) => name);
    if (hits.length) out.set(f, hits);
  }
  return out;
}

test("network boundary: no source file outside the allowlist touches the network", () => {
  const unlisted = [...networkFiles()].filter(([f]) => !(f in NETWORK_ALLOWLIST));
  assert.deepEqual(
    unlisted.map(([f, hits]) => `${f} (${hits.join(", ")})`),
    [],
    "a new network call site: add the file to NETWORK_ALLOWLIST with a one-line reason, or remove the call",
  );
});

test("network boundary: every allowlist entry still uses the network and says why", () => {
  const live = networkFiles();
  for (const [f, why] of Object.entries(NETWORK_ALLOWLIST)) {
    assert.ok(why.trim().length >= 10, `${f}: reason missing`);
    assert.ok(live.has(f), `${f}: no longer touches the network, remove it from the list`);
  }
});

test("network boundary: the scan itself still sees each pattern", () => {
  assert.ok(PATTERNS[0]![1].test("await fetch(url)"));
  assert.ok(PATTERNS[1]![1].test("import { connect } from \"node:net\""));
  assert.ok(PATTERNS[2]![1].test("new WebSocket(u)"));
  assert.ok(PATTERNS[3]![1].test("spawnSync(\"curl\", [u])"));
  assert.equal(codeOf("// fetch(x)\n * fetch\nlet a = 1").includes("fetch"), false);
});
