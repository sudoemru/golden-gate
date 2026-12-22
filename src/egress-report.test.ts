/**
 * `opengate egress report` (egress-report.ts): counted from ModelCall receipts, no content anywhere, read-only.
 *
 * The end-to-end test makes real `ask` calls against a fake provider on 127.0.0.1 (testkit `asRemote`): no real
 * provider is contacted and the key is assembled at runtime.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { egressReport, renderEgress } from "./egress-report.ts";
import { ask } from "./models/ask.ts";
import { homeModelsPath } from "./models/config.ts";
import { anthropicMessage, asRemote, fakeProvider } from "./models/fake-openai.testkit.ts";
import { setModelKey } from "./models/keys.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const NOW = Date.parse("2026-12-18T09:00:00Z");
const hoursAgo = (h: number): { ts: string } => ({ ts: new Date(NOW - h * 3_600_000).toISOString() });
const HOST = "api.anthropic.com";

function fresh(): { home: string; ledger: Ledger } {
  const home = mkdtempSync(join(tmpdir(), "og-egress-"));
  return { home, ledger: new Ledger(join(home, "ledger.db")) };
}
function modelCall(l: Ledger, payload: Record<string, unknown>, at: { ts: string }): number {
  return l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCall", toolName: "ask", payload }, at).id;
}
const remoteDone = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  via: "cli", alias: "smart", provider: "claude", model: "sonnet", origin: `https://${HOST}:443`, kind: "anthropic", egress: { host: HOST, allowed: [HOST] },
  status: "done", httpStatus: 200, promptBytes: 100, requestBytes: 180, responseBytes: 40, costUsd: 0.002, costBasis: "table", ...extra,
});

test("per host: calls, sent, bytes out and in, cost; a call that was never sent adds no bytes; an unknown cost is not a zero", () => {
  const { home, ledger: l } = fresh();
  try {
    modelCall(l, remoteDone(), hoursAgo(30));
    modelCall(l, remoteDone({ requestBytes: 220, responseBytes: 60, costUsd: 0.003 }), hoursAgo(20));
    // Failed before the socket: counted as a call, no bytes, no unknown cost.
    modelCall(l, remoteDone({ status: "failed", code: "network", sent: false, released: true, responseBytes: undefined, costUsd: null, costBasis: "not-sent" }), hoursAgo(10));
    // Failed after sending: the bytes left, the cost is unknown.
    modelCall(l, remoteDone({ status: "failed", code: "timeout", sent: true, responseBytes: undefined, costUsd: null, costBasis: "unknown" }), hoursAgo(9));
    modelCall(l, { via: "cli", alias: "local", provider: "ollama", model: "qwen3", origin: "http://127.0.0.1:11434", status: "done", promptBytes: 500, responseBytes: 900, costUsd: 0, costBasis: "local" }, hoursAgo(5));
    // Outside the window.
    modelCall(l, remoteDone({ requestBytes: 99_999 }), hoursAgo(24 * 9));
    l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCallRefused", toolName: "ask", payload: { code: "budget-usd", promptBytes: 10 } }, hoursAgo(4));
    l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCallRefused", toolName: "ask", payload: { code: "budget-usd", promptBytes: 10 } }, hoursAgo(3));

    const r = egressReport(l, { days: 7, now: NOW });
    assert.deepEqual(r.hosts.map((h) => [h.host, h.remote]), [[`${HOST}:443`, true], ["127.0.0.1:11434", false]], "remote hosts first");
    const remote = r.hosts[0]!, local = r.hosts[1]!;
    assert.deepEqual([remote.calls, remote.done, remote.failed, remote.sent], [4, 2, 2, 3]);
    assert.deepEqual([remote.bytesOut, remote.bytesIn], [180 + 220 + 180, 100]);
    assert.deepEqual([remote.costUsd, remote.unknownCost], [0.005, 1]);
    assert.deepEqual([remote.providers, remote.models], [["claude"], ["claude/sonnet"]]);
    assert.deepEqual([local.sent, local.bytesOut, local.bytesIn, local.costUsd, local.unknownCost], [1, 500, 900, 0, 0], "a local call falls back to the prompt size");
    assert.deepEqual(r.totals, { calls: 5, sent: 4, remoteSent: 3, bytesOut: 1080, bytesIn: 1000, files: 0, costUsd: 0.005, unknownCost: 1 });
    assert.deepEqual(r.refused, [{ code: "budget-usd", count: 2 }]);

    const text = renderEgress(r);
    assert.match(text, /remote {2}api\.anthropic\.com:443 {3}claude\/sonnet/);
    assert.match(text, /cost \$0\.01 \+ 1 unknown|cost \$0\.0050 \+ 1 unknown/);
    assert.match(text, /Refused before anything was sent: budget-usd 2/);
    assert.equal(egressReport(l, { days: 1, now: NOW }).totals.calls, 4, "--days narrows the window");
  } finally { l.close(); rmTree(home); }
});

test("an empty window says so; malformed receipts do not throw", () => {
  const { home, ledger: l } = fresh();
  try {
    assert.match(renderEgress(egressReport(l, { now: NOW })), /No model call in this window/);
    l.append({ agent: "x", sessionId: "s", eventType: "ModelCall", payload: { origin: 7, files: "nope", requestBytes: -5, costUsd: "free" } }, hoursAgo(1));
    l.append({ agent: "x", sessionId: "s", eventType: "ModelCall", payload: { origin: "not a url", status: "done", files: [null, 3, { path: 9 }] } }, hoursAgo(1));
    const r = egressReport(l, { now: NOW });
    assert.equal(r.totals.calls, 2);
    assert.equal(r.totals.bytesOut, 0);
    assert.ok(renderEgress(r).length > 0);
  } finally { l.close(); rmTree(home); }
});

test("files: which host got which file, when, size and digest; a credential-shaped piece of a path is masked", () => {
  const { home, ledger: l } = fresh();
  try {
    // Assembled at runtime: no credential-shaped literal in this file.
    const shaped = ["gh", "p_"].join("") + "a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36);
    const files = [
      { path: "src/app.ts", bytes: 1200, sha256: "ab".repeat(32), sentBytes: 1100, redactions: 2 },
      { path: `notes/${shaped}.md`, bytes: 300, sha256: "cd".repeat(32), sentBytes: 300, redactions: 0 },
    ];
    const id = modelCall(l, remoteDone({ files, fileBytes: 1400 }), hoursAgo(2));
    // The same file list on a call that was never sent is not an egress.
    modelCall(l, remoteDone({ status: "failed", sent: false, files, costUsd: null }), hoursAgo(1));
    const r = egressReport(l, { now: NOW });
    assert.equal(r.files.length, 2);
    assert.deepEqual([r.hosts[0]!.files, r.hosts[0]!.fileBytes], [2, 1400]);
    assert.deepEqual(r.files.find((f) => f.path === "src/app.ts"), { path: "src/app.ts", host: `${HOST}:443`, remote: true, at: hoursAgo(2).ts, bytes: 1200, sentBytes: 1100, sha256: "ab".repeat(32), redactions: 2, event: id });
    const out = JSON.stringify(r) + renderEgress(r);
    assert.equal(out.includes(shaped), false, "the credential-shaped path piece is masked in JSON and text");
    assert.match(renderEgress(r), /src\/app\.ts {2}1\.2 KiB {2}sha256:abababababab {2}2 value\(s\) masked {2}\(why event \d+\)/);
  } finally { l.close(); rmTree(home); }
});

test("end to end: real ask calls through the carrier — the report has the host, bytes, file and cost; prompt, answer, file text and key appear nowhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-egress-e2e-"));
  const home = join(dir, "home"), cwd = join(dir, "proj");
  mkdirSync(home); mkdirSync(cwd);
  const fake = await fakeProvider(["fake-claude"]);
  const ANSWER = "the-answer-marker-quokka", PROMPT = "prompt-marker-wombat: what is in the file?", BODY = "file-body-marker-numbat\n";
  fake.respond(() => ({ json: anthropicMessage(ANSWER) }));
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(homeModelsPath(home), JSON.stringify({
    version: 1,
    providers: { claude: { kind: "anthropic", baseUrl: `https://${HOST}`, scope: ["*"], prices: { asOf: today, perMTok: { "fake-claude": { in: 3, out: 15 } } } } },
    aliases: { smart: ["claude/fake-claude"] },
    limits: { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 },
  }), { mode: 0o600 });
  const key = ["s", "k", "-", "t", "e", "s", "t", "-"].join("") + Buffer.from(`egress-${process.pid}-0123456789abcdef`).toString("base64url");
  setModelKey(home, "claude", key, { noKeychain: true });
  writeFileSync(join(cwd, "notes.txt"), BODY);
  const ledger = new Ledger(join(home, "ledger.db"));
  try {
    const net = asRemote(fake, HOST);
    // `scope.home` stands in for the user's home: a temp dir can itself sit under a real agent-config directory.
    const deps = { ledger, opengateHome: home, env: {}, execArgv: [], keys: { noKeychain: true }, fetch: net.fetch, lookup: net.lookup, scope: { home: dir } };
    const input = { alias: "smart", cwd, agent: "claude-code", sessionId: "s1", via: "cli" as const };
    const first = await ask({ ...input, prompt: PROMPT, files: ["notes.txt"] }, deps);
    assert.equal(first.status, "done", JSON.stringify(first));
    const second = await ask({ ...input, prompt: "2+2?" }, deps);
    assert.equal(second.status, "done", JSON.stringify(second));

    const r = egressReport(ledger);
    assert.equal(r.hosts.length, 1);
    const h = r.hosts[0]!;
    assert.deepEqual([h.host, h.remote, h.calls, h.sent, h.files], [`${HOST}:443`, true, 2, 2, 1]);
    assert.ok(h.bytesOut > Buffer.byteLength(PROMPT) && h.bytesIn >= Buffer.byteLength(ANSWER), "bytes are the request and response sizes");
    assert.ok(h.costUsd > 0 && h.unknownCost === 0);
    assert.deepEqual([r.files[0]!.path, r.files[0]!.bytes], ["notes.txt", Buffer.byteLength(BODY)]);
    const out = JSON.stringify(r) + renderEgress(r);
    for (const secret of [ANSWER, "prompt-marker-wombat", "file-body-marker-numbat", key, key.slice(0, 12)]) assert.equal(out.includes(secret), false, "no content and no key in the report");
  } finally { ledger.close(); await fake.close(); rmTree(dir); }
});

test("the CLI: --json is the report, a bad flag is a usage error, and the command writes no event", () => {
  const { home, ledger: l } = fresh();
  try {
    modelCall(l, remoteDone(), { ts: new Date(Date.now() - 3_600_000).toISOString() });
    const before = l.scanAll().length;
    l.close();
    const env: NodeJS.ProcessEnv = { ...process.env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
    delete env.OPENGATE_TG_TOKEN; delete env.OPENGATE_TG_CHAT; delete env.OPENGATE_KEY;
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "egress", ...args], { env, encoding: "utf8" });
    const j = run("report", "--days", "2", "--json");
    assert.equal(j.status, 0, j.stderr);
    const parsed = JSON.parse(j.stdout) as { days: number; totals: { calls: number; bytesOut: number } };
    assert.deepEqual([parsed.days, parsed.totals.calls, parsed.totals.bytesOut], [2, 1, 180]);
    assert.match(run("report").stdout, /Model egress — last 7 d/);
    for (const bad of [[], ["report", "--days", "0"], ["report", "--days", "x"], ["nope"]]) {
      const b = run(...bad);
      assert.equal(b.status, 2, bad.join(" "));
      assert.match(b.stderr, /Usage: opengate egress report/);
    }
    const again = new Ledger(join(home, "ledger.db"));
    try { assert.equal(again.scanAll().length, before, "read-only: no receipt of its own"); } finally { again.close(); }
  } finally { rmTree(home); }
});
