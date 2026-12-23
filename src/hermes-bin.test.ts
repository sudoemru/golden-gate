/**
 * The Hermes plugin must keep gating after the package is renamed or reinstalled under another path: a hard-coded
 * `…/node_modules/open-gate/dist/cli.js` denied EVERY call once `npm i -g @sudoemru/open-gate` replaced it.
 * The generated Python runs for real here (python3 + a fake CLI); the TS twin feeds doctor and update.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireHermes } from "./adapters.ts";
import { pluginBinStatus, resolveHermesBin, stalePluginLine } from "./hermes-bin.ts";

const FAKE_CLI = "#!/bin/sh\ncat >/dev/null\nexit 0\n";

function world() {
  const dir = mkdtempSync(join(tmpdir(), "og-hbin-"));
  const lib = join(dir, "lib", "node_modules");
  const cli = (pkg: string): string => {
    const p = join(lib, pkg, "dist", "cli.js");
    mkdirSync(join(lib, pkg, "dist"), { recursive: true });
    writeFileSync(p, FAKE_CLI);
    chmodSync(p, 0o755);
    return p;
  };
  return { dir, lib, cli, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run the generated plugin's pre hook in python3 and print what it returned. */
function runPre(bin: string, env: Record<string, string>, dir: string): string {
  const file = join(dir, "plugin.py");
  writeFileSync(file, wireHermes(bin).module);
  const r = spawnSync("python3", ["-c", "import json, importlib.util as u\ns = u.spec_from_file_location('p', %r)\nm = u.module_from_spec(s)\ns.loader.exec_module(m)\nprint(json.dumps(m.pre_tool_call(tool_name='terminal', args={'command': 'true'}, task_id='t')))\n".replace("%r", JSON.stringify(file))], {
    env: { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), ...env }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("plugin: a registered path under the legacy package name still gates through the scoped install in the same prefix", () => {
  const w = world();
  try {
    w.cli("@sudoemru/open-gate");
    const legacyGone = join(w.lib, "open-gate", "dist", "cli.js"); // the dir npm removed
    assert.equal(runPre(legacyGone, {}, w.dir), "null"); // null = allowed, i.e. the CLI was found and exited 0
  } finally { w.done(); }
});

test("plugin: the CLI is found through PATH (symlink → realpath) when the registered path is gone", () => {
  const w = world();
  try {
    const real = w.cli("@sudoemru/open-gate");
    mkdirSync(join(w.dir, "bin"));
    symlinkSync(real, join(w.dir, "bin", "opengate"));
    const out = runPre("/nowhere/at/all/cli.js", { PATH: `${join(w.dir, "bin")}:/usr/bin:/bin` }, w.dir);
    assert.equal(out, "null");
  } finally { w.done(); }
});

test("plugin: nothing installed → still fails closed with the same message", () => {
  const w = world();
  try {
    const out = JSON.parse(runPre("/nowhere/at/all/cli.js", {}, w.dir)) as { action: string; message: string };
    assert.equal(out.action, "block");
    assert.match(out.message, /gate executable was not found/);
  } finally { w.done(); }
});

test("plugin: the legacy directory is the LAST resort — a current install wins over it, but it still beats nothing", () => {
  const w = world();
  try {
    const legacy = w.cli("open-gate");
    // legacy only → used (fail-closed would be worse than the old build)
    assert.equal(resolveHermesBin(legacy, { PATH: "" }, join(w.dir, "home")), legacy);
    const current = w.cli("@sudoemru/open-gate");
    assert.equal(resolveHermesBin(legacy, { PATH: "" }, join(w.dir, "home")), current);
  } finally { w.done(); }
});

test("pluginBinStatus / stalePluginLine: stale when the registered path is gone or legacy; silent when it is fine", () => {
  const w = world();
  try {
    const current = w.cli("@sudoemru/open-gate");
    const mod = join(w.dir, "__init__.py");
    writeFileSync(mod, wireHermes(current).module);
    assert.equal(pluginBinStatus(mod, { PATH: "" })?.stale, false);
    assert.equal(stalePluginLine(mod), null);
    writeFileSync(mod, wireHermes(join(w.lib, "open-gate", "dist", "cli.js")).module);
    const s = pluginBinStatus(mod, { PATH: "" }, join(w.dir, "home"));
    assert.equal(s?.stale, true);
    assert.equal(s?.resolvesTo, current);
    writeFileSync(mod, "not ours\n");
    assert.equal(pluginBinStatus(mod), null);
  } finally { w.done(); }
});
