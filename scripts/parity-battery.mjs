#!/usr/bin/env node
/**
 * Parity battery: is Golden Gate at least as strong as an external, heavily tested product on
 * that product's own cases? The answer is a number per family on every run.
 *
 *   npm run parity                  per-family table + ratchet verdict
 *   npm run parity -- --json        machine output
 *   npm run parity -- --write-baseline   rewrite the committed baseline from today's counts
 *
 * Vectors (private tree only): gate vectors go through decide() with the built-in policy under a
 * fresh temp home; redaction vectors go through redact()/redactValue()/findings(). Verdicts:
 *   AGREE     same answer as the external product
 *   WEAKER    it expects a block / detection, we let it through
 *   STRICTER  it expects a pass, we block / mask
 *   n/a       not comparable (counted, never run)
 * The vector file and the baseline live in the private test folder and never reach the public
 * mirror; when the vector file is absent this prints a notice and exits 0.
 * The ratchet (src/parity-ratchet.ts): WEAKER never rises, STRICTER rises by at most the
 * baseline's tolerance, operator_decision families are reported but excluded.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "docs", "tests");
const vectorsPath = join(dir, "parity-vectors.json");
const baselinePath = join(dir, "parity-baseline.json");
const json = process.argv.includes("--json");
const OPERATOR_DECISION = ["K1", "E1", "E2", "E3", "D1"];

if (!existsSync(vectorsPath)) {
  const msg = "parity: no private vector file here (public mirror or fresh clone) - skipped";
  console.log(json ? JSON.stringify({ skipped: true, reason: msg }) : msg);
  process.exit(0);
}

const { decide, loadPolicy } = await import("../src/policy.ts");
const { redact, redactValue, findings } = await import("../src/redact.ts");
const { baselineFrom, gateVerdict, ratchet, redactVerdict, tally } = await import("../src/parity-ratchet.ts");
const { digest, measureStamp } = await import("../src/measure-stamp.ts");

const started = Date.now();
const home = mkdtempSync(join(tmpdir(), "og-parity-"));
const vectorsText = readFileSync(vectorsPath, "utf8");
let rows, policyDigest;
try {
  const policy = loadPolicy({ home });
  policyDigest = digest(policy);
  const vectors = JSON.parse(vectorsText).vectors;
  rows = vectors.map((v) => {
    if (v.na) return { family: v.family, verdict: "n/a" };
    if (v.kind === "gate") {
      return { family: v.family, verdict: gateVerdict(v.expected, decide(policy, v.tool, v.input).action) };
    }
    const secret = v.secret;
    if (v.mode === "value") {
      const out = JSON.stringify(redactValue(v.value, v.key));
      return { family: v.family, verdict: redactVerdict(v.expected, secret != null && out.includes(secret), false) };
    }
    const out = redact(v.text);
    if (v.mode === "clean") {
      return { family: v.family, verdict: redactVerdict(v.expected, false, out !== v.text || findings(v.text).length > 0) };
    }
    return { family: v.family, verdict: redactVerdict(v.expected, secret != null && out.includes(secret), out !== v.text) };
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}
const seconds = (Date.now() - started) / 1000;
const counts = tally(rows);

if (process.argv.includes("--write-baseline")) {
  const prev = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
  const b = baselineFrom(counts, prev?.operator_decision ?? OPERATOR_DECISION, prev?.stricter_tolerance ?? 2);
  writeFileSync(baselinePath, JSON.stringify(b, null, 2) + "\n");
  console.log(`parity: baseline written (${Object.keys(b.families).length} families)`);
  process.exit(0);
}

// Informational section (never in the ratchet): the n/a rows recovered by the dynamic extractor (docs/tests/parity-vectors-na-v2.json).
const naV2Path = join(dir, "parity-vectors-na-v2.json");
let naV2 = null;
if (existsSync(naV2Path)) {
  const home2 = mkdtempSync(join(tmpdir(), "og-parity-na2-"));
  try {
    const policy2 = loadPolicy({ home: home2 });
    const t = { AGREE: 0, WEAKER: 0, STRICTER: 0, unexplained_weaker: 0 };
    for (const v of JSON.parse(readFileSync(naV2Path, "utf8")).vectors) {
      const verdict = gateVerdict(v.expected, decide(policy2, v.tool, v.input).action);
      t[verdict]++;
      if (verdict === "WEAKER" && !v.note) t.unexplained_weaker++;
    }
    naV2 = t;
  } finally {
    rmSync(home2, { recursive: true, force: true });
  }
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
const result = baseline ? ratchet(counts, baseline) : { ok: false, failures: ["no baseline file (run with --write-baseline)"], hints: [] };
const open = new Set(baseline?.operator_decision ?? []);
const total = { AGREE: 0, WEAKER: 0, STRICTER: 0, na: 0 };
for (const c of Object.values(counts)) for (const k of Object.keys(total)) total[k] += c[k];

if (json) {
  // Measurement stamp + flat metrics (NB-002): two runs compare with `opengate measure compare`.
  const stamp = measureStamp({
    workload: { vectors: digest(vectorsText) },
    estimator: { name: "parity-ratchet", version: 1, params: { operator_decision: OPERATOR_DECISION } },
    conditions: { policy: policyDigest },
    cwd: root,
  });
  const metrics = { "total.AGREE": total.AGREE, "total.WEAKER": total.WEAKER, "total.STRICTER": total.STRICTER };
  for (const f of Object.keys(counts).sort()) metrics[`weaker.${f}`] = counts[f].WEAKER;
  console.log(JSON.stringify({ seconds, total, families: counts, na_v2: naV2, operator_decision: [...open], ratchet: result, stamp, metrics }, null, 2));
} else {
  const pad = (s, n) => String(s).padStart(n);
  console.log(`${"family".padEnd(14)}${pad("AGREE", 7)}${pad("WEAKER", 8)}${pad("STRICTER", 10)}${pad("n/a", 6)}`);
  for (const f of Object.keys(counts).sort()) {
    const c = counts[f];
    console.log(`${(f + (open.has(f) ? " *" : "")).padEnd(14)}${pad(c.AGREE, 7)}${pad(c.WEAKER, 8)}${pad(c.STRICTER, 10)}${pad(c.na, 6)}`);
  }
  console.log(`${"TOTAL".padEnd(14)}${pad(total.AGREE, 7)}${pad(total.WEAKER, 8)}${pad(total.STRICTER, 10)}${pad(total.na, 6)}`);
  console.log(`(* = operator decision: reported, outside the ratchet)  ${seconds.toFixed(1)} s`);
  if (naV2) console.log(`na-v2 (informational, outside the ratchet): AGREE ${naV2.AGREE}  WEAKER ${naV2.WEAKER}  STRICTER ${naV2.STRICTER}  unexplained WEAKER ${naV2.unexplained_weaker}`);
  for (const f of result.failures) console.log(`FAIL ${f}`);
  if (result.ok && result.hints.length) {
    console.log("ratchet: tighten the baseline (npm run parity -- --write-baseline)");
    for (const h of result.hints) console.log(`  ${h}`);
  }
  console.log(result.ok ? "parity: ok" : "parity: FAILED");
}
process.exit(result.ok ? 0 : 1);
