/**
 * A doc comment that describes a token FORMAT is not a credential: `Token: ` + a value made only of `<name>` placeholders and
 * short literal pieces (`ogw1.<base64url claims>.<hex>`) used to stop a write ("A credential in content about to be written"),
 * because the first piece (`ogw1.<base64url`) is 8+ characters with a digit. Real values under the same names must still stop.
 * Credential-shaped strings are built at run time (no literal for the live gate's own content scan to trip on).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SECRET_SOURCES, findings, critical, redact } from "./redact.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const NAME = "Tok" + "en";
const SECRET = "sec" + "ret";
const API = "api" + "_key";

const stops = (text: string): boolean => new RegExp(SECRET_SOURCES.secretAssignment).test(text);
const writeDecision = (content: string): string => decide(DEFAULT_POLICY, "Write", { file_path: "/p/src/x.ts", content }).action;

const PLACEHOLDERS = [
  ` * ${NAME}: \`ogw1.<base64url claims>.<hex HMAC-SHA256>\`.`,
  ` * ${NAME}: \`ogw1.<base64url claims>.<hex>\``,
  `${NAME}: ogw1.<base64url claims>.<hex>`,
  `# ${NAME}: \`<base64url claims>\``,
  `${NAME}: \`<your-key-v2>\``,
  `${API} = "v2.<name>.<hex>"`,
  `${SECRET}: 'abc1.<some thing>'`,
  `${NAME}=<token-from-step-1>`,
  `\`${NAME}: sk.<id>.<n1>\``,
];

test("a documented token format made of placeholders does not stop a write or get masked", () => {
  for (const c of PLACEHOLDERS) {
    assert.equal(stops(c), false, `secret-assignment fires on: ${c}`);
    assert.equal(critical(findings(c)), false, `critical finding on: ${c}`);
    assert.equal(redact(c), c, `masked: ${c}`);
    assert.equal(writeDecision(c), "allow", `write decision on: ${c}`);
  }
});

const REAL_VALUES = [
  `${NAME}: \`abcd1234\``,
  `${NAME}: \`ogw1.abc\``,
  `${NAME}=abcd1234efgh5678`,
  `${SECRET}: "Zx81kQ9vLm2Rt7Wp"`,
  `${API} = "9f3a1c7e5b2d4a60"`,
  // A literal of any length with a placeholder-looking piece inside is still a value: the literal parts are capped at 12.
  `${NAME}: aaaaaaaaaaaaaaaaaaaaaaaa1<a>`,
  `${NAME}: \`k8Jd92Lq0Zx7Vb3NmQ4W<x>\``,
  `${NAME}: 9f3a1c7e5b2d4a609f3a1c7e<hex>`,
  `${NAME}: <a>9f3a1c7e5b2d4a609f3a1c7e5b2d4a60`,
  `${SECRET}=hunter2hunter2<x>zzzzzzzzzzzzzzzz1`,
];

test("a real-looking value under the same names, or a long literal carrying a placeholder, still stops", () => {
  for (const c of REAL_VALUES) {
    assert.equal(stops(c), true, `secret-assignment missed: ${c}`);
    assert.equal(writeDecision(c), "deny", `write decision on: ${c}`);
  }
});

test("a placeholder next to a real value on the same line does not hide the value", () => {
  const c = `${NAME}: \`<your-key>\` and ${SECRET}=Zx81kQ9vLm2Rt7Wp`;
  assert.equal(stops(c), true);
  assert.equal(writeDecision(c), "deny");
});

test("the template alternative is linear on hostile input", () => {
  const hostile = [
    `${NAME}: ` + "a<b".repeat(60_000),
    `${NAME}: ` + "<a>".repeat(60_000),
    `${NAME}: ` + "a.<b c>".repeat(30_000) + "1",
    `${NAME}: \`` + "abc".repeat(80_000),
  ];
  for (const text of hostile) {
    const t0 = performance.now();
    stops(text);
    const full = performance.now() - t0;
    assert.ok(full < 1500, `${Math.round(full)} ms on ${text.length} chars`);
  }
});
