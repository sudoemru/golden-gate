// Structural secret shapes: provider tokens, JWT/JWE, PEM, secret-named
// variables, DSN/presigned URLs. Every token is assembled at runtime so no
// source line is itself a realistic secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bestOf, timed, scalesLinearly } from "./scaling.testkit.ts";
import { critical, findings, redact, redactValue } from "./redact.ts";

const j = (...p: string[]) => p.join("");
const kinds = (t: string) => findings(t).map((f) => f.kind);
const TOK = j("tok", "en");

function masked(text: string, secret: string, kind?: string): void {
  const out = redact(text);
  assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
  assert.match(out, /\[redacted\]/);
  assert.deepEqual(findings(out), [], `findings(redact(x)) must be empty: ${out}`);
  assert.equal(redact(out), out, "idempotent");
  if (kind) assert.ok(kinds(text).includes(kind as never), `${kind} not in ${kinds(text)} for ${text}`);
}

function clean(text: string): void {
  assert.equal(redact(text), text, text);
  assert.deepEqual(findings(text), [], text);
}

const body = (n: number, c = "x") => c.repeat(n);

test("provider token shapes are critical provider-keys", () => {
  const samples = [
    j("AKIA", "ABCDEFGHIJKLMNOP"),
    j("ASIA", "ABCDEFGHIJKLMNOP"),
    j("rk_", "live_", body(24, "a"), "1"),
    j("rk_", "test_", body(24, "b"), "2"),
    j("whsec", "_", body(32, "c"), "3"),
    j("sbp", "_", body(32, "d"), "4"),
    j("sb_", "secret_", body(32, "e"), "5"),
    j("hf", "_", body(34, "f"), "6"),
    j("npm", "_", body(36, "g"), "7"),
    j("github_", "pat_", body(30, "h"), "_9"),
    j("gh", "p_", "FAKE_TEST_", "TOKEN_", body(12, "A")),
  ];
  for (const s of samples) {
    masked(`before ${s} after`, s, "provider-key");
    assert.ok(critical(findings(s)), s);
  }
});

test("a prefix glued to the token does not hide it", () => {
  const key = j("sk", "-", "FAKE_TEST_TOKEN_", body(21));
  masked(j("OPENAI_", key), key, "provider-key");
  masked(j("export OPENAI_", key), key, "provider-key");
});

test("provider near-misses stay clean", () => {
  for (const s of [
    j("pk_", "live_", "FAKE_PUBLIC_VALUE_", body(32)),
    j("sb_", "publishable_", "FAKE_PUBLIC_VALUE_", body(32)),
    j("sk_", "live_", "SHORT"),
    j("whsec", "_", "SHORT"),
    j("npm", "_config_user_agent"),
    j("hf", "_hub_enable_transfer_mode"),
    j("AKIA", "SHORT"),
    "task-force-alpha-bravo-charlie-delta",
    "3f2a9c1e5b7d4c8a9e0f1a2b3c4d5e6f7a8b9c0d",
    "550e8400-e29b-41d4-a716-446655440000",
    "https://example.test/x?commit=3f2a9c1e5b7d4c8a9e0f1a2b3c4d5e6f7a8b9c0d",
    j("sha256 ", body(64, "a"), " verifies the chunk"),
  ]) clean(s);
});

test("JWT and JWE shapes are masked and critical", () => {
  const h = j("eyJ", "hbGciOiJSUzI1NiJ9");
  const jwt = j(h, ".", "eyJzdWIiOiJ4In0", ".", "c2lnbmF0dXJlMTIz");
  masked(`auth rejected for ${jwt} at auth.ts:9`, "eyJzdWIiOiJ4In0", "jwt");
  masked(`${jwt}.`, "c2lnbmF0dXJlMTIz");
  masked(`wrote ${jwt}.json to disk`, "c2lnbmF0dXJlMTIz");
  const jwe = j(h, ".", "ENCKEY_1111", ".", "IV_2222", ".", "CIPHERTEXT_3333", ".", "TAG_4444");
  masked(`decrypt rejected ${jwe}.`, "TAG_4444", "jwt");
  masked(j(jwe, ".EXTRA_555"), "EXTRA_555");
  // alg none: empty signature, short payload; and an empty middle segment
  masked(j("unsigned ", "eyJ", "hbGciOiJub25lIn0", ".e30. accepted"), "e30");
  masked(j("rejected ", h, "..", "c2lnbmF0dXJl"), "c2lnbmF0dXJl");
  assert.ok(critical(findings(jwt)));
  assert.ok(!redact(JSON.stringify({ note: jwt })).includes("c2lnbmF0dXJlMTIz"));
});

