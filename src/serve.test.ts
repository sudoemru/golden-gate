import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { newToken } from "./panel.ts";
import {
  resolveServeToken, serve, recentPublicServe, findTunnelBinary, TunnelBinaryMissingError,
  routeApproval,
  type ListenFn,
} from "./serve.ts";
import { rmTree } from "./fs.testkit.ts";

function fixtureDb() {
  const dir = mkdtempSync(join(tmpdir(), "og-serve-"));
  const dbPath = join(dir, "ledger.db");
  return { dir, dbPath, cleanup: () => rmTree(dir) };
}

/** A fake tunnel binary: prints a URL, then sits — same shape doctor.test.ts
 * uses for a fake hook binary. Killed by `close()`, never left running. */
function fakeTunnelBin(dir: string, name: string, url: string): string {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, process.platform === "win32" ? `${name}.exe` : name);
  writeFileSync(path, `#!/bin/sh\necho '${url}'\nsleep 30\n`);
  chmodSync(path, 0o755);
  return binDir;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── the token ────────────────────────────────────────────────────────────

test("resolveServeToken reads OPENGATE_SERVE_TOKEN when set, and mints a fresh one otherwise", () => {
  const bearer = newToken();
  const fromEnv = resolveServeToken({ OPENGATE_SERVE_TOKEN: bearer });
  assert.equal(fromEnv.token, bearer);
  assert.equal(fromEnv.generated, false);

  const a = resolveServeToken({});
  const b = resolveServeToken({});
  assert.equal(a.generated, true);
  assert.ok(a.token.length >= 32, a.token.length);
  assert.notEqual(a.token, b.token);
});

// ── the gate: bearer token on every route, even loopback ───────────────────

test("no bearer token is refused even on loopback; the right one reaches MCP tools/list", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    const noAuth = await fetch(`${handle.url}/mcp`, { method: "POST", body: "{}" });
    assert.equal(noAuth.status, 403);

    const wrong = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: "{}",
    });
    assert.equal(wrong.status, 403);

    const res = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    assert.ok(body.result.tools.some((t) => t.name === "recall"));
  } finally {
    await handle.close();
    f.cleanup();
  }
});

test("GET /api/* is bearer-gated too, not just POST /mcp", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    assert.equal((await fetch(`${handle.url}/api/agents`)).status, 403);
    const ok = await fetch(`${handle.url}/api/agents`, { headers: { authorization: `Bearer ${bearer}` } });
    assert.equal(ok.status, 200);
  } finally {
    await handle.close();
    f.cleanup();
  }
});

// ── the read-only API is the same redacted library calls MCP uses ──────────

