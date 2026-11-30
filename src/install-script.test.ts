import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real run of scripts/install.sh against a tiny stand-in package (name open-gate, bin opengate),
// into a temp prefix and a temp HOME. Never the real npm prefix, never ~/.opengate.
const script = join(import.meta.dirname, "..", "scripts", "install.sh");
const SKIP = process.platform === "win32" ? "POSIX sh installer (Windows uses install.ps1)" : false;

const root = mkdtempSync(join(tmpdir(), "opengate-install-real-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });

function pack(version: string): string {
  const dir = join(root, `pkg-${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@sudoemru/open-gate", version, bin: { opengate: "./cli.js" } }));
  writeFileSync(join(dir, "cli.js"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
  const out = join(root, `out-${version}`);
  mkdirSync(out, { recursive: true });
  const r = spawnSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: dir, env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return join(out, r.stdout.trim().split("\n").at(-1)!);
}

function sha(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extraEnv };
  if (!("npm_config_prefix" in extraEnv)) { delete env.npm_config_prefix; delete env.NPM_CONFIG_PREFIX; }
  const r = spawnSync("sh", [script, ...args], { env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const v1 = SKIP ? "" : pack("1.0.0");
const v2 = SKIP ? "" : pack("2.0.0");

test("install.sh: valid shell syntax", { skip: SKIP }, () => {
  execFileSync("sh", ["-n", script], { stdio: "pipe" });
  const sc = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
  if (sc.status === 0) execFileSync("shellcheck", ["-s", "sh", "-S", "warning", script], { stdio: "pipe" });
});

test("install.sh: install → idempotent reinstall → upgrade → uninstall in a temp prefix", { skip: SKIP }, () => {
  const prefix = join(root, "prefix-a");
  const bin = join(prefix, "bin", "opengate");

  let r = run(["--source", v1, "--prefix", prefix]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /Installed Golden Gate 1\.0\.0/);
  assert.match(r.out, /opengate init/);
  assert.match(r.out, /opengate doctor/);
  assert.equal(execFileSync(bin, ["--version"]).toString().trim(), "1.0.0");

  r = run(["--source", v1, "--prefix", prefix]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /1\.0\.0 was already installed/);

  r = run(["--source", v2, "--prefix", prefix]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /Upgraded Golden Gate 1\.0\.0 -> 2\.0\.0/);
  assert.equal(execFileSync(bin, ["--version"]).toString().trim(), "2.0.0");

  r = run(["--uninstall", "--prefix", prefix]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(existsSync(bin), false);
  assert.match(r.out, /~\/\.opengate/);

  r = run(["--uninstall", "--prefix", prefix]);
  assert.equal(r.code, 0);
  assert.match(r.out, /not installed/);

  // The installer wrote nothing into HOME apart from npm's own cache.
  assert.equal(existsSync(join(home, ".opengate")), false);
  assert.equal(existsSync(join(home, ".bashrc")), false);
  assert.equal(existsSync(join(home, ".profile")), false);
});

test("install.sh: checksum — match passes, mismatch installs nothing", { skip: SKIP }, () => {
  const prefix = join(root, "prefix-b");
  let r = run(["--source", v1, "--prefix", prefix, "--sha256", "0".repeat(64)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /sha256 mismatch/);
  assert.equal(existsSync(join(prefix, "bin", "opengate")), false);

  const sums = join(root, "SHA256SUMS");
  writeFileSync(sums, `${sha(v1)}  ${v1.split("/").at(-1)}\n`);
  r = run(["--source", v1, "--prefix", prefix, "--checksums", sums]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /sha256 verified/);

  // A SHA256SUMS next to the tarball is picked up on its own, and a wrong one stops the install.
  const bad = join(root, "out-2.0.0", "SHA256SUMS");
  writeFileSync(bad, `${"1".repeat(64)}  ${v2.split("/").at(-1)}\n`);
  r = run(["--source", v2, "--prefix", prefix]);
  assert.equal(r.code, 1);
  assert.match(r.err, /sha256 mismatch/);
  assert.equal(execFileSync(join(prefix, "bin", "opengate"), ["--version"]).toString().trim(), "1.0.0");

  // No checksum available at all: install proceeds, with a warning.
  r = run(["--source", v1, "--prefix", join(root, "prefix-c")]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /integrity not verified/);
});

test("install.sh: without --prefix it uses the user's writable npm prefix", { skip: SKIP }, () => {
  const prefix = join(root, "prefix-d");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(join(prefix, "lib", "node_modules"), { recursive: true });
  const r = run(["--source", v1], { npm_config_prefix: prefix });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(existsSync(join(prefix, "bin", "opengate")), true);
});

test("install.sh: an old Node stops before npm with the way to get a new one", { skip: SKIP }, () => {
  const stubs = join(root, "stubs");
  mkdirSync(stubs, { recursive: true });
  writeFileSync(join(stubs, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = spawnSync("/bin/sh", [script, "--source", v1, "--prefix", join(root, "prefix-e")], {
    env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home }, encoding: "utf8",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nodejs\.org/);
  assert.equal(existsSync(join(root, "prefix-e")), false);
});

test("install.sh: unknown option and missing file fail clearly", { skip: SKIP }, () => {
  assert.equal(run(["--bogus"]).code, 1);
  const r = run(["--source", join(root, "nope.tgz"), "--prefix", join(root, "prefix-f")]);
  assert.equal(r.code, 1);
  assert.match(r.err, /file not found/);
});

test("install.sh: never sudo, never edits agent configs or the shell profile", { skip: SKIP }, () => {
  const text = readFileSync(script, "utf8");
  assert.doesNotMatch(text, /^\s*[^#\n]*\bsudo\b/m);
  const code = text.split("\n").filter((l) => !l.trim().startsWith("#") && !l.includes("echo ")).join("\n");
  assert.doesNotMatch(code, /\.bashrc|\.zshrc|\.profile|\.claude|\.codex|(?<!~\/)\.opengate/);
  assert.doesNotMatch(code, /^\s*opengate\s/m);
  assert.match(text.trimEnd(), /\nmain "\$@"$/);
});

// Slim images (node:*-bookworm-slim) ship neither curl nor wget; the installer already needs Node, so Node's fetch is the fallback.
// Plain http is accepted for loopback only (a local server in a test), never for a remote host.
test("install.sh: downloads with Node's fetch when curl/wget are absent (loopback http), verifies SHA256SUMS", { skip: SKIP }, async () => {
  const served = join(root, "out-1.0.0");
  writeFileSync(join(served, "SHA256SUMS"), `${sha(v1)}  ${v1.split("/").at(-1)}\n`);
  const server = createServer((req, res) => {
    const name = (req.url ?? "").split("/").pop()!;
    try { res.end(readFileSync(join(served, name))); } catch { res.statusCode = 404; res.end("no"); }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const sh = (args: string[], extraEnv: NodeJS.ProcessEnv) => new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OPENGATE_INSTALL_FETCHER: "node", ...extraEnv };
    delete env.npm_config_prefix; delete env.NPM_CONFIG_PREFIX;
    const p = spawn("sh", [script, ...args], { env });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => done({ code, out, err }));
  });
  try {
    const url = `http://127.0.0.1:${port}/${v1.split("/").at(-1)}`;
    const prefix = join(root, "prefix-g");
    const r = await sh(["--source", url, "--prefix", prefix], {});
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /sha256 verified/);
    assert.equal(execFileSync(join(prefix, "bin", "opengate"), ["--version"]).toString().trim(), "1.0.0");

    // A tampered SHA256SUMS stops it and installs nothing.
    writeFileSync(join(served, "SHA256SUMS"), `${"2".repeat(64)}  ${v1.split("/").at(-1)}\n`);
    const bad = await sh(["--source", url, "--prefix", join(root, "prefix-h")], {});
    assert.equal(bad.code, 1);
    assert.match(bad.err, /sha256 mismatch/);
    assert.equal(existsSync(join(root, "prefix-h", "bin", "opengate")), false);

    // A remote plain-http URL is still refused.
    const remote = await sh(["--source", "http://example.com/sudoemru-open-gate-1.0.0.tgz", "--prefix", join(root, "prefix-i")], {});
    assert.equal(remote.code, 1);
    assert.match(remote.err, /only https/);
  } finally {
    server.close();
  }
});

test("cleanup of the temp root", { skip: SKIP }, () => {
  rmSync(root, { recursive: true, force: true });
});
