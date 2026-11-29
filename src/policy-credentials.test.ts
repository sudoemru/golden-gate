/**
 * Credential rules of the gate (D1 / X1, W1): a raw credential assigned in a Bash
 * command, a private key or a signed JWT in content about to be written.
 *
 * Every token is BUILT by concatenation: this file is itself written through the gate,
 * and a literal key here would be the incident it tests for. Strings are judged by
 * decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { critical, findings, SECRET_SOURCES } from "./redact.ts";

const awsSecret = "wJalrXUtnFEMI" + "/K7MDENG/bPxRfiCY" + "EXAMPLEKEY";
const ghp = "ghp_" + "a1B2c3D4e5".repeat(4);
const b64 = (s: string): string => Buffer.from(s).toString("base64url");
const sig = b64("0123456789abcdef0123456789abcdef");
const jwtSigned = b64('{"alg":"HS256","typ":"JWT"}') + "." + b64('{"sub":"1234567890","name":"x"}') + "." + sig;
const jwtNoSig = b64('{"alg":"none"}') + "." + b64('{"sub":"1"}') + ".";
const pemHead = "-----BEGIN " + "RSA PRIVATE KEY-----";
const pemEnd = "-----END " + "RSA PRIVATE KEY-----";
const pemBody = ("MIIEowIBAAKCAQEA" + "x7Qk9fZr".repeat(8)).slice(0, 64);
const pem = `${pemHead}\n${pemBody}\n${pemBody}\n${pemEnd}\n`;

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const write = (content: string, file_path = "/p/src/a.ts") => decide(DEFAULT_POLICY, "Write", { file_path, content }).action;

test("X1: a raw credential literal in a Bash command asks", () => {
  assert.equal(bash(`export AWS_SECRET_ACCESS_KEY=${awsSecret}`), "ask");
  assert.equal(bash(`GITHUB_TOKEN=${ghp} gh pr list`), "ask");
  assert.equal(bash(`curl -s -H "Authorization: Bearer ${jwtSigned}" https://api.example.test/v1`), "ask");
  assert.equal(bash(`curl -H 'Authorization: Bearer ${ghp}' https://x.test`), "ask");
  assert.equal(bash("db_password=hunter2"), "ask");
  assert.equal(bash("Client_Secret=hunter2"), "ask");
  assert.equal(bash(`aws_secret_access_key = ${awsSecret}`), "ask");
});

test("X1: a credential literal inside a heredoc body that writes a file asks too", () => {
  assert.equal(bash("cat > creds.ini <<'EOF'\n[default]\ndb_password=Xk9f-q2zR7\nEOF"), "ask");
  assert.equal(bash(`cat > k.pem <<'EOF'\n${pem}EOF`), "ask");
});

test("X1: a credential literal hidden in a command substitution asks", () => {
  assert.equal(bash("DB_PASSWORD=$(printf hunter2) psql"), "ask");
  assert.equal(bash("DB_PASSWORD=`printf 'hunter2 FAKE_SUFFIX'` psql"), "ask");
});

test("X1 must stay allow: references, not literals", () => {
  assert.equal(bash('curl -H "Authorization: Bearer $TOKEN" http://localhost:3000'), "allow");
  assert.equal(bash('curl -H "Authorization: Bearer ${GITHUB_TOKEN}" http://localhost:3000'), "allow");
  assert.equal(bash("export TOKEN=$(pass show service/token)"), "allow");
  assert.equal(bash("export API_KEY=$(op read op://vault/item/key)"), "allow");
  assert.equal(bash("API_KEY=vault:secret/data/app#key node run.js"), "allow");
  assert.equal(bash("AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY aws s3 ls"), "allow");
  assert.equal(bash('GITHUB_TOKEN="$(gh auth token)" ./deploy.sh'), "allow");
  assert.equal(bash('git commit -m "rotate the api token handling"'), "allow");
  assert.equal(bash("grep -rn 'password' src/ | head"), "allow");
  assert.equal(bash("echo token: [redacted]"), "allow");
  assert.equal(bash("cp .env.example .env"), "allow");
});

test("X1 must stay allow: a masked-only password and placeholders do not ask", () => {
  assert.equal(findings("password: p").some((f) => f.kind === "masked-password"), true);
  assert.equal(critical(findings("password: p")), false);
  assert.equal(bash("export OPENAI_API_KEY=your-key-here"), "allow");
  assert.equal(bash("export OPENAI_API_KEY=changeme"), "allow");
  assert.equal(bash("export API_KEY=xxx"), "allow");
});

test("private-key with a body written to a file is denied; the header alone is prose", () => {
  assert.equal(write(pem, "/p/keys/server.key"), "deny");
  assert.equal(decide(DEFAULT_POLICY, "Edit", { file_path: "/p/a.txt", old_string: "x", new_string: pem }).action, "deny");
  const encrypted = `${pemHead}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABCDEF0123456789\n\n${pemBody}\n${pemEnd}\n`;
  assert.equal(write(encrypted), "deny");
  // must stay allow
  assert.equal(write(`grep -c "${pemHead}" key.txt`), "allow", "a grep pattern");
  assert.equal(write(`// the file starts with ${pemHead}\n`), "allow", "prose about the format");
  assert.equal(write(`const header = "-----BEGIN " + "RSA PRIVATE KEY-----";`), "allow", "a fixture built by concatenation");
  assert.equal(write("-----BEGIN " + `PUBLIC KEY-----\n${pemBody}\n-----END ` + "PUBLIC KEY-----"), "allow", "a public key is public");
  assert.equal(write(`${pemHead}\n...\n${pemEnd}`), "allow", "a documentation placeholder");
});

test("a signed JWT in written content asks; placeholders and unsigned tokens do not", () => {
  assert.equal(write(`const t = "${jwtSigned}";`), "ask");
  assert.equal(decide(DEFAULT_POLICY, "Edit", { file_path: "/p/a.md", old_string: "x", new_string: `token ${jwtSigned}` }).action, "ask");
  // must stay allow
  assert.equal(write("Authorization: Bearer eyJ...\ntoken = eyJhbGciOi..."), "allow", "docs placeholder");
  assert.equal(write("const jwt = 'eyJ…';"), "allow");
  assert.equal(write(`const t = "${jwtNoSig}";`), "allow", "alg none, empty signature");
  assert.equal(write(`${b64('{"a":1}')}.${b64('{"b":2}')}.${sig}`), "allow", "not a JWT-shaped pair");
  assert.equal(write("fixture: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.short"), "allow", "signature too short to be real");
  assert.equal(write("see https://example.test/schema/eyJhbGciOiJIUzI1NiJ9.json"), "allow", "a file name, two segments");
});

test("the well-known documentation sample JWT is not a leak", () => {
  const sample = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  assert.equal(write(`example: ${sample}`, "/p/docs/auth.md"), "allow");
});

test("must stay allow: test fixtures, docs, env-reading code, .env.example", () => {
  assert.equal(write(`const token = "ghp_" + "a".repeat(36);\nconst k = ["sk", "live", "x".repeat(24)].join("_");`, "/p/src/x.test.ts"), "allow");
  assert.equal(write('const key = process.env.OPENAI_API_KEY;\nconst t = os.environ["GITHUB_TOKEN"]', "/p/src/c.ts"), "allow");
  assert.equal(write('curl -H "Authorization: Bearer $TOKEN" https://x.test', "/p/README.md"), "allow");
  assert.equal(write("OPENAI_API_KEY=your-key-here\nDB_PASSWORD=changeme\nSTRIPE_KEY=xxx\nJWT_SECRET=<your-secret>\n", "/p/docs/env-example.md"), "allow");
  assert.equal(write("password: string;\ntokens = json.load(open(path))", "/p/src/types.ts"), "allow");
});

test("#125: a Resend key is a provider key to the gate too: a command asks, written content is denied", () => {
  const seg = (n: number) => "aB3dE5gH7jK9mN2pQ4sT6vW8yZ1".repeat(2).slice(0, n);
  const resend = "re" + "_" + seg(8) + "_" + seg(24);
  assert.equal(bash(`K="${resend}"; curl -s https://api.example.test/domains`), "ask");
  assert.equal(write(`const key = "${resend}";\n`), "deny");
  // a Python name of the same length and segments is not a key
  assert.equal(bash("python -c 'import re; re_compile_all = 1'"), "allow");
  assert.equal(write("re_abcdefgh_abcdefghijklmnopqrstuvwx = compile(x)\n"), "allow");
});

// ── todo #127: a long random token under a SHORT shell variable (redact.ts OPAQUE_ASSIGNMENT) ──
// Bodies come from a seeded generator at runtime, so no line of this file is a key.
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ" + "abcdefghijklmnopqrstuvwxyz" + "0123456789";
function drawn(n: number, seed: number): string {
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out += ALNUM[(s >>> 16) % 62];
  }
  return out;
}
/** n random base62 characters holding an upper, a lower and a digit whatever the draw. */
const rnd = (n: number, seed: number) => "Q" + "k" + "7" + drawn(n - 3, seed);
const editOf = (new_string: string) => decide(DEFAULT_POLICY, "Edit", { file_path: "/p/test/a.test.ts", old_string: "x", new_string }).action;
const notebookOf = (new_source: string) => decide(DEFAULT_POLICY, "NotebookEdit", { notebook_path: "/p/n.ipynb", new_source }).action;

