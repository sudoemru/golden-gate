import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rmTree } from "./fs.testkit.ts";

// Real CLI processes: the pair/join settings live in cli.ts, not in a function a unit test can call.
const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
// No keychain binary on PATH => the key store is env-only (OPENGATE_SYNC_KEY), on every platform.
const KEY = Buffer.alloc(32, 9).toString("base64");

function env(root: string, dev: string): NodeJS.ProcessEnv {
  const home = join(root, dev, "home");
  const h = join(root, dev, "h");
  mkdirSync(home, { recursive: true });
  mkdirSync(h, { recursive: true });
  return { PATH: "/nonexistent", HOME: h, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_SYNC_KEY: KEY };
}
const cli = (root: string, dev: string, argv: string[]) =>
  spawnSync(process.execPath, [CLI, ...argv], { env: env(root, dev), encoding: "utf8", timeout: 60_000 });

test("a pair against an unreachable hub fails and writes no sync.json (#185)", () => {
  const root = mkdtempSync(join(tmpdir(), "og-pair185-"));
  try {
    writeFileSync(join(root, "file"), "not a directory");
    const r = cli(root, "a", ["devices", "pair", "--hub", `folder:${join(root, "file")}/sub`, "--name", "dev-a", "--yes"]);
    // A regular file where the hub directory should be: the hub cannot be created.
    assert.notEqual(r.status, 0, r.stdout);
    assert.equal(existsSync(join(root, "a", "home", "sync.json")), false, "a failed pair must not persist the hub");
  } finally { rmTree(root); }
});

test("a declined pair removes the sync.json it created (#185)", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-pair185b-"));
  try {
    const hub = join(root, "hub");
    mkdirSync(hub, { recursive: true });
    // No --yes and no terminal: the inviter refuses to send the key, so completePair throws.
    const a = spawn(process.execPath, [CLI, "devices", "pair", "--hub", `folder:${hub}`, "--name", "dev-a"], { env: env(root, "a") });
    let out = "";
    a.stdout.on("data", (d) => { out += d; });
    const closed = new Promise<number | null>((ok) => a.on("close", ok));
    let code = "";
    for (let i = 0; i < 100 && !code; i++) {
      code = /Pairing code[^\n]*\n(\S+)/.exec(out)?.[1] ?? "";
      if (!code) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(code, out);
    assert.equal(existsSync(join(root, "a", "home", "sync.json")), true, "settings exist while the offer is open");
    const j = spawn(process.execPath, [CLI, "devices", "join", code, "--name", "dev-b", "--hub", `folder:${hub}`], { env: env(root, "b") });
    const status = await Promise.race([closed, new Promise<string>((r) => setTimeout(() => r("timeout"), 30_000))]);
    j.kill();
    assert.notEqual(status, 0, out);
    assert.notEqual(status, "timeout", out);
    assert.equal(existsSync(join(root, "a", "home", "sync.json")), false, "a pair that never completed must not leave its hub behind");
  } finally { rmTree(root); }
});

test("first join on an env-only key store still writes sync.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-join-env-"));
  try {
    const hub = join(root, "hub");
    mkdirSync(hub, { recursive: true });
    const a = spawn(process.execPath, [CLI, "devices", "pair", "--hub", `folder:${hub}`, "--name", "dev-a", "--yes"], { env: env(root, "a") });
    let out = "";
    a.stdout.on("data", (d) => { out += d; });
    let code = "";
    for (let i = 0; i < 100 && !code; i++) {
      code = /Pairing code[^\n]*\n(\S+)/.exec(out)?.[1] ?? "";
      if (!code) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(code, out);
    const b = cli(root, "b", ["devices", "join", code, "--name", "dev-b", "--hub", `folder:${hub}`]);
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.equal(existsSync(join(root, "b", "home", "sync.json")), true, "the joined device has no sync.json, so `sync now` says it is not configured");
    a.kill();
  } finally { rmTree(root); }
});

test("a pair against a dead folder hub exits 1 with a clear message and writes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "og-pairdead-"));
  try {
    const r = cli(root, "a", ["devices", "pair", "--hub", "folder:/proc/no-such/hub", "--name", "dev-a", "--yes"]);
    assert.equal(r.signal, null, `died by signal ${r.signal}: ${r.stdout}${r.stderr}`);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /hub/i);
    assert.equal(existsSync(join(root, "a", "home", "sync.json")), false);
  } finally { rmTree(root); }
});
