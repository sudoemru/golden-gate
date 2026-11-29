/**
 * SMTP approver — the second out-of-band `Approver`, for when Telegram is not
 * configured either.
 *
 * There is no reply channel in the mail itself: no IMAP, no polling an inbox,
 * no dependency. The message carries two ordinary links, each a one-shot id,
 * pointing at `opengate serve`'s `GET /approve/<id>` and `GET /deny/<id>`
 * (serve.ts). Clicking one is the only way to answer.
 *
 * `ask()` and the two serve routes run in DIFFERENT PROCESSES — `opengate
 * gate` is a short-lived hook invocation, `opengate serve` is the long-lived
 * HTTP surface a human's click actually reaches. They do not share memory, so
 * they share what this whole project already shares: the ledger. `ask()`
 * writes an `ApprovalRequested` event (the id pair + its expiry), sends
 * the mail, then polls the ledger for the `ApprovalDecision` serve's handler
 * appends the moment a link is clicked — the same shape telegramApprover
 * polls Telegram's `getUpdates`, with the source swapped for a local one.
 *
 * If `opengate serve` is not running, no `ApprovalDecision` is ever written.
 * The mail says so. The poll simply runs out at `deadlineMs` (under gate.ts's
 * own 120s ceiling) and the answer is a deny — the gate's fail-closed
 * contract, reached here by a timeout rather than a "no" click.
 *
 * Zero dependencies: `node:net`/`node:tls` speak SMTP directly (EHLO,
 * STARTTLS on 587, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA). Any failure — DNS,
 * connect, TLS, a 4xx/5xx reply, a 10s stall — is a deny; this file never
 * throws out of `ask()`. The mail body passes redact() and its tool-argument
 * summary is capped at 400 characters, the same discipline approver-telegram
 * applies to a chat message.
 */
import { randomBytes } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Approval, Approver } from "./approver.ts";
import { redact } from "./redact.ts";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { DEFAULT_PORT, recentPublicServe } from "./serve.ts";
import { secretRef, type VaultDeps } from "./vault.ts";

type ApprovalQuestion = Parameters<Approver["ask"]>[0];

export function approvalMailBody(q: ApprovalQuestion, links: { approveUrl: string; denyUrl: string; reachability: string }): string {
  const argSummary = redact(q.summary).slice(0, MAX_ARG_CHARS);
  return [
    `opengate is asking for approval: ${q.toolName}`,
    "",
    argSummary,
    "",
    redact(q.reason),
    ...(q.risk ? [`Judge: ${redact(q.risk)} (advisory)`] : []),
    "",
    `Approve: ${links.approveUrl}`,
    `Deny:    ${links.denyUrl}`,
    "",
    links.reachability,
    "If `opengate serve` is not running, neither link works and this denies itself automatically in 120 seconds.",
    "Each link is single-use and expires in 2 minutes.",
  ].join("\n");
}

export type SmtpEnv = {
  host?: string | undefined;
  port?: number | undefined;
  user?: string | undefined;
  pass?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
};

export type SmtpDeps = {
  /** Ledger the ApprovalRequested/ApprovalDecision handoff goes through. Defaults to defaultDbPath(). */
  dbPath?: string;
  /** Under gate.ts's DEADLINE_MS — the same margin telegramApprover keeps. */
  deadlineMs?: number;
  pollMs?: number;
  /** Per-brief: 10s. How long any single network step may take before it counts as a failure. */
  netTimeoutMs?: number;
  /** Test-only escape hatch for a self-signed certificate (e.g. { ca, rejectUnauthorized: false }). */
  tlsOptions?: Record<string, unknown>;
  /**
   * TLS from the first byte (465) vs plaintext + STARTTLS (587). Defaults to
   * `env.port === 465`; only a test binding a TLS fixture to a non-465
   * ephemeral port needs to override it — binding the literal port 465
   * requires a privilege ordinary tests do not have.
   */
  secure?: boolean;
};

export const DEFAULT_DEADLINE_MS = 110_000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_NET_TIMEOUT_MS = 10_000;
/** How long an approve/deny link stays live — matches serve.ts's TTL for the same pair. */
export const APPROVAL_TTL_MS = 120_000;
const MAX_ARG_CHARS = 400;

