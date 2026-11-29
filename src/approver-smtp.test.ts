import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as netCreateServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as tlsCreateServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import { execFileSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { routeApproval } from "./serve.ts";
import { approvalMailBody, smtpApprover, smtpEnv, resolveApprovalBaseUrl } from "./approver-smtp.ts";

// Every test in this file gets its own OPENGATE_HOME. Measured 24.09: five tests
// called smtpApprover() without a dbPath and wrote ApprovalRequested events into
// the operator's real ~/.opengate/ledger.db on every `npm test`.
import { mkdtempSync as __mk } from "node:fs";
import { tmpdir as __tmp } from "node:os";
import { join as __join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
process.env.OPENGATE_HOME = __mk(__join(__tmp(), "og-smtp-home-"));

function fixtureDb() {
  const dir = mkdtempSync(join(tmpdir(), "og-smtp-"));
  const dbPath = join(dir, "ledger.db");
  return { dir, dbPath, cleanup: () => rmTree(dir) };
}

/**
 * K2.2: `smtpEnv` now falls back to the vault for `pass` when the env var is
 * unset. Every test below predates that and expects plain env-var behaviour,
 * so they go through this instead of the bare export — `hasBinary: () =>
 * false` makes `detectBackend` return null without spawning a process, so
 * these stay exactly as hermetic and fast as before. `smtpEnv` itself, and
 * the fallback, get their own test further down with an injected fake exec.
 */
const NO_VAULT = { hasBinary: () => false };
const smtpEnvNoVault = (env: Record<string, string | undefined>) => smtpEnv(env, NO_VAULT);

const question = { toolName: "Bash", summary: "Bash: rm -rf build/", reason: "Recursive force delete" };

test("smtp body is byte-identical without risk and adds one redacted advisory line with risk", () => {
  const args = { approveUrl: "http://x/approve/a", denyUrl: "http://x/deny/b", reachability: "local" };
  const before = [
    "opengate is asking for approval: Bash", "", "Bash: rm -rf build/", "", "Recursive force delete", "",
    "Approve: http://x/approve/a", "Deny:    http://x/deny/b", "", "local",
    "If `opengate serve` is not running, neither link works and this denies itself automatically in 120 seconds.",
    "Each link is single-use and expires in 2 minutes.",
  ].join("\n");
  assert.equal(approvalMailBody(question, args), before);
  assert.equal(approvalMailBody({ ...question, risk: "~0.93 destructive" }, args).split("\n").filter((x) => x.startsWith("Judge:")).join("\n"), "Judge: ~0.93 destructive (advisory)");
  const secret = "sk-" + "Ab12Cd34Ef56Gh78Ij90";
  assert.doesNotMatch(approvalMailBody({ ...question, risk: secret }, args), new RegExp(secret));
});

// ── env ──────────────────────────────────────────────────────────────────

test("smtpEnv reads the six variables; one missing means not configured", () => {
  const full = smtpEnvNoVault({
    OPENGATE_SMTP_HOST: "smtp.example.test",
    OPENGATE_SMTP_PORT: "587",
    OPENGATE_SMTP_USER: "bot",
    OPENGATE_SMTP_PASS: "hunter-two",
    OPENGATE_SMTP_FROM: "opengate@example.test",
    OPENGATE_SMTP_TO: "operator@example.test",
  });
  assert.equal(full.host, "smtp.example.test");
  assert.equal(full.port, 587);
  assert.equal(full.to, "operator@example.test");

  const missingTo = smtpEnvNoVault({ OPENGATE_SMTP_HOST: "h", OPENGATE_SMTP_PORT: "587", OPENGATE_SMTP_FROM: "f@x" });
  assert.equal(missingTo.to, undefined);

  const incomplete = smtpApprover(missingTo);
  assert.equal(incomplete.available(), false);
  const complete = smtpApprover(full);
  assert.equal(complete.available(), true);
});

// ── resolveApprovalBaseUrl: loopback default vs a recorded --public tunnel ──

test("resolveApprovalBaseUrl defaults to loopback with the last recorded port", () => {
  const now = Date.parse("2026-09-16T12:00:00.000Z");
  const events = [
    { id: 1, ts: "2026-09-16T11:00:00.000Z", agent: "opengate", sessionId: "s", eventType: "ServeStarted", toolName: null, payloadBytes: 1, cwd: null, prevHash: "", hash: "", payload: JSON.stringify({ bind: "127.0.0.1", public: false, port: 4321, token_set: true }) },
  ];
  const r = resolveApprovalBaseUrl(events as never, now);
  assert.equal(r.url, "http://127.0.0.1:4321");
  assert.equal(r.loopback, true);
});

test("resolveApprovalBaseUrl prefers a --public tunnel recorded in the last 24h", () => {
  const now = Date.parse("2026-09-16T12:00:00.000Z");
  const events = [
    { id: 1, ts: "2026-09-16T11:00:00.000Z", agent: "opengate", sessionId: "s", eventType: "ServeStarted", toolName: null, payloadBytes: 1, cwd: null, prevHash: "", hash: "", payload: JSON.stringify({ bind: "127.0.0.1", public: true, port: 4712, url: "https://fake-tunnel.test/abc", token_set: true }) },
  ];
  const r = resolveApprovalBaseUrl(events as never, now);
  assert.equal(r.url, "https://fake-tunnel.test/abc");
  assert.equal(r.loopback, false);
});

// ── a fake SMTP dialogue, shared by the plaintext and TLS fixtures ─────────

type FakeOpts = {
  commands: string[];
  offerStartTls?: boolean;
  authMode?: "PLAIN" | "LOGIN" | "NONE";
  mailFromCode?: number;
  hangOnMailFrom?: boolean;
  dataBodies: string[];
  authPlainSeen: string[];
  authUserSeen: string[];
  authPassSeen: string[];
};

function newFakeOpts(over: Partial<FakeOpts> = {}): FakeOpts {
  return { commands: [], dataBodies: [], authPlainSeen: [], authUserSeen: [], authPassSeen: [], ...over };
}

function attachDialogue(socket: Socket | TLSSocket, opts: FakeOpts): void {
  let buf = "";
  let stage: "cmd" | "data" = "cmd";
  let authStage = 0;
  let dataBuf = "";
  socket.write("220 fake.test ESMTP\r\n");

  socket.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\r\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      handleLine(line);
    }
  });

  function handleLine(line: string): void {
    if (stage === "data") {
      if (line === ".") {
        stage = "cmd";
        opts.dataBodies.push(dataBuf);
        dataBuf = "";
        socket.write("250 message accepted\r\n");
        return;
      }
      dataBuf += `${line.replace(/^\.\./, ".")}\r\n`;
      return;
    }
    opts.commands.push(line);
    if (authStage === 1) { opts.authUserSeen.push(line); authStage = 2; socket.write("334 UGFzc3dvcmQ6\r\n"); return; }
    if (authStage === 2) { opts.authPassSeen.push(line); authStage = 0; socket.write("235 2.7.0 authenticated\r\n"); return; }
    if (/^EHLO/i.test(line)) {
      const authAdvert = opts.authMode === "NONE" ? null : `250-AUTH ${opts.authMode === "LOGIN" ? "LOGIN" : "PLAIN"}`;
      const lines = ["250-fake.test greets you", ...(opts.offerStartTls ? ["250-STARTTLS"] : []), ...(authAdvert ? [authAdvert] : []), "250 8BITMIME"];
      socket.write(`${lines.join("\r\n")}\r\n`);
      return;
    }
    if (/^AUTH PLAIN /i.test(line)) { opts.authPlainSeen.push(line.split(" ")[2] ?? ""); socket.write("235 2.7.0 authenticated\r\n"); return; }
    if (/^AUTH LOGIN$/i.test(line)) { authStage = 1; socket.write("334 VXNlcm5hbWU6\r\n"); return; }
    if (/^MAIL FROM/i.test(line)) {
      if (opts.hangOnMailFrom) return; // deliberately never answers
      socket.write(`${opts.mailFromCode ?? 250} sender ok\r\n`);
      return;
    }
    if (/^RCPT TO/i.test(line)) { socket.write("250 recipient ok\r\n"); return; }
    if (/^DATA$/i.test(line)) { stage = "data"; socket.write("354 go ahead\r\n"); return; }
    if (/^QUIT$/i.test(line)) { socket.write("221 bye\r\n"); return; }
    socket.write("500 unrecognised\r\n");
  }
}

