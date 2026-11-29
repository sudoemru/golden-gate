import { test } from "node:test";
import assert from "node:assert/strict";
import { findings, redact, redactValue } from "./redact.ts";

test("masks common API key shapes", () => {
  assert.match(redact("export OPENAI_API_KEY=sk-proj-" + "abcdef1234567890abcdef"), /\[redacted\]/);
  assert.doesNotMatch(redact("export OPENAI_API_KEY=sk-proj-" + "abcdef1234567890abcdef"), /abcdef1234567890/);
  assert.match(redact("ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"), /\[redacted\]/);
  assert.doesNotMatch(redact("AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ012345"), /SyABCDEFGHIJ/);
});

test("masks bearer tokens and Authorization headers", () => {
  const out = redact('curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" https://x');
  assert.match(out, /\[redacted\]/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9/);
  assert.match(out, /Bearer/); // the scheme stays, so the line still reads
});

test("masks assignments to secret-named variables", () => {
  assert.doesNotMatch(redact("PASSWORD=hunter2wowsecret"), /hunter2wowsecret/);
  assert.doesNotMatch(redact('{"token": "abcdef1234567890abcdef"}'), /abcdef1234567890/);
  assert.doesNotMatch(redact("STRIPE_SECRET_KEY = sk_live_0123456789abcdef"), /0123456789abcdef/);
});

test("secret assignments ignore measured code-shaped false positives", async () => {
  const { findings } = await import("./redact.ts");
  const plain = [
    "tokenize = 'unicode61 remove_diacritics 2'",
    "tokenizer: unicode61",
    "tokens: report.tokens",
    "tokens: TokenUsage[]",
    JSON.stringify({ text: "outputTokens: 12345678;\nnext" }),
    "token = report.tokens",
    "secret: CredentialType[]",
    "password = performLongCall(argument)",
    "apiKey = process.env.API_KEY",
    "accessKey = ${CredentialValue123}",
    "privateKey = <PlaceholderValue123>",
    'token = "process.env.ACCESS_KEY"',
  ];
  for (const sample of plain) {
    assert.equal(redact(sample), sample, sample);
    assert.deepEqual(findings(sample), [], sample);
  }
});

test("secret assignments catch segmented names with credential-shaped values", async () => {
  const { findings } = await import("./redact.ts");
  const mixed = ["AbCdEfGh", "IjKlMnOp", "QrStUvWx"].join("");
  const hex = ["0123456789", "abcdef", "0123456789", "abcdef", "01234567"].join("");
  const numbered = ["alpha", "123456789012"].join("");
  const samples = [
    `authToken = "${mixed}"`,
    `GITHUB_TOKEN=${hex}`,
    JSON.stringify({ password: numbered }),
  ];
  for (const sample of samples) {
    assert.deepEqual(findings(sample), [{ kind: "secret-assignment", n: 1 }], sample);
    const once = redact(sample);
    assert.match(once, /\[redacted\]/, sample);
    assert.deepEqual(findings(once), [], once);
    assert.equal(redact(once), once, "redaction is idempotent");
  }
});

test("leaves ordinary text untouched", () => {
  // Over-masking makes an approval prompt or a distilled fact useless, which is
  // its own failure — the operator stops reading and starts approving blindly.
  for (const plain of [
    "rm -rf build/ && npm run build",
    "git push --force origin main",
    "this repo runs tests with node --test",
    "src/lib/pseo.ts",
  ]) {
    assert.equal(redact(plain), plain);
  }
});

test("redactValue walks nested objects and arrays", () => {
  const out = redactValue({ cmd: "ls", nested: [{ token: "abcdef1234567890abcdef" }] });
  const asJson = JSON.stringify(out);
  assert.doesNotMatch(asJson, /abcdef1234567890/);
  assert.match(asJson, /"cmd":"ls"/);
});

test("a secret-named key masks its value even when the value looks ordinary", () => {
  // The name lives in the JSON key, not in the text — and that is the shape
  // every tool payload has.
  const out = redactValue({ authorization: "plainlookingvalue", note: "plainlookingvalue" }) as Record<string, unknown>;
  assert.equal(out.authorization, "[redacted]");
  assert.equal(out.note, "plainlookingvalue"); // an ordinary key keeps its text
});

