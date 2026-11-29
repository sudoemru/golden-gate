import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkRepo, compareSemver, recognizeClaims, renderReleaseClaims, type ReleaseClaimsReport } from "./release-claims.ts";
import { rmTree } from "./fs.testkit.ts";

const validStamp = (over: Record<string, unknown> = {}) => ({
  v: 1,
  workload: { tasks: "a".repeat(64) },
  estimator: { name: "test", version: 1, params: {} },
  conditions: { runsPerArm: 3 },
  code: { head: "8d7c138abcdef", dirty: false },
  host: { node: process.version, platform: process.platform },
  ...over,
});

function withRepo(fn: (root: string) => void, version = "0.9.0-beta.3"): void {
  const root = mkdtempSync(join(tmpdir(), "og-release-claims-"));
  try {
    mkdirSync(join(root, "docs", "measurements"), { recursive: true });
    mkdirSync(join(root, "docs", "release-notes"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(root, "README.md"), "# Test\n");
    writeFileSync(join(root, "CHANGELOG.md"), `# Changelog\n\n## ${version}\n`);
    fn(root);
  } finally { rmTree(root); }
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function cert(root: string, result: unknown, name = "run.json"): { path: string; sha: string; comment: string } {
  const path = `docs/measurements/${name}`;
  const bytes = JSON.stringify(result);
  put(root, path, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return { path, sha, comment: `<!-- cert: ${path} sha256=${sha.slice(0, 16)} -->` };
}

function firstFailure(report: ReleaseClaimsReport): string {
  assert.equal(report.failures.length, 1, renderReleaseClaims(report));
  return report.failures[0]!.reason;
}

test("recognizer: every measurement context has a positive and negative example", () => {
  const cases = [
    ["duration", "latency is 224 ms", "latency is quick"],
    ["seconds", "completed in 3 seconds", "completed in seconds"],
    ["percent", "recall improved 25%", "percent improved"],
    ["multiplier", "throughput is 2×", "x is a variable"],
    ["bytes", "the file uses 12 MiB", "the file is small"],
    ["tokens", "budget is 1,284 tokens", "token budget applies"],
    ["quantile after", "p95 latency is 485", "p90 latency is 485"],
    ["quantile before", "485 at p99", "485 at percentile"],
    ["transition", "latency 229 → 110", "229 then 110"],
    ["count", "the battery has 24 cases", "the battery has cases"],
  ] as const;
  for (const [name, positive, negative] of cases) {
    assert.ok(recognizeClaims(positive).length > 0, `${name} positive`);
    assert.equal(recognizeClaims(negative).length, 0, `${name} negative`);
  }
  const range = recognizeClaims("error is 3–4%");
  assert.equal(range.length, 1);
  assert.deepEqual(range[0]!.numbers.map((n) => n.value), [3, 4]);
  assert.deepEqual(recognizeClaims("error is 3-4%")[0]!.numbers.map((n) => n.value), [3, 4]);
});

test("recognizer: explicit non-claims and Markdown-hidden numbers are ignored", () => {
  const nonClaims = [
    "version 0.9.0-beta.3",
    "date 2026-10-31 and 31.10.2026",
    "issue #123",
    "see §5.73",
    "commit 8d7c138abcdef",
    "path docs/reports/224-ms.txt",
    "exit 0/1/2",
    "[report](docs/measurements/224-ms.json)",
    "inline `224 ms` sample",
    "emoji 🧪 before `224 ms` sample",
    "```text\n224 ms\n```",
    "full suite 3,431 tests, 0 failures",
  ];
  for (const text of nonClaims) assert.equal(recognizeClaims(text).length, 0, text);
});

test("valid certificate accepts exact, rounded, percent, comma and k precision", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: { exact: 1284, rounded: 224.3, ratio: 0.25, many: 89555 } });
  writeFileSync(join(root, "README.md"), [
    `Measured 1,284 calls. ${c.comment}`,
    `Latency is 224 ms. ${c.comment}`,
    `Success is 25%. ${c.comment}`,
    `Observed 89k events. ${c.comment}`,
  ].join("\n"));
  const report = checkRepo(root);
  assert.deepEqual(report.failures, []);
  assert.equal(report.certified, 4);
}));