function startPlainServer(opts: FakeOpts): Promise<{ server: NetServer; port: number }> {
  return new Promise((resolve) => {
    const server = netCreateServer((socket) => attachDialogue(socket, opts));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
    });
  });
}

function generateCert(dir: string): { key: string; cert: string } | null {
  try {
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1",
    ], { stdio: "ignore" });
    return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
  } catch {
    return null;
  }
}

function startTlsServer(pair: { key: string; cert: string }, opts: FakeOpts): Promise<{ server: TlsServer; port: number }> {
  return new Promise((resolve) => {
    const server = tlsCreateServer({ key: pair.key, cert: pair.cert }, (socket) => attachDialogue(socket, opts));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
    });
  });
}

const closeServer = (server: NetServer | TlsServer): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

// ── 587 STARTTLS: negotiation up to the STARTTLS command ───────────────────
//
// Completing the handshake needs a real certificate; the fixture below does
// that with openssl when it is on PATH. This test does not depend on it: it
// only proves the client gets EHLO/STARTTLS right and denies cleanly when the
// upgrade that follows cannot complete — the documented fallback per the brief.

test("STARTTLS negotiation reaches the STARTTLS command, and a stalled upgrade is a deny", async () => {
  const opts = newFakeOpts({ offerStartTls: true, authMode: "PLAIN" });
  const { server, port } = await startPlainServer(opts);
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const r = await smtpApprover(env, { netTimeoutMs: 200, deadlineMs: 500, pollMs: 20 }).ask(question);
    assert.equal(r.approved, false);
    assert.equal(r.via, "error");
    assert.ok(opts.commands.some((c) => /^EHLO/i.test(c)));
    assert.ok(opts.commands.some((c) => /^STARTTLS$/i.test(c)));
  } finally {
    await closeServer(server);
  }
});

