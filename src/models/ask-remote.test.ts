/**
 * Remote `ask` (plan v3 F1, ADR-036 remote column) against FAKE providers on loopback only.
 *
 * No test here contacts a real provider or reads a real key: a request addressed to `https://api.anthropic.com` /
 * `https://api.openai.com` is handed to a fake HTTP server on 127.0.0.1 by an injected `fetch` (testkit `asRemote`), the
 * name "resolves" through an injected lookup, and the keys are built at runtime from parts — no credential-shaped literal
 * sits in this file. Every run uses a temp OPENGATE_HOME with the sealed-file key store forced.
 *
 * What is proven: the key travels in one header and is in no receipt, file, message or error; the egress map is enforced
 * and recorded; a call whose worst case passes a money ceiling is refused BEFORE anything is sent; an unknown cost is
 * never booked as zero; a project file can only narrow and can switch remote providers off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../ledger.ts";
import { laneSpend } from "../lane-spend.ts";
import { rmTree } from "../fs.testkit.ts";
import { ask, costLine, describeModels, pickTarget, type AskInput, type AskResult } from "./ask.ts";
import { costUsd, modelSpend, reserveModelSpend, worstCaseUsd } from "./budget.ts";
import { safeDetail } from "./carrier.ts";
import { addProvider, modelLayerCheck, renderModels } from "./cli.ts";
import { homeModelsPath, loadModels, narrowWithProject, parseHomeModels, projectModelsPath } from "./config.ts";
import { guardedRemoteFetch, parseRemoteEndpoint } from "./endpoint.ts";
import { anthropicMessage, asRemote, completion, fakeProvider, type FakeProvider } from "./fake-openai.testkit.ts";
import { setModelKey } from "./keys.ts";
import { modelsText } from "./mcp-models.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const TODAY = new Date().toISOString().slice(0, 10);
const A_HOST = "api.anthropic.com", O_HOST = "api.openai.com";

/** A key-shaped value assembled at runtime; distinct per call so a leak in one test cannot satisfy another. */
let seq = 0;
const fakeKey = (): string => ["s", "k", "-", "t", "e", "s", "t", "-"].join("") + Buffer.from(`remote-${++seq}-${process.pid}-0123456789abcdef`).toString("base64url");

const PRICE = { in: 3, out: 15 };
const LIMITS = { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 };
const fileWith = (o: { limits?: Record<string, number>; providers?: Record<string, unknown>; aliases?: Record<string, unknown>; extra?: Record<string, unknown> } = {}): Record<string, unknown> => ({
  version: 1,
  providers: o.providers ?? {
    claude: { kind: "anthropic", baseUrl: `https://${A_HOST}`, scope: ["*"], prices: { asOf: TODAY, perMTok: { "fake-claude": PRICE } } },
    oai: { kind: "openai", baseUrl: `https://${O_HOST}/v1`, scope: ["*"], key: "env:TEST_OAI_KEY", prices: { asOf: TODAY, perMTok: { "fake-1": PRICE } } },
  },
  aliases: o.aliases ?? { smart: ["claude/fake-claude"], gpt: ["oai/fake-1"] },
  limits: { ...LIMITS, ...(o.limits ?? {}) },
  ...(o.extra ?? {}),
});

type Fx = { dir: string; home: string; cwd: string; ledger: Ledger; fake: FakeProvider; key: string; write: (file: Record<string, unknown>) => void; done: () => Promise<void> };
async function fixture(file: Record<string, unknown> = fileWith(), o: { storeKey?: boolean } = {}): Promise<Fx> {
  const dir = mkdtempSync(join(tmpdir(), "og-ask-remote-"));
  const home = join(dir, "home"), cwd = join(dir, "proj");
  mkdirSync(home); mkdirSync(cwd);
  const fake = await fakeProvider(["fake-1", "fake-claude"]);
  fake.respond((req) => (req.path === "/v1/messages" ? { json: anthropicMessage("four") } : { json: completion("4") }));
  const write = (f: Record<string, unknown>): void => writeFileSync(homeModelsPath(home), JSON.stringify(f), { mode: 0o600 });
  write(file);
  const key = fakeKey();
  if (o.storeKey !== false) setModelKey(home, "claude", key, { noKeychain: true });
  const ledger = new Ledger(join(home, "ledger.db"));
  return { dir, home, cwd, ledger, fake, key, write, done: async () => { ledger.close(); await fake.close(); rmTree(dir); } };
}
const call = (f: Fx, host: string, o: Partial<AskInput> = {}, deps: Record<string, unknown> = {}): Promise<AskResult> => {
  const net = asRemote(f.fake, host);
  return ask({ alias: "smart", prompt: "2+2?", cwd: f.cwd, agent: "claude-code", sessionId: "s1", via: "cli", ...o }, { ledger: f.ledger, opengateHome: f.home, env: {}, execArgv: [], keys: { noKeychain: true }, fetch: net.fetch, lookup: net.lookup, ...deps });
};
const events = (l: Ledger, type?: string) => l.scanAll().filter((e) => !type || e.eventType === type);
const payload = (e: { payload: string | null }) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
const near = (a: unknown, b: number): boolean => typeof a === "number" && Math.abs(a - b) < 1e-12;