test("JWT near-misses stay clean", () => {
  const h = j("eyJ", "hbGciOiJSUzI1NiJ9");
  for (const s of [
    "a1b2c3d4e5f6.g7h8i9j0k1l2.m3n4o5p6q7r8", // three dotted segments, no JSON header
    "see config.module.exports.default for details",
    "version 1.2.3 of pkg.name.sub",
    h, // a lone base64 JSON header
    j(h, ".json"), // two segments only: a file name
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    j("{\"k\":\"", "eyJ", "hbGciOiJIUzI1NiJ9", "\"}"), // base64 JSON, no dots
  ]) clean(s);
});

test("PEM private keys are masked whole and critical", () => {
  const begin = (t: string) => j("-----BEGIN ", t, "-----");
  const end = (t: string) => j("-----END ", t, "-----");
  const payload = "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAkEAxfake0000fixture";
  for (const t of ["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"]) {
    masked(`deploy note ${begin(t)}\n${payload}\n${payload}\n${end(t)} end`, payload, "private-key");
    assert.match(redact(`deploy note ${begin(t)}\n${payload}\n${end(t)} end`), /deploy note \[redacted\] end/);
    assert.ok(critical(findings(`${begin(t)}\n${payload}\n${end(t)}`)));
  }
  masked(begin("RSA PRIVATE KEY"), "BEGIN", "private-key"); // header only
  masked(`body ${begin("PRIVATE KEY")}\nFAKE_PRIVATE_BODY`, "FAKE_PRIVATE_BODY", "private-key"); // no footer
  // a truncated block must not eat the prose after it
  assert.match(redact(`${begin("PRIVATE KEY")}\nQUJD\n\nnext paragraph here`), /next paragraph here/);
  // public material and prose about keys are not private keys
  clean(j("-----BEGIN ", "PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END ", "PUBLIC KEY-----"));
  clean(j("-----BEGIN ", "CERTIFICATE-----\nMIIBkTCB+wIJAKHBfpegPjMC\n-----END ", "CERTIFICATE-----"));
  clean("the private key lives in the vault");
});

test("secret-named variables: wrapping keys and service roles", () => {
  const v = j("FAKE_TEST_CREDENTIAL_", "0123456789abcdef");
  for (const name of ["ACME_MASTER_KEK", "ACME_ROW_DEK", "APP_MASTER_KEY", "APP_WRAPPING_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SIGNING_KEY", "ENCRYPTION_KEY"]) {
    masked(`${name}=${v}`, v, "secret-assignment");
    masked(`export ${name}=${v}`, v, "secret-assignment");
  }
  for (const s of ["MASTER_BRANCH=main", "BUILD_MODE=on", "DB_HOSTNAME=\"localhost\"", "keyboard=us101layout"]) clean(s);
});

test("secret-named keys in structured values, including camelCase", () => {
  const val = "abcdef-opaque-1234567";
  for (const key of ["hubToken", "apiToken", "sessionToken", "clientSecret", "accessToken", "apiKey", "authToken", "MY_SERVICE_ROLE_KEY", "ACME_MASTER_KEK", "ACME_ROW_DEK", "APP_MASTER_KEY", "APP_WRAPPING_KEY", "masterKey", "wrappingKey", "serviceRoleKey", "passphrase"]) {
    assert.equal(redactValue(val, key), "[redacted]", key);
    assert.equal(JSON.stringify(redactValue({ items: [{ meta: { [key]: val } }] })).includes(val), false, key);
  }
  for (const key of ["outputTokens", "maxTokens", "tokenizer", "monkey", "keyboard", "note"]) {
    assert.equal(redactValue(val, key), val, key);
  }
});