test("redactValue keeps a __proto__ key as data: masked, printed, never a prototype", () => {
  // JSON.parse makes "__proto__" an ordinary own key. Assigning it with
  // out[k] = v would instead swap the output's prototype and drop the subtree
  // from every printed copy.
  const value = ["abcdef", "1234567890", "abcdef"].join("");
  const out = redactValue(JSON.parse(`{"__proto__":{"token":"${value}","note":"kept"}}`)) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  const asJson = JSON.stringify(out);
  assert.ok(asJson.includes('"__proto__":{"token":"[redacted]","note":"kept"}'), asJson);
  assert.equal(asJson.includes(value), false);
});

test("a short value under a secret-named key is left alone", () => {
  // "token": "abc" is a placeholder in a doc example far more often than a key.
  const out = redactValue({ token: "abc" }) as Record<string, unknown>;
  assert.equal(out.token, "abc");
});

test("redaction never throws on odd input", () => {
  assert.equal(redact(""), "");
  assert.doesNotThrow(() => redactValue(null));
  assert.doesNotThrow(() => redactValue(undefined));
  assert.doesNotThrow(() => redactValue(123));
  assert.doesNotThrow(() => redactValue([[[{ a: [1, "sk-" + "abcdef1234567890abcd"] }]]]));
});

test("redaction runs over a whole event payload, not just a command string", () => {
  // Distillation feeds entire payloads to a model; masking only the command
  // would leave the response — where API answers land — wide open.
  const out = redactValue({
    tool_input: { command: "deploy" },
    tool_response: { body: "token=abcdef1234567890" },
  });
  assert.doesNotMatch(JSON.stringify(out), /abcdef1234567890/);
});

test("a truncation marker keeps its byte count while its head is still masked", () => {
  // originalBytes is what the cost estimate is priced from; head is text that
  // can hold anything. One must survive, the other must not.
  const out = redactValue({
    __opengate_truncated: true,
    originalBytes: 40000,
    head: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.aaaa.bbbb',
  }) as Record<string, unknown>;
  assert.equal(out.originalBytes, 40000);
  assert.equal(out.__opengate_truncated, true);
  assert.doesNotMatch(String(out.head), /eyJhbGciOiJIUzI1NiJ9/);
});

test("masking is idempotent — running it twice changes nothing further", () => {
  const once = redact("PASSWORD=hunter2wowsecret and sk-proj-" + "abcdef1234567890abcdef");
  assert.equal(redact(once), once);
});

test("an opaque query parameter with a long random value is a token", () => {
  // Found by the panel showing my own token back to me: it prints ?t=<48 hex>,
  // that URL was recorded verbatim in a gate decision, and the panel rendered
  // it. The named parameters were already covered; the short opaque ones were
  // the gap.
  assert.doesNotMatch(redact("http://127.0.0.1:4711/?t=" + "a1b2c3d4".repeat(6)), /a1b2c3d4a1b2/);
  assert.match(redact("http://127.0.0.1:4711/?t=" + "a1b2c3d4".repeat(6)), /\?t=\[redacted\]/);
  assert.match(redact("https://x.com/cb?sig=" + "Z".repeat(30)), /\?sig=\[redacted\]/);
  assert.match(redact("https://x.com/a?b=1&sid=" + "Q".repeat(40)), /&sid=\[redacted\]/);
});

test("readable query parameters are left alone", () => {
  // Over-redacting costs information in every report; under-redacting costs a
  // credential once. This rule is narrow on purpose — a name a human chose to
  // be readable is not hiding anything.
  for (const url of [
    "https://x.com/a?page=2&sort=name",
    "https://github.com/o/r/commit?commit=" + "a".repeat(40),
    "https://x.com/a?t=short",
    "https://x.com/search?query=how+to+redact+secrets+properly",
  ]) {
    assert.equal(redact(url), url, url);
  }
});


// ── findings: what redact would mask, named ─────────────────────────────────

