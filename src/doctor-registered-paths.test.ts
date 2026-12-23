/**
 * doctor: a registered hook / MCP server / Hermes plugin path that does not run THIS install.
 *
 * The package was renamed `open-gate` → `@sudoemru/open-gate` (beta.31). A global install of the new name leaves the
 * old directory behind, and wiring made before the rename keeps running the old build — old rules, old defaults —
 * while the CLI on PATH is the new one. doctor now fails on a path inside the legacy directory and names a path into
 * any other install.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, strayPaths, type DoctorInput } from "./doctor.ts";
import type { Harness } from "./adapters.ts";
import { Ledger } from "./ledger.ts";
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME } from "./pkg-name.ts";
import type { Policy } from "./policy.ts";

/** Two global installs side by side, as `npm i -g` of the new name leaves them, plus a dev checkout. */
function tree() {
  const dir = mkdtempSync(join(tmpdir(), "og-paths-"));
  const pkg = (root: string, name: string): string => {
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
    writeFileSync(join(root, "dist", "cli.js"), "");
    return join(root, "dist", "cli.js");
  };
  const legacy = pkg(join(dir, "lib", "node_modules", LEGACY_PACKAGE_NAME), LEGACY_PACKAGE_NAME);
  const current = pkg(join(dir, "lib", "node_modules", "@sudoemru", "open-gate"), PACKAGE_NAME);
  const dev = pkg(join(dir, "work", "og-dev"), PACKAGE_NAME);
  mkdirSync(join(dir, "bin"));
  const legacyBin = join(dir, "bin", "opengate-old"), currentBin = join(dir, "bin", "opengate");
  symlinkSync(legacy, legacyBin);
  symlinkSync(current, currentBin);
  return { dir, legacy, current, dev, legacyBin, currentBin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("strayPaths: the legacy `open-gate` directory is found by name and through a bin symlink; the scoped package is not legacy", () => {
  const t = tree();
  try {
    const reg = (path: string) => [{ where: "hooks", path }];
    assert.deepEqual(strayPaths(reg(t.legacy)).map((s) => s.why), ["legacy"]);
    assert.deepEqual(strayPaths(reg(t.legacyBin)).map((s) => s.why), ["legacy"], "a symlink into the old directory");
    assert.deepEqual(strayPaths(reg(t.current)), [], "`@sudoemru/open-gate` is not the legacy name");
    assert.deepEqual(strayPaths(reg(t.currentBin)), []);
    assert.deepEqual(strayPaths(reg("/usr/bin/node")), [], "the node binary is not ours to judge");
    assert.deepEqual(strayPaths(reg("/somewhere/gone/node_modules/open-gate/dist/cli.js")).map((s) => s.why), ["legacy"], "by name even when the directory is gone");
    assert.deepEqual(strayPaths(reg("C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\open-gate\\dist\\cli.js")).map((s) => s.why), ["legacy"]);
    assert.deepEqual(strayPaths(reg("/x/node_modules/@sudoemru/open-gate/dist/cli.js")), []);
    assert.deepEqual(strayPaths(reg("/x/projects/open-gate/notes.md")), [], "a directory that merely has the name is not the package");
    // Without knowing the running CLI nothing else is judged; with it, another install is named (not a failure).
    assert.deepEqual(strayPaths(reg(t.dev)), []);
    assert.deepEqual(strayPaths(reg(t.dev), t.current).map((s) => s.why), ["other-install"]);
    assert.deepEqual(strayPaths(reg(t.current), t.currentBin), [], "the running CLI reached through its bin symlink is the same install");
    assert.deepEqual(strayPaths(reg(t.legacy), t.current).map((s) => s.why), ["legacy"], "legacy wins over other-install");
    assert.equal(strayPaths([...reg(t.legacy), ...reg(t.legacy)]).length, 1, "one line per place and path");
  } finally { t.done(); }
});

function input(t: ReturnType<typeof tree>, o: { hook: string; mcp: string; hermesBin?: string; entry?: string }): DoctorInput {
  const settings = join(t.dir, "settings.json");
  const hooks: Record<string, unknown[]> = {};
  for (const [event, tail] of [["PostToolUse", "hook"], ["SessionStart", "session-hint"], ["Stop", "closeout"], ["PreToolUse", "gate"]] as const) {
    hooks[event] = [{ hooks: [{ type: "command", command: `/usr/bin/node ${o.hook} ${tail}` }] }];
  }
  writeFileSync(settings, JSON.stringify({ hooks }));
  const mcp = join(t.dir, "claude.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { opengate: { command: "/usr/bin/node", args: [o.mcp, "mcp"] } } }));
  const ledgerPath = join(t.dir, "ledger.db");
  new Ledger(ledgerPath).close();
  const harnesses: Harness[] = [{ name: "fake", configPath: () => settings, detect: () => true, capabilities: { record: true, gate: true } } as Harness];
  if (o.hermesBin) {
    const plugin = join(t.dir, "hermes-plugin");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, "__init__.py"), `import json\n_BIN = ${JSON.stringify(o.hermesBin)}\n`);
    harnesses.push({ name: "hermes", configPath: () => join(plugin, "__init__.py"), detect: () => true, capabilities: { record: true, gate: true } } as Harness);
  }
  const policy: Policy = { version: 1, default: "allow", rules: [] };
  return {
    expectedTails: ["hook", "session-hint", "closeout", "gate"], ledgerPath, mcpConfigPath: mcp, policy, harnesses, home: t.dir,
    runner: () => ({ ok: true, detail: "exit 0" }), ...(o.entry ? { entry: o.entry } : {}),
  };
}

test("doctor fails when hooks, the MCP server or the Hermes plugin still run the legacy package directory, and says how to fix it", () => {
  const t = tree();
  try {
    const checks = doctor(input(t, { hook: t.legacy, mcp: t.legacy, hermesBin: `/usr/bin/node ${t.legacy}`, entry: t.current }));
    const c = checks.find((x) => x.name === "registered paths");
    assert.ok(c, "the check is reported");
    assert.equal(c!.ok, false);
    assert.match(c!.detail, /LEGACY package directory \(`open-gate`, renamed to `@sudoemru\/open-gate`\)/);
    for (const where of ["fake hooks", "hermes plugin", "MCP server"]) assert.ok(c!.detail.includes(`${where}: ${t.legacy}`), where);
    assert.match(c!.detail, /old build \(old rules, old defaults\)/);
    assert.match(c!.fix!, /^opengate init .*npm rm -g open-gate$/);
    assert.equal(checks.some((x) => x.name === "registered paths (other install)"), false);
  } finally { t.done(); }
});

test("doctor is silent when everything runs this install, and only NOTES a dev checkout (not a failure)", () => {
  const t = tree();
  try {
    const clean = doctor(input(t, { hook: t.current, mcp: t.current, hermesBin: `/usr/bin/node ${t.current}`, entry: t.currentBin }));
    assert.equal(clean.some((x) => x.name.startsWith("registered paths")), false);

    const mixed = doctor(input(t, { hook: t.dev, mcp: t.current, entry: t.current }));
    assert.equal(mixed.some((x) => x.name === "registered paths"), false, "nothing legacy");
    const note = mixed.find((x) => x.name === "registered paths (other install)")!;
    assert.equal(note.ok, true, "a deliberate dev build is a choice, not a problem");
    assert.ok(note.detail.includes(`fake hooks: ${t.dev}`));
    assert.equal(note.detail.includes("MCP server"), false);

    // No `entry` (a test, or a CLI started in an unusual way): only the unmistakable legacy case is judged.
    assert.equal(doctor(input(t, { hook: t.dev, mcp: t.current })).some((x) => x.name.startsWith("registered paths")), false);
    assert.equal(doctor(input(t, { hook: t.current, mcp: t.legacy })).find((x) => x.name === "registered paths")?.ok, false);
  } finally { t.done(); }
});

test("doctor: a Hermes plugin whose registered CLI path is gone fails with the init fix; an old plugin that cannot re-resolve is a failure, a self-resolving one is not", () => {
  const t = tree();
  try {
    const gone = join(t.dir, "lib", "node_modules", "elsewhere", "dist", "cli.js");
    const inp = input(t, { hook: t.current, mcp: t.current, hermesBin: gone, entry: t.current });
    writeFileSync(join(t.dir, "hermes-plugin", "plugin.yaml"), "name: opengate\n");
    chmodSync(t.current, 0o755);
    const run = (): { ok: boolean; detail: string; fix?: string } | undefined => doctor(inp).find((x) => x.name === "harness:hermes plugin path");
    const old = run();
    assert.ok(old, "stale path reported");
    assert.equal(old!.ok, false, "a plugin without runtime resolution is broken");
    assert.match(old!.detail, /registered CLI path is stale/);
    assert.equal(old!.fix, "opengate init --harness hermes");
    // A plugin that carries the runtime resolver keeps working (the scoped install sits in the same prefix): advisory only.
    writeFileSync(join(t.dir, "hermes-plugin", "__init__.py"), `import json\n_BIN = ${JSON.stringify(t.legacy)}\ndef _resolve_bin():\n    pass\n`);
    const fine = run();
    assert.equal(fine?.ok, true);
    assert.match(fine!.detail, /finds /);
  } finally { t.done(); }
});