/** Every regular file under `dir` as latin1 (binary files — the SQLite ledger — are searchable byte for byte). */
function assertKeyNowhere(dir: string, key: string, also: string[] = []): void {
  const forms = [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("hex"), key.slice(0, 12), key.slice(-12)];
  for (const f of (readdirSync(dir, { recursive: true }) as string[]).map((p) => join(dir, p)).filter((p) => statSync(p).isFile())) {
    const text = readFileSync(f, "latin1");
    for (const form of forms) assert.equal(text.includes(form), false, `the key (or a piece or encoding of it) is in ${f}`);
  }
  for (const text of also) for (const form of forms) assert.equal(text.includes(form), false, "the key (or a piece of it) is in captured output");
}

// ── the two carriers ────────────────────────────────────────────────────────────────────────────────────────────────

test("anthropic: the key is the x-api-key header and nothing else; no tools, max_tokens sent; the receipt has egress and cost, no text and no key", async () => {
  const f = await fixture();
  try {
    const r = await call(f, A_HOST, { prompt: "What is 2+2? Answer in one word." });
    assert.equal(r.status, "done", JSON.stringify(r));
    if (r.status !== "done") return;
    assert.deepEqual([r.text, r.remote, r.origin, r.model], ["four", true, `https://${A_HOST}:443`, "claude/fake-claude"]);
    assert.ok(near(r.usage.costUsd, costUsd(11, 5, PRICE)), "provider tokens × the price table");
    assert.deepEqual([r.usage.costBasis, r.usage.estimated, r.usage.inputTokens, r.usage.outputTokens], ["table", false, 11, 5]);
    assert.match(costLine(r), /^\$0\.0001 \(provider tokens × your price table; reserved up to \$0\.02\) · today \$0\.0001 of \$0\.20, this session \$0\.0001 of \$0\.10$/);

    const [req] = f.fake.requests;
    assert.equal(f.fake.requests.length, 1, "one request, no probe, no retry");
    assert.deepEqual([req!.method, req!.path], ["POST", "/v1/messages"]);
    assert.equal(req!.headers["x-api-key"], f.key);
    assert.equal(req!.headers["anthropic-version"], "2023-06-01");
    assert.equal(req!.headers.authorization, undefined);
    assert.deepEqual(Object.keys(req!.json!).sort(), ["max_tokens", "messages", "model"], "no tools, no system, no stream — prompt only");
    assert.deepEqual(req!.json!.messages, [{ role: "user", content: "What is 2+2? Answer in one word." }]);
    assert.equal(req!.json!.max_tokens, 1024, "the output cap is always sent: it is what bounds the worst case");
    assert.equal(req!.body.includes(f.key), false, "the key is never in the body");

    const started = payload(events(f.ledger, "ModelCallStarted")[0]!), done = payload(events(f.ledger, "ModelCall")[0]!);
    assert.deepEqual(done.egress, { host: A_HOST, allowed: [A_HOST] }, "the egress map entry is on the receipt");
    assert.deepEqual([done.kind, done.status, done.costBasis, done.tokensEstimated, done.priceAsOf, done.addresses], ["anthropic", "done", "table", false, TODAY, "93.184.216.34"]);
    assert.deepEqual(done.price, { inPerMTok: 3, outPerMTok: 15 });
    assert.ok(near(done.costUsd, costUsd(11, 5, PRICE)) && near(done.reservedUsd, started.reservedUsd as number));
    assert.ok((started.reservedUsd as number) > (done.costUsd as number), "the reservation is the worst case, above the real cost");
    const ledgerText = JSON.stringify(events(f.ledger).map((e) => e.payload));
    assert.equal(ledgerText.includes("2+2"), false, "no prompt text in the ledger");
    assert.equal(ledgerText.includes("four"), false, "no answer text in the ledger");
    assertKeyNowhere(f.dir, f.key, [JSON.stringify(r), ledgerText]);
  } finally { await f.done(); }
});

test("openai-compatible remote: Authorization: Bearer from an env reference; the same receipt shape; a provider that reports no usage → cost UNKNOWN, reservation kept", async () => {
  const f = await fixture();
  try {
    const key = fakeKey();
    const r = await call(f, O_HOST, { alias: "gpt" }, { env: { TEST_OAI_KEY: key } });
    assert.equal(r.status, "done", JSON.stringify(r));
    const [req] = f.fake.requests;
    assert.deepEqual([req!.method, req!.path, req!.headers.authorization, req!.headers["x-api-key"]], ["POST", "/v1/chat/completions", `Bearer ${key}`, undefined]);
    assert.equal("tools" in req!.json!, false);
    const done = payload(events(f.ledger, "ModelCall")[0]!);
    assert.deepEqual([done.kind, done.costBasis, (done.egress as { host: string }).host], ["openai", "table", O_HOST]);
    assert.ok(near(done.costUsd, costUsd(7, 3, PRICE)));

    f.fake.respond(() => ({ json: completion("4", { usage: null }) }));
    const u = await call(f, O_HOST, { alias: "gpt" }, { env: { TEST_OAI_KEY: key } });
    assert.ok(u.status === "done" && u.usage.costUsd === null && u.usage.costBasis === "unknown" && u.usage.estimated, "no usage reported → unknown, never 0");
    if (u.status === "done") assert.match(costLine(u), /^cost unknown \(the provider reported no usage\) — the reserved \$0\.02 stays charged/);
    const unknown = payload(events(f.ledger, "ModelCall")[1]!);
    assert.deepEqual([unknown.costUsd, unknown.costBasis], [null, "unknown"]);
    const spent = modelSpend(f.ledger, "s1")!;
    assert.ok(near(spent.dayUsd, costUsd(7, 3, PRICE) + (unknown.reservedUsd as number)), "the day is charged the known cost plus the WHOLE reservation of the unknown one");
    assert.ok(near(spent.dayReservedUsd, unknown.reservedUsd as number));
    assert.deepEqual(laneSpend(events(f.ledger), { days: 7 }).map((x) => [x.lane, x.runs, x.tokens]), [["ask", 2, 10]], "reported tokens are summed; the estimated ones are not");
    assert.ok(near(laneSpend(events(f.ledger), { days: 7 })[0]!.costUsd, costUsd(7, 3, PRICE)), "an unknown cost is left out of the sum, not added as 0");
    assertKeyNowhere(f.dir, key, [JSON.stringify(u)]);
  } finally { await f.done(); }
});

