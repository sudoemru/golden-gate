import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchArgv, shimTarget } from "./win-launch.ts";
import { rmTree } from "./fs.testkit.ts";

/** What npm's cmd-shim writes for a global package (abridged to the line that matters). */
const NPM_SHIM = (js: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${js}" %*\r\n`;

test("an npm cmd-shim names the script it runs; anything else names nothing", () => {
  assert.equal(shimTarget(NPM_SHIM("node_modules\\@openai\\codex\\bin\\codex.js")), "node_modules\\@openai\\codex\\bin\\codex.js");
  assert.equal(shimTarget('@"%~dp0\\node.exe" "%~dp0\\..\\lib\\cli.mjs" %*'), "..\\lib\\cli.mjs");
  assert.equal(shimTarget("@echo off\r\ncall some-installer.bat %*\r\n"), null);
});

test("on Windows a bare lane command becomes something CreateProcess can start: the .exe, or node plus the shim's script", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-winlaunch-"));
  try {
    const a = join(dir, "a"), b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    writeFileSync(join(a, "omp.exe"), "MZ");
    writeFileSync(join(b, "codex.cmd"), NPM_SHIM("node_modules\\@openai\\codex\\bin\\codex.js"));
    writeFileSync(join(b, "odd.cmd"), "@echo off\r\ncall elsewhere.bat %*\r\n");
    const env = { PATH: [a, b].join(";") };
    assert.deepEqual(launchArgv(["omp", "-p", "x"], env, "win32", "C:\\node.exe"), { argv: [join(a, "omp.exe"), "-p", "x"] });
    assert.deepEqual(launchArgv(["codex", "exec", "brief"], env, "win32", "C:\\node.exe"), {
      argv: ["C:\\node.exe", join(b, "node_modules\\@openai\\codex\\bin\\codex.js"), "exec", "brief"],
    });
    const odd = launchArgv(["odd", "x"], env, "win32", "C:\\node.exe");
    assert.ok("refused" in odd && /not an npm shim/.test(odd.refused), "an unknown .cmd is refused, never run through a shell");
    const missing = launchArgv(["nope"], env, "win32", "C:\\node.exe");
    assert.ok("refused" in missing && /not found on PATH/.test(missing.refused));
    assert.deepEqual(launchArgv([join(b, "codex.cmd"), "exec"], env, "win32", "C:\\node.exe"), {
      argv: ["C:\\node.exe", join(b, "node_modules\\@openai\\codex\\bin\\codex.js"), "exec"],
    }, "an absolute .cmd is unwrapped the same way");
  } finally {
    rmTree(dir);
  }
});

test("elsewhere the argv is spawned as it is", () => {
  assert.deepEqual(launchArgv(["codex", "exec"], { PATH: "/usr/bin" }, "linux", "/usr/bin/node"), { argv: ["codex", "exec"] });
});
