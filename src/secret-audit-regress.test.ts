import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleApprovalRequest } from "./approval-web.ts";
import { csrfFor } from "./secret-request-web.ts";
import { createRequest, statusFor } from "./secret-request.ts";
import { Redactor, parseEnvSpec, secretExec, fillToStdin, variantsOf } from "./secret-exec.ts";
import { totp, totpSetup } from "./totp.ts";
import { rmTree } from "./fs.testkit.ts";
import type { VaultDeps } from "./vault.ts";
import { vaultGet } from "./vault.ts";

const VALUE = ["Zq7", "hunter2!Wm4#plain"].join("-");
const FAKE_TG = ["123", "FAKE"].join(":");

function fakeVault(home: string): VaultDeps & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const exec = (cmd: string, args: string[], input?: string): string => {
    const name = args[args.length - 1]!;
    if (args[0] === "store") { store.set(name, (input ?? "").replace(/\n$/, "")); return ""; }
    if (args[0] === "lookup") { if (!store.has(name)) throw new Error("not found"); return `${store.get(name)}\n`; }
    if (args[0] === "clear") { if (!store.delete(name)) throw new Error("not found"); return ""; }
    throw new Error(`unexpected ${cmd}`);
  };
  return { platform: "linux", hasBinary: (b) => b === "secret-tool", exec, indexPath: join(home, "vault-index.json"), vaultDir: join(home, "vault"), env: {}, store };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-audit-"));
  const home = join(dir, "home"); mkdirSync(home, { recursive: true });
  const vault = fakeVault(home);
  let t = 1_800_000_000_000;
  const deps = { home, now: () => t };
  const H = { host: "gate.example.net", origin: "https://gate.example.net" };
  const web = (method: string, path: string, body?: string, headers: Record<string, string> = H) =>
    handleApprovalRequest({ method, path, ...(body !== undefined ? { body } : {}), headers }, { ...deps, vault });
  const post = (link: string, fields: Record<string, string>, headers?: Record<string, string>) =>
    web("POST", `/s/${link}`, new URLSearchParams({ c: csrfFor(link, home), ...fields }).toString(), headers);
  const files = (): string => { const out: string[] = []; const w = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) w(p); else out.push(`${p}\n${readFileSync(p).toString("latin1")}`); } }; w(home); return out.join("\n"); };
  return { dir, home, vault, deps, web, post, files, advance: (ms: number) => { t += ms; }, cleanup: () => rmTree(dir) };
}

// ───────────────────────── redactor ─────────────────────────
test("R1 redactor: value split at every byte boundary, all variants, stays masked", () => {
  for (const v of [VALUE, "päss-wörd-日本語-🔑xyz"]) for (const needle of variantsOf(v)) {
    const text = `a ${needle} b`; const bytes = Buffer.from(text);
    for (let cut = 1; cut < bytes.length; cut++) {
      const r = new Redactor([{ name: "k", value: v }]);
      const out = r.push(bytes.subarray(0, cut)) + r.push(bytes.subarray(cut)) + r.flush();
      assert.ok(!out.includes(needle), `leak at cut ${cut} for ${needle}`);
    }
  }
});

test("R2 redactor: base64 wrapped at 76 cols (coreutils `base64` default) for a >57-byte value", () => {
  const v = "A".repeat(10) + "k3y-" + "x9Qz".repeat(15); // 74 bytes
  const b64 = Buffer.from(v).toString("base64").replace(/(.{76})/g, "$1\n");
  const out = Redactor.once([{ name: "k", value: v }], b64);
  const flat = out.replace(/\n/g, "");
  assert.ok(!flat.includes(Buffer.from(v).toString("base64").slice(0, 60)), "wrapped base64 of the value passes through unmasked");
});

