// Secret-assignment checks stay linear (#99). The value checks (has a digit? mixed case? where does
// a password end?) read the whole value run, and were re-run from every secret name inside it:
// `api_key=api_key=…` cost 1 s in redact() and 3.3 s in decide() at 32 KB, growing ~4× per doubling.
// They now look at most RUN_CAP (256) characters in; a longer value counts as having the property,
// so a long run only ever masks and asks MORE. Tokens are assembled at runtime so no source line is
// itself a realistic secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findings, redact } from "./redact.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { assertScales, timed } from "./scaling.testkit.ts";

const j = (...p: string[]) => p.join("");
const N = 200_000;
const rep = (t: string, n = N) => t.repeat(Math.ceil(n / t.length)).slice(0, n);
const kinds = (t: string) => findings(t).map((f) => f.kind);
const API_KEY = j("api", "_key");
const PASSWORD = j("pass", "word");

const HOSTILE = [
  `${API_KEY}=`,
  `${PASSWORD}=`,
  j("sec", "ret:"),
  j("tok", "en="),
  `${API_KEY}=a.`,
  j("tok", "en=<a "),
  `${PASSWORD}=<a `,
  // runs just under the cap, each with many names: the bounded scans' worst case
  `${API_KEY}=`.repeat(31) + " ",
  `${PASSWORD}=`.repeat(27) + " x ",
  // #125: the Resend prefix, and a short shell name in front of (escaped) quotes and mixed runs
  j("r", "e_"),
  j("r", "e_", "Ab1Cd2Ef", "_"),
  " K=",
  ' K="aB1',
  "\\nK=\\\"",
  // #126: the Turnstile prefix, alone and as a run of key-length bodies
  j("0x4", "AAAA"),
  j("0x4", "AAAAAAA", "aB1".repeat(8), "c-"),
];
for (const t of HOSTILE) {
  test(`redact/findings/decide stay fast on 200 KB of ${JSON.stringify(t.slice(0, 24))}`, () => {
    // Fast means linear: under 2 s outright, else at most 3× the half-size input (scaling.testkit.ts).
    for (const [name, f] of [
      ["redact", (text: string) => redact(text)],
      ["findings", (text: string) => findings(text)],
      ["decide Bash", (text: string) => decide(DEFAULT_POLICY, "Bash", { command: text })],
      ["decide Write", (text: string) => decide(DEFAULT_POLICY, "Write", { file_path: "/tmp/x", content: text })],
    ] as const) {
      assertScales(name, N, (n) => { const text = rep(t, n); return timed(() => f(text)); });
    }
  });
}

test("#125: one long mixed run after a short name, refused at its end, stays linear", () => {
  // The value is greedy and then refused (a `+` says base64): every shorter end is refused too,
  // once each. One start, one walk back.
  for (const [name, f] of [
    ["redact", (text: string) => redact(text)],
    ["findings", (text: string) => findings(text)],
    // #127: the same pattern is a Bash rule of the gate (on the command with heredoc bodies removed)
    ["decide", (text: string) => decide(DEFAULT_POLICY, "Bash", { command: text })],
  ] as const) {
    assertScales(name, N, (n) => { const text = " K=" + rep("aB1", n) + "+"; return timed(() => f(text)); });
  }
});

test("a value longer than the cap counts as a secret: it masks and asks, never passes", () => {
  const text = rep(`${API_KEY}=`);
  assert.equal(redact(text), `${API_KEY}=[redacted]`);
  assert.ok(kinds(text).includes("secret-assignment"));
  assert.equal(decide(DEFAULT_POLICY, "Bash", { command: text }).action, "ask");
  assert.equal(decide(DEFAULT_POLICY, "Write", { file_path: "/tmp/x", content: text }).action, "deny");
  // a password value that does not end where a password ends: masked once it is past the cap
  const long = `${PASSWORD}=` + "q".repeat(300) + " and more";
  assert.equal(redact(long), `${PASSWORD}=[redacted] and more`);
});

test("under the cap the checks are unchanged", () => {
  const secret = j("S3cret", "Value99");
  assert.equal(redact(`${API_KEY}=${secret}`), `${API_KEY}=[redacted]`);
  assert.ok(kinds(`${API_KEY}=${secret}`).includes("secret-assignment"));
  // a long value with the digit far in is still found, as before
  const far = "a".repeat(250) + "7";
  assert.equal(redact(`${API_KEY}=${far}`), `${API_KEY}=[redacted]`);
  // short lowercase values stay readable, and a later name does not glue them into one secret
  for (const text of [j("tok", "en=abc-", API_KEY, "=xyz"), `${API_KEY}=abcdefgh`, j("tok", "en=<your token here>"), `${PASSWORD}=` + "q".repeat(250) + " and more"]) {
    assert.equal(redact(text), text, text);
    assert.deepEqual(findings(text), [], text);
  }
  // prose after a password is still not a password
  assert.equal(redact(`${PASSWORD}: the user chose it`), `${PASSWORD}: the user chose it`);
});