test("findings names what redact would mask, and critical() separates keys from noise", async () => {
  // A gate rule on publishing needs a yes/no, not a masked string: is there a
  // key in this? findings() is that answer; critical() is the threshold.
  const { findings, critical } = await import("./redact.ts");
  const key = findings("KEY=sk-ant-api03-" + "Z".repeat(40));
  assert.ok(key.length >= 1, "a provider key is a finding");
  assert.ok(key.every((f) => typeof f.kind === "string" && f.n >= 1));
  assert.equal(critical(key), true);

  assert.deepEqual(findings("nothing secret here, page=2, sort=name"), []);
  assert.equal(critical([]), false);

  // An opaque query value is masked but is not a credential by itself.
  const opaque = findings("https://x.y/?sid=" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4");
  assert.ok(opaque.length >= 1);
  assert.equal(critical(opaque), false);
});

// ── cli-credential: a password on a command line or in a URL ────────────────

test("masks the password of a command-line user:password pair, keeps the user", async () => {
  // Found on the first day `search` ran over the real ledger: a curl --user
  // pair sat in a snippet unmasked while findings() said 0.
  const { findings, critical } = await import("./redact.ts");
  const curl = redact('curl --user "alice:hunter2wow" -o out.php https://h/x');
  assert.doesNotMatch(curl, /hunter2wow/);
  assert.match(curl, /--user "alice:\[redacted\]"/);
  assert.doesNotMatch(redact("curl -u bob:pa55word-x http://h"), /pa55word/);
  assert.match(redact("curl -u bob:pa55word-x http://h"), /-u bob:\[redacted\] http/);
  assert.doesNotMatch(redact("mysql -u root -pS3cretDb mydb"), /S3cretDb/);
  assert.match(redact("mysql -u root -pS3cretDb mydb"), /-p\[redacted\] mydb/);
  const found = findings("curl -u bob:pa55word-x http://h && mysql -pS3cret db");
  assert.deepEqual(found, [{ kind: "cli-credential", n: 2 }]);
  assert.equal(critical(found), true);
});

test("masks URL userinfo passwords, keeps user and host", () => {
  const out = redact("DATABASE=postgres://app:pw-9f8e7d@db.internal:5432/main");
  assert.doesNotMatch(out, /9f8e7d/);
  assert.match(out, /postgres:\/\/app:\[redacted\]@db\.internal:5432\/main/);
});

test("cli-credential rules leave look-alikes untouched", () => {
  for (const plain of [
    "git push -u origin main",
    "pip install --user requests",
    "mysql -u root -p mydb",
    "mysql --port=3306 -u root mydb",
    "http://localhost:3000/api?page=2",
    "ssh://git@github.com/x/y.git",
    "sort -u names.txt",
  ]) {
    assert.equal(redact(plain), plain, plain);
  }
});

// ── consistency: what redact() masks, findings() must not re-find ───────────

test("findings(redact(x)) is empty for every masked shape — the publish gate must not lie", async () => {
  // Measured on the JSONL mirror: 294 "findings" after redaction, all of them the
  // `[redacted]` stamp re-matched as a value or a JSON escape glued to a word.
  const { findings } = await import("./redact.ts");
  const samples = [
    "PASSWORD=hunter2wowsecret",
    '{"token": "abcdef1234567890abcdef"}',
    "STRIPE_SECRET_KEY = sk_live_0123456789abcdef",
    'curl --user "alice:hunter2wow" -o out.php https://h/x',
    "mysql -u root -pS3cretDb mydb",
    "DATABASE=postgres://app:pw-9f8e7d@db.internal:5432/main",
    'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" https://x',
  ];
  for (const sample of samples) {
    const once = redact(sample);
    assert.deepEqual(findings(once), [], once);
    assert.equal(redact(once), once, "redaction is idempotent");
  }
  // JSON-escaped prose next to a secret-sounding word is not a secret.
  const escaped = JSON.stringify({ text: "enter your password\nthen press enter; outputTokens 9;\nnext" });
  assert.deepEqual(findings(escaped), []);
  assert.equal(redact(escaped), escaped);
});

test("masks a Telegram bot token, bare, in an API URL and in a config line", () => {
  // Measured 29.09: a pasted token sat in plain text in the redacted mirror;
  // nothing matched it, and in `/bot<id>:<secret>/` no \b precedes the digits.
  const token = "1234567890:" + "AAH" + "x".repeat(32);
  for (const text of [
    `token is ${token} here`,
    `curl https://api.telegram.org/bot${token}/getMe`,
    `{"bot":"${token}"}`,
  ]) {
    const out = redact(text);
    assert.doesNotMatch(out, /x{32}/, out);
    assert.match(out, /\[redacted\]/);
    assert.deepEqual(findings(text).find((f) => f.kind === "provider-key")?.n, 1);
  }
  // A timestamp-and-hash pair is not a bot token.
  assert.equal(redact("20260929:abcdef0123456789abcdef0123456789"), "20260929:abcdef0123456789abcdef0123456789");
});
