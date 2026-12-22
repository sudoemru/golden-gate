/**
 * The model carrier's egress contract (ADR-036 §5, T-27.2). Every refusal is checked against a REAL local HTTP server's
 * request counter: refused means the server never heard from us.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { classifyAddress, guardedLocalFetch, parseLocalEndpoint, proxyState, resolveLocalEndpoint, type LocalEndpoint, type Lookup } from "./endpoint.ts";

const ok = (url: string): LocalEndpoint => { const v = parseLocalEndpoint(url); if (!v.ok) throw new Error(`${url}: ${v.reason}`); return v.endpoint; };
const why = (url: unknown): string => { const v = parseLocalEndpoint(url); assert.equal(v.ok, false, `expected ${String(url)} to be refused`); return v.ok ? "" : v.reason; };

test("only a loopback http(s) URL is a local endpoint; the canonical address is what is judged", () => {
  assert.deepEqual(ok("http://127.0.0.1:11434/v1"), { origin: "http://127.0.0.1:11434", protocol: "http:", host: "127.0.0.1", port: 11434, basePath: "/v1" });
  assert.deepEqual(ok("http://localhost:1234"), { origin: "http://localhost:1234", protocol: "http:", host: "localhost", port: 1234, basePath: "" });
  assert.equal(ok("http://LOCALHOST:1234/v1/").origin, "http://localhost:1234");
  assert.equal(ok("http://[::1]:8080/v1").origin, "http://[::1]:8080");
  assert.equal(ok("http://127.8.9.10:9/").host, "127.8.9.10", "all of 127.0.0.0/8 is loopback");
  assert.equal(ok("https://127.0.0.1/v1").port, 443);
  assert.equal(ok("http://127.0.0.1/v1").port, 80);
  // Unusual spellings of 127.0.0.1 are canonicalised by the URL parser and judged as what they are.
  for (const spelled of ["http://2130706433:9/", "http://0x7f.1:9/", "http://127.1:9/", "http://0177.0.0.1:9/", "http://0x7f000001:9/"]) assert.equal(ok(spelled).host, "127.0.0.1", spelled);
  // …and the same spellings of a non-loopback address are refused as what THEY are.
  assert.match(why("http://167772165:9/"), /10\.0\.0\.5 is a private address/);
  assert.match(why("http://0xa9fea9fe/"), /169\.254\.169\.254 is a metadata address/);
  assert.match(why("http://0x0a.0.0.1/"), /is a private address/);
});

test("refused: remote hosts, look-alike names, user info, query, fragment, other schemes, odd characters", () => {
  const cases: Array<[unknown, RegExp]> = [
    ["https://api.openai.com/v1", /not a loopback host — this version has local providers only/],
    ["http://127.0.0.1.evil.example/v1", /not a loopback host/],
    ["http://localhost.evil.example/", /not a loopback host/],
    ["http://localhost./", /not a loopback host/],
    ["http://sub.localhost/", /not a loopback host/],
    ["http://evil.example#@127.0.0.1/", /fragment/],
    ["http://127.0.0.1@evil.example/", /user info|not a loopback/],
    ["http://user:pw@127.0.0.1:1/", /user info/],
    ["http://user@127.0.0.1:1/", /user info/],
    ["http://@127.0.0.1:1/", /user info/],
    ["http://127.0.0.1:1/v1?key=abc", /query string/],
    ["http://127.0.0.1:1/v1#frag", /fragment/],
    ["http://10.0.0.5:11434/", /private address, not loopback/],
    ["http://192.168.1.2/", /private address/],
    ["http://172.16.0.1/", /private address/],
    ["http://169.254.169.254/latest/meta-data", /metadata address/],
    ["http://169.254.1.1/", /link-local address/],
    ["http://100.64.0.1/", /cgnat address/],
    ["http://0.0.0.0:11434/", /unspecified address/],
    ["http://8.8.8.8/", /public address, not loopback/],
    ["http://[::]:1/", /unspecified address/],
    ["http://[fe80::1]:1/", /link-local address/],
    ["http://[fd00:ec2::254]/", /private address/],
    ["http://[2606:4700:4700::1111]/", /public address/],
    ["http://[::ffff:127.0.0.1]:1/", /write the loopback address as 127\.0\.0\.1 or \[::1\]/],
    ["http://[::ffff:10.0.0.1]:1/", /private address/],
    ["http://[0:0:0:0:0:0:0:1]:1/x/../y", /\. or \.\./],
    ["ftp://127.0.0.1/", /must be http:\/\/ or https:\/\//],
    ["file:///etc/passwd", /must be http/],
    ["127.0.0.1:11434", /must be http/],
    ["//127.0.0.1/", /must be http/],
    ["http:127.0.0.1", /must be http/],
    ["http://127.0.0.1:0/", /port/],
    ["http://127.0.0.1:99999/", /not a URL|port/],
    ["http://127.0.0.1:1/a/../b", /\. or \.\./],
    ["http://127.0.0.1:1/a//b", /empty segment/],
    ["http://127.0.0.1:1/ v1", /whitespace/],
    ["http://127.0.0.1:1/\tv1", /whitespace/],
    ["http://127.0.0.1\\@evil.example/", /backslash/],
    ["http://127.0.0.1:1/\u0000", /control character/],
    [` http://127.0.0.1:1/`, /whitespace/],
    ["", /URL string/], [null, /URL string/], [42, /URL string/], [{ href: "http://127.0.0.1" }, /URL string/],
    [`http://127.0.0.1:1/${"a".repeat(3000)}`, /too long/],
  ];
  for (const [url, reason] of cases) assert.match(why(url), reason, String(url).slice(0, 60));
});

test("classifyAddress: loopback, private, link-local, metadata, CGNAT, mapped and NAT64 forms — the ranges a remote rule must refuse", () => {
  const table: Array<[string, ReturnType<typeof classifyAddress>]> = [
    ["127.0.0.1", "loopback"], ["127.255.255.254", "loopback"], ["::1", "loopback"], ["0:0:0:0:0:0:0:1", "loopback"],
    ["10.0.0.1", "private"], ["172.16.0.1", "private"], ["172.31.255.255", "private"], ["192.168.0.1", "private"], ["fc00::1", "private"], ["fd12:3456::1", "private"], ["fec0::1", "private"],
    ["172.15.0.1", "public"], ["172.32.0.1", "public"], ["192.169.0.1", "public"], ["8.8.8.8", "public"], ["1.1.1.1", "public"], ["2606:4700:4700::1111", "public"],
    ["169.254.169.254", "metadata"], ["169.254.0.1", "link-local"], ["fe80::1", "link-local"], ["febf::1", "link-local"],
    ["100.64.0.1", "cgnat"], ["100.127.255.255", "cgnat"], ["100.63.0.1", "public"], ["100.128.0.1", "public"],
    ["0.0.0.0", "unspecified"], ["0.1.2.3", "unspecified"], ["::", "unspecified"],
    ["224.0.0.1", "multicast"], ["ff02::1", "multicast"], ["240.0.0.1", "reserved"], ["255.255.255.255", "reserved"],
    ["192.0.2.1", "reserved"], ["198.51.100.7", "reserved"], ["203.0.113.9", "reserved"], ["198.18.0.1", "reserved"], ["2001:db8::1", "reserved"],
    ["::ffff:127.0.0.1", "loopback"], ["::ffff:7f00:1", "loopback"], ["::ffff:10.0.0.1", "private"], ["::ffff:169.254.169.254", "metadata"], ["::ffff:8.8.8.8", "reserved"],
    ["::10.0.0.1", "private"], ["64:ff9b::a00:1", "private"], ["64:ff9b::7f00:1", "loopback"], ["64:ff9b::808:808", "reserved"],
    ["", "invalid"], ["localhost", "invalid"], ["127.1", "invalid"], ["2130706433", "invalid"], ["0x7f.0.0.1", "invalid"], ["127.0.0.01", "invalid"], ["256.0.0.1", "invalid"],
    ["1.2.3", "invalid"], ["fe80::1%eth0", "invalid"], ["::1::", "invalid"], ["[::1]", "invalid"], [" 127.0.0.1", "invalid"],
  ];
  for (const [ip, want] of table) assert.equal(classifyAddress(ip), want, ip);
  assert.equal(classifyAddress(undefined as unknown as string), "invalid");
});

test("a name is resolved here and EVERY answer must be loopback; the connection goes to the resolved literal", async () => {
  const ep = ok("http://localhost:11434/v1");
  const lookup = (answers: Array<{ address: string; family: number }>): Lookup => async () => answers;
  assert.deepEqual(await resolveLocalEndpoint(ep, lookup([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }])), { ok: true, address: "127.0.0.1", family: 4, connectOrigin: "http://127.0.0.1:11434" });
  assert.deepEqual(await resolveLocalEndpoint(ep, lookup([{ address: "::1", family: 6 }])), { ok: true, address: "::1", family: 6, connectOrigin: "http://[::1]:11434" });
  for (const [answers, reason] of [
    [[{ address: "10.0.0.5", family: 4 }], /resolves to a private address/],
    [[{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }], /resolves to a public address/],
    [[{ address: "169.254.169.254", family: 4 }], /resolves to a metadata address/],
    [[{ address: "not-an-ip", family: 4 }], /resolves to a invalid address/],
    [[], /resolved to nothing/],
  ] as Array<[Array<{ address: string; family: number }>, RegExp]>) {
    const r = await resolveLocalEndpoint(ep, lookup(answers));
    assert.ok(!r.ok && reason.test(r.reason), JSON.stringify(r));
  }
  const failing = await resolveLocalEndpoint(ep, async () => { throw new Error("ENOTFOUND"); });
  assert.ok(!failing.ok && /could not be resolved/.test(failing.reason));
  let asked = 0;
  const literal = await resolveLocalEndpoint(ok("http://127.0.0.1:5/"), async () => { asked++; return []; });
  assert.ok(literal.ok && literal.address === "127.0.0.1");
  assert.equal(asked, 0, "a literal address is never looked up");
});

test("proxy variables: reported by name; active only when this process would route fetch through them", () => {
  assert.deepEqual(proxyState({}, []), { vars: [], active: false });
  const secretish = ["http://user", "pw@proxy.example:3128"].join(":");
  assert.deepEqual(proxyState({ HTTP_PROXY: secretish, https_proxy: "http://p:1", NO_PROXY: "localhost" }, []), { vars: ["HTTP_PROXY", "https_proxy"], active: false });
  assert.equal(JSON.stringify(proxyState({ HTTP_PROXY: secretish }, [])).includes("pw@"), false, "names only: a proxy URL can carry credentials");
  assert.equal(proxyState({ ALL_PROXY: "socks5://p:1", NODE_USE_ENV_PROXY: "1" }, []).active, true);
  assert.equal(proxyState({ HTTPS_PROXY: "http://p:1" }, ["--use-env-proxy"]).active, true);
  assert.equal(proxyState({ HTTPS_PROXY: "http://p:1", NODE_OPTIONS: "--max-old-space-size=99 --use-env-proxy" }, []).active, true);
  assert.equal(proxyState({ NODE_USE_ENV_PROXY: "1" }, []).active, false, "the switch without a proxy variable routes nothing");
  assert.equal(proxyState({ HTTP_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "0" }, []).active, false);
});

// ── against real servers ────────────────────────────────────────────────────

type Counted = { server: Server; port: number; hits: string[]; close: () => Promise<void> };
async function serve(handler: (path: string) => { status: number; headers?: Record<string, string>; body?: string }): Promise<Counted> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} host=${req.headers.host}`);
    const r = handler(req.url ?? "");
    res.writeHead(r.status, r.headers ?? {});
    res.end(r.body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, port: (server.address() as AddressInfo).port, hits, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}

test("guardedLocalFetch reaches a loopback provider, by the resolved address, and reports origin and proxy variables", async () => {
  const s = await serve(() => ({ status: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}' }));
  try {
    const r = await guardedLocalFetch(ok(`http://localhost:${s.port}/v1`), "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, { env: { HTTPS_PROXY: "http://p:1" }, execArgv: [] });
    assert.ok(r.ok, JSON.stringify(r));
    if (r.ok) {
      assert.deepEqual(await r.response.json(), { ok: true });
      assert.equal(r.origin, `http://localhost:${s.port}`);
      assert.equal(r.address, "127.0.0.1");
      assert.deepEqual(r.proxyVars, ["HTTPS_PROXY"], "present but not active: recorded, not a refusal");
    }
    assert.deepEqual(s.hits, [`POST /v1/chat/completions host=127.0.0.1:${s.port}`], "connected to the address literal, not the name");
  } finally { await s.close(); }
});

test("REFUSED BEFORE ANY SOCKET: non-loopback resolution, an active proxy, a mutated endpoint, a path that is not plain — request counter 0", async () => {
  const s = await serve(() => ({ status: 200, body: "should never be read" }));
  try {
    const ep = ok(`http://localhost:${s.port}/v1`);
    let fetched = 0;
    const spy: typeof fetch = async (...a) => { fetched++; return fetch(...a); };
    const toPrivate: Lookup = async () => [{ address: "10.1.2.3", family: 4 }];
    const rebinding: Lookup = async () => [{ address: "127.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }];

    const a = await guardedLocalFetch(ep, "/models", {}, { fetch: spy, lookup: toPrivate, env: {}, execArgv: [] });
    assert.ok(!a.ok && a.kind === "endpoint" && /resolves to a private address/.test(a.reason));
    const b = await guardedLocalFetch(ep, "/models", {}, { fetch: spy, lookup: rebinding, env: {}, execArgv: [] });
    assert.ok(!b.ok && b.kind === "endpoint" && /metadata address/.test(b.reason));

    const proxied = await guardedLocalFetch(ep, "/models", {}, { fetch: spy, env: { HTTP_PROXY: "http://proxy.example:3128", NODE_USE_ENV_PROXY: "1" }, execArgv: [] });
    assert.ok(!proxied.ok && proxied.kind === "proxy" && /never proxied/.test(proxied.reason));
    if (!proxied.ok) assert.deepEqual(proxied.proxyVars, ["HTTP_PROXY"]);

    // An endpoint object that did not come out of parseLocalEndpoint (or was changed after) gets no socket.
    for (const forged of [
      { ...ep, origin: "http://10.0.0.5:11434" },
      { ...ep, origin: `http://evil.example:${s.port}` },
      { ...ep, origin: `http://user:pw@127.0.0.1:${s.port}` },
      { ...ep, basePath: "/v1?x=1" },
      { ...ep, basePath: "/../admin" },
      { ...ep, origin: "https://api.example.com" },
    ] as LocalEndpoint[]) {
      const r = await guardedLocalFetch(forged, "/models", {}, { fetch: spy, env: {}, execArgv: [] });
      assert.ok(!r.ok && r.kind === "endpoint", `${forged.origin}${forged.basePath}: ${JSON.stringify(r)}`);
    }
    for (const path of ["models", "/models?x=1", "/models#x", "/../models", "/a/../b", "//evil.example/x", "/a b", "/a\\b", "", "/", "/a/", "/%2e%2e/x", `/@evil.example`]) {
      const r = await guardedLocalFetch(ep, path, {}, { fetch: spy, env: {}, execArgv: [] });
      assert.ok(!r.ok && r.kind === "endpoint" && /not a plain path/.test(r.reason), `path ${JSON.stringify(path)}`);
    }
    assert.equal(fetched, 0, "fetch was never called");
    assert.deepEqual(s.hits, [], "the server never heard from us");
  } finally { await s.close(); }
});

test("a redirect is a refusal: the 3xx is not followed, the Location's server gets zero requests", async () => {
  const target = await serve(() => ({ status: 200, body: "the redirect target" }));
  const statuses = [301, 302, 303, 307, 308];
  let i = 0;
  const redirector = await serve(() => ({ status: statuses[i++ % statuses.length]!, headers: { location: `http://127.0.0.1:${target.port}/v1/steal` } }));
  try {
    const ep = ok(`http://127.0.0.1:${redirector.port}/v1`);
    for (const status of statuses) {
      const r = await guardedLocalFetch(ep, "/chat/completions", { method: "POST", body: "{}" }, { env: {}, execArgv: [] });
      assert.ok(!r.ok && r.kind === "redirect", JSON.stringify(r));
      if (!r.ok) assert.match(r.reason, new RegExp(`answered ${status} — redirects are not followed`));
    }
    assert.equal(redirector.hits.length, statuses.length);
    assert.deepEqual(target.hits, [], "the Location was never requested — not even one that points at loopback");
  } finally { await redirector.close(); await target.close(); }
});

test("network failures and timeouts are refusals with a fixed text (no address, no body leaks into the reason)", async () => {
  const s = await serve(() => ({ status: 200 }));
  const port = s.port;
  await s.close();
  const down = await guardedLocalFetch(ok(`http://127.0.0.1:${port}/v1`), "/models", {}, { env: {}, execArgv: [] });
  assert.deepEqual(down.ok ? null : [down.kind, down.reason], ["network", "the provider did not answer (connection failed)"]);

  const slow = createServer(() => { /* never answers */ });
  await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
  try {
    const r = await guardedLocalFetch(ok(`http://127.0.0.1:${(slow.address() as AddressInfo).port}/`), "/models", { signal: AbortSignal.timeout(150) }, { env: {}, execArgv: [] });
    assert.deepEqual(r.ok ? null : [r.kind, r.reason], ["network", "the request timed out"]);
  } finally { slow.closeAllConnections(); await new Promise<void>((done) => slow.close(() => done())); }
});

test("an error status is the caller's to read: 401 / 404 / 429 / 500 come back as responses, not followed anywhere", async () => {
  const codes = [401, 404, 429, 500];
  let i = 0;
  const s = await serve(() => ({ status: codes[i++]!, body: "nope" }));
  try {
    for (const code of codes) {
      const r = await guardedLocalFetch(ok(`http://127.0.0.1:${s.port}`), "/v1/models", {}, { env: {}, execArgv: [] });
      assert.ok(r.ok && r.response.status === code);
      if (r.ok) await r.response.text();
    }
  } finally { await s.close(); }
});