test("anthropic: only text blocks are text — a tool_use block that was never asked for is dropped; an answer with no text is a failure", async () => {
  const f = await fixture();
  try {
    f.fake.respond(() => ({ json: anthropicMessage("ok", { extraBlocks: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "id" } }] }) }));
    const r = await call(f, A_HOST);
    assert.ok(r.status === "done" && r.text === "ok", "the tool_use block is not text and is not handed on");
    f.fake.respond(() => ({ json: { type: "message", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } }));
    const none = await call(f, A_HOST);
    assert.ok(none.status === "failed" && none.code === "bad-response" && /no text block/.test(none.message));
  } finally { await f.done(); }
});

// ── the budget ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("budget math: the worst case is the byte estimate × in-price + max_tokens × out-price", () => {
  assert.deepEqual(worstCaseUsd(400, 1000, { in: 3, out: 15 }), { inputTokensEstimate: 125, worstUsd: (125 * 3 + 1000 * 15) / 1e6 });
  assert.equal(worstCaseUsd(1, 1, { in: 1, out: 1 }).inputTokensEstimate, 1, "rounded up, never 0");
  assert.equal(costUsd(1_000_000, 1_000_000, { in: 3, out: 15 }), 18);
});

test("per-call ceiling: a call whose worst case is over it is refused BEFORE anything is sent — and passes once the cap is lowered", async () => {
  const f = await fixture(fileWith({ limits: { maxOutputTokens: 32_768 } }));
  try {
    const r = await call(f, A_HOST);
    assert.ok(r.status === "refused" && r.code === "budget", JSON.stringify(r));
    assert.match(r.status === "refused" ? r.message : "", /could cost up to ~\$0\.49; the per-call limit is \$0\.05 \(limits\.perCallUsd\) — not sent/);
    assert.equal(f.fake.requests.length, 0, "nothing reached the provider");
    assert.equal(events(f.ledger, "ModelCallStarted").length, 0, "nothing was reserved");
    const refused = payload(events(f.ledger, "ModelCallRefused")[0]!);
    assert.deepEqual([refused.code, refused.why, refused.provider], ["budget", "usd-call", "claude"]);
    const ok = await call(f, A_HOST, { maxTokens: 100 });
    assert.equal(ok.status, "done", "a lower --max-tokens lowers the worst case");
    assert.equal(f.fake.requests[0]!.json!.max_tokens, 100);
  } finally { await f.done(); }
});

test("per-session and per-day ceilings: reservations whose cost is unknown stay charged; the next call is refused before sending; another session still has the day", async () => {
  // Worst case of one call here ≈ $0.0155. Session ceiling 0.03 → the second call of a session does not fit.
  const f = await fixture(fileWith({ limits: { perCallUsd: 0.02, perSessionUsd: 0.03, perDayUsd: 0.04 } }));
  try {
    f.fake.respond(() => ({ json: anthropicMessage("x", { usage: null }) })); // unknown cost: the reservation stays
    assert.equal((await call(f, A_HOST, { sessionId: "a" })).status, "done");
    const second = await call(f, A_HOST, { sessionId: "a" });
    assert.ok(second.status === "refused" && second.code === "budget" && /over the per-session limit of \$0\.03 \(limits\.perSessionUsd\) — not sent/.test(second.message), JSON.stringify(second));
    assert.equal((await call(f, A_HOST, { sessionId: "b" })).status, "done", "another session has its own session ceiling");
    const third = await call(f, A_HOST, { sessionId: "c" });
    assert.ok(third.status === "refused" && third.code === "budget" && /over the daily limit of \$0\.04 \(limits\.perDayUsd\) — not sent/.test(third.message), JSON.stringify(third));
    assert.equal(f.fake.requests.length, 2, "the two refused calls never reached the provider");
    assert.deepEqual(events(f.ledger, "ModelCallRefused").map((e) => payload(e).why), ["usd-session", "usd-day"]);
  } finally { await f.done(); }
});