test("short or digit-less values are secrets when the NAME says so", () => {
  masked("db_password=\"hunter2\"", "hunter2", "secret-assignment");
  masked("apiKey = \"hunter2\"", "hunter2", "secret-assignment");
  masked("Client_Secret=hunter2", "hunter2", "secret-assignment");
  masked("DB_PASSWORD=hunter2 psql", "hunter2", "secret-assignment");
  masked("clientPassword=opaque9", "opaque9", "secret-assignment");
  masked("DB_PASSWORD=\"hunter2", "hunter2", "secret-assignment"); // truncated quote
  masked("DB_PASSWORD='hunter2", "hunter2", "secret-assignment");
  masked("DB_PASSWORD=''hunter2", "hunter2", "secret-assignment");
  masked(j("body={'Api", "Key' : 'FAKE_TEST_CREDENTIAL_1234567890'}"), "FAKE_TEST_CREDENTIAL_1234567890", "secret-assignment");
  masked(JSON.stringify(j("{\"api", "Key\":\"FAKE_TEST_CREDENTIAL_1234567890\"}")), "FAKE_TEST_CREDENTIAL_1234567890", "secret-assignment");
});

test("short-by-name near-misses stay clean", () => {
  for (const s of [
    "if (DB_PASSWORD === other) { return; }",
    "The DB_PASSWORD env var is read at boot.",
    "password: string",
    "password: Required",
    "password = input",
    "password: true",
    "password: ********",
    "password = args.password",
    "password: z.string().min(8)",
    "password = os.environ[\"PW\"]",
    "password: the user chose it earlier",
    j(TOK, "_count = 3 signatureAlgorithm=sha256"),
    "const tokenLabel = 'example placeholder only';",
    "{\"monkey\":\"visible\"}",
    "showPassword: false",
  ]) clean(s);
});

test("a name with an id slug is not a secret", () => {
  for (const s of [
    j("Unique ", TOK, ": smoke-docs-retry-", "1781203417-1100"),
    j("Unique ", TOK, ": test-fleet-gates-", "1781203417-1100"),
    j(TOK, ": docs-retry-window-", "1781203417-1100"),
    j(TOK, ": ", "1781203417"),
  ]) clean(s);
  // a random-looking value under the same name still masks
  masked(j(TOK, ": ", "a8Zk3", "Qp9Xw", "2Lm7Vn4B"), "a8Zk3", "secret-assignment");
});

test("passwords in DSNs, query strings and libpq connection strings", () => {
  masked("dial postgresql://db.internal/app?sslmode=require&password=query-secret&application_name=worker timed out", "query-secret", "cli-credential");
  masked("dial redis://[::1]:6379/0?pass%77ord=s%40fe%2Fvalue&mode=readonly timed out", "s%40fe", "cli-credential");
  masked("host=db.internal user=worker password=db-secret dbname=x", "db-secret", "cli-credential");
  masked("host=db.internal password = 'db secret 123' dbname=x", "db secret 123", "cli-credential");
  masked("sslpassword=FAKE_TLS_KEY_PASS_123 clientPassword=opaque", "FAKE_TLS_KEY_PASS_123");
  masked("postgres://app:pw1@db.host/x", "pw1", "cli-credential");
  // presigned URLs: masked, but a short-lived signature is not a critical finding
  for (const s of [
    "GET https://bucket.test/object?X-Amz-Signature=abcdef123456&X-Amz-Expires=60 failed",
    "GET https://bucket.test/o?X-Goog-Signature=abcdef123456 failed",
  ]) {
    masked(s, "abcdef123456", "opaque-query");
    assert.equal(critical(findings(s)), false, s);
  }
  assert.match(redact("GET https://bucket.test/object?X-Amz-Signature=abcdef123456&X-Amz-Expires=60"), /X-Amz-Expires=60/);
});

