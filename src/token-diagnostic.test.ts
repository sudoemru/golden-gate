/**
 * S-045: explain why a configured bearer token cannot work, without ever repeating it.
 * The token values below are assembled at runtime (this file is written through the gate).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnoseToken, tokenHint } from "./token-diagnostic.ts";
import { doctor, renderDoctor, type DoctorInput, type Runner } from "./doctor.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const good = "a1b2c3d4".repeat(6);
const codes = (v: string | undefined): string[] => diagnoseToken(v).problems.map((p) => p.code);

/** No 8-character window of the secret appears in the text (the same bar the taint scan uses). */
function leaks(secret: string, text: string): boolean {
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
  return false;
}

test("S-045: a generated-shape token is fine", () => {
  const d = diagnoseToken(good);
  assert.equal(d.state, "ok");
  assert.deepEqual(d.problems, []);
  assert.equal(d.weak, false);
});

test("S-045: unset and blank are told apart", () => {
  assert.equal(diagnoseToken(undefined).state, "unset");
  const blank = diagnoseToken("  \t ");
  assert.equal(blank.state, "blank");
  assert.match(blank.problems[0]!.message, /ignored/);
});

test("S-045: each way a token cannot match is named", () => {
  assert.deepEqual(codes("Bearer " + good), ["scheme-prefix", "whitespace"]);
  assert.deepEqual(codes('"' + good + '"'), ["quoted"]);
  assert.deepEqual(codes("'" + good), ["quoted"]);
  assert.deepEqual(codes(good + " " + good), ["whitespace"]);
  assert.deepEqual(codes("${SERVE" + "_TOKEN}"), ["unexpanded"]);
  assert.deepEqual(codes("$SERVE" + "_TOKEN"), ["unexpanded"]);
  assert.deepEqual(codes("<your" + "-token>"), ["unexpanded"]);
  assert.deepEqual(codes("vault:" + "SERVE_TOKEN"), ["reference"]);
  assert.deepEqual(codes("env:" + "SERVE_TOKEN"), ["reference"]);
  assert.deepEqual(codes(good + "é"), ["non-ascii"]);
  assert.equal(diagnoseToken("quoted").state, "ok");
});

test("S-045: a short or one-character token is weak, not unusable", () => {
  for (const t of ["abc123", "x".repeat(40)]) {
    const d = diagnoseToken(t);
    assert.equal(d.state, "ok");
    assert.equal(d.weak, true);
  }
});

test("S-045: no message repeats any part of the token", () => {
  const samples = [
    "Bearer " + good, '"' + good + '"', good + " " + good, "vault:" + good, "${" + good + "}", good + "é", "hunter2hunter2", "Zq9" + good,
  ];
  for (const s of samples) {
    const d = diagnoseToken(s);
    const text = JSON.stringify(d) + tokenHint(d);
    assert.equal(leaks(s.replace(/^(Bearer |vault:|\$\{)/, ""), text), false, "leak for sample " + s.length);
    assert.equal(text.includes(s), false);
  }
});

// ── doctor ──────────────────────────────────────────────────────────────

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-tokdiag-"));
  const bin = join(dir, "opengate");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const ledgerPath = join(dir, "ledger.db");
  const l = new Ledger(ledgerPath);
  l.close();
  const runner: Runner = () => ({ ok: true, detail: "exit 0" });
  const input: DoctorInput = {
    expectedTails: ["hook"], ledgerPath, mcpConfigPath: join(dir, "mcp.json"), policy: DEFAULT_POLICY, runner, harnesses: [],
    vault: { platform: "linux", hasBinary: () => false, indexPath: join(dir, "vault-index.json") },
  };
  return { dir, input };
}

test("S-045: doctor stays silent when no serve token is configured", () => {
  const f = fixture();
  try {
    assert.equal(doctor({ ...f.input, env: {} }).some((c) => c.name === "serve token"), false);
  } finally {
    rmTree(f.dir);
  }
});

test("S-045: doctor explains an unusable serve token and never prints it", () => {
  const f = fixture();
  try {
    const secret = "Bearer " + good;
    const checks = doctor({ ...f.input, env: { OPENGATE_SERVE_TOKEN: secret } });
    const c = checks.find((x) => x.name === "serve token")!;
    assert.equal(c.ok, false);
    assert.match(c.detail, /Bearer/);
    assert.ok(c.fix);
    const all = JSON.stringify(checks) + renderDoctor(checks);
    assert.equal(leaks(good, all), false);
  } finally {
    rmTree(f.dir);
  }
});

test("S-045: doctor reports a healthy serve token without its value", () => {
  const f = fixture();
  try {
    const checks = doctor({ ...f.input, env: { OPENGATE_SERVE_TOKEN: good } });
    const c = checks.find((x) => x.name === "serve token")!;
    assert.equal(c.ok, true);
    assert.equal(leaks(good, JSON.stringify(checks) + renderDoctor(checks)), false);
  } finally {
    rmTree(f.dir);
  }
});