test("GET /api/search redacts a secret the same way recall does", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const ledger = new Ledger(f.dbPath);
  const ev = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash",
    cwd: "/p", payload: { tool_input: { command: "echo hunting for a fact" } },
  });
  new MemoryStore(ledger).add({
    kind: "fact",
    content: "the key is sk-ant-api03-" + "Z".repeat(40),
    scope: "/p", confidence: 0.6, sourceEventIds: [ev.id],
  });
  ledger.close();

  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    const res = await fetch(`${handle.url}/api/search?q=fact`, { headers: { authorization: `Bearer ${bearer}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { text: string };
    assert.doesNotMatch(body.text, /sk-ant-api03-Z/, body.text);
  } finally {
    await handle.close();
    f.cleanup();
  }
});

// ── --bind beyond loopback: warned, recorded, no socket needed to prove it ──

test("--bind 0.0.0.0 warns and is recorded, without opening a real socket", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const fakeListen: ListenFn = async (_server, port) => ({ port: port || 4712 });
  const handle = await serve({ dbPath: f.dbPath, token: bearer, bind: "0.0.0.0", listen: fakeListen });
  try {
    assert.match(handle.bindWarning ?? "", /0\.0\.0\.0/);

    const ledger = new Ledger(f.dbPath);
    const events = ledger.scanAll();
    ledger.close();
    const started = events.find((e) => e.eventType === "ServeStarted");
    assert.ok(started);
    const payload = JSON.parse(started!.payload ?? "{}") as { bind: string; public: boolean; token_set: boolean };
    assert.equal(payload.bind, "0.0.0.0");
    assert.equal(payload.public, false);
    assert.equal(payload.token_set, true);
  } finally {
    await handle.close();
    f.cleanup();
  }
});

test("a loopback bind carries no warning", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const fakeListen: ListenFn = async (_server, port) => ({ port: port || 4712 });
  const handle = await serve({ dbPath: f.dbPath, token: bearer, listen: fakeListen });
  assert.equal(handle.bindWarning, null);
  await handle.close();
  f.cleanup();
});

// ── --public: a fake tunnel binary on PATH ──────────────────────────────────

test("--public captures the URL from a fake binary on PATH and records it", { skip: process.platform === "win32" ? "the fake tunnel is a POSIX shell script" : false }, async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const binDir = fakeTunnelBin(f.dir, "cloudflared", "https://fake-tunnel.test/abc");
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };

  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer, public: true, env });
  try {
    assert.equal(handle.publicUrl, "https://fake-tunnel.test/abc");
    assert.ok(handle.tunnelPid);

    const ledger = new Ledger(f.dbPath);
    const started = ledger.scanAll().find((e) => e.eventType === "ServeStarted");
    ledger.close();
    const payload = JSON.parse(started!.payload ?? "{}") as { public: boolean; url: string; token_set: boolean };
    assert.equal(payload.public, true);
    assert.equal(payload.url, "https://fake-tunnel.test/abc");
    assert.equal(payload.token_set, true);

    // The tunnel dies with serve, not after it.
    await handle.close();
    await wait(200);
    assert.throws(() => process.kill(handle.tunnelPid!, 0));
  } finally {
    f.cleanup();
  }
});

test("--public with neither cloudflared nor ngrok on PATH refuses clearly, and writes nothing", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  await assert.rejects(
    () => serve({ port: 0, dbPath: f.dbPath, token: bearer, public: true, env: { PATH: "" } }),
    (err: unknown) => {
      assert.ok(err instanceof TunnelBinaryMissingError, String(err));
      assert.match((err as Error).message, /cloudflared/);
      assert.match((err as Error).message, /ngrok/);
      return true;
    },
  );
  const ledger = new Ledger(f.dbPath);
  const events = ledger.scanAll();
  ledger.close();
  assert.equal(events.some((e) => e.eventType === "ServeStarted"), false);
  f.cleanup();
});

test("findTunnelBinary prefers cloudflared over ngrok, and finds neither on an empty PATH", () => {
  const f = fixtureDb();
  const binDir = fakeTunnelBin(f.dir, "ngrok", "https://ignored.test");
  fakeTunnelBin(f.dir, "cloudflared", "https://ignored.test");
  assert.equal(findTunnelBinary({ PATH: binDir })?.name, "cloudflared");
  assert.equal(findTunnelBinary({ PATH: "" }), null);
  f.cleanup();
});

test("on Windows the tunnel is cloudflared.exe, found without execute bits (Node reports none there)", () => {
  const f = fixtureDb();
  const binDir = join(f.dir, "winbin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "cloudflared.exe"), "MZ");
  chmodSync(join(binDir, "cloudflared.exe"), 0o644);
  assert.equal(findTunnelBinary({ PATH: binDir }, "win32")?.name, "cloudflared");
  assert.equal(findTunnelBinary({ PATH: binDir }, "linux"), null, "no extension-less, executable cloudflared there");
  f.cleanup();
});

// ── shutdown receipt ─────────────────────────────────────────────────────

test("close() records ServeStopped", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  await handle.close();
  const ledger = new Ledger(f.dbPath);
  const events = ledger.scanAll();
  ledger.close();
  assert.ok(events.some((e) => e.eventType === "ServeStopped"));
  f.cleanup();
});

// ── recentPublicServe: shared by the panel's red line and doctor's warning ──

// ── GET /approve/<id> and GET /deny/<id> (2.47): no bearer token needed ────

function seedApprovalRequest(dbPath: string, over: { approveId: string; denyId: string; nonce: string; expiresAt: number }): void {
  const ledger = new Ledger(dbPath);
  ledger.append({ agent: "opengate", sessionId: "smtp-approval", eventType: "ApprovalRequested", payload: { ...over, toolName: "Bash" } });
  ledger.close();
}

test("GET /approve/<id> needs no bearer token, and records an ApprovalDecision", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  seedApprovalRequest(f.dbPath, { approveId: "approve-aaa", denyId: "deny-aaa", nonce: "nonce-aaa", expiresAt: Date.now() + 60_000 });
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    const res = await fetch(`${handle.url}/approve/approve-aaa`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { decision: string };
    assert.equal(body.decision, "approve");

    const ledger = new Ledger(f.dbPath);
    const events = ledger.scanAll();
    ledger.close();
    const decided = events.find((e) => e.eventType === "ApprovalDecision");
    assert.ok(decided);
    const payload = JSON.parse(decided!.payload ?? "{}") as { nonce: string; decision: string };
    assert.equal(payload.nonce, "nonce-aaa");
    assert.equal(payload.decision, "approve");
  } finally {
    await handle.close();
    f.cleanup();
  }
});

test("a second request against the same pair — approve again, or the deny sibling — gets 410", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  seedApprovalRequest(f.dbPath, { approveId: "approve-bbb", denyId: "deny-bbb", nonce: "nonce-bbb", expiresAt: Date.now() + 60_000 });
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    const first = await fetch(`${handle.url}/approve/approve-bbb`);
    assert.equal(first.status, 200);
    const second = await fetch(`${handle.url}/approve/approve-bbb`);
    assert.equal(second.status, 410);
    // clicking the sibling deny link afterwards is refused too — one pair, one decision
    const sibling = await fetch(`${handle.url}/deny/deny-bbb`);
    assert.equal(sibling.status, 410);
  } finally {
    await handle.close();
    f.cleanup();
  }
});

test("an expired id gets 410, and an unknown one gets 404", async () => {
  const f = fixtureDb();
  const bearer = newToken();
  seedApprovalRequest(f.dbPath, { approveId: "approve-ccc", denyId: "deny-ccc", nonce: "nonce-ccc", expiresAt: Date.now() - 1_000 });
  const handle = await serve({ port: 0, dbPath: f.dbPath, token: bearer });
  try {
    const expired = await fetch(`${handle.url}/approve/approve-ccc`);
    assert.equal(expired.status, 410);
    const unknown = await fetch(`${handle.url}/approve/never-issued-id`);
    assert.equal(unknown.status, 404);
  } finally {
    await handle.close();
    f.cleanup();
  }
});

test("routeApproval directly: 200 then 410 on the pair, working entirely off the ledger", () => {
  const f = fixtureDb();
  seedApprovalRequest(f.dbPath, { approveId: "approve-ddd", denyId: "deny-ddd", nonce: "nonce-ddd", expiresAt: Date.now() + 60_000 });
  const ledger = new Ledger(f.dbPath);
  try {
    const now = Date.now();
    const first = routeApproval("deny", "deny-ddd", ledger, now);
    assert.equal(first.status, 200);
    const second = routeApproval("approve", "approve-ddd", ledger, now);
    assert.equal(second.status, 410);
  } finally {
    ledger.close();
    f.cleanup();
  }
});

test("recentPublicServe flags a public start inside 24h, and clears once it is old or private", () => {
  const now = new Date("2026-09-16T12:00:00.000Z");
  const base = {
    id: 1, agent: "opengate", sessionId: "s", eventType: "ServeStarted", toolName: null,
    payloadBytes: 10, cwd: null, prevHash: "", hash: "",
  };
  const recent = { ...base, ts: "2026-09-16T02:00:00.000Z", payload: JSON.stringify({ bind: "127.0.0.1", public: true, token_set: true }) };
  assert.equal(recentPublicServe([recent as never], now).open, true);

  const old = { ...recent, ts: "2026-09-14T02:00:00.000Z" };
  assert.equal(recentPublicServe([old as never], now).open, false);

  const notPublic = { ...recent, payload: JSON.stringify({ bind: "127.0.0.1", public: false, token_set: true }) };
  assert.equal(recentPublicServe([notPublic as never], now).open, false);

  assert.equal(recentPublicServe([], now).open, false);
});