test("URL and query near-misses stay clean", () => {
  for (const s of [
    "https://example.test/docs?section=install",
    "GET https://example.test/docs?section=install returned 503 at client.ts:12",
    "https://example.test/x?page=2&sort=name",
    "postgres://app@db.host/x",
    "https://example.test/login?password_reset=1",
    "host=db.internal user=worker dbname=x",
    "process exited sig=TERM after 20s",
    "verification signature=invalid for request 42",
  ]) clean(s);
});

test("0x private keys only by a name that says wallet or private key", () => {
  const hex = j("a1b2c3d4e5f60718", "293a4b5c6d7e8f90", "a1b2c3d4e5f60718", "293a4b5c6d7e8f90");
  masked(`wallet 0x${hex}`, hex, "provider-key");
  clean(`tx 0x${hex} confirmed`); // a transaction hash is public
});

// ── review fixes: declaration shapes, fixtures, ReDoS ───────────────────────
const PW = j("pass", "word");
const crit = (t: string) => critical(findings(t));

test("type declarations with a password field are not credentials", () => {
  for (const s of [
    `${PW}: string;`, `  ${PW}: number;`, `${PW}: boolean;`, `${PW}: Uint8Array;`, `readonly ${PW}: string;`,
    `  readonly ${PW}: Buffer;\n  other: 1;`, `${PW}?: string;`, `${PW}: string,`, `${PW}: string`,
    `interface Creds {\n  user: string;\n  ${PW}: string;\n}`, `declare const ${PW}: string;`,
  ]) {
    assert.equal(crit(s), false, s);
    assert.equal(redact(s), s, s);
  }
  // the same shape with a real value keeps masking
  assert.equal(crit(`${PW}: hunter2;`), true);
});

test("short or digit-less password fixtures are masked, not critical", () => {
  for (const [s, v] of [
    [`${PW}: "p"`, "p"], [`${PW}: "hunter"`, "hunter"], [`${PW} = 'x'`, "'x'"], [`${PW}="pw"`, "pw"],
    [`${PW}: test`, "test"], [`${PW}=abc`, "abc"], [`${PW}: x`, ": x"], [`${PW}: "ab1"`, "ab1"],
  ] as const) {
    assert.equal(crit(s), false, `critical: ${s}`);
    assert.ok(kinds(s).includes("masked-password"), `${s} -> ${kinds(s)}`);
    const out = redact(s);
    assert.equal(out, `${/^\w+/.exec(s)![0]}=[redacted]`, `${v} leaked in ${out}`);
    assert.deepEqual(findings(out), [], out);
    assert.equal(redact(out), out);
  }
  // a 4+ char value with a digit under a strong name stays critical
  for (const s of [`${PW}: "hunter2"`, `db_${PW}=hunter2`, `${PW} = 'ab12'`]) {
    assert.equal(crit(s), true, s);
  }
});

test("a secret-named variable with a hyphenated value is caught", () => {
  masked(j("SERVICE_", "KEY=hunter2-was-here"), "hunter2-was-here");
  masked(j("SERVICE_", "KEY=hunter2-was-here ok"), "hunter2-was-here");
});

// ── todo #125: Resend keys, and long tokens under a SHORT shell variable ─────────────────────
// A replay of the operator's ledger (146,492 payloads) found three real keys that redact() left in
// plain text: two Resend keys and a key held in `K="…"`. Bodies come from a seeded generator at
// runtime, so no source line is itself a key.
const range = (a: string, b: string) => Array.from({ length: b.charCodeAt(0) - a.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(a.charCodeAt(0) + i)).join("");
const ALPHABET = range("A", "Z") + range("a", "z") + range("0", "9");
function drawn(n: number, seed: number): string {
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out += ALPHABET[(s >>> 16) % 62];
  }
  return out;
}
/** n random base62 characters holding an upper, a lower and a digit whatever the draw. */
const rnd = (n: number, seed: number) => j("Q", "k", "7", drawn(n - 3, seed));
const RE = j("r", "e_");
const resend = (seed = 1) => j(RE, rnd(8, seed), "_", rnd(24, seed + 1));

