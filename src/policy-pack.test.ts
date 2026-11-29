import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cedarHomePath, cedarProjectPath } from "./cedar.ts";
import {
  applyPack, listPackNames, listPacks, packDescription, packInfo, packVersion,
  packsDir, PackError, readPackSource, removePack,
} from "./policy-pack.ts";
import { rmTree } from "./fs.testkit.ts";

const REAL_PACKS_DIR = packsDir(join(import.meta.dirname, "cli.ts"));

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "og-pack-"));
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { dir, home, cwd, cleanup: () => rmTree(dir) };
}

/** A throwaway pack directory the shipped ones never touch, so a test can
 * write a deliberately bad (or trivial) `policy.cedar` without risking the
 * real packs/ tree. */
function fakePacksDir(files: Record<string, { cedar: string; readme?: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "og-fakepacks-"));
  for (const [name, { cedar, readme }] of Object.entries(files)) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "policy.cedar"), cedar);
    if (readme !== undefined) writeFileSync(join(dir, name, "README.md"), readme);
  }
  return { dir, cleanup: () => rmTree(dir) };
}

// ── the real packs/ tree: what ships in the npm package ───────────────────

test("packsDir resolves to <package root>/packs from cli.ts's location", () => {
  assert.equal(REAL_PACKS_DIR, join(import.meta.dirname, "..", "packs"));
});

test("the shipped packs are all forbid-only and compile with fixed rule counts", () => {
  // Pinned, not computed on the fly: a rule count changing silently (an edit
  // to packs/*/policy.cedar nobody meant as a behavior change) should fail a
  // test, not pass unnoticed.
  const expected: Record<string, number> = { "solo-operator": 15, "crypto-operator": 16, agency: 6, lockdown: 7, "read-only": 23 };
  const names = listPackNames(REAL_PACKS_DIR);
  assert.deepEqual(names, ["agency", "crypto-operator", "lockdown", "read-only", "solo-operator"]);
  for (const name of names) {
    const info = packInfo(REAL_PACKS_DIR, name);
    assert.equal(info.ruleCount, expected[name], name);
    assert.ok(info.description.length > 0, `${name} needs a one-line README description`);
    assert.equal(info.version, "1", name);
  }
});

test("listPacks returns info for every shipped pack, sorted by name", () => {
  const infos = listPacks(REAL_PACKS_DIR);
  assert.deepEqual(infos.map((p) => p.name), ["agency", "crypto-operator", "lockdown", "read-only", "solo-operator"]);
});

// ── version / description parsing ──────────────────────────────────────────

test("packVersion reads '# version: N' from anywhere in the source, defaults to 1", () => {
  assert.equal(packVersion("# version: 3\nforbid (principal, action == Action::\"Bash\", resource);"), "3");
  assert.equal(packVersion("forbid (principal, action == Action::\"Bash\", resource);"), "1");
});

test("packDescription takes the first non-empty, non-heading README line", () => {
  assert.equal(packDescription("# Title\n\nOne sentence.\n\nMore detail below."), "One sentence.");
  assert.equal(packDescription(""), "");
});

// ── apply: forbid-only enforcement ─────────────────────────────────────────

test("a fake pack containing permit is refused, nothing written", () => {
  const fake = fakePacksDir({
    loose: { cedar: `permit (principal, action == Action::"Bash", resource);`, readme: "# loose\n\nWould loosen things." },
  });
  const e = tempEnv();
  assert.throws(
    () => applyPack({ dir: fake.dir, name: "loose", home: e.home }),
    (err: unknown) => err instanceof PackError && /permit/.test(err.message) && /ADR-005/.test(err.message),
  );
  assert.ok(!existsSync(cedarHomePath(e.home)), "a refused apply must not create the target cedar file");
  fake.cleanup();
  e.cleanup();
});

test("a fake pack that fails to parse is refused via CedarError, nothing written", () => {
  const fake = fakePacksDir({ broken: { cedar: `forbid (principal, act == Action::"Bash", resource);` } });
  const e = tempEnv();
  assert.throws(() => applyPack({ dir: fake.dir, name: "broken", home: e.home }));
  assert.ok(!existsSync(cedarHomePath(e.home)));
  fake.cleanup();
  e.cleanup();
});

