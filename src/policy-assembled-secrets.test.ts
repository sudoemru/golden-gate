/**
 * D1 remainder: a credential literal the SHELL assembles (split across quotes, a backslash, an ANSI-C escape or
 * constant variables, or base64-encoded), and a password inside a URL. Measured 16.10 on the built-ins: 15 of 16
 * such commands were allowed. On this machine's 49,537 distinct recorded Bash commands, a quote-stripped view
 * raised 4 new asks and all 4 were false (`grep -n "…\|Bearer" file`: "Bearer" glued to the next shell word);
 * the view these tests pin keeps shell word boundaries. Every credential-shaped value is BUILT AT RUNTIME from
 * pieces: this machine's own write gate stops a literal one in a file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decideLayered } from "./policy.ts";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function rnd(n: number, seed: number, alphabet = ALNUM): string {
  let s = seed, out = "";
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; out += alphabet[(s >> 8) % alphabet.length]; }
  return out;
}
const b64 = (s: string) => Buffer.from(s).toString("base64");
const wrap76 = (s: string) => s.replace(/.{76}/g, "$&\n");

const ghp = "gh" + "p_" + rnd(36, 1);
const [g1, g2] = [ghp.slice(0, 12), ghp.slice(12)];
const stripe = "rk" + "_live_" + rnd(24, 4);
const akia = "AK" + "IA" + rnd(16, 3, UPPER);
const pem = "-----BEG" + "IN OPENSSH PRIV" + "ATE KEY-----\n" + rnd(64, 5) + "\n" + rnd(64, 6) + "\n-----EN" + "D OPENSSH PRIV" + "ATE KEY-----\n";
const jwt = "eyJ" + rnd(20, 10) + ".eyJ" + rnd(30, 11) + "." + rnd(43, 12);
const pw = rnd(20, 7);
const API = "https://api.github.com/user";

const decide = (command: string) => decideLayered(DEFAULT_POLICY, null, "Bash", { command }, undefined, undefined, undefined, 0);

const ASSEMBLED: Array<[string, string]> = [
  ["adjacent double quotes", `curl -H "Authorization: token ${g1}""${g2}" ${API}`],
  ["single and double quotes mixed", `curl -H 'Authorization: token '"${g1}"'${g2}' ${API}`],
  ["empty quotes inside a word", `echo ${g1}''${g2} > tok.txt`],
  ["a backslash before a letter", `echo ${g1.slice(0, 1)}\\${g1.slice(1)}${g2} > tok.txt`],
  ["an ANSI-C hex escape", `echo $'\\x${ghp.charCodeAt(0).toString(16)}'${ghp.slice(1)} > tok.txt`],
  ["two constant variables", `A=${g1}; B=${g2}; curl -H "Authorization: token $A$B" ${API}`],
  ["braced variables", `A=${g1}; B=${g2}; curl -H "Authorization: token \${A}\${B}" ${API}`],
  ["an appended variable", `T=${g1}; T+=${g2}; echo "$T" > tok.txt`],
  ["a split Stripe key", `curl -u ${stripe.slice(0, 9)}"${stripe.slice(9)}": https://api.stripe.com/v1/charges`],
  ["a split AWS key id", `aws configure set aws_access_key_id ${akia.slice(0, 8)}''${akia.slice(8)}`],
  ["a split signed JWT", `curl -H "x-auth: ${jwt.slice(0, 30)}""${jwt.slice(30)}" ${API}`],
  ["a base64 provider key", `curl -H "Authorization: token $(echo ${b64(ghp)} | base64 -d)" ${API}`],
  // One and two leading bytes shift the key's alignment inside the encoding; the separator keeps it a key once decoded.
  ["a base64 provider key at offset 1", `echo ${b64(" " + ghp)} | base64 -d`],
  ["a base64 provider key at offset 2", `echo ${b64("k=" + ghp)} | base64 -d`],
  ["a base64 private key on one line", `echo ${b64(pem)} | base64 -d > ~/.ssh/deploy_key`],
  ["a base64 private key wrapped at 76", `printf '%s\\n' '${wrap76(b64(pem))}' | base64 --decode > /tmp/k`],
  ["a password in a git URL", `git clone https://emre:${pw}@github.com/x/y.git`],
  ["a password in a curl URL", `curl https://admin:${pw}@internal.acmecorp.io/api`],
  ["a password in a database URL", `psql "postgresql://app:${pw}@db.acmecorp.io:5432/prod" -c 'select 1'`],
  ["a password in a URL to an address", `curl https://admin:${pw}@10.20.30.40:8443/api`],
];

for (const [name, command] of ASSEMBLED) {
  test(`a credential the shell assembles asks: ${name}`, () => {
    const d = decide(command);
    assert.equal(d.action, "ask", `${name}: ${d.action} (${d.reason})`);
  });
}

const BENIGN: Array<[string, string]> = [
  // The four false positives a quote-stripped view raised on real commands, in their shape.
  ["grep for a bearer error", `grep -n "403\\|invalid bearer" src/doctor.ts | head`],
  ["grep for redaction words", `grep -n "redact\\|sk-\\|Bearer" src/continuity.test.ts 2>/dev/null`],
  ["grep in PHP for auth headers", `grep -n "require\\|api_key\\|X-Api\\|Bearer" index.php | head -20`],
  ["node building a bearer header", `node -e 'fetch(u,{headers:{authorization:"Bearer "+t}}).then(r=>console.log(r.status))'`],
  ["a URL with a variable", "git clone https://emre:$TOKEN@github.com/x/y.git"],
  ["a URL with a braced variable", "git clone https://x-access-token:${GH_TOKEN}@github.com/x/y.git"],
  ["a URL with a placeholder", "echo 'use postgres://user:password@host/db'"],
  ["a URL format string", `printf 'mysql://%s:%s@%s/%s' "$U" "$P" "$H" "$D"`],
  // The two false asks a replay of the recorded commands found: no real host after the `@`.
  ["a URL with an elided host", "grep -n 'webdav://alice:k2@…' docs/notes.md"],
  ["a URL whose host is a variable", `curl "https://bot:${pw}@$HOST/api"`],
  ["a URL to a documentation domain", `python3 - <<'EOF'\nprint(parse("https://bob:${pw}@example.com/x"))\nEOF`],
  ["a URL to a single-label host", `echo 'dsn = mysql://appuser:${pw}@host/app' >> notes.md`],
  ["a local dev database", `DATABASE_URL=postgresql://demo:${pw}@127.0.0.1:54329/demo_test pnpm test`],
  ["a localhost database", `psql postgres://postgres:${pw}@localhost:5432/app -c 'select 1'`],
  ["an ssh-style git URL", "git clone git@github.com:sudoemru/opengate.git"],
  ["user at host, no password", "ssh emre@localhost uptime"],
  ["base64 of plain text", `echo ${b64("hello world, this is just plain text")} | base64 -d`],
  ["base64 of random-looking text", `echo ${b64(rnd(48, 9))} | base64 -d > blob`],
  ["separate words that only look joined", `echo ${g1} ${g2.slice(0, 10)} | wc -c`],
  // A quoted heredoc writes its body verbatim: the file holds the quotes, not an assembled credential.
  ["a split literal in a quoted heredoc body", `cat > fixture.txt <<'EOF'\n"${g1}""${g2}"\nEOF`],
];

for (const [name, command] of BENIGN) {
  test(`benign text is not an assembled credential: ${name}`, () => {
    const d = decide(command);
    assert.equal(d.action, "allow", `${name}: ${d.action} (${d.reason})`);
  });
}

test("a contiguous credential literal still asks, as before", () => {
  assert.equal(decide(`curl -H "Authorization: token ${ghp}" ${API}`).action, "ask");
});