test("#125: a Resend key is a critical provider-key wherever it stands", () => {
  const key = resend();
  for (const text of [
    `${key}\napi key bu bağladım`, // pasted alone into a prompt
    `K="${key}"; curl -s -H "Authorization: Bearer $K" https://api.example.test/domains`,
    `env.production  →  ${key}`,
    j("RESEND_", key), // glued to a name, like OPENAI_sk-…
    JSON.stringify({ prompt: `${key}\nnext` }), // raw JSON text
  ]) masked(text, key, "provider-key");
  assert.ok(critical(findings(key)));
  assert.ok(!JSON.stringify(redactValue({ note: `uses ${key} now` })).includes(key));
});

test("#125: re_ identifiers and near-shapes of a Resend key stay clean", () => {
  for (const s of [
    "re_compile_all_patterns(pattern_list)",
    j(RE, "match_object_cache_for_line_numbers"),
    j(RE, "abcdefgh_", "abcdefghijklmnopqrstuvwx"), // the shape, lowercase only (a Python name)
    j(RE, "ABCDEFGH_", "ABCDEFGHIJKLMNOPQRSTUVWX"), // the shape, uppercase only
    j(RE, rnd(8, 3), "_", rnd(23, 4)), // second segment one short
    j(RE, rnd(8, 5), "_", rnd(25, 6)), // one long: part of a longer word
    j(RE, rnd(7, 7), "_", rnd(24, 8)), // first segment one short
    j("p", RE, rnd(8, 9), "_", rnd(24, 10)), // pre_…: inside a word
    j(RE, rnd(8, 11)), // the 8-character id segment alone
  ]) clean(s);
});

test("#125: a long random token under a short shell variable is masked, not critical", () => {
  const tok = rnd(56, 21);
  const t36 = rnd(36, 22);
  for (const [text, secret] of [
    [`ssh -i ~/.ssh/vps root@host 'K="${tok}"\necho "--- key test"; curl -s -H "Authorization: $K" https://api.example.test/v1/search'`, tok],
    [`export RK=${t36}`, t36],
    [`RK=${t36} node send.mjs`, t36],
    [`cd app && T='${tok}' ./run.sh`, tok],
    [JSON.stringify({ command: `K="${tok}"; echo ok` }), tok], // raw JSON text: escaped quotes
    [JSON.stringify({ command: `set -e\nK=${tok}\necho ok` }), tok], // raw JSON text: escaped newline
  ] as const) {
    masked(text, secret, "opaque-assignment");
    assert.equal(critical(findings(text)), false, text);
  }
  assert.equal(redact(`export RK=${t36} && next`), "export RK=[redacted] && next");
  assert.equal(redact(`K="${tok}"; echo`), 'K="[redacted]"; echo');
  assert.ok(!JSON.stringify(redactValue({ command: `K=${tok} curl x` })).includes(tok));
});

test("#125: the measured look-alikes of a short-name token stay clean", () => {
  for (const s of [
    j("mail._domainkey v=DKIM1; k=rsa; t=s; p=", "MIG", rnd(69, 31)), // DKIM public key: a lowercase name
    j('{"id": "', rnd(40, 32), '", "timestampUsec": "1789859"}'), // object ids: JSON colon form
    j('{"id":"', rnd(35, 33), '","object":"chat.completion"}'),
    j("Session ID: ", rnd(32, 34)),
    j('R040 S= "', rnd(64, 35), '"'), // a space after `=`: not a shell assignment
    j('const PEM_BODY = "', rnd(64, 36), '";'), // a declaration in source
    j("ETag: ", rnd(43, 37)),
    j("256 SHA256:", rnd(43, 38), " no comment (ED25519)"),
    j("NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION=", rnd(43, 39)), // a long, readable name
    j("https://auth.example.test/authorize?code_challenge=", rnd(43, 40), "&code_challenge_method=S256"),
    j("sess: cs_test_", rnd(58, 41)), // a Stripe object id under a long name
    j('"tool_use_id":"srvtoolu_', rnd(24, 42), '"'),
    "H=3f2a9c1e5b7d4c8a9e0f1a2b3c4d5e6f7a8b9c0d", // git SHA: no upper case
    "H=3F2A9C1E5B7D4C8A9E0F1A2B3C4D5E6F7A8B9C0D", // hex digest: no lower case
    "ID=550e8400-e29b-41d4-a716-446655440000", // UUID
    j("V=", rnd(43, 43), "="), // base64 with padding
    j("IV=", rnd(20, 44), "+", rnd(20, 45), "/", rnd(10, 46)), // base64 with + and /
    j("I=sha512-", rnd(40, 47), "+", rnd(44, 48), "=="), // npm integrity
    j("script-src 'nonce-", rnd(32, 49), "'"), // CSP nonce
    j("U=", rnd(32, 50), ".example.test/path"), // a host name
    j("K=", rnd(31, 51)), // one short of the bar
    "K=abcdefghijklmnopqrstuvwxyz0123456789", // no upper case
    "K=$PEXELS_API_KEY curl -s https://api.example.test", // a reference, not a literal
    j("PEXK=", rnd(40, 52)), // four characters: out of scope on purpose (see redact.ts)
  ]) clean(s);
});