test("applying an unknown pack name throws PackError naming the available ones", () => {
  const e = tempEnv();
  assert.throws(
    () => applyPack({ dir: REAL_PACKS_DIR, name: "does-not-exist", home: e.home }),
    (err: unknown) => err instanceof PackError && /does-not-exist/.test(err.message) && /solo-operator/.test(err.message),
  );
  e.cleanup();
});

// ── apply: writes a marked block, compiles, and receipts ──────────────────

test("applyPack writes a marked block into the home policy.cedar and compiles it", () => {
  const e = tempEnv();
  const appended: unknown[] = [];
  const result = applyPack({ dir: REAL_PACKS_DIR, name: "crypto-operator", home: e.home, ledger: { append: (ev) => appended.push(ev) } });
  assert.equal(result.scope, "home");
  assert.equal(result.rules, 16);
  assert.equal(result.version, "1");

  const written = readFileSync(cedarHomePath(e.home), "utf8");
  assert.match(written, /^# pack:crypto-operator v1$/m);
  assert.match(written, /^# end pack:crypto-operator$/m);
  assert.match(written, /cast send/);

  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules.length, 16);
  assert.ok(policyJson.rules.every((r: { source?: string }) => r.source === "cedar"));

  const types = appended.map((ev) => (ev as { eventType: string }).eventType);
  assert.ok(types.includes("PolicyPackApplied"));
  assert.ok(types.includes("PolicyCompiled"), "runPolicyCompile's own receipt still fires");
  e.cleanup();
});

test("applyPack defaults to --project when project:true, at .opengate/policy.cedar", () => {
  const e = tempEnv();
  const result = applyPack({ dir: REAL_PACKS_DIR, name: "agency", home: e.home, cwd: e.cwd, project: true });
  assert.equal(result.scope, "project");
  assert.equal(result.cedarPath, cedarProjectPath(e.cwd));
  assert.ok(existsSync(join(e.cwd, ".opengate", "policy.json")));
  assert.ok(!existsSync(join(e.home, "policy.cedar")), "a project apply must not touch the home file");
  e.cleanup();
});

test("re-applying the same pack replaces its block instead of duplicating it (idempotent)", () => {
  const e = tempEnv();
  applyPack({ dir: REAL_PACKS_DIR, name: "solo-operator", home: e.home });
  applyPack({ dir: REAL_PACKS_DIR, name: "solo-operator", home: e.home });
  const written = readFileSync(cedarHomePath(e.home), "utf8");
  assert.equal((written.match(/^# pack:solo-operator v1$/gm) ?? []).length, 1);
  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules.length, 15, "no duplicate rules from applying twice");
  e.cleanup();
});

test("applying two different packs to the same home keeps both blocks", () => {
  const e = tempEnv();
  applyPack({ dir: REAL_PACKS_DIR, name: "solo-operator", home: e.home });
  applyPack({ dir: REAL_PACKS_DIR, name: "agency", home: e.home });
  const written = readFileSync(cedarHomePath(e.home), "utf8");
  assert.match(written, /# pack:solo-operator v1/);
  assert.match(written, /# pack:agency v1/);
  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules.length, 15 + 6);
  e.cleanup();
});

test("applyPack keeps a hand-written policy.json rule the compile step already protects", () => {
  const e = tempEnv();
  mkdirSync(e.home, { recursive: true });
  writeFileSync(join(e.home, "policy.json"), JSON.stringify({
    version: 1, default: "allow",
    rules: [{ tool: "Write", argMatches: { file_path: "\\.secret" }, action: "deny", reason: "hand-written" }],
  }));
  applyPack({ dir: REAL_PACKS_DIR, name: "agency", home: e.home });
  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules[0].reason, "hand-written");
  assert.equal(policyJson.rules.length, 1 + 6);
  e.cleanup();
});

// ── remove ──────────────────────────────────────────────────────────────────

test("removePack strips the block and recompiles down to zero cedar rules", () => {
  const e = tempEnv();
  applyPack({ dir: REAL_PACKS_DIR, name: "agency", home: e.home });
  const appended: unknown[] = [];
  const result = removePack({ name: "agency", home: e.home, ledger: { append: (ev) => appended.push(ev) } });
  assert.equal(result.removed, true);
  const written = readFileSync(cedarHomePath(e.home), "utf8");
  assert.ok(!/pack:agency/.test(written));
  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules.length, 0);
  assert.ok((appended.map((ev) => (ev as { eventType: string }).eventType)).includes("PolicyPackRemoved"));
  e.cleanup();
});

test("removePack on a pack that was never applied is a no-op, no compile, no receipt", () => {
  const e = tempEnv();
  const appended: unknown[] = [];
  const result = removePack({ name: "solo-operator", home: e.home, ledger: { append: (ev) => appended.push(ev) } });
  assert.equal(result.removed, false);
  assert.equal(appended.length, 0);
  assert.ok(!existsSync(cedarHomePath(e.home)));
  e.cleanup();
});

test("removing one pack leaves a sibling pack's block and rules intact", () => {
  const e = tempEnv();
  applyPack({ dir: REAL_PACKS_DIR, name: "solo-operator", home: e.home });
  applyPack({ dir: REAL_PACKS_DIR, name: "agency", home: e.home });
  removePack({ name: "solo-operator", home: e.home });
  const written = readFileSync(cedarHomePath(e.home), "utf8");
  assert.ok(!/pack:solo-operator/.test(written));
  assert.match(written, /pack:agency/);
  const policyJson = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(policyJson.rules.length, 6);
  e.cleanup();
});

// ── readPackSource ──────────────────────────────────────────────────────────

test("readPackSource returns the pack's raw Cedar text", () => {
  const source = readPackSource(REAL_PACKS_DIR, "solo-operator");
  assert.match(source, /rm \*-rf\*/);
  assert.match(source, /forbid/);
});

// ── CLI: `opengate policy pack list|show|apply|remove` ─────────────────────

function runCli(cwd: string, home: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd,
    env: { ...process.env, OPENGATE_HOME: home },
    encoding: "utf8",
  });
}