test("no STARTTLS offered on a non-secure port is a clean deny", async () => {
  const opts = newFakeOpts({ offerStartTls: false });
  const { server, port } = await startPlainServer(opts);
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const r = await smtpApprover(env, { netTimeoutMs: 200, deadlineMs: 500, pollMs: 20 }).ask(question);
    assert.equal(r.approved, false);
    assert.equal(r.via, "error");
    assert.match(r.detail, /STARTTLS/);
  } finally {
    await closeServer(server);
  }
});

// ── the "465" path: a real TLS server, `secure: true` on an ephemeral port ──

const certDir = mkdtempSync(join(tmpdir(), "og-smtp-cert-"));
const cert = generateCert(certDir);

test("a full TLS dialogue: AUTH PLAIN, redacted+capped body, both links, QUIT", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "PLAIN" });
  const { server, port } = await startTlsServer(cert!, opts);
  const f = fixtureDb();
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_USER: "bot", OPENGATE_SMTP_PASS: "hunter-two-pw",
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const leakedKey = "sk-ant-api03-" + "Q".repeat(40);
    const r = await smtpApprover(env, {
      dbPath: f.dbPath, netTimeoutMs: 2000, deadlineMs: 300, pollMs: 20,
      secure: true, tlsOptions: { rejectUnauthorized: false },
    }).ask({ ...question, summary: `Bash: curl -H 'Authorization: Bearer ${leakedKey}' ${"x".repeat(500)}` });

    // No decision ever arrives (no serve running) — this proves delivery
    // succeeded and the wait genuinely timed out, not that sending failed.
    assert.equal(r.approved, false);
    assert.equal(r.via, "timeout");

    assert.equal(opts.authPlainSeen.length, 1);
    const decoded = Buffer.from(opts.authPlainSeen[0]!, "base64").toString("utf8");
    assert.equal(decoded, "\0bot\0hunter-two-pw");

    assert.equal(opts.dataBodies.length, 1);
    const body = opts.dataBodies[0]!;
    assert.doesNotMatch(body, /sk-ant-api03-Q/, body);
    assert.match(body, /Approve: http:\/\/127\.0\.0\.1:\d+\/approve\//);
    assert.match(body, /Deny:    http:\/\/127\.0\.0\.1:\d+\/deny\//);
    const textBody = body.split("\r\n\r\n")[1] ?? "";
    const summaryLine = textBody.split("\n\n")[1] ?? "";
    assert.ok(summaryLine.length <= 410, summaryLine.length); // capped at 400 chars

    assert.ok(opts.commands.some((c) => /^QUIT$/i.test(c)));
  } finally {
    await closeServer(server);
    f.cleanup();
  }
});