// ── todo #126: the Cloudflare Turnstile secret key ──────────────────────────────────────────────
// Site key and secret key share the public prefix 0x4AAAA. Cloudflare's dummy keys are 24 (site) and
// 35 (secret) characters, the API caps a site key at 32; the operator's ledger holds one site key
// (24, 17 events) and one secret key (35, 1 event). Bodies are drawn at runtime.
const TS = j("0x4", "AAAA");
/** A 35-character secret key: the prefix, 3 more A, then 25 base64url characters. */
const tsSecret = (seed = 61) => j(TS, "AAA", rnd(10, seed), "_", rnd(8, seed + 1), "-", rnd(5, seed + 2));
/** A 24-character site key. */
const tsSite = (seed = 71) => j(TS, "AAA", rnd(7, seed), "_", rnd(6, seed + 1));

test("#126: a Turnstile secret key is a critical provider-key wherever it stands", () => {
  const key = tsSecret();
  assert.equal(key.length, 35);
  for (const text of [
    `- ref_654: textbox "${key}" (text) - This is the Secret Key value`, // browser output, as measured
    JSON.stringify({ output: `textbox "${key}" (text)` }), // raw JSON text: escaped quotes
    `${key}\nbu secret key`, // pasted alone
    `echo ${key} | npx wrangler secret put CF_CHALLENGE`, // no secret word in sight
    j("TURNSTILE_", key), // glued to a name, like OPENAI_sk-…
    `const keys = { site: "${tsSite()}", server: "${key}" };`,
  ]) masked(text, key, "provider-key");
  // a body that ends in `-` is still the whole key (the shared trailing \b would refuse it)
  const dash = j(TS, "AAA", rnd(24, 63), "-");
  assert.equal(dash.length, 35);
  masked(`server key ${dash} here`, dash, "provider-key");
  masked(`server key ${dash}`, dash, "provider-key");
  assert.ok(critical(findings(key)));
  assert.ok(!JSON.stringify(redactValue({ note: `uses ${key} now` })).includes(key));
});

test("#126: site keys, Cloudflare's dummy keys and near-shapes stay clean", () => {
  const site = tsSite();
  assert.equal(site.length, 24);
  for (const s of [
    `<div class="cf-turnstile" data-sitekey="${site}"></div>`, // the public site key, as it ships
    `- ref_650: textbox "${site}" (text) - This is the Site Key value`,
    JSON.stringify({ sitekey: site }),
    j(TS, "AAA", rnd(22, 72)), // 32: the longest a site key may be
    "1x00000000000000000000AA", // Cloudflare's dummy site key
    "1x0000000000000000000000000000000AA", // Cloudflare's dummy secret key: public, documented
    `const PREFIXES = ["AIza", "${TS}"];`, // the prefix alone
    `TURNSTILE_SITE_KEY="${TS}AAA..."`, // a placeholder
    j(TS, "AAA", "X".repeat(25)), // 35, a placeholder: no lower case
    j(TS, "AAA", rnd(24, 73)), // 34: one short
    j(TS, "AAA", rnd(26, 74)), // 36: part of something longer
    j(TS, "AAA", rnd(25, 75), ".example.test"), // runs on as a host name
    j("0x4AAAA", "BCDEF0123456789ABCDEF0123456"), // 35, upper-case hex: no lower case
    j("0x4AAAA", "bCdEf0123456789aBcDeF012345678", "9abCD"), // 42: a checksummed address
    j("1", TS, "AAA", rnd(25, 76)), // inside a number
  ]) clean(s);
});

