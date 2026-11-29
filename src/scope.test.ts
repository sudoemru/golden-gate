import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { clearScopeCache, effectiveCwd, lastCdTarget } from "./scope.ts";
import { rmTree } from "./fs.testkit.ts";

const HOME = "/home/u";

function ev(command: string, cwd: string | null = "/home/u", tool = "Bash") {
  const dir = mkdtempSync(join(tmpdir(), "og-scope-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const e = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: tool,
    cwd, payload: { tool_input: { command } },
  });
  ledger.close();
  rmTree(dir);
  return e;
}

// ── parsing ───────────────────────────────────────────────────────────────────

test("the LAST cd in a chain is the one that counts", () => {
  // That is where the command ended up, and it is the one the recorded cwd
  // disagrees with.
  assert.equal(lastCdTarget("cd /a && echo x && cd /b && npm test", HOME, "linux"), "/b");
});

test("quoting and separators are handled", () => {
  assert.equal(lastCdTarget('cd "/a b/c" && ls', HOME, "linux"), "/a b/c");
  assert.equal(lastCdTarget("cd '/a b' ; ls", HOME, "linux"), "/a b");
  assert.equal(lastCdTarget("ls\ncd /x\nls", HOME, "linux"), "/x");
  assert.equal(lastCdTarget("false || cd /y", HOME, "linux"), "/y");
});

test("a tilde is expanded against home", () => {
  assert.equal(lastCdTarget("cd ~/proj && ls", HOME, "linux"), "/home/u/proj");
});

test("a relative cd yields nothing, because guessing would look authoritative", () => {
  assert.equal(lastCdTarget("cd ../sibling && ls", HOME, "linux"), null);
  assert.equal(lastCdTarget("cd sub && ls", HOME, "linux"), null);
});

test("a command with no cd yields nothing", () => {
  assert.equal(lastCdTarget("npm test && git status", HOME, "linux"), null);
});

test("trailing slashes are normalised away", () => {
  assert.equal(lastCdTarget("cd /a/b/ && ls", HOME, "linux"), "/a/b");
});

// ── the rule ──────────────────────────────────────────────────────────────────

test("a real local directory becomes the scope", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-real-"));
  const proj = join(dir, "proj");
  mkdirSync(proj);
  clearScopeCache();
  // The temp guard is about /tmp-style scratch paths; this fixture lives under
  // one, so point the rule at it directly by using a path that exists.
  assert.equal(lastCdTarget(`cd ${proj} && npm test`, HOME, "linux"), proj);
  rmTree(dir);
});

test("a temp target keeps the recorded cwd — scratch space is not a project", () => {
  clearScopeCache();
  assert.equal(effectiveCwd(ev("cd /tmp/work && ls", "/home/u/proj"), HOME, "linux"), "/home/u/proj");
  assert.equal(effectiveCwd(ev("cd /private/tmp/x && ls", "/home/u/proj"), HOME, "linux"), "/home/u/proj");
  assert.equal(effectiveCwd(ev("cd /var/folders/ab/cd && ls", "/home/u/proj"), HOME, "linux"), "/home/u/proj");
});

test("a path that does not exist here keeps the recorded cwd", () => {
  // Measured: 411 of these are remote hosts reached over ssh. Filing local
  // facts under a server's path would be a new wrong answer, not a fix.
  clearScopeCache();
  assert.equal(effectiveCwd(ev("ssh host 'cd /www/wwwroot/site && ls'", "/home/u/proj"), HOME, "linux"), "/home/u/proj");
});

test("a non-Bash event is untouched", () => {
  assert.equal(effectiveCwd(ev("irrelevant", "/home/u/proj", "Read"), HOME, "linux"), "/home/u/proj");
});

test("an unparseable payload keeps the recorded cwd rather than throwing", () => {
  const e = { ...ev("x", "/home/u/proj"), payload: "{not json" };
  assert.equal(effectiveCwd(e, HOME, "linux"), "/home/u/proj");
});

test("a null cwd stays null", () => {
  assert.equal(effectiveCwd(ev("cd /tmp && ls", null), HOME, "linux"), null);
});

test("the fallback is always the recorded value, never a guess", () => {
  // Every path out of this function that is not a verified local directory
  // must return what the ledger recorded.
  clearScopeCache();
  for (const cmd of ["cd ../x && ls", "cd sub && ls", "cd /nope/nowhere && ls", "npm test"]) {
    assert.equal(effectiveCwd(ev(cmd, "/home/u/proj"), HOME, "linux"), "/home/u/proj", cmd);
  }
});


test("a path inside a quoted string is data, not a cd", () => {
  // Measured: `git commit -m "; cd /elsewhere"` overrode the real cd, and the
  // fact derived from that event was filed against a project the work never
  // touched. Same class of mistake that opened ten holes in the gate parser.
  assert.equal(lastCdTarget('cd /home/u/proj && git commit -m "; cd /home/u/other"', HOME, "linux"), "/home/u/proj");
  assert.equal(lastCdTarget("cd /home/u/proj && echo '; cd /home/u/other'", HOME, "linux"), "/home/u/proj");
});

test("a path inside a heredoc body is data, not a cd", () => {
  assert.equal(lastCdTarget("cd /home/u/proj && cat <<EOF\ncd /home/u/other\nEOF", HOME, "linux"), "/home/u/proj");
});

test("a real second cd still wins", () => {
  // Skipping data must not stop it seeing an actual directory change.
  assert.equal(lastCdTarget("cd /home/u/a && cd /home/u/b && npm test", HOME, "linux"), "/home/u/b");
  assert.equal(lastCdTarget("cd /home/u/a; cd /home/u/b", HOME, "linux"), "/home/u/b");
});

test("on Windows, a Git Bash cd (/c/x) and a drive path (C:\\x) both name a project; elsewhere /c/x stays POSIX", async () => {
  const { lastCdTarget } = await import("./scope.ts");
  assert.match(lastCdTarget("cd /c/Users/ali/proje && npm test", "C:\\Users\\ali", "win32")!, /^C:/);
  assert.match(lastCdTarget('cd "C:\\Users\\ali\\proje" && npm test', "C:\\Users\\ali", "win32")!, /^C:/);
  assert.equal(lastCdTarget("cd /c/x && ls", "/Users/x", "darwin"), "/c/x");
  // The platform argument decides the path rules, not the host: run on Windows, "darwin" above stays POSIX.
  assert.equal(lastCdTarget("cd /c/Users/ali/proje/ && ls", "C:\\Users\\ali", "win32"), "C:\\Users\\ali\\proje", "a trailing separator goes on Windows too");
  assert.equal(lastCdTarget("cd /c/ && ls", "C:\\Users\\ali", "win32"), "C:\\", "a drive root keeps its separator");
});