/**
 * Read the six values — the environment first (today's behaviour, unchanged),
 * the one secret among them (`pass`) also falling back to the vault under the
 * same name (K2.2) when the environment has nothing. An operator who never
 * touches the vault sees no change at all. `vaultDeps` is test-only: a test
 * injects a fake backend so it never touches the real keychain.
 */
export function smtpEnv(env: NodeJS.ProcessEnv = process.env, vaultDeps: VaultDeps = {}): SmtpEnv {
  const rawPort = env["OPENGATE_SMTP_PORT"];
  const port = rawPort ? Number(rawPort) : undefined;
  return {
    host: env["OPENGATE_SMTP_HOST"]?.trim() || undefined,
    port: port !== undefined && Number.isFinite(port) ? port : undefined,
    user: env["OPENGATE_SMTP_USER"] || undefined,
    pass: env["OPENGATE_SMTP_PASS"] || secretRef("vault:OPENGATE_SMTP_PASS", { ...vaultDeps, env }),
    from: env["OPENGATE_SMTP_FROM"]?.trim() || undefined,
    to: env["OPENGATE_SMTP_TO"]?.trim() || undefined,
  };
}

const configured = (env: SmtpEnv): boolean => Boolean(env.host && env.port && env.from && env.to);

// -- a line-buffered SMTP reply reader ---------------------------------------

type Reader = { read(): Promise<string> };

/** The last line of a (possibly multi-line) SMTP reply has a space after the
 * code; every earlier line has a dash. `250-a\r\n250 b\r\n` is one reply. */
function replyEnd(buf: string): number {
  let pos = 0;
  for (;;) {
    const nl = buf.indexOf("\r\n", pos);
    if (nl === -1) return -1;
    const line = buf.slice(pos, nl);
    pos = nl + 2;
    const m = /^(\d{3})([ -])/.exec(line);
    if (m && m[2] === " ") return pos;
  }
}

function makeReader(socket: Socket | TLSSocket): Reader {
  let buffer = "";
  const waiters: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  let closedErr: Error | null = null;

  const flush = (): void => {
    while (waiters.length) {
      const end = replyEnd(buffer);
      if (end === -1) return;
      const reply = buffer.slice(0, end);
      buffer = buffer.slice(end);
      waiters.shift()!.resolve(reply);
    }
  };
  const fail = (err: Error): void => {
    closedErr ??= err;
    while (waiters.length) waiters.shift()!.reject(closedErr);
  };
  socket.on("data", (chunk: Buffer) => { buffer += chunk.toString("utf8"); flush(); });
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("smtp connection closed")));

  return {
    read(): Promise<string> {
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); flush(); });
    },
  };
}

const replyCode = (reply: string): number => Number(/^(\d{3})/.exec(reply.trim())?.[1] ?? 0);

function expectCode(reply: string, ok: number[]): void {
  if (!ok.includes(replyCode(reply))) {
    throw new Error(`unexpected SMTP reply: ${reply.trim().split(/\r\n/)[0]}`);
  }
}

async function cmd(socket: Socket | TLSSocket, reader: Reader, line: string, ok: number[]): Promise<string> {
  socket.write(`${line}\r\n`);
  const reply = await reader.read();
  expectCode(reply, ok);
  return reply;
}

// -- connecting ---------------------------------------------------------------

