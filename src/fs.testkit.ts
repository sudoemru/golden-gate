import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Test cleanup that works on Windows. node:test runs `t.after` hooks in the
 * order they were registered, and most fixtures register the directory's
 * removal before the hook that closes its ledgers; Windows refuses to unlink
 * an open SQLite file (EBUSY), which failed 101 tests in the first Windows CI
 * run (04.10) whose assertions had all passed. A removal that cannot happen
 * yet is retried once the process is leaving, after every close hook ran.
 */
export function rmTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    process.once("exit", () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* a temp dir left behind is not a test failure */ }
    });
  }
}

/** A path with `/` separators, so an expectation written once holds on Windows too (where `join` uses `\`). */
export const slash = (p: string): string => p.replace(/\\/g, "/");

/**
 * A fake command written in Node, startable the way the platform starts it: an
 * executable script with a shebang on POSIX; on Windows an npm-style .cmd shim
 * next to a .js — the runner unwraps that into `node <js>` (win-launch.ts), so
 * Windows CI exercises the real launch path. Returns the path to put on PATH's dir.
 */
export function fakeBin(dir: string, name: string, nodeSource: string): string {
  mkdirSync(dir, { recursive: true });
  const body = nodeSource.replace(/^#!.*\n/, "");
  // Pin the scripts to CommonJS: an extensionless/.js file inherits "type" from the
  // nearest package.json up the tree, and a tmpdir under an ESM package (e.g. TMPDIR
  // pointing into a "type":"module" project) would make `require` undefined.
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  if (process.platform === "win32") {
    writeFileSync(join(dir, `${name}.js`), body);
    writeFileSync(join(dir, `${name}.cmd`), `@ECHO off\r\n"%_prog%"  "%dp0%\\${name}.js" %*\r\n`);
    return join(dir, `${name}.cmd`);
  }
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}`);
  chmodSync(path, 0o755);
  return path;
}