test("R3 redactor: 4-char value — plain masked but its base64 form is not (MIN_ENCODED=6)", { todo: "documented limit, see docs/secret-intake.md (Honest limits)" }, () => {
  const v = "a1b2";
  const out = Redactor.once([{ name: "k", value: v }], `${Buffer.from(v).toString("base64")} ${Buffer.from(v).toString("base64url")}`);
  assert.ok(!out.includes("YTFiMg"), `base64 form leaked: ${out}`);
});

test("R3b redactor: 1-char value garbles unrelated output (masks everything containing it)", { todo: "documented limit, see docs/secret-intake.md (Honest limits)" }, () => {
  const out = Redactor.once([{ name: "k", value: "e" }], "hello there");
  assert.equal(out, "hello there", `output mangled: ${out}`);
});

test("R3c redactor: value that is a substring of its own mask is re-masked across chunks", () => {
  const r = new Redactor([{ name: "vaultvaultvault", value: "vault" }]);
  let o = "";
  for (const c of ["vault ", "vault ", "vault ", "tail text here"]) o += r.push(c);
  o += r.flush();
  assert.ok(!o.includes("[[vault"), o);
});

test("R4 redactor: base64 at three alignments with random prefix/suffix (fuzz)", () => {
  let seed = 7; const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const alpha = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=_-!#$%";
  for (let i = 0; i < 400; i++) {
    const len = 6 + rnd(40); const v = Array.from({ length: len }, () => alpha[rnd(alpha.length)]).join("");
    const pre = Buffer.from(Array.from({ length: rnd(3) }, () => 33 + rnd(90)));
    const suf = Buffer.from(Array.from({ length: rnd(5) }, () => 33 + rnd(90)));
    for (const enc of ["base64", "base64url"] as const) {
      const text = Buffer.concat([pre, Buffer.from(v), suf]).toString(enc);
      const out = Redactor.once([{ name: "k", value: v }], text);
      const core = Buffer.from(v).toString(enc).replace(/=+$/, "");
      const mid = core.slice(4, core.length - 4);
      if (mid.length >= 12) assert.ok(!out.includes(mid.slice(0, 12)), `${enc} leak len=${len} pre=${pre.length} suf=${suf.length}`);
    }
  }
});

test("R5 redactor: encodings NOT covered — lowercase %xx, \\uXXXX, \\/ , double-url, reversed", { todo: "documented limit, see docs/secret-intake.md (Honest limits)" }, () => {
  const v = "pä/ss wörd+Z9q!k";
  const forms: Record<string, string> = {
    lowerPercent: encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    pyJsonAscii: v.replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
    phpJsonSlash: JSON.stringify(v).slice(1, -1).replace(/\//g, "\\/"),
    doubleUrl: encodeURIComponent(encodeURIComponent(v)),
    reversed: [...v].reverse().join(""),
  };
  const missed: string[] = [];
  for (const [k, f] of Object.entries(forms)) if (Redactor.once([{ name: "k", value: v }], f) === f) missed.push(k);
  assert.deepEqual(missed, [], `unmasked forms: ${missed.join(",")}`);
});

test("R6 redactor: invalid UTF-8 bytes around the value", () => {
  const v = "Zq7-secretvalue";
  const r = new Redactor([{ name: "k", value: v }]);
  const out = r.push(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(v), Buffer.from([0x80])])) + r.flush();
  assert.ok(!out.includes(v));
});

// ───────────────────────── exec ─────────────────────────
const NODE = process.execPath;
function io(f: ReturnType<typeof fixture>, env: NodeJS.ProcessEnv = {}) {
  const o = { out: "", err: "" };
  return { o, io: { stdout: (s: string) => { o.out += s; }, stderr: (s: string) => { o.err += s; }, env: { PATH: process.env.PATH, ...env }, vault: f.vault, receipts: f.deps } };
}