test("#127: a long random token under a short shell variable asks in a Bash command, never denies", () => {
  const tok = rnd(56, 21);
  const t36 = rnd(36, 22);
  for (const command of [
    // the measured case: a key in `K="…"` for an ssh one-liner
    `ssh -i ~/.ssh/vps root@host 'K="${tok}"\necho "--- key test"; curl -s -H "Authorization: $K" https://api.example.test/v1/search'`,
    `K=${tok}; curl -s -H "X-Key: $K" https://api.example.test`,
    `export RK=${t36}`,
    `RK=${t36} node send.mjs`,
    `cd app && T='${tok}' ./run.sh`,
    `set -e\nK="${t36}"\ncurl -s -u "api:$K" https://api.example.test`,
  ]) {
    const d = decide(DEFAULT_POLICY, "Bash", { command });
    assert.equal(d.action, "ask", command);
    assert.equal(d.reason, "A raw credential in a shell command", command);
  }
});

test("#127: the short-name token is a Bash rule only: written content and heredoc data stay allowed", () => {
  const tok = rnd(56, 23);
  const t36 = rnd(36, 24);
  // test fixtures in written content keep working (redact still masks them; the gate does not stop them)
  assert.equal(write(`K="${tok}"\nexport RK=${t36}\n`, "/p/test/fixture.sh"), "allow");
  assert.equal(write(`const cmd = \`K="${tok}"; curl -s https://x.test\`;\n`, "/p/src/x.test.ts"), "allow");
  assert.equal(editOf(`RK=${t36} node send.mjs`), "allow");
  assert.equal(notebookOf(`!K=${tok} ./run.sh`), "allow");
  // a heredoc BODY that writes a fixture is data, like the long secret-named assignment (review F16-2)
  assert.equal(bash(`cat > test/fixture.env <<'EOF'\nK=${tok}\nEOF`), "allow");
  assert.equal(bash(`git commit -q -F - <<'EOF'\ntest: cover K=${tok}\nEOF`), "allow");
  // and the pattern is wired exactly once: a Bash ask on the command with heredoc bodies removed
  const wired = DEFAULT_POLICY.rules.filter((r) => [...Object.values(r.argMatches ?? {}), ...Object.values(r.fileMatches ?? {})].includes(SECRET_SOURCES.opaqueAssignment));
  assert.deepEqual(wired.map((r) => [r.tool, Object.keys(r.argMatches ?? {}), r.action]), [["Bash", ["command_nobody"], "ask"]]);
});