test("adversarial 200 KB inputs finish fast for every pattern", () => {
  const build = (N: number): Record<string, string> => ({
    pem: "-----BEGIN PRIVATE KEY-----\n".repeat(N / 28 | 0),
    pemNoEnd: "-----BEGIN RSA PRIVATE KEY-----\n" + ("B".repeat(60) + "\n").repeat(N / 61 | 0),
    jwt: "eyJabc.".repeat(N / 7 | 0),
    jwtDots: "eyJabc" + ".a".repeat(N / 2),
    libpq: "host=a ".repeat(N / 7 | 0) + "x",
    libpq2: "host=a user=b ".repeat(N / 14 | 0),
    libpqLate: `${PW}=x ` + "host=a ".repeat(N / 7 | 0),
    libpqPw: "host=a ".repeat(N / 7 | 0) + `${PW}=x`,
    provider: j("sk", "-") .repeat(N / 3 | 0),
    resend: RE.repeat(N / 3 | 0),
    resendSeg: j(RE, "Ab1Cd2Ef_").repeat(N / 12 | 0),
    shortName: " K=".repeat(N / 3 | 0),
    shortNameRun: " K=" + "aB1".repeat(N / 3 | 0) + "+",
    shortNameEsc: "\\nK=\\\"".repeat(N / 6 | 0),
    turnstile: TS.repeat(N / 7 | 0),
    turnstileRun: TS + "aB1".repeat(N / 3 | 0),
    turnstileKeys: j(TS, "AAA", "aB1".repeat(9), "-").repeat(N / 36 | 0),
    provider2: j("AKIA", "A").repeat(N / 5 | 0),
    query: "?a=b&".repeat(N / 5 | 0),
    presigned: "?X-Amz-Signature=abc&".repeat(N / 21 | 0),
    pwd: (PW + ": ").repeat(N / 10 | 0),
    pwdLong: PW + ": " + "a".repeat(N),
    slug: PW + ": " + "ab-".repeat(N / 3 | 0),
    dots: PW + ": " + "a.".repeat(N / 2),
    decl: ("const x = 1;\n" + PW + ": string;\n").repeat(N / 28 | 0),
  });
  const cases = build(200_000);
  const half = build(100_000);
  const slow: string[] = [];
  let worst = ["", 0] as [string, number];
  for (const [name, text] of Object.entries(cases)) {
    // CPU time (a loaded host must not fail it); a case over the bound is measured twice more and the best counts:
    // a quadratic pattern is over 200 ms of CPU every time, a descheduled process is not (it burns no CPU while waiting).
    const run = () => { findings(text); redact(text); };
    let ms = bestOf(run, 1);
    if (ms >= 200) ms = Math.min(ms, bestOf(run, 2));
    // Over the absolute bound is not yet a failure: a pattern that is merely heavy per byte (pwd sits at ~190-230 ms
    // idle) is fine if it is linear and far under the 1 s ceiling; a quadratic one doubles (x4) and fails here.
    if (ms >= 200) {
      const h = half[name]!, hr = () => { findings(h); redact(h); };
      try { scalesLinearly(name, () => timed(run), () => timed(hr), { ceiling: 1_000 }); ms = 0; } catch { /* stays slow */ }
    }
    if (ms > worst[1]) worst = [name, ms];
    if (process.env.REDACT_PERF) console.log(name.padEnd(10), Math.round(ms) + "ms");
    if (ms >= 200) slow.push(`${name} ${Math.round(ms)}ms`);
  }
  assert.deepEqual(slow, [], "patterns over the 200 ms bound");
});