function connectPlain(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host, port });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connection to ${host}:${port} timed out`)); }, timeoutMs);
    sock.once("connect", () => { clearTimeout(timer); resolve(sock); });
    sock.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function connectTls(host: string, port: number, timeoutMs: number, tlsOptions?: Record<string, unknown>): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = tlsConnect({ host, port, ...(tlsOptions ?? {}) });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`TLS connection to ${host}:${port} timed out`)); }, timeoutMs);
    sock.once("secureConnect", () => { clearTimeout(timer); resolve(sock); });
    sock.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function upgradeTls(socket: Socket, host: string, timeoutMs: number, tlsOptions?: Record<string, unknown>): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tlsConnect({ socket, host, ...(tlsOptions ?? {}) });
    const timer = setTimeout(() => { tlsSocket.destroy(); reject(new Error("STARTTLS handshake timed out")); }, timeoutMs);
    tlsSocket.once("secureConnect", () => { clearTimeout(timer); resolve(tlsSocket); });
    tlsSocket.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function ehlo(socket: Socket | TLSSocket, reader: Reader): Promise<string> {
  return cmd(socket, reader, "EHLO opengate.local", [250]);
}

async function authenticate(socket: Socket | TLSSocket, reader: Reader, caps: string, user: string, pass: string): Promise<void> {
  const advertisesLogin = /\bAUTH\b[^\r\n]*\bLOGIN\b/i.test(caps);
  const advertisesPlain = /\bAUTH\b[^\r\n]*\bPLAIN\b/i.test(caps);
  if (advertisesPlain || !advertisesLogin) {
    const encoded = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
    await cmd(socket, reader, `AUTH PLAIN ${encoded}`, [235]);
    return;
  }
  await cmd(socket, reader, "AUTH LOGIN", [334]);
  await cmd(socket, reader, Buffer.from(user, "utf8").toString("base64"), [334]);
  await cmd(socket, reader, Buffer.from(pass, "utf8").toString("base64"), [235]);
}

/** RFC 5321 transparency: a line starting with "." gets an extra one. */
const dotStuff = (s: string): string => s.replace(/(^|\r\n)\./g, "$1..");

function renderMessage(env: SmtpEnv, msg: { subject: string; textBody: string }): string {
  return [
    `From: ${env.from}`,
    `To: ${env.to}`,
    `Subject: ${msg.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-Id: <${randomBytes(8).toString("hex")}@opengate>`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    msg.textBody,
  ].join("\r\n");
}

/** The whole EHLO to DATA to QUIT dialogue. Any thrown error means "did not send". */
async function deliverMail(
  env: SmtpEnv,
  msg: { subject: string; textBody: string },
  opts: { timeoutMs: number; tlsOptions?: Record<string, unknown>; secure?: boolean },
): Promise<{ ok: boolean; detail: string }> {
  const host = env.host!;
  const port = env.port!;
  const secure = opts.secure ?? port === 465;
  let socket: Socket | TLSSocket | null = null;
  try {
    socket = secure ? await connectTls(host, port, opts.timeoutMs, opts.tlsOptions) : await connectPlain(host, port, opts.timeoutMs);
    socket.on("timeout", () => socket?.destroy(new Error("smtp idle timeout")));
    socket.setTimeout(opts.timeoutMs);

    let reader = makeReader(socket);
    expectCode(await reader.read(), [220]);
    let caps = await ehlo(socket, reader);

    if (!secure) {
      if (!/\bSTARTTLS\b/i.test(caps)) throw new Error("server does not offer STARTTLS on a non-465 port");
      await cmd(socket, reader, "STARTTLS", [220]);
      const upgraded = await upgradeTls(socket as Socket, host, opts.timeoutMs, opts.tlsOptions);
      upgraded.setTimeout(opts.timeoutMs);
      upgraded.on("timeout", () => upgraded.destroy(new Error("smtp idle timeout")));
      socket = upgraded;
      reader = makeReader(socket);
      caps = await ehlo(socket, reader);
    }

    if (env.user && env.pass) await authenticate(socket, reader, caps, env.user, env.pass);

    await cmd(socket, reader, `MAIL FROM:<${env.from}>`, [250]);
    await cmd(socket, reader, `RCPT TO:<${env.to}>`, [250, 251]);
    await cmd(socket, reader, "DATA", [354]);
    const raw = dotStuff(renderMessage(env, msg));
    socket.write(`${raw}\r\n.\r\n`);
    expectCode(await reader.read(), [250]);
    try { await cmd(socket, reader, "QUIT", [221]); } catch { /* the mail is already accepted */ }
    return { ok: true, detail: "sent" };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try { socket?.end(); } catch { /* already gone */ }
    try { socket?.destroy(); } catch { /* already gone */ }
  }
}

// -- the ledger handoff (see file header) --------------------------------------

type PendingApproval = { nonce: string; approveId: string; denyId: string; expiresAt: number };

export function resolveApprovalBaseUrl(events: LedgerEvent[], now: number): { url: string; loopback: boolean } {
  const tunnel = recentPublicServe(events, new Date(now));
  if (tunnel.open) {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.eventType !== "ServeStarted") continue;
      try {
        const p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
        if (p.public === true && typeof p.url === "string") return { url: p.url, loopback: false };
      } catch { /* fall through to loopback below */ }
      break;
    }
  }
  let port: number = DEFAULT_PORT;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.eventType !== "ServeStarted") continue;
    try {
      const p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
      if (typeof p.port === "number") port = p.port;
    } catch { /* keep the default */ }
    break;
  }
  return { url: `http://127.0.0.1:${port}`, loopback: true };
}