test("X1a exec: env echoed to stdout+stderr masked; exit code passthrough", async () => {
  const f = fixture();
  try {
    f.vault.store.set("tok", VALUE);
    const a = io(f);
    const code = await secretExec(["T=vault:tok"], [NODE, "-e", "console.log(process.env.T);console.error(Buffer.from(process.env.T).toString('base64'));process.exit(7)"], a.io);
    assert.equal(code, 7); assert.ok(!a.o.out.includes(VALUE) && !a.o.err.includes("Wm4")); assert.match(a.o.out, /\[vault:tok\]/);
  } finally { f.cleanup(); }
});

test("X1b exec: death by signal reports 128+signo (shell convention), not constant 128", async () => {
  const f = fixture();
  try {
    f.vault.store.set("tok", VALUE);
    const b = io(f);
    const sig = await secretExec(["T=vault:tok"], [NODE, "-e", "process.kill(process.pid,'SIGKILL')"], b.io);
    assert.equal(sig, 137, `signal exit code is ${sig}`);
  } finally { f.cleanup(); }
});

test("X2 exec: child inherits the caller's whole env (gate/Telegram creds) — only requested var should be extra", async () => {
  const f = fixture();
  try {
    f.vault.store.set("tok", VALUE);
    const a = io(f, { OPENGATE_TG_TOKEN: FAKE_TG, OPENGATE_TG_CHAT: "42" });
    await secretExec(["T=vault:tok"], [NODE, "-e", "console.log(Object.keys(process.env).filter(k=>/OPENGATE/.test(k)).join(','))"], a.io);
    assert.equal(a.o.out.trim(), "", `child saw: ${a.o.out.trim()}`);
  } finally { f.cleanup(); }
});

test("X3 exec: no shell — metacharacters in argv are literal", async () => {
  const f = fixture();
  try {
    f.vault.store.set("tok", VALUE);
    const a = io(f);
    await secretExec(["T=vault:tok"], [NODE, "-e", "console.log(process.argv[1])", "$(id);`id`|cat&&echo pwn"], a.io);
    assert.equal(a.o.out.trim(), "$(id);`id`|cat&&echo pwn");
  } finally { f.cleanup(); }
});

test("X4 exec: parseEnvSpec rejects blocked vars and malformed forms", () => {
  for (const bad of ["PATH=vault:x", "path=vault:x", "LD_PRELOAD=vault:x", "NODE_OPTIONS=vault:x", "OPENGATE_HOME=vault:x", "KAPI_X=vault:x", "X=vault:../etc", "X=vault:a/b", "X=vault:", "X=vault:a b", "--env=X=vault:y", "1X=vault:y", "X=Y"]) assert.throws(() => parseEnvSpec(bad), undefined, bad);
});

test("X5 exec: reserved gate-credential names (opengate*/kapi*) are refused for request AND for exec injection", () => {
  assert.throws(() => parseEnvSpec("X=vault:opengate-approver-token"), undefined, "exec accepts gate-credential secret names (request refuses them)");
});

test("X6 exec: other loader/behaviour vars not on the blocklist accept a vault value", { todo: "documented limit, see docs/secret-intake.md (Honest limits)" }, () => {
  const open: string[] = [];
  for (const v of ["HOME", "GIT_SSH_COMMAND", "GIT_ASKPASS", "LOCPATH", "NODE_PATH", "PYTHONHOME", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "SSLKEYLOGFILE", "TMPDIR", "XDG_CONFIG_HOME"]) { try { parseEnvSpec(`${v}=vault:x`); open.push(v); } catch { /* blocked */ } }
  assert.deepEqual(open, [], `accepted: ${open.join(",")}`);
});

test("X7 fill stdin: echoed back is masked; receipts and files carry no value", async () => {
  const f = fixture();
  try {
    f.vault.store.set("pw", VALUE);
    const a = io(f);
    const code = await fillToStdin("pw", [NODE, "-e", "process.stdin.pipe(process.stdout)"], a.io);
    assert.equal(code, 0); assert.ok(!a.o.out.includes(VALUE)); assert.ok(!f.files().includes(VALUE));
  } finally { f.cleanup(); }
});