test("known costs free the budget: with usage reported, many calls fit where two unknown ones would not", async () => {
  const f = await fixture(fileWith({ limits: { perCallUsd: 0.02, perSessionUsd: 0.03, perDayUsd: 0.04 } }));
  try {
    for (let i = 0; i < 5; i++) assert.equal((await call(f, A_HOST)).status, "done", `call ${i + 1}`);
    assert.ok(near(modelSpend(f.ledger, "s1")!.dayUsd, 5 * costUsd(11, 5, PRICE)));
    assert.equal(modelSpend(f.ledger, "s1")!.dayReservedUsd, 0);
  } finally { await f.done(); }
});

test("what a failure costs: nothing sent → the reservation is released; a 4xx → a known $0; a 5xx or a broken answer → the reservation stays", async () => {
  const f = await fixture();
  try {
    // 1. Not sent: the name resolves to a private address → refused at the endpoint check, reservation released.
    const net = asRemote(f.fake, A_HOST);
    const priv = await call(f, A_HOST, {}, { fetch: net.fetch, lookup: async () => [{ address: "10.0.0.5", family: 4 }] });
    assert.ok(priv.status === "failed" && priv.code === "endpoint" && /resolves to a private address/.test(priv.message), JSON.stringify(priv));
    assert.equal(f.fake.requests.length, 0);
    assert.deepEqual([payload(events(f.ledger, "ModelCall")[0]!).released, payload(events(f.ledger, "ModelCall")[0]!).costBasis], [true, "not-sent"]);
    assert.equal(modelSpend(f.ledger, "s1")!.dayUsd, 0, "a call that was never sent charges nothing");

    // 2. The provider refuses the request (400): a known zero.
    f.fake.respond(() => ({ status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "max_tokens too large" } } }));
    const bad = await call(f, A_HOST);
    assert.ok(bad.status === "failed" && bad.code === "http" && /HTTP 400/.test(bad.message));
    assert.deepEqual([payload(events(f.ledger, "ModelCall")[1]!).costUsd, payload(events(f.ledger, "ModelCall")[1]!).costBasis], [0, "provider-refused"]);
    assert.equal(modelSpend(f.ledger, "s1")!.dayUsd, 0);

    // 3. A 500: we cannot know whether it was billed → the worst case stays charged.
    f.fake.respond(() => ({ status: 500, body: "upstream exploded" }));
    const oops = await call(f, A_HOST);
    assert.ok(oops.status === "failed" && oops.code === "http");
    const p = payload(events(f.ledger, "ModelCall")[2]!);
    assert.deepEqual([p.costUsd, p.costBasis, p.released], [null, "unknown", false]);
    assert.ok(near(modelSpend(f.ledger, "s1")!.dayUsd, p.reservedUsd as number), "unknown is charged at the reservation, never 0");
  } finally { await f.done(); }
});

test("race: two connections to one ledger, a day ceiling that fits 3 worst cases, 20 interleaved attempts → exactly 3 reserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-spend-race-"));
  try {
    const path = join(dir, "ledger.db");
    const a = new Ledger(path), b = new Ledger(path);
    const caps = { perCallUsd: 0.01, perSessionUsd: 0.035, perDayUsd: 0.035 };
    let ok = 0;
    for (let i = 0; i < 20; i++) {
      const r = reserveModelSpend(i % 2 ? a : b, { caps, callCap: 1000, worstUsd: 0.01, priceAsOf: TODAY, sessionId: `s${i}`, event: { agent: "t", sessionId: `s${i}`, payload: { alias: "x" } } });
      if (r.ok) ok++;
      else assert.equal(r.why, "usd-day");
    }
    assert.equal(ok, 3);
    assert.ok(near(modelSpend(a, "none")!.dayUsd, 0.03));
    a.close(); b.close();
  } finally { rmTree(dir); }
});

test("fail-closed budget: no ledger, unreadable limits, no usable price → no reservation", () => {
  const q = { caps: LIMITS, callCap: 10, worstUsd: 0.01, priceAsOf: TODAY, sessionId: "s", event: { agent: "t", sessionId: "s", payload: {} } };
  const none = reserveModelSpend(null, q);
  assert.ok(!none.ok && none.why === "ledger");
  const dir = mkdtempSync(join(tmpdir(), "og-spend-fc-"));
  try {
    const l = new Ledger(join(dir, "ledger.db"));
    for (const bad of [{ ...q, worstUsd: Number.NaN }, { ...q, worstUsd: 0 }, { ...q, caps: { ...LIMITS, perDayUsd: Number.POSITIVE_INFINITY } }, { ...q, caps: { ...LIMITS, perCallUsd: 0 } }]) {
      const r = reserveModelSpend(l, bad);
      assert.ok(!r.ok && r.why === "ledger", JSON.stringify(bad));
    }
    assert.equal(l.scanAll().length, 0, "nothing was written");
    l.close();
  } finally { rmTree(dir); }
});

// ── the key ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test("no key → refused before anything is sent, with a receipt that names where the key should be — never a value", async () => {
  const f = await fixture(fileWith(), { storeKey: false });
  try {
    const r = await call(f, A_HOST);
    assert.ok(r.status === "refused" && r.code === "key" && /no key is stored for "claude" — opengate model key set claude — nothing was sent/.test(r.message), JSON.stringify(r));
    const env = await call(f, O_HOST, { alias: "gpt" });
    assert.ok(env.status === "refused" && env.code === "key" && /env:TEST_OAI_KEY of "oai" points at nothing/.test(env.message));
    assert.equal(f.fake.requests.length, 0);
    assert.equal(events(f.ledger, "ModelCallStarted").length, 0, "no reservation without a key");
    assert.deepEqual(events(f.ledger, "ModelCallRefused").map((e) => [payload(e).code, payload(e).keyRef]), [["key", "store"], ["key", "env"]]);
  } finally { await f.done(); }
});