test("a numeric stamp condition can back a claim", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: {} });
  writeFileSync(join(root, "README.md"), `The run used 3 runs. ${c.comment}\n`);
  const report = checkRepo(root);
  assert.deepEqual(report.failures, []);
  assert.equal(report.certified, 1);
}));

test("missing annotation fails", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), "Latency is 224 ms.\n");
  assert.match(firstFailure(checkRepo(root)), /no certificate/);
}));

test("a comment rendered as inline code or a link target is not an annotation", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), "Latency is 224 ms `<!-- claim: illustrative — hidden in code -->`.\n");
  assert.match(firstFailure(checkRepo(root)), /no certificate/);
  writeFileSync(join(root, "README.md"), "Latency is 224 ms [x](<!-- claim: illustrative — hidden in target -->).\n");
  assert.match(firstFailure(checkRepo(root)), /no certificate/);
}));

test("missing certificate file fails", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), "24 calls <!-- cert: docs/measurements/missing.json sha256=aaaaaaaaaaaa -->\n");
  assert.match(firstFailure(checkRepo(root)), /not found/);
}));

test("invalid certificate JSON fails", () => withRepo((root) => {
  const path = "docs/measurements/broken.json", bytes = "{not-json";
  put(root, path, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(root, "README.md"), `24 calls <!-- cert: ${path} sha256=${sha.slice(0, 16)} -->\n`);
  assert.match(firstFailure(checkRepo(root)), /not valid JSON/);
}));

test("certificate traversal and symlink escape fail", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), "24 calls <!-- cert: docs/measurements/../../outside.json sha256=aaaaaaaaaaaa -->\n");
  assert.match(firstFailure(checkRepo(root)), /traversal|escapes/);

  const outside = join(dirname(root), `${root.split("/").at(-1)}-outside.json`);
  writeFileSync(outside, JSON.stringify({ stamp: validStamp(), metrics: { tests: 24 } }));
  const sha = createHash("sha256").update(readFileSync(outside)).digest("hex");
  symlinkSync(outside, join(root, "docs", "measurements", "escape.json"));
  writeFileSync(join(root, "README.md"), `24 calls <!-- cert: docs/measurements/escape.json sha256=${sha.slice(0, 16)} -->\n`);
  assert.match(firstFailure(checkRepo(root)), /symlink escapes/);
  rmTree(outside);
}));

test("bad sha prefix fails", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: { tests: 24 } });
  writeFileSync(join(root, "README.md"), `24 calls <!-- cert: ${c.path} sha256=000000000000 -->\n`);
  assert.match(firstFailure(checkRepo(root)), /sha256 mismatch/);
}));

test("tampering with a certified metric is caught by the byte hash", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: { tests: 24 } });
  writeFileSync(join(root, c.path), JSON.stringify({ stamp: validStamp(), metrics: { tests: 25 } }));
  writeFileSync(join(root, "README.md"), `24 calls ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /sha256 mismatch/);
}));

test("wrong stamp version fails", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp({ v: 2 }), metrics: { tests: 24 } });
  writeFileSync(join(root, "README.md"), `24 calls ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /version is 2/);
}));

test("structurally unreadable stamp fails", () => withRepo((root) => {
  const c = cert(root, { stamp: { v: 1, conditions: {}, code: { head: "abc", dirty: false } }, metrics: { tests: 24 } });
  writeFileSync(join(root, "README.md"), `24 calls ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /no readable measurement stamp/);
}));

test("dirty and null-head stamps fail closed", () => {
  for (const [name, code, expected] of [
    ["dirty", { head: "abc", dirty: true }, /dirty tree/],
    ["null-head", { head: null, dirty: false }, /no committed code head/],
  ] as const) withRepo((root) => {
    const c = cert(root, { stamp: validStamp({ code }), metrics: { tests: 24 } }, `${name}.json`);
    writeFileSync(join(root, "README.md"), `24 calls ${c.comment}\n`);
    assert.match(firstFailure(checkRepo(root)), expected);
  });
});

test("diagnostic ablation family cannot certify its lift", () => withRepo((root) => {
  const c = cert(root, {
    meta: { stamp: validStamp() },
    report: [{ family: "recall", lift: { lift: 25, lo: 1, hi: 30 }, admission: { certified: false, obligations: [] } }],
  });
  writeFileSync(join(root, "README.md"), `Recall improved 25%. ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /diagnostic/);
}));