// ───────────────────────── web ─────────────────────────
test("W1 concurrent double submit: exactly one store", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const [a, b] = await Promise.all([f.post(link, { v: "one-one-one", v2: "one-one-one" }), f.post(link, { v: "two-two-two", v2: "two-two-two" })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 410]);
    assert.equal(f.vault.store.size, 1);
    assert.equal((await f.post(link, { v: "three", v2: "three" })).status, 410);
  } finally { f.cleanup(); }
});

test("W2 410 uniformity: unknown, used, expired all identical", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const { link: l2 } = createRequest({ name: "tok2" }, f.deps);
    await f.post(link, { v: "abcdefg", v2: "abcdefg" });
    f.advance(11 * 60_000);
    const used = await f.web("GET", `/s/${link}`), expired = await f.web("GET", `/s/${l2}`), unknown = await f.web("GET", `/s/${"0".repeat(32)}`);
    const postUsed = await f.post(link, { v: "x", v2: "x" }), postUnknown = await f.post("1".repeat(32), { v: "x", v2: "x" });
    for (const r of [used, expired, unknown, postUsed, postUnknown]) { assert.equal(r.status, used.status); assert.equal(r.body, used.body); assert.deepEqual(r.headers, used.headers); }
    assert.equal(statusFor("tok2", f.deps).state, "expired");
  } finally { f.cleanup(); }
});

test("W3 csrf from link A rejected on link B; 5 failures lock (429); locked link then 410", async () => {
  const f = fixture();
  try {
    const { link: a } = createRequest({ name: "n1" }, f.deps); const { link: b } = createRequest({ name: "n2" }, f.deps);
    const wrong = new URLSearchParams({ c: csrfFor(a, f.home), v: "abcdefg", v2: "abcdefg" }).toString();
    for (let i = 0; i < 5; i++) { const r = await f.web("POST", `/s/${b}`, wrong); assert.equal(r.status, 200); assert.match(r.body, /stale/); }
    assert.equal((await f.web("POST", `/s/${b}`, wrong)).status, 429);
    assert.equal(f.vault.store.size, 0);
    assert.equal((await f.post(b, { v: "abcdefg", v2: "abcdefg" })).status, 410);
  } finally { f.cleanup(); }
});

test("W4 TOTP configured: submit without a code is refused and nothing stored", async () => {
  const f = fixture();
  try {
    totpSetup(f.home);
    const { link } = createRequest({ name: "tok" }, f.deps);
    const r = await f.post(link, { v: "abcdefg", v2: "abcdefg" });
    assert.ok(!r.body.includes("Stored as"));
    assert.equal(f.vault.store.size, 0);
    const r2 = await f.post(link, { v: "abcdefg", v2: "abcdefg", code: "000000" });
    assert.equal(f.vault.store.size, 0); void r2; void totp;
  } finally { f.cleanup(); }
});

test("W5 origin rules: cross-site, same-site, mismatched Origin, 'null', Origin without Host all refused", async () => {
  const f = fixture();
  try {
    const cases: Array<[string, Record<string, string>]> = [
      ["cross-site", { host: "gate.example.net", "sec-fetch-site": "cross-site" }],
      ["same-site", { host: "gate.example.net", "sec-fetch-site": "same-site" }],
      ["origin mismatch", { host: "gate.example.net", origin: "https://evil.example" }],
      ["origin null", { host: "gate.example.net", origin: "null" }],
      ["origin w/o host", { origin: "https://gate.example.net" }],
    ];
    for (const [name, h] of cases) { const { link } = createRequest({ name: `n${Math.random().toString(36).slice(2, 8)}` }, f.deps); const r = await f.post(link, { v: "abcdefg", v2: "abcdefg" }, h); assert.equal(r.status, 410, name); }
    assert.equal(f.vault.store.size, 0);
  } finally { f.cleanup(); }
});

