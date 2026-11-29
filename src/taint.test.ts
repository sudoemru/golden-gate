/**
 * S-043: known-value taint scan. Secret values are assembled at runtime (this file is written
 * through the gate) and none is ever asserted into a message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnownValueScanner, knownSecretValues } from "./taint.ts";
import { assertScales, timed } from "./scaling.testkit.ts";
import { rmTree } from "./fs.testkit.ts";
import type { ExecFn } from "./vault.ts";

const R = "[redacted]";
const long = "Qm4" + "x7Zk3P9vB5nL2" + "tRw8Yd6Hc1";
const mid = "orchid-" + "4471";

test("S-043: an exact occurrence is redacted, the rest of the text is untouched", () => {
  const s = new KnownValueScanner([long]);
  const r = s.redactText(`before ${long} after`);
  assert.equal(r.text, `before ${R} after`);
  assert.equal(r.hits, 1);
});

test("S-043: every occurrence goes, and nothing is touched when absent", () => {
  const s = new KnownValueScanner([long, mid]);
  assert.equal(s.redactText(`${long}|${mid}|${long}`).text, `${R}|${R}|${R}`);
  const clean = "nothing to see here";
  assert.deepEqual(s.redactText(clean), { text: clean, hits: 0 });
});

test("S-043: an 8-character window of a long secret is redacted (truncated or partial leaks)", () => {
  const s = new KnownValueScanner([long]);
  const part = long.slice(5, 14);
  const r = s.redactText(`tail was ${part} ok`);
  assert.equal(r.text, `tail was ${R} ok`);
  assert.equal(r.hits, 1);
  assert.equal(s.redactText(`seven ${long.slice(0, 7)} chars`).hits, 0);
});

test("S-043: overlapping and adjacent windows merge into one redaction", () => {
  const s = new KnownValueScanner([long]);
  assert.equal(s.redactText(`[${long.slice(2, 20)}]`).text, `[${R}]`);
});

test("S-043: secrets of 8 to 15 characters are matched exactly, not by window", () => {
  const s = new KnownValueScanner([mid]);
  assert.equal(s.redactText(`x ${mid} y`).text, `x ${R} y`);
  assert.equal(s.redactText(`x ${mid.slice(0, 8)} y`).hits, 0);
});

test("S-043: values shorter than 8 characters and degenerate ones are ignored", () => {
  const s = new KnownValueScanner(["short", "", "aaaaaaaaaaaaaaaaaaaaaaaa", "        "]);
  assert.equal(s.size, 0);
  assert.equal(s.redactText("short aaaaaaaaaaaaaaaaaaaaaaaa").hits, 0);
});

test("S-043: low-diversity windows of a real secret do not redact padding", () => {
  const s = new KnownValueScanner(["Kd83Jx" + "========" + "Pq72Lm9Z"]);
  assert.equal(s.redactText("=============== a ===== b").hits, 0);
  assert.equal(s.redactText("Kd83Jx========Pq72Lm9Z").hits, 1);
});

test("S-043: structured values are walked, keys and non-strings are kept", () => {
  const s = new KnownValueScanner([long]);
  const input = { content: [{ type: "text", text: `a ${long} b` }], n: 3, ok: true, nested: { list: [long, "fine"] }, [long]: "key stays" };
  const r = s.redactValue(input) as { value: typeof input; hits: number };
  assert.equal(r.hits, 2);
  assert.equal(r.value.content[0]!.text, `a ${R} b`);
  assert.deepEqual(r.value.nested.list, [R, "fine"]);
  assert.equal(r.value.n, 3);
  assert.equal(r.value.ok, true);
  assert.equal(input.content[0]!.text, `a ${long} b`, "the input is not mutated");
});

test("S-043: the scanner never exposes what it holds", () => {
  const s = new KnownValueScanner([long, mid]);
  for (const view of [JSON.stringify(s), inspect(s, { depth: 6, showHidden: true }), String(s), JSON.stringify(Object.getOwnPropertyNames(s))]) {
    assert.equal(view.includes(long.slice(0, 8)), false);
    assert.equal(view.includes(mid.slice(0, 8)), false);
  }
});

test("S-043: a mixed batch is one pass: growth stays linear on hostile text", () => {
  const secrets = [long, mid, "Zr" + "5pT8vK" + "2mXq9LsE4wNb7", "aB3" + "dE5fG7hJ".repeat(8)];
  const s = new KnownValueScanner(secrets);
  const prefixHeavy = [long.slice(0, 8), mid.slice(0, 8), "aaaaaaab", "Zr5pT8vK"].join("");
  for (const unit of ["x", prefixHeavy, long.slice(0, 7) + " ", mid.slice(0, 15) + "!", secrets.join("|")]) {
    assertScales("taint " + unit.slice(0, 6), 1_000_000, (n) => timed(() => s.redactText(unit.repeat(Math.ceil(n / unit.length)).slice(0, n))));
  }
});

test("S-043: many secrets and long secrets are bounded", () => {
  const many = Array.from({ length: 5000 }, (_, i) => "Tk" + String(i).padStart(6, "0") + "Wq9Lp3Zx7Nv");
  const s = new KnownValueScanner(many);
  assert.ok(s.size > 0 && s.size <= 64, "secret count is capped");
  const huge = new KnownValueScanner(["Hj".repeat(2) + Array.from({ length: 20_000 }, (_, i) => String.fromCharCode(33 + ((i * 7 + (i >> 3)) % 90))).join("")]);
  assert.equal(huge.size, 0, "a value past the length cap is not indexed");
});

// ── where the values come from ──────────────────────────────────────────

test("S-043: knownSecretValues resolves vault entries and policy key refs in memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-taint-"));
  try {
    const index = join(dir, "vault-index.json");
    writeFileSync(index, JSON.stringify({ names: ["ALPHA_KEY", "BETA_KEY", "MISSING"] }));
    const secrets: Record<string, string> = { ALPHA_KEY: long, BETA_KEY: "short" };
    const exec: ExecFn = (_cmd, args) => {
      const name = args[args.indexOf("-a") + 1] ?? args.at(-1)!;
      const hit = Object.keys(secrets).find((n) => args.includes(n) || name === n);
      if (!hit) throw new Error("not found");
      return secrets[hit]! + "\n";
    };
    const values = knownSecretValues(
      { judge: { provider: "jev", mode: "shadow", keyEnv: "env:JUDGE_KEY_VAR" } } as never,
      { JUDGE_KEY_VAR: mid, OPENGATE_SERVE_TOKEN: "Wz" + "8Kd3Pq7Lm2Xv", OPENGATE_HOME: "/some/home/dir", PATH: "/usr/bin:/bin" },
      { platform: "darwin", hasBinary: () => true, exec, indexPath: index },
    );
    assert.ok(values.includes(long));
    assert.ok(values.includes(mid));
    assert.ok(values.includes("Wz" + "8Kd3Pq7Lm2Xv"));
    assert.equal(values.includes("/some/home/dir"), false);
    assert.equal(values.includes("/usr/bin:/bin"), false);
  } finally {
    rmTree(dir);
  }
});
