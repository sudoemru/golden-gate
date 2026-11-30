import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Contract tests for the two installers. The real install → upgrade → uninstall run of
// install.sh is src/install-script.test.ts; install.ps1 is NOT run on real Windows —
// here it is held to the same contract by text, and parsed when `pwsh` is on PATH.
const root = join(import.meta.dirname, "..");
const shellPath = join(root, "scripts", "install.sh");
const powershellPath = join(root, "scripts", "install.ps1");
const shell = readFileSync(shellPath, "utf8");
const powershell = readFileSync(powershellPath, "utf8");
const SKIP_SH = process.platform === "win32" ? "POSIX sh installer (Windows uses install.ps1)" : false;

test("sh: a download cut short runs nothing", { skip: SKIP_SH }, () => {
  // curl | sh executes as it reads; the body lives in main(), called last.
  const dir = mkdtempSync(join(tmpdir(), "opengate-install-cut-"));
  const prefix = join(dir, "prefix");
  for (const fraction of [0.3, 0.6, 0.9, 0.99]) {
    const cut = join(dir, `cut-${fraction}.sh`);
    writeFileSync(cut, shell.slice(0, Math.floor(shell.length * fraction)));
    const r = spawnSync("sh", [cut, "--source", "@sudoemru/open-gate@beta", "--prefix", prefix], { encoding: "utf8", env: { ...process.env, HOME: dir } });
    assert.equal(existsSync(prefix), false, `cut at ${fraction} created ${prefix}`);
    assert.doesNotMatch(r.stdout, /Installing Golden Gate/, `cut at ${fraction}`);
  }
});

test("installers never elevate through the shell", () => {
  assert.doesNotMatch(shell, /^\s*[^#\n]*\bsudo\b/m);
  assert.doesNotMatch(powershell, /\bsudo\b/i);
});

test("both installers keep to the same contract: no setup, no agent installs, uninstall, checksum", () => {
  for (const [name, text] of [["install.sh", shell], ["install.ps1", powershell]] as const) {
    const code = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    assert.doesNotMatch(code, /(?:^|\s)opengate(?:\.cmd)?\s+(setup|init)\b(?!\s+#)/m, `${name} must not run setup/init for the person`);
    assert.doesNotMatch(code, /@anthropic-ai\/claude-code/, `${name} installs no other tools`);
    assert.match(code, /--prefix/, `${name}: installs into an explicit prefix`);
    assert.match(code, /SHA256SUMS/, `${name}: checksum file`);
    assert.match(code, /uninstall/i, `${name}: uninstall`);
    assert.match(code, /22\.13/, `${name}: Node floor matches package.json engines`);
  }
  const engines = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node as string;
  assert.equal(engines, ">=22.13");
});

test("ps1: contract that holds without PowerShell", () => {
  // `irm | iex` runs the text in the caller's session: `exit` would close the
  // window and script-level preferences would outlive the install.
  assert.doesNotMatch(powershell, /^\s*exit\b/im);
  assert.match(powershell, /^& \{$/m);
  assert.match(powershell, /GetEnvironmentVariable\("Path", "Machine"\)/);
  assert.match(powershell, /GetEnvironmentVariable\("Path", "User"\)/);
  assert.match(powershell, /Set-ExecutionPolicy -Scope CurrentUser RemoteSigned/);
  assert.doesNotMatch(powershell, /^\s*(?:&\s*)?Set-ExecutionPolicy\b/im);
  // .ps1 shims are what the default execution policy blocks; .cmd ones are not.
  assert.doesNotMatch(powershell, /Invoke-Native "(npm|opengate)"/);
  assert.match(powershell, /NOT RUN ON REAL WINDOWS/);
});

// PowerShell is not part of the toolchain; this runs where `pwsh` is on PATH
// (or OPENGATE_TEST_PWSH points at one) and skips elsewhere.
function findPwsh(): string | undefined {
  if (process.env.OPENGATE_TEST_PWSH) return process.env.OPENGATE_TEST_PWSH;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    try {
      const candidate = join(dir, "pwsh");
      execFileSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}
const pwsh = findPwsh();

test("ps1: Windows PowerShell 5.1 downloads work (TLS 1.2 forced, progress bar off)", () => {
  // 5.1 on older .NET defaults to TLS 1.0/1.1, which GitHub refuses; its progress bar also slows Invoke-WebRequest by orders of magnitude.
  const download = /function Get-Download \{[\s\S]*?\n    \}\n/.exec(powershell)?.[0] ?? "";
  assert.match(download, /SecurityProtocol[\s\S]*Tls12/);
  assert.match(download, /\$ProgressPreference\s*=\s*['"]SilentlyContinue['"]/);
});

test("ps1: parses in PowerShell", { skip: !pwsh }, () => {
  const out = execFileSync(pwsh!, [
    "-NoProfile",
    "-Command",
    `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile("${powershellPath}", [ref]$null, [ref]$e); $e.Count`,
  ]).toString().trim();
  assert.equal(out, "0");
});