test("W5b origin: request with NO Origin and NO Sec-Fetch-Site (a script holding the link) is refused", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const r = await f.post(link, { v: "abcdefg", v2: "abcdefg" }, { host: "gate.example.net" });
    assert.equal(r.status, 410, "headerless POST stored a value (same-origin check is fail-open when both headers absent)");
  } finally { f.cleanup(); }
});

test("W6 body cap: legit 700-char non-ASCII value (< MAX_VALUE_CHARS) is accepted", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const v = "é".repeat(700);
    const r = await f.post(link, { v, v2: v });
    assert.equal(r.status, 200, `status ${r.status}: legit value rejected as a 'dead link'`);
    assert.equal(f.vault.store.size, 1);
  } finally { f.cleanup(); }
});

test("W7 XSS: label/username/origin/requester escaped; no Location header", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok", label: `<img src=x onerror=alert(1)>"'`, kind: "login", username: `"><script>alert(1)</script>`, origin: "https://example.com/<x>", requester: `</b><script>1</script>` }, f.deps);
    const r = await f.web("GET", `/s/${link}`);
    assert.ok(!/<script|<img/i.test(r.body.replace(/<style>.*?<\/style>/s, "")), "raw tag in page");
    assert.equal(r.headers["location"] ?? r.headers["Location"], undefined);
    console.log("HEADERS", JSON.stringify(r.headers));
  } finally { f.cleanup(); }
});

test("W8 GET/POST with query params changes nothing; trailing slash and HEAD are 410", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    await f.web("GET", `/s/${link}?v=abcdefg&v2=abcdefg&c=${csrfFor(link, f.home)}`);
    await f.web("POST", `/s/${link}?v=abcdefg&v2=abcdefg&c=${csrfFor(link, f.home)}`, "");
    assert.equal(f.vault.store.size, 0);
    assert.equal((await f.web("GET", `/s/${link}/`)).status, 410);
    assert.equal((await f.web("HEAD", `/s/${link}`)).status, 410);
  } finally { f.cleanup(); }
});

test("W9 on disk: raw link / value / base64 never written; request files 0600", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok", kind: "login", username: "bob" }, f.deps);
    await f.post(link, { v: VALUE, v2: VALUE, username: "bob" });
    const all = f.files();
    assert.ok(!all.includes(link), "raw link on disk"); assert.ok(!all.includes(VALUE));
    assert.ok(!all.includes(Buffer.from(VALUE).toString("base64")));
    assert.equal(vaultGet("tok", f.vault), VALUE);
    for (const n of readdirSync(join(f.home, "secret-requests"))) assert.equal(statSync(join(f.home, "secret-requests", n)).mode & 0o077, 0, n);
    assert.equal(statSync(join(f.home, "vault-meta.json")).mode & 0o077, 0, "vault-meta perms");
  } finally { f.cleanup(); }
});

test("W10 1025-char value refused, nothing stored", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    await f.post(link, { v: "a".repeat(1025), v2: "a".repeat(1025) });
    assert.equal(f.vault.store.size, 0);
  } finally { f.cleanup(); }
});

test("L2 a value over the limit gets a 'too long' page (not the dead-link 410) and nothing is stored", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const v = "é".repeat(1025);
    const r = await f.post(link, { v, v2: v });
    assert.equal(r.status, 200);
    assert.match(r.body, /Too long/);
    assert.equal(f.vault.store.size, 0);
  } finally { f.cleanup(); }
});

test("L2 a 1024-unit multibyte value (the largest form body) is accepted", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "tok" }, f.deps);
    const v = "😀".repeat(256) + "€".repeat(512); // 1024 UTF-16 units, 3-4 bytes each
    const r = await f.post(link, { v, v2: v });
    assert.match(r.body, /Stored as/);
    assert.equal(f.vault.store.get("tok"), v);
  } finally { f.cleanup(); }
});