/** ApprovalRequested then poll for the matching ApprovalDecision (same ledger, different process on the other end). */
export async function pollDecision(ledger: Ledger, nonce: string, until: number, pollMs: number, afterId = 0): Promise<"approve" | "deny" | null> {
  return (await pollAnswer(ledger, nonce, until, pollMs, afterId))?.decision ?? null;
}

/** The answer and which surface gave it (the decision's own `via`). */
export async function pollAnswer(ledger: Ledger, nonce: string, until: number, pollMs: number, afterId = 0): Promise<{ decision: "approve" | "deny"; via: string } | null> {
  // Only rows newer than the request can answer it, and only rows newer than
  // the last pass are new: each pass reads the tail, never the whole ledger.
  let seen = afterId;
  const find = (): { decision: "approve" | "deny"; via: string } | null => {
    for (const e of ledger.ofTypeAfter("ApprovalDecision", seen)) {
      seen = Math.max(seen, e.id);
      try {
        const p = JSON.parse(e.payload ?? "{}") as { nonce?: string; decision?: string; via?: string };
        if (p.nonce === nonce && (p.decision === "approve" || p.decision === "deny")) return { decision: p.decision, via: typeof p.via === "string" ? p.via : "unknown" };
      } catch { /* not ours */ }
    }
    return null;
  };
  for (;;) {
    const hit = find();
    if (hit) return hit;
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, until - Date.now()))));
  }
}

export function smtpApprover(env: SmtpEnv, deps: SmtpDeps = {}): Approver {
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const netTimeoutMs = deps.netTimeoutMs ?? DEFAULT_NET_TIMEOUT_MS;

  return {
    available: () => configured(env),

    async ask(q): Promise<Approval> {
      if (!configured(env)) return { approved: false, via: "none", detail: "smtp not configured" };
      const started = Date.now();

      const pending: PendingApproval = {
        nonce: randomBytes(12).toString("hex"),
        approveId: randomBytes(20).toString("hex"),
        denyId: randomBytes(20).toString("hex"),
        expiresAt: started + APPROVAL_TTL_MS,
      };

      const ledger = new Ledger(deps.dbPath);
      let base: { url: string; loopback: boolean };
      let pendingId = 0;
      try {
        base = resolveApprovalBaseUrl(ledger.scanAll(), started);
        pendingId = ledger.append({
          agent: "opengate",
          sessionId: "smtp-approval",
          eventType: "ApprovalRequested",
          payload: { ...pending, toolName: q.toolName },
        }).id;
      } catch (err) {
        ledger.close();
        return { approved: false, via: "error", detail: `could not record the approval request: ${err instanceof Error ? err.message : String(err)}` };
      }

      const approveUrl = `${base.url}/approve/${pending.approveId}`;
      const denyUrl = `${base.url}/deny/${pending.denyId}`;
      const reachability = base.loopback
        ? "This link only works from this machine (no `opengate serve --public` tunnel is on record)."
        : "This link goes through the --public tunnel currently on record.";

      const body = approvalMailBody(q, { approveUrl, denyUrl, reachability });

      const sent = await deliverMail(env, { subject: `opengate approval needed: ${q.toolName}`, textBody: body }, { timeoutMs: netTimeoutMs, tlsOptions: deps.tlsOptions, secure: deps.secure });
      if (!sent.ok) {
        ledger.close();
        return { approved: false, via: "error", detail: sent.detail };
      }

      const decision = await pollDecision(ledger, pending.nonce, started + deadlineMs, pollMs, pendingId);
      ledger.close();
      const latencyMs = Date.now() - started;
      if (!decision) {
        return { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadlineMs / 1000)}s (latency_ms=${latencyMs})` };
      }
      const approved = decision === "approve";
      return {
        approved,
        via: "smtp",
        detail: `${approved ? "approved" : "denied"} by ${env.to} in ${latencyMs}ms (latency_ms=${latencyMs})`,
      };
    },
  };
}