test("failed ratchet cannot certify a claim", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: { cases: 24 }, ratchet: { ok: false } });
  writeFileSync(join(root, "README.md"), `Battery has 24 cases. ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /ratchet/);
}));

test("number absent from metrics and numeric conditions fails", () => withRepo((root) => {
  const c = cert(root, { stamp: validStamp(), metrics: { latency: 225 } });
  writeFileSync(join(root, "README.md"), `Latency is 224 ms. ${c.comment}\n`);
  assert.match(firstFailure(checkRepo(root)), /224 does not match/);
}));

test("illustrative line and paragraph annotations waive examples, then stop at a blank line", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), [
    "Example: 224 ms. <!-- claim: illustrative — worked example only -->",
    "<!-- claim: illustrative — hypothetical paragraph -->",
    "Imagine 25% improvement.",
    "And 12 calls.",
    "",
    "Real 10 calls.",
  ].join("\n"));
  const report = checkRepo(root);
  assert.equal(report.illustrative, 3);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]!.line, 6);
  // The waiver is never silent: each one is printed with its line and reason.
  assert.deepEqual(report.illustrativeAt.map((i) => [i.line, i.reason]), [[1, "worked example only"], [3, "hypothetical paragraph"], [4, "hypothetical paragraph"]]);
  assert.match(renderReleaseClaims(report), /illustrative README\.md:3: 25% — hypothetical paragraph/);
}));

test("an illustrative marker inside a code fence cannot waive following prose", () => withRepo((root) => {
  writeFileSync(join(root, "README.md"), [
    "```md",
    "<!-- claim: illustrative — fenced example only -->",
    "```",
    "Real 10 calls.",
  ].join("\n"));
  const report = checkRepo(root);
  assert.equal(report.illustrative, 0);
  assert.equal(report.failures.length, 1);
}));

test("version gate skips beta.2 changelog and note but beta.3 enforces both", () => {
  withRepo((root) => {
    writeFileSync(join(root, "CHANGELOG.md"), "## 0.9.0-beta.2\nMeasured 24 calls.\n");
    put(root, "docs/release-notes/0.9.0-beta.2.md", "Latency 224 ms.\n");
    const report = checkRepo(root);
    assert.deepEqual(report.failures, []);
    assert.equal(report.files.filter((f) => f.action === "skip" && /predates/.test(f.reason ?? "")).length, 2);
  }, "0.9.0-beta.2");
  withRepo((root) => {
    writeFileSync(join(root, "CHANGELOG.md"), "## 0.9.0-beta.2\nOld 99 tests.\n\n## 0.9.0-beta.3\nMeasured 24 calls.\n\n## Next\nNew 88 tests.\n");
    put(root, "docs/release-notes/0.9.0-beta.3.md", "Latency 224 ms.\n");
    const report = checkRepo(root);
    assert.equal(report.failures.length, 2);
    assert.deepEqual(report.failures.map((f) => [f.file, f.line]), [["CHANGELOG.md", 5], ["docs/release-notes/0.9.0-beta.3.md", 1]]);
  });
});

test("SemVer comparator follows prerelease ordering", () => {
  const ordered = ["0.9.0-alpha", "0.9.0-alpha.1", "0.9.0-alpha.beta", "0.9.0-beta", "0.9.0-beta.2", "0.9.0-beta.3", "0.9.0", "0.9.1"];
  for (let i = 1; i < ordered.length; i++) assert.ok(compareSemver(ordered[i - 1]!, ordered[i]!) < 0, `${ordered[i - 1]} < ${ordered[i]}`);
  assert.equal(compareSemver("1.2.3-beta.3", "1.2.3-beta.3"), 0);
  assert.ok(compareSemver("1.2.3-beta.10", "1.2.3-beta.3") > 0);
});