test("L3 a typo in 'Repeat' does not burn the TOTP code; the same code then works", async () => {
  const f = fixture();
  try {
    const { base32: b32 } = totpSetup(f.home);
    const { unbase32 } = await import("./totp.ts");
    const { link } = createRequest({ name: "tok" }, f.deps);
    const code = totp(unbase32(b32), 1_800_000_000_000);
    const bad = await f.post(link, { v: "abcdefg", v2: "abcdefh", code });
    assert.match(bad.body, /differ/);
    const ok = await f.post(link, { v: "abcdefg", v2: "abcdefg", code });
    assert.match(ok.body, /Stored as/);
  } finally { f.cleanup(); }
});

test("M1 base64 wrapped at 76 (coreutils, LF and CRLF) and 64 (PEM) is masked, also split across chunks", () => {
  const v = "A".repeat(10) + "k3y-" + "x9Qz".repeat(15);
  const enc = Buffer.from(v).toString("base64");
  for (const w of [76, 64]) for (const nl of ["\n", "\r\n"]) {
    const wrapped = (enc.match(new RegExp(`.{1,${w}}`, "g")) ?? []).join(nl) + nl;
    const text = `-----BEGIN-----${nl}${wrapped}-----END-----${nl}`;
    const out = Redactor.once([{ name: "k", value: v }], text);
    assert.ok(!out.replace(/\r?\n/g, "").includes(enc.slice(0, 40)), `w=${w} leaked`);
    assert.match(out, /\[vault:k\]/);
    assert.ok(out.endsWith(nl), "line ending after the block is kept");
    const r = new Redactor([{ name: "k", value: v }]);
    let o = "";
    for (let i = 0; i < text.length; i += 7) o += r.push(text.slice(i, i + 7));
    o += r.flush();
    assert.ok(!o.replace(/\r?\n/g, "").includes(enc.slice(0, 40)), `w=${w} chunked leaked`);
  }
});

test("M1 ordinary multi-line text is not touched by the wrapped pass", () => {
  const v = "A".repeat(10) + "k3y-" + "x9Qz".repeat(15);
  const text = "line one\nline two with spaces\nabcdefghijklmnopqrstuvwxyz\n";
  assert.equal(Redactor.once([{ name: "k", value: v }], text), text);
});

test("M2 fill refuses gate-credential names too", async () => {
  const f = fixture();
  try {
    f.vault.store.set("opengate-approver-token", VALUE);
    const a = io(f);
    await assert.rejects(() => fillToStdin("opengate-approver-token", [NODE, "-e", "0"], a.io), /own credentials/);
    await assert.rejects(() => secretExec(["T=vault:kapi_x"], [NODE, "-e", "0"], a.io), /own credentials/);
  } finally { f.cleanup(); }
});

test("L4 the child loses OPENGATE_/KAPI* credentials by pattern but keeps harmless OPENGATE_HOME", async () => {
  const f = fixture();
  try {
    f.vault.store.set("tok", VALUE);
    const a = io(f, { OPENGATE_TG_TOKEN: FAKE_TG, OPENGATE_TG_CHAT: "42", OPENGATE_SMTP_PASS: "x", KAPI_API_KEY: "y", OPENGATE_HOME: "/h", OPENGATE_SECRET_BOT: "z", KEEP: "1" });
    await secretExec(["T=vault:tok"], [NODE, "-e", "console.log(Object.keys(process.env).filter(k=>/OPENGATE|KAPI|KEEP/.test(k)).sort().join(','))"], a.io);
    assert.equal(a.o.out.trim(), "KEEP,OPENGATE_HOME");
    const b = io(f, { OPENGATE_TG_TOKEN: FAKE_TG });
    await fillToStdin("tok", [NODE, "-e", "console.log(Object.keys(process.env).filter(k=>/OPENGATE/.test(k)).join(','))"], b.io);
    assert.equal(b.o.out.trim(), "");
  } finally { f.cleanup(); }
});
