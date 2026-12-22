/** ADR-037: `opengate anchor push --git` to a git remote, and `verify` reading it back. Local bare repos only: nothing here touches a real remote. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { makeAnchor } from "./anchor.ts";
import { ANCHOR_BRANCH, AnchorGitError, isPlainBranch, writeGitAnchorConfig, normalizeRemote, publicRemote, pushAnchorToGit, readGitAnchorConfig, readLatestGitAnchor, verifyConfiguredGitAnchor } from "./anchor-git.ts";
import { rmTree } from "./fs.testkit.ts";

const tmp = (p: string): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
const CLI = join(import.meta.dirname, "cli.ts");

function fixture(events = 4) {
  const dir = tmp("og-agit-home-");
  const bare = tmp("og-agit-bare-");
  g(bare, "init", "-q", "--bare");
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (let i = 0; i < events; i++) ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { n: i } });
  const cli = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, OPENGATE_HOME: dir, OPENGATE_KEY: "" }, encoding: "utf8" });
  return { dir, bare, ledger, cli, cleanup: () => { ledger.close(); rmTree(dir); rmTree(bare); } };
}

test("push creates the branch with one commit holding the signed anchor; the remote's other branches are untouched", () => {
  const f = fixture();
  try {
    const a = makeAnchor(f.ledger, f.dir);
    const r = pushAnchorToGit(a, { remote: f.bare });
    assert.equal(r.status, "pushed");
    assert.equal(r.created, true);
    assert.equal(g(f.bare, "rev-list", "--count", ANCHOR_BRANCH).trim(), "1");
    assert.match(g(f.bare, "log", "-1", "--format=%B", ANCHOR_BRANCH), new RegExp(`head: ${a.head}`));
    assert.equal(g(f.bare, "branch", "--list").replace(/[* ]/g, "").trim(), ANCHOR_BRANCH);
    const back = readLatestGitAnchor(f.bare);
    assert.deepEqual(back, a);
    // a second, newer head is a second commit on top (history kept), same signed shape
    f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { n: 99 } });
    const b = makeAnchor(f.ledger, f.dir);
    const r2 = pushAnchorToGit(b, { remote: f.bare });
    assert.equal(r2.created, false);
    assert.equal(g(f.bare, "rev-list", "--count", ANCHOR_BRANCH).trim(), "2");
    assert.equal(readLatestGitAnchor(f.bare)!.lastId, b.lastId);
    // pushing the same head again changes nothing
    assert.equal(pushAnchorToGit(b, { remote: f.bare }).status, "unchanged");
    assert.equal(g(f.bare, "rev-list", "--count", ANCHOR_BRANCH).trim(), "2");
  } finally { f.cleanup(); }
});

test("--dry-run pushes nothing and the remote stays empty", () => {
  const f = fixture();
  try {
    const r = pushAnchorToGit(makeAnchor(f.ledger, f.dir), { remote: f.bare, dryRun: true });
    assert.equal(r.status, "dry-run");
    assert.equal(g(f.bare, "branch", "--list").trim(), "");
    assert.equal(readLatestGitAnchor(f.bare), null);
  } finally { f.cleanup(); }
});

test("a branch rewritten on the remote is only ever extended by us, never forced over", () => {
  const f = fixture();
  const other = tmp("og-agit-other-");
  try {
    pushAnchorToGit(makeAnchor(f.ledger, f.dir), { remote: f.bare });
    // someone rewrote the branch on the remote with an unrelated root commit
    g(other, "init", "-q");
    g(other, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "--allow-empty", "-m", "other");
    g(other, "push", "-q", "--force", f.bare, "HEAD:refs/heads/" + ANCHOR_BRANCH);
    const before = g(f.bare, "rev-parse", ANCHOR_BRANCH).trim();
    f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", payload: { n: 7 } });
    // our push fetches the rewritten branch and builds on top of it: fast-forward, so it is allowed, but the old anchor is gone
    const r = pushAnchorToGit(makeAnchor(f.ledger, f.dir), { remote: f.bare });
    assert.equal(r.status, "pushed");
    assert.notEqual(g(f.bare, "rev-parse", ANCHOR_BRANCH).trim(), before);
    assert.equal(g(f.bare, "rev-parse", `${ANCHOR_BRANCH}~1`).trim(), before); // history is only ever extended
  } finally { f.cleanup(); rmTree(other); }
});

test("remote validation: options, helpers, passwords and odd schemes are refused; passwords never reach messages", () => {
  for (const bad of ["", "  ", "-oProxyCommand=x", "ext::sh -c id", "fd::3", "ftp://h/r", "https://u:pw@h/r.git", "a\nb"]) assert.throws(() => normalizeRemote(bad), AnchorGitError, JSON.stringify(bad));
  assert.equal(normalizeRemote("https://h/r.git"), "https://h/r.git");
  assert.equal(normalizeRemote("git@h:o/r.git"), "git@h:o/r.git");
  assert.equal(normalizeRemote("rel", "/x/y"), "/x/y/rel");
  assert.equal(publicRemote("https://tok@h/r.git"), "https://h/r.git");
  assert.equal(publicRemote("git@h:o/r.git"), "h:o/r.git");
});

test("an unreachable remote is an error from push (nothing written)", () => {
  const f = fixture();
  try {
    assert.throws(() => pushAnchorToGit(makeAnchor(f.ledger, f.dir), { remote: join(f.dir, "no-such-repo") }), AnchorGitError);
  } finally { f.cleanup(); }
});

test("CLI: dry-run writes nothing; push remembers the remote and receipts; verify reads it; tampering and rewrites are caught", () => {
  const f = fixture();
  try {
    assert.match(f.cli(["anchor", "push"]).stderr, /no git remote configured/);
    const dry = f.cli(["anchor", "push", "--git", f.bare, "--dry-run"]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run: would create branch opengate-anchors/);
    assert.equal(readGitAnchorConfig(f.dir), null);
    assert.equal(existsSync(join(f.dir, "anchor", "heads")), false);
    assert.equal(g(f.bare, "branch", "--list").trim(), "");

    const push = f.cli(["anchor", "push", "--git", f.bare]);
    assert.equal(push.status, 0, push.stderr);
    assert.match(push.stdout, /anchored head #\d+/);
    assert.equal(readGitAnchorConfig(f.dir)!.remote, f.bare);
    // a second run with no argument uses the remembered remote and has nothing new to say
    assert.match(f.cli(["anchor", "push"]).stdout, /already anchored|anchored head/);

    const ok = f.cli(["verify"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /external anchor OK/);

    // rewrite history in the ledger (an anchored row's hash changes): verify must fail on the external anchor
    const l2 = new Ledger(join(f.dir, "ledger.db"));
    l2.database.prepare("UPDATE events SET hash = ? WHERE id = 2").run("0".repeat(64));
    l2.close();
    const bad = f.cli(["verify"]);
    assert.equal(bad.status, 1);
  } finally { f.cleanup(); }
});

test("CLI: verify with the remote gone is a warning, not a verdict; with nothing configured it says nothing", () => {
  const f = fixture();
  try {
    const none = f.cli(["verify"]);
    assert.equal(none.status, 0);
    assert.doesNotMatch(none.stdout + none.stderr, /external anchor/);
    assert.equal(f.cli(["anchor", "push", "--git", f.bare]).status, 0);
    rmTree(f.bare);
    const warn = f.cli(["verify"]);
    assert.equal(warn.status, 0, warn.stderr);
    assert.match(warn.stderr, /external anchor: cannot read/);
  } finally { f.cleanup(); }
});

test("verifyConfiguredGitAnchor: a ledger rebuilt with a different head fails against the pushed anchor", () => {
  const f = fixture();
  const dir2 = tmp("og-agit-rebuilt-");
  try {
    assert.equal(f.cli(["anchor", "push", "--git", f.bare]).status, 0);
    // same home key, different history of the same length
    const rebuilt = new Ledger(join(dir2, "ledger.db"));
    for (let i = 0; i < 6; i++) rebuilt.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { n: 1000 + i } });
    const r = verifyConfiguredGitAnchor(rebuilt, f.dir);
    assert.equal(r.configured, true);
    assert.equal(r.ok, false);
    assert.match(r.lines.join("\n"), /EXTERNAL ANCHOR CHECK FAILED/);
    rebuilt.close();
    const same = verifyConfiguredGitAnchor(f.ledger, f.dir);
    assert.equal(same.ok, true);
    assert.match(readFileSync(join(f.dir, "anchor", "git-remote.json"), "utf8"), /opengate-anchors/);
  } finally { f.cleanup(); rmTree(dir2); }
});

test("CLI: bad flags exit 2 and write nothing", () => {
  const f = fixture();
  try {
    assert.equal(f.cli(["anchor", "push", "--git"]).status, 2);
    assert.equal(f.cli(["anchor", "push", "--git", "https://u:pw@h/r.git"]).status, 2);
    assert.equal(f.cli(["anchor", "push", "--git", f.bare, "--branch", "-x"]).status, 2);
    assert.equal(f.cli(["anchor", "push", "--git", f.bare, "--branch", "a..b"]).status, 2);
    assert.equal(readGitAnchorConfig(f.dir), null);
  } finally { f.cleanup(); }
});

test("#367: a branch name that is not plain is refused by the library and reads as no configuration from the saved file", () => {
  const f = fixture();
  try {
    for (const b of ["-x", "a..b", "a b", "x:y", "+refs/heads/x", "a".repeat(101), "", "x\ny"]) assert.equal(isPlainBranch(b), false, JSON.stringify(b));
    for (const b of ["opengate-anchors", "team/anchors", "a.b_c-1"]) assert.equal(isPlainBranch(b), true, b);
    const a = makeAnchor(f.ledger, f.dir);
    for (const bad of ["-x", "a..b", "+x:y"]) {
      assert.throws(() => pushAnchorToGit(a, { remote: f.bare, branch: bad, dryRun: true }), AnchorGitError, bad);
      assert.throws(() => readLatestGitAnchor(f.bare, bad), AnchorGitError, bad);
      writeGitAnchorConfig(f.dir, { remote: f.bare, branch: bad, setAt: "2026-12-22T00:00:00Z" });
      assert.equal(readGitAnchorConfig(f.dir), null, bad);
    }
    writeGitAnchorConfig(f.dir, { remote: f.bare, branch: "team/anchors", setAt: "2026-12-22T00:00:00Z" });
    assert.equal(readGitAnchorConfig(f.dir)?.branch, "team/anchors");
  } finally { f.cleanup(); }
});

test("#367: a pre-push hook from the operator's git template or global core.hooksPath never runs during an anchor push", () => {
  const f = fixture();
  const tpl = tmp("og-agit-tpl-");
  const hooks = tmp("og-agit-hooks-");
  const marker = join(tpl, "ran");
  const gitconfig = join(tpl, "gitconfig");
  try {
    for (const dir of [join(tpl, "hooks"), hooks]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pre-push"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    }
    writeFileSync(gitconfig, `[init]\n\ttemplateDir = ${tpl}\n[core]\n\thooksPath = ${hooks}\n`);
    const saved = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = gitconfig; process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      const r = pushAnchorToGit(makeAnchor(f.ledger, f.dir), { remote: f.bare });
      assert.equal(r.status, "pushed");
    } finally {
      if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.g;
      if (saved.n === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.n;
    }
    assert.equal(existsSync(marker), false, "the hook ran");
  } finally { f.cleanup(); rmTree(tpl); rmTree(hooks); }
});