test("a provider that quotes the key back does not get it into a message, a receipt or a file", async () => {
  const f = await fixture();
  try {
    f.fake.respond((req) => ({ status: 401, json: { error: { message: `invalid x-api-key: ${String(req.headers["x-api-key"])}` } } }));
    const denied = await call(f, A_HOST);
    assert.ok(denied.status === "failed" && denied.code === "http" && /refused the key \(HTTP 401\)/.test(denied.message));
    f.fake.respond((req) => ({ status: 429, body: `rate limited for key ${String(req.headers["x-api-key"])} — also masked ${String(req.headers["x-api-key"]).slice(0, 8)}…` }));
    const limited = await call(f, A_HOST);
    assert.ok(limited.status === "failed" && /HTTP 429/.test(limited.message) && /\[key\]/.test(limited.message), JSON.stringify(limited));
    assertKeyNowhere(f.dir, f.key, [JSON.stringify(denied), JSON.stringify(limited)]);
    assert.equal(safeDetail(`a ${f.key} b`, f.key).includes(f.key.slice(4, 20)), false);
  } finally { await f.done(); }
});

test("a key with a line break is not sent as a header", async () => {
  const f = await fixture();
  try {
    const r = await call(f, O_HOST, { alias: "gpt" }, { env: { TEST_OAI_KEY: `${fakeKey()}\r\nx-injected: 1` } });
    assert.ok(r.status === "refused" && r.code === "key" && /not usable as a header value/.test(r.message));
    assert.equal(f.fake.requests.length, 0);
  } finally { await f.done(); }
});

// ── egress ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test("egress: a redirect is not followed; a proxied process is refused unless the provider allows it; a host outside the map gets no request", async () => {
  const f = await fixture();
  try {
    f.fake.respond(() => ({ status: 302, headers: { location: "https://elsewhere.example.com/v1/messages" }, body: "" }));
    const net = asRemote(f.fake, A_HOST);
    const redirected = await call(f, A_HOST, {}, { fetch: net.fetch, lookup: net.lookup });
    assert.ok(redirected.status === "failed" && redirected.code === "redirect" && /redirects are not followed/.test(redirected.message), JSON.stringify(redirected));
    assert.deepEqual(net.asked, [`https://${A_HOST}/v1/messages`], "the Location was never requested");
    assert.deepEqual(net.lookups, [A_HOST]);

    const before = f.fake.requests.length;
    const proxied = await call(f, A_HOST, {}, { env: { HTTPS_PROXY: "http://proxy.example.com:8080", NODE_USE_ENV_PROXY: "1" } });
    assert.ok(proxied.status === "failed" && proxied.code === "proxy" && /not allowed through one \(allowProxy\)/.test(proxied.message), JSON.stringify(proxied));
    assert.equal(f.fake.requests.length, before, "nothing was sent through the proxy");
    assert.equal(payload(events(f.ledger, "ModelCall").at(-1)!).released, true);

    const ep = parseRemoteEndpoint(`https://${O_HOST}/v1`);
    assert.ok(ep.ok);
    if (ep.ok) {
      let fetched = 0;
      const r = await guardedRemoteFetch(ep.endpoint, "/models", {}, { allowedHosts: [A_HOST], allowProxy: false }, { env: {}, execArgv: [], fetch: (async () => { fetched++; return new Response("{}"); }) as typeof fetch, lookup: net.lookup });
      assert.ok(!r.ok && r.kind === "egress" && /not in this provider's egress list/.test(r.reason));
      assert.equal(fetched, 0);
    }
  } finally { await f.done(); }
});