test("CLI: policy pack list names all three packs with their rule counts", () => {
  const e = tempEnv();
  const out = runCli(e.cwd, e.home, "policy", "pack", "list");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /solo-operator/);
  assert.match(out.stdout, /crypto-operator/);
  assert.match(out.stdout, /agency/);
  assert.match(out.stdout, /16/); // crypto-operator's rule count
  e.cleanup();
});

test("CLI: policy pack show <name> prints the pack's Cedar source", () => {
  const e = tempEnv();
  const out = runCli(e.cwd, e.home, "policy", "pack", "show", "agency");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /forbid/);
  assert.match(out.stdout, /vercel/);
  e.cleanup();
});

test("CLI: policy pack apply then policy shows the cedar reference, and remove undoes it", () => {
  const e = tempEnv();
  const applied = runCli(e.cwd, e.home, "policy", "pack", "apply", "agency");
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /6 rule/);

  const shown = runCli(e.cwd, e.home, "policy");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /\[cedar: /);
  assert.match(shown.stdout, /\[cedar\]/);

  const removed = runCli(e.cwd, e.home, "policy", "pack", "remove", "agency");
  assert.equal(removed.status, 0, removed.stderr);
  const after = runCli(e.cwd, e.home, "policy");
  assert.ok(!/\[cedar\]/.test(after.stdout), "no cedar-sourced rule left after remove");
  e.cleanup();
});

test("CLI: policy pack apply of a permit-containing pack exits non-zero", () => {
  const fake = fakePacksDir({ loose: { cedar: `permit (principal, action == Action::"Bash", resource);` } });
  const e = tempEnv();
  const out = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "policy", "pack", "apply", "loose", "--packs-dir", fake.dir], {
    cwd: e.cwd,
    env: { ...process.env, OPENGATE_HOME: e.home },
    encoding: "utf8",
  });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /permit/);
  fake.cleanup();
  e.cleanup();
});