test("AUTH LOGIN is used when the server only advertises LOGIN", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "LOGIN" });
  const { server, port } = await startTlsServer(cert!, opts);
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_USER: "bot", OPENGATE_SMTP_PASS: "pw-123456",
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    await smtpApprover(env, { netTimeoutMs: 2000, deadlineMs: 200, pollMs: 20, secure: true, tlsOptions: { rejectUnauthorized: false } }).ask(question);
    assert.equal(Buffer.from(opts.authUserSeen[0] ?? "", "base64").toString("utf8"), "bot");
    assert.equal(Buffer.from(opts.authPassSeen[0] ?? "", "base64").toString("utf8"), "pw-123456");
  } finally {
    await closeServer(server);
  }
});

test("a 5xx reply to MAIL FROM is a deny", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "NONE", mailFromCode: 550 });
  const { server, port } = await startTlsServer(cert!, opts);
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const r = await smtpApprover(env, { netTimeoutMs: 2000, deadlineMs: 200, pollMs: 20, secure: true, tlsOptions: { rejectUnauthorized: false } }).ask(question);
    assert.equal(r.approved, false);
    assert.equal(r.via, "error");
    assert.match(r.detail, /550/);
  } finally {
    await closeServer(server);
  }
});

test("a stalled server (past the network timeout) is a deny", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "NONE", hangOnMailFrom: true });
  const { server, port } = await startTlsServer(cert!, opts);
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const r = await smtpApprover(env, { netTimeoutMs: 150, deadlineMs: 500, pollMs: 20, secure: true, tlsOptions: { rejectUnauthorized: false } }).ask(question);
    assert.equal(r.approved, false);
    assert.equal(r.via, "error");
  } finally {
    await closeServer(server);
  }
});

// ── the full round trip: ask() waits on the ledger, serve's handler decides ──

test("ask() resolves approved once routeApproval (serve's handler) records the decision", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "NONE" });
  const { server, port } = await startTlsServer(cert!, opts);
  const f = fixtureDb();
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const askPromise = smtpApprover(env, { dbPath: f.dbPath, netTimeoutMs: 2000, deadlineMs: 5000, pollMs: 20, secure: true, tlsOptions: { rejectUnauthorized: false } }).ask(question);

    // Give ask() a moment to send the mail and write ApprovalRequested.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(opts.dataBodies.length, 1);
    const body = opts.dataBodies[0]!;
    const approveId = /\/approve\/([A-Za-z0-9]+)/.exec(body)?.[1];
    assert.ok(approveId);

    // Simulate the human's click: serve's own handler, same ledger file.
    const clicker = new Ledger(f.dbPath);
    const { status } = routeApproval("approve", approveId!, clicker, Date.now());
    clicker.close();
    assert.equal(status, 200);

    const r = await askPromise;
    assert.equal(r.approved, true);
    assert.equal(r.via, "smtp");
    assert.match(r.detail, /latency_ms=\d+/);
  } finally {
    await closeServer(server);
    f.cleanup();
  }
});

test("with no clicker at all, ask() times out and denies", { skip: !cert }, async () => {
  const opts = newFakeOpts({ authMode: "NONE" });
  const { server, port } = await startTlsServer(cert!, opts);
  const f = fixtureDb();
  try {
    const env = smtpEnvNoVault({
      OPENGATE_SMTP_HOST: "127.0.0.1", OPENGATE_SMTP_PORT: String(port),
      OPENGATE_SMTP_FROM: "opengate@example.test", OPENGATE_SMTP_TO: "operator@example.test",
    });
    const r = await smtpApprover(env, { dbPath: f.dbPath, netTimeoutMs: 2000, deadlineMs: 250, pollMs: 20, secure: true, tlsOptions: { rejectUnauthorized: false } }).ask(question);
    assert.equal(r.approved, false);
    assert.equal(r.via, "timeout");
  } finally {
    await closeServer(server);
    f.cleanup();
  }
});

test("smtp not configured is via:none, and never touches the network", async () => {
  const r = await smtpApprover({}).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "none");
});