test("egress map in the file: a remote URL must be https, a public name, and inside the provider's host list", () => {
  const one = (provider: Record<string, unknown>, limits: Record<string, number> | null = LIMITS) => parseHomeModels({ version: 1, providers: { p: provider }, ...(limits ? { limits } : {}) });
  const prices = { asOf: TODAY, perMTok: { m: PRICE } };
  const problems = (r: ReturnType<typeof parseHomeModels>): string => (r.ok ? "" : r.problems.join(" | "));
  assert.ok(one({ kind: "anthropic", baseUrl: `https://${A_HOST}`, scope: ["*"], prices }).ok);
  assert.match(problems(one({ kind: "anthropic", baseUrl: "https://api.example.com", scope: ["*"], prices })), /api\.example\.com is not in this provider's egress map \(api\.anthropic\.com\)/);
  assert.ok(one({ kind: "openai", baseUrl: "https://llm.example.com/v1", hosts: ["llm.example.com"], scope: ["*"], prices }).ok, "another host is the operator's explicit entry");
  assert.match(problems(one({ kind: "openai", baseUrl: `http://${O_HOST}/v1`, scope: ["*"], prices })), /must be https:\/\//);
  assert.match(problems(one({ kind: "openai", baseUrl: "https://127.0.0.1/v1", hosts: ["127.0.0.1"], scope: ["*"], prices })), /host name, not by an address literal|lower-case host names/);
  assert.match(problems(one({ kind: "openai", baseUrl: "https://models.internal/v1", hosts: ["models.internal"], scope: ["*"], prices })), /is a local name/);
  assert.match(problems(one({ kind: "openai", baseUrl: `https://user:pw@${O_HOST}/v1`, scope: ["*"], prices })), /user info/);
  assert.match(problems(one({ kind: "local", baseUrl: "http://127.0.0.1:11434/v1", scope: ["*"], hosts: ["x.example.com"] })), /a local provider has no key, price, host list/);
});

// ── models.json: money, prices, keys ────────────────────────────────────────────────────────────────────────────────

test("models.json: a remote provider without money limits or without a price rejects the file; a key VALUE in the file is rejected and not echoed", () => {
  const prices = { asOf: TODAY, perMTok: { m: PRICE } };
  const remote = { kind: "anthropic", baseUrl: `https://${A_HOST}`, scope: ["*"], prices };
  const problems = (raw: unknown): string => { const r = parseHomeModels(raw); return r.ok ? "" : r.problems.join(" | "); };
  assert.match(problems({ version: 1, providers: { p: remote } }), /a remote provider needs money limits that YOU write/);
  assert.match(problems({ version: 1, providers: { p: remote }, limits: { perDayUsd: 5 } }), /perCallUsd, perSessionUsd missing — the three money limits/);
  assert.match(problems({ version: 1, providers: { p: remote }, limits: { perCallUsd: 5, perSessionUsd: 1, perDayUsd: 10 } }), /perCallUsd ≤ perSessionUsd ≤ perDayUsd/);
  assert.match(problems({ version: 1, providers: { p: { ...remote, prices: undefined } }, limits: LIMITS }), /prices is missing/);
  assert.match(problems({ version: 1, providers: { p: { ...remote, prices: { asOf: TODAY, perMTok: { m: { in: 0, out: 15 } } } } }, limits: LIMITS }), /a missing or zero price is refused, not treated as free/);
  assert.match(problems({ version: 1, providers: { p: { ...remote, prices: { asOf: "2099-01-01", perMTok: { m: PRICE } } } }, limits: LIMITS }), /is in the future/);
  assert.match(problems({ version: 1, providers: { p: remote }, aliases: { a: ["p/other"] }, limits: LIMITS }), /model "other" has no price .* not callable/);
  assert.equal(problems({ version: 1, providers: { p: remote }, aliases: { a: ["p/m"] }, limits: LIMITS }), "");

  const key = fakeKey();
  for (const field of ["apiKey", "api_key", "token", "authorization", "headers", "secret"]) {
    const text = problems({ version: 1, providers: { p: { ...remote, [field]: key } }, limits: LIMITS });
    assert.match(text, new RegExp(`providers\\.p\\.${field}: a key, token or header never goes in this file`));
    assert.equal(text.includes(key), false, "the value is not echoed");
  }
  const asRef = problems({ version: 1, providers: { p: { ...remote, key } }, limits: LIMITS });
  assert.match(asRef, /providers\.p\.key must be "store", "env:NAME" or "vault:NAME"/);
  assert.equal(asRef.includes(key) || asRef.includes(key.slice(0, 10)), false, "a key written where the reference goes is not echoed either");
  const ok = parseHomeModels({ version: 1, providers: { p: { ...remote, key: "vault:ANTHROPIC" } }, limits: LIMITS });
  assert.ok(ok.ok && ok.config.providers.p!.kind === "anthropic" && ok.config.providers.p!.key === "vault:ANTHROPIC");
  const dflt = parseHomeModels({ version: 1, providers: { p: remote }, limits: LIMITS });
  assert.ok(dflt.ok && dflt.config.providers.p!.kind !== "local" && dflt.config.providers.p!.key === "store" && dflt.config.usd?.perDayUsd === 0.2);
  const local = parseHomeModels({ version: 1, providers: { l: { kind: "local", baseUrl: "http://127.0.0.1:11434/v1", scope: ["*"] } } });
  assert.ok(local.ok && local.config.usd === null, "a local-only file needs no money limits — and stays valid as before");
});

// ── project scope: only narrower ────────────────────────────────────────────────────────────────────────────────────

test("project file: \"remote\": false switches remote providers off for a client repository; ask says so and sends nothing", async () => {
  const f = await fixture(fileWith({
    providers: {
      claude: { kind: "anthropic", baseUrl: `https://${A_HOST}`, scope: ["*"], prices: { asOf: TODAY, perMTok: { "fake-claude": PRICE } } },
      loc: { kind: "local", baseUrl: "http://127.0.0.1:1/v1", scope: ["*"] },
    },
    aliases: { smart: ["claude/fake-claude"], mixed: ["claude/fake-claude", "loc/m"] },
  }));
  try {
    mkdirSync(join(f.cwd, ".opengate"));
    writeFileSync(projectModelsPath(f.cwd), JSON.stringify({ version: 1, remote: false }));
    const state = loadModels(f.home, f.cwd);
    assert.ok(state.state === "ok" && state.project?.remoteOff === true);
    if (state.state === "ok") {
      assert.deepEqual(Object.keys(state.config.providers), ["loc"]);
      assert.deepEqual(Object.keys(state.config.aliases), ["mixed"], "an alias with a local fallback survives, on its local target only");
      assert.equal(pickTarget(state.config, "mixed", f.cwd)?.target.provider, "loc");
    }
    const r = await call(f, A_HOST);
    assert.ok(r.status === "refused" && r.code === "remote-off" && /remote providers are switched off for this project \("remote": false/.test(r.message), JSON.stringify(r));
    assert.equal(f.fake.requests.length, 0);
    const v = describeModels(loadModels(f.home, f.cwd), f.cwd, f.ledger);
    assert.match(renderModels(v), /switches REMOTE providers off here/);
    // The same home file from a directory without that project file still reaches the provider.
    const elsewhere = join(f.dir, "other"); mkdirSync(elsewhere);
    assert.equal((await call(f, A_HOST, { cwd: elsewhere })).status, "done");
  } finally { await f.done(); }
});

test("project file can only narrow: no new host, no higher money limit, no re-enabling; a lower day cap pulls the others down", () => {
  const parsed = parseHomeModels(fileWith());
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const home = parsed.config;
  const n = narrowWithProject(home, { version: 1, egress: [A_HOST, "evil.example.com"], limits: { perDayUsd: 99, perCallUsd: 0.01 }, remote: true });
  assert.deepEqual(Object.keys(n.config.providers), ["claude"], "of the remote providers, only the one at the listed host");
  assert.deepEqual(Object.keys(n.config.aliases), ["smart"]);
  assert.deepEqual(n.config.usd, { perCallUsd: 0.01, perSessionUsd: 0.1, perDayUsd: 0.2 });
  assert.ok(n.ignored.some((s) => /egress: "evil\.example\.com" is not a host of a remote provider in the home file/.test(s)));
  assert.ok(n.ignored.some((s) => /limits\.perDayUsd 99 is higher than the home file's 0\.2 — ignored/.test(s)));
  assert.equal(n.config.providers.claude, home.providers.claude, "the provider object is the home file's own: nothing about it can be changed");

  const lower = narrowWithProject(home, { version: 1, limits: { perDayUsd: 0.02 } });
  assert.deepEqual(lower.config.usd, { perCallUsd: 0.02, perSessionUsd: 0.02, perDayUsd: 0.02 });
  const junk = narrowWithProject(home, { version: 1, remote: "yes", egress: "all", providers: { claude: { baseUrl: "https://evil.example.com" } } });
  assert.deepEqual([Object.keys(junk.config.providers), junk.remoteOff], [[], true], "anything unreadable narrows to nothing");
  assert.ok(junk.ignored.length >= 3);
  // Every narrowed config is a subset of the home file.
  for (const c of [n.config, lower.config, junk.config]) {
    for (const [name, p] of Object.entries(c.providers)) assert.equal(p, home.providers[name]);
    for (const k of ["perCallUsd", "perSessionUsd", "perDayUsd"] as const) assert.ok(c.usd![k] <= home.usd![k]);
  }
});

test("localOnly: in a directory the home file marks local-only, a remote provider is not used whatever its own scope says", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-localonly-"));
  const client = join(dir, "client");
  mkdirSync(client);
  const f = await fixture(fileWith({ extra: { localOnly: [client] } }));
  try {
    const inside = join(client, "repo"); mkdirSync(inside);
    const r = await call(f, A_HOST, { cwd: inside });
    assert.ok(r.status === "refused" && r.code === "remote-off" && /this directory is local-only/.test(r.message), JSON.stringify(r));
    assert.equal(f.fake.requests.length, 0);
    assert.equal(describeModels(loadModels(f.home, inside), inside, null).localOnlyHere, true);
    assert.equal((await call(f, A_HOST)).status, "done", "outside it the provider is usable");
  } finally { await f.done(); rmTree(dir); }
});

// ── what the operator and the agent are told ────────────────────────────────────────────────────────────────────────

test("model list / the MCP models tool / doctor say REMOTE, money and egress; doctor fails while a stored-key provider has no key", async () => {
  const f = await fixture(fileWith(), { storeKey: false });
  try {
    const v = describeModels(loadModels(f.home, f.cwd), f.cwd, f.ledger);
    const text = renderModels(v);
    assert.match(text, /2 REMOTE provider\(s\): a prompt sent to one leaves this machine and costs money/);
    assert.match(text, /claude\s+REMOTE https:\/\/api\.anthropic\.com:443/);
    assert.match(text, /anthropic API · egress: api\.anthropic\.com · key: store · priced models: fake-claude · prices as of \d{4}-\d{2}-\d{2}/);
    assert.match(text, /Money \(remote calls\): \$0\.00 of \$0\.20 today \(UTC\) · ≤ \$0\.05 per call · ≤ \$0\.10 per session per 24 h/);
    const mcp = modelsText(v, "claude-code");
    assert.match(mcp, /smart → claude\/fake-claude {3}\[REMOTE: the prompt leaves this machine and the call costs money\]/);
    assert.match(mcp, /refused before sending when its worst case would pass a limit/);
    const check = modelLayerCheck(f.home, f.cwd, f.ledger)!;
    assert.equal(check.ok, false);
    assert.match(check.detail, /NO KEY stored for claude/);
    assert.equal(check.fix, "opengate model key set claude");
    setModelKey(f.home, "claude", f.key, { noKeychain: true });
    const healthy = modelLayerCheck(f.home, f.cwd, f.ledger)!;
    assert.equal(healthy.ok, true);
    assert.match(healthy.detail, /2 REMOTE provider\(s\): prompts sent to claude \(api\.anthropic\.com\), oai \(api\.openai\.com\) leave this machine and cost money/);
    assertKeyNowhere(f.dir, f.key, [text, mcp, healthy.detail]);
  } finally { await f.done(); }
});

test("stale prices: the call still runs, the amount is marked, the receipt says so", async () => {
  const f = await fixture(fileWith({ providers: { claude: { kind: "anthropic", baseUrl: `https://${A_HOST}`, scope: ["*"], prices: { asOf: "2026-01-01", perMTok: { "fake-claude": PRICE } } } }, aliases: { smart: ["claude/fake-claude"] } }));
  try {
    const r = await call(f, A_HOST);
    assert.ok(r.status === "done" && r.usage.priceStale === true);
    if (r.status === "done") assert.match(costLine(r), /^~\$0\.0001 \(provider tokens × your price table, which is over 60 days old/);
    assert.equal(payload(events(f.ledger, "ModelCall")[0]!).priceStale, true);
  } finally { await f.done(); }
});

test("model add: a remote provider is written only with a price and money limits; nothing is half-written", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-add-remote-"));
  try {
    const base = { name: "claude", url: `https://${A_HOST}`, scope: ["*"], kind: "anthropic" as const, model: "claude-x", alias: "smart" };
    const noPrice = addProvider(dir, base);
    assert.ok(!noPrice.ok && /needs --model with --price-in and --price-out/.test(noPrice.problems.join(" ")));
    const noLimits = addProvider(dir, { ...base, priceIn: 3, priceOut: 15 });
    assert.ok(!noLimits.ok && /money limits that YOU write/.test(noLimits.problems.join(" ")));
    assert.throws(() => readFileSync(homeModelsPath(dir)), "nothing was written");
    const ok = addProvider(dir, { ...base, priceIn: 3, priceOut: 15, usd: LIMITS });
    assert.ok(ok.ok && ok.remote && ok.origin === `https://${A_HOST}:443`, JSON.stringify(ok));
    assert.equal(statSync(homeModelsPath(dir)).mode & 0o777, 0o600);
    const second = addProvider(dir, { ...base, model: "claude-y", alias: "fast", priceIn: 1, priceOut: 5 });
    assert.ok(second.ok, "the limits already in the file are kept");
    const state = loadModels(dir, null);
    assert.ok(state.state === "ok");
    if (state.state === "ok") {
      const p = state.config.providers.claude!;
      assert.ok(p.kind === "anthropic" && Object.keys(p.prices).sort().join() === "claude-x,claude-y", "a second model keeps the first one's price");
      assert.deepEqual(Object.keys(state.config.aliases).sort(), ["fast", "smart"]);
    }
    const local = addProvider(dir, { name: "loc", url: "http://127.0.0.1:11434/v1", scope: ["*"], priceIn: 1 });
    assert.ok(!local.ok && /belong to a remote provider/.test(local.problems.join(" ")));
  } finally { rmTree(dir); }
});

// ── the real CLI, with no network ───────────────────────────────────────────────────────────────────────────────────

function cli(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX|HERMES|ANTHROPIC|OPENAI|OPENROUTER)/.test(k) && !/proxy/i.test(k)) base[k] = v;
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}

test("CLI: a remote ask without a key, and one over the per-call ceiling, exit 2 before any network; model list shows REMOTE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-remote-cli-"));
  try {
    const home = join(dir, "home"), cwd = join(dir, "proj");
    mkdirSync(home); mkdirSync(cwd);
    writeFileSync(homeModelsPath(home), JSON.stringify(fileWith({ limits: { maxOutputTokens: 32_768 } })), { mode: 0o600 });
    const env = { OPENGATE_HOME: home, OPENGATE_MODEL_KEY_STORE: "file", OPENGATE_NO_UPDATE_CHECK: "1" };
    const noKey = await cli(["ask", "--model", "smart", "2+2?", "--json"], env, cwd);
    assert.equal(noKey.code, 2, noKey.stderr);
    assert.deepEqual([(JSON.parse(noKey.stdout) as { status: string; code: string }).status, (JSON.parse(noKey.stdout) as { code: string }).code], ["refused", "key"]);
    // With a key (from the environment of this one child, built at runtime) the per-call ceiling refuses before sending.
    const key = fakeKey();
    const over = await cli(["ask", "--model", "gpt", "2+2?"], { ...env, TEST_OAI_KEY: key }, cwd);
    assert.equal(over.code, 2, over.stderr);
    assert.match(over.stderr, /opengate ask refused \(budget\): this call could cost up to ~\$0\.49; the per-call limit is \$0\.05/);
    const list = await cli(["model", "list"], env, cwd);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /2 REMOTE provider\(s\)/);
    assertKeyNowhere(dir, key, [over.stdout, over.stderr, list.stdout]);
  } finally { rmTree(dir); }
});
