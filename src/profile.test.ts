import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { wireHooks } from "./cli-main.ts";
import { liteManifest, manifestHash } from "./profile.ts";
import { rmTree } from "./fs.testkit.ts";

type Entry = { matcher?: string; hooks: Array<{ command: string }> };
const hookCount = (s: Record<string, unknown>) => Object.values((s.hooks ?? {}) as Record<string, Entry[]>).flat().length;

function init(...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "og-lite-"));
  const home = join(dir, "home");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "init", "--bin", "og", ...args.map((a) => a.replace("$SETTINGS", join(dir, "settings.json")))], {
    cwd: dir, env: { ...process.env, HOME: home, USERPROFILE: home, OPENGATE_HOME: join(dir, "ledger") }, encoding: "utf8",
  });
  return { dir, r, settings: join(dir, "settings.json"), ledger: join(dir, "ledger") };
}

test("lite wires the gate and the recorder only", () => {
  const s = wireHooks({}, "og", undefined, { lite: true });
  const hooks = s.hooks as Record<string, Entry[]>;
  assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "PreToolUse"]);
  assert.equal(hooks.PreToolUse![0]!.hooks[0]!.command, "og gate");
  assert.equal(hooks.PostToolUse![0]!.hooks[0]!.command, "og hook");
  assert.ok(hookCount(wireHooks({}, "og")) > hookCount(s));
});

test("lite matches its manifest, and the manifest hash is stable and sensitive", () => {
  const m = liteManifest();
  assert.equal(manifestHash(m), manifestHash(liteManifest()));
  assert.notEqual(manifestHash(m), manifestHash(liteManifest("codex")));
  assert.equal(m.hooks.length, hookCount(wireHooks({}, "og", undefined, { lite: true })));
});

test("init --profile lite: no skill, no MCP, manifest hash receipted in the ledger", () => {
  const { dir, r, settings, ledger } = init("--profile", "lite", "--settings", "$SETTINGS");
  try {
    assert.equal(r.status, 0, r.stderr);
    const hash = /manifest: sha256 ([0-9a-f]{64}) \(receipt #(\d+)\)/.exec(r.stdout);
    assert.ok(hash, r.stdout);
    assert.equal(hash![1], manifestHash(liteManifest()));
    assert.equal(existsSync(join(dir, "home", ".claude", "skills")), false);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(settings, "utf8")).hooks).sort(), ["PostToolUse", "PreToolUse"]);
    const db = new DatabaseSync(join(ledger, "ledger.db"), { readOnly: true });
    const rows = db.prepare("SELECT payload FROM events WHERE event_type = 'ProfileInstalled'").all() as Array<{ payload: string }>;
    db.close();
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0]!.payload).manifest_hash, hash![1]);
  } finally { rmTree(dir); }
});

test("lite refuses harnesses it cannot slim, and unknown profiles", () => {
  const a = init("--profile", "lite", "--harness", "hermes");
  const b = init("--profile", "tiny", "--settings", "$SETTINGS");
  try {
    assert.equal(a.r.status, 2); assert.match(a.r.stderr, /claude-code and codex only/);
    assert.equal(b.r.status, 2); assert.match(b.r.stderr, /Unknown profile/);
  } finally { rmTree(a.dir); rmTree(b.dir); }
});

test("re-wiring full over lite (and back) never stacks a second gate", () => {
  const lite = wireHooks({}, "node /x/opengate/dist/cli.js", undefined, { lite: true });
  const full = wireHooks(lite, "node /x/opengate/dist/cli.js");
  assert.equal(((full.hooks as Record<string, Entry[]>).PreToolUse ?? []).length, 1);
  const back = wireHooks(full, "node /x/opengate/dist/cli.js", undefined, { lite: true });
  assert.deepEqual(Object.keys(back.hooks as object).filter((k) => (back.hooks as Record<string, Entry[]>)[k]!.length).sort(), ["PostToolUse", "PreToolUse"]);
});