test("#127: look-alikes of a short-name token do not ask in a Bash command", () => {
  for (const command of [
    `echo "v=DKIM1; k=rsa; t=s; p=MIG${rnd(69, 31)}"`, // DKIM public key: a lowercase name
    `curl -s http://localhost:3000/items | jq '.[] | select(.id == "${rnd(40, 32)}")'`, // an object id
    `echo '{"id":"${rnd(35, 33)}","object":"chat.completion"}' | jq .`, // JSON colon form
    `grep -n 'Session ID: ${rnd(32, 34)}' log.txt`,
    `echo R040 S= "${rnd(64, 35)}"`, // a space after the =: not a shell assignment
    `node -e 'const PEM_BODY = "${rnd(64, 36)}"; console.log(PEM_BODY.length)'`, // a declaration
    `curl -sI http://localhost:3000 | grep -i 'ETag: ${rnd(43, 37)}'`,
    `ssh-keygen -lf key.pub | grep 'SHA256:${rnd(43, 38)}'`, // an SSH fingerprint
    `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION=${rnd(43, 39)} npm run build`, // a long, readable name
    `open "https://auth.example.test/authorize?code_challenge=${rnd(43, 40)}&code_challenge_method=S256"`,
    `stripe checkout sessions retrieve cs_test_${rnd(58, 41)}`, // a Stripe object id
    "H=3f2a9c1e5b7d4c8a9e0f1a2b3c4d5e6f7a8b9c0d; git show $H", // git SHA: no upper case
    "H=3F2A9C1E5B7D4C8A9E0F1A2B3C4D5E6F7A8B9C0D; echo $H", // hex digest: no lower case
    "ID=550e8400-e29b-41d4-a716-446655440000 ./fetch.sh", // UUID
    `V=${rnd(43, 43)}= ./decode.sh`, // base64 with padding
    `IV=${rnd(20, 44)}+${rnd(20, 45)}/${rnd(10, 46)} ./dec.sh`, // base64 with + and /
    `I=sha512-${rnd(40, 47)}+${rnd(44, 48)}== npm ci`, // npm integrity
    `U=${rnd(32, 50)}.example.test/path; curl -s "https://$U"`, // a host name
    `K=${rnd(31, 51)} ./run.sh`, // one short of the bar
    "K=abcdefghijklmnopqrstuvwxyz0123456789 ./run.sh", // no upper case
    "K=$PEXELS_API_KEY; curl -s -H \"Authorization: $K\" http://localhost:3000", // a reference, not a literal
    `PEXK=${rnd(40, 52)} ./run.sh`, // four characters: out of scope on purpose (see redact.ts)
  ]) assert.equal(bash(command), "allow", command);
});

test("#126: a Turnstile secret key is a provider key to the gate; the public site key is not", () => {
  const TS = "0x4" + "AAAAAAA";
  const secretKey = TS + rnd(10, 61) + "_" + rnd(8, 62) + "-" + rnd(5, 63); // 35 characters
  const siteKey = TS + rnd(7, 71) + "_" + rnd(6, 72); // 24 characters
  assert.equal(bash(`echo ${secretKey} | npx wrangler secret put CF_CHALLENGE`), "ask");
  assert.equal(write(`const keys = ["${siteKey}", "${secretKey}"];\n`, "/p/src/cf.ts"), "deny");
  // must stay allow: the site key ships in every page, and Cloudflare's documented dummy keys are public
  assert.equal(write(`<div class="cf-turnstile" data-sitekey="${siteKey}"></div>\n`, "/p/src/page.html"), "allow");
  assert.equal(bash(`curl -s http://localhost:3000 | grep -c '${siteKey}'`), "allow");
  assert.equal(write('const TEST_KEYS = { site: "1x00000000000000000000AA", server: "1x0000000000000000000000000000000AA" };\n', "/p/test/cf.test.ts"), "allow");
});
