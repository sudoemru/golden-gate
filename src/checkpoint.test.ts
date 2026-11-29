import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRestore, destructiveKind, namedPaths, overwriteTargets, planRestore, takeCheckpoint, KEEP, RESOLVE_MAX } from "./checkpoint.ts";
import { runGate } from "./gate.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { bestOf, timed } from "./scaling.testkit.ts";

test("what counts as destructive: deleting, moving, rewriting in place, discarding git work, truncating redirects", () => {
  const yes: Array<[string, string]> = [
    ["rm build/out.js", "rm"],
    ["cd src && rm -f a.ts", "rm"],
    ["sudo rm x", "rm"],
    ["mv a.txt b.txt", "mv"],
    ["sed -i '' 's/a/b/' f.txt", "sed -i"],
    ["perl -pi -e 's/a/b/' f", "perl -i"],
    ["find . -name '*.log' -delete", "find"],
    ["git reset --hard HEAD~1", "git reset --hard"],
    ["git checkout -- src/app.ts", "git checkout"],
    ["git restore src/app.ts", "git restore"],
    ["git clean -fd", "git clean"],
    ["echo hi > notes.txt", ">"],
    ["cat a 2> err.log", ">"],
    ["truncate -s 0 app.log", "truncate"],
  ];
  for (const [cmd, kind] of yes) assert.equal(destructiveKind(cmd), kind, cmd);
  const no = [
    "ls -la", "git status", "git checkout main", "echo hi >> notes.txt", "cmd 2>&1 | head", "cmd > /dev/null 2>&1",
    "grep -r 'rm -rf' src", "git commit -m 'rm the old file'", "sed 's/a/b/' f.txt",
  ];
  for (const cmd of no) assert.equal(destructiveKind(cmd), null, cmd);
});

test("the paths a delete or move names, resolved, without globs or flags", () => {
  // resolve() adds the drive on Windows (D:\\r\\a.txt); the subject is which paths, not their spelling.
  const posixish = (ps: string[]) => ps.map((p) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, ""));
  assert.deepEqual(posixish(namedPaths("rm -f a.txt /abs/b.txt '*.log'", "/r")), ["/r/a.txt", "/abs/b.txt"]);
  assert.deepEqual(posixish(namedPaths("mv old.txt new.txt", "/r")), ["/r/old.txt", "/r/new.txt"]);
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "og-cp-"));
  const root = join(dir, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@t"); git("config", "user.name", "t");
  writeFileSync(join(root, ".gitignore"), ".env\n");
  writeFileSync(join(root, "tracked.txt"), "v1\n");
  git("add", "."); git("commit", "-qm", "init");
  writeFileSync(join(root, "tracked.txt"), "v2 uncommitted\n");
  writeFileSync(join(root, "untracked.txt"), "draft\n");
  writeFileSync(join(root, ".env"), "TOKEN=local\n");
  return { dir, root, home: join(dir, "home"), git, cleanup: () => rmTree(dir) };
}

test("a restore point brings back uncommitted, untracked and ignored-but-named files — and leaves newer work alone", () => {
  const r = repo();
  const cp = takeCheckpoint("rm tracked.txt untracked.txt .env", r.root, { home: r.home });
  assert.ok(cp && "id" in cp, JSON.stringify(cp));
  assert.equal(cp.copied, 1, ".env is ignored by git, so it is copied aside");
  assert.equal(r.git("status", "--porcelain").includes("tracked.txt"), true, "the real index and tree are untouched");
  assert.equal(r.git("stash", "list"), "", "no stash entry");

  unlinkSync(join(r.root, "tracked.txt")); unlinkSync(join(r.root, "untracked.txt")); unlinkSync(join(r.root, ".env"));
  writeFileSync(join(r.root, "newer.txt"), "made after the restore point\n");
  r.git("add", "newer.txt");

  const plan = planRestore(r.root, cp.ref, r.home, cp.id);
  assert.deepEqual(plan.changed.sort(), ["tracked.txt", "untracked.txt"]);
  assert.equal(plan.copies.length, 1);
  applyRestore(plan, r.home, cp.id);
  assert.equal(readFileSync(join(r.root, "tracked.txt"), "utf8"), "v2 uncommitted\n");
  assert.equal(readFileSync(join(r.root, "untracked.txt"), "utf8"), "draft\n");
  assert.equal(readFileSync(join(r.root, ".env"), "utf8"), "TOKEN=local\n");
  assert.ok(existsSync(join(r.root, "newer.txt")), "a file created after the restore point is not removed");
  r.cleanup();
});

test("outside a git repository, or for a harmless command, nothing is taken", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cp-nogit-"));
  assert.equal(takeCheckpoint("ls", dir, { home: dir }), null);
  const cp = takeCheckpoint("rm x", dir, { home: dir });
  assert.ok(cp && "skipped" in cp);
  assert.equal(cp.skipped, "not a git repository");
  rmTree(dir);
});

test("only the newest KEEP restore points stay in a repository", () => {
  const r = repo();
  let t = Date.UTC(2026, 0, 1);
  for (let i = 0; i < KEEP + 3; i++) takeCheckpoint("rm tracked.txt", r.root, { home: r.home, now: () => (t += 1000) });
  const refs = r.git("for-each-ref", "--format=%(refname)", "refs/opengate/checkpoints").split("\n").filter(Boolean);
  assert.equal(refs.length, KEEP);
  r.cleanup();
});

const allow: Policy = { version: 1, default: "allow", rules: [] };
const deny: Policy = { version: 1, default: "deny", rules: [] };
const raw = (command: string) => JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command }, cwd: "/r", permission_mode: "default" });

test("the gate takes a restore point only for calls it lets through, and puts it on the receipt", async () => {
  const seen: string[] = [];
  const appended: Array<{ payload?: unknown }> = [];
  const ledger = { append: (e: { payload?: unknown }) => { appended.push(e); } };
  const checkpoint = (cmd: string) => { seen.push(cmd); return { id: "20260926-abcd", kind: "rm", root: "/r", ref: "refs/opengate/checkpoints/x", commit: "c", copied: 0, ms: 12 }; };
  await runGate(raw("rm a.txt"), { policy: allow, ledger, checkpoint });
  assert.deepEqual(seen, ["rm a.txt"]);
  assert.equal((appended[0]!.payload as { checkpoint: { id: string } }).checkpoint.id, "20260926-abcd");
  await runGate(raw("rm a.txt"), { policy: deny, ledger, checkpoint });
  assert.equal(seen.length, 1, "a denied call runs nothing, so nothing is saved");
  await runGate(raw("rm a.txt"), { policy: { ...allow, checkpoints: "off" }, ledger, checkpoint });
  assert.equal(seen.length, 1, "policy can switch it off");
});

test("a restore point that throws does not change the decision", async () => {
  const out = await runGate(raw("rm a.txt"), { policy: allow, checkpoint: () => { throw new Error("git exploded"); } });
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "allow");
});

test("a > inside quotes, an arrow or a comparison is not a redirect; scratch targets do not count", () => {
  for (const cmd of [
    "awk 'NR>=98 && NR<=124' src/x.ts",
    "echo \"a -> b\"",
    "git commit -m 'Co-Authored-By: X <noreply@anthropic.com>'",
    "node -e \"x=>x>1\"",
    "curl -s url > /tmp/page.html",
    "cmd 2> /private/tmp/err.log",
    "echo hi > $OUT",
  ]) assert.equal(destructiveKind(cmd), null, cmd);
  assert.equal(destructiveKind("cat > \"docs/notes.md\""), ">");
  assert.equal(destructiveKind("echo x > src/out.ts"), ">");
});

// Todo #128: the gate asks on these because the resolver (shell-resolve.ts) spells the command out; an approved
// one must get its restore point too. The text alone never names `rm`.
const ASSEMBLED: Array<[string, string]> = [
  ['r""m "a b"', "resolved spelling"],
  ["$'r\\x6d' /tmp/x", "ANSI-C spelling"],
  ["alias zap='rm /tmp/x'; zap", "alias"],
  ["zap(){ rm /tmp/x; }; zap", "function"],
  ['cat <(r""m /tmp/x)', "process substitution"],
  ["env -S 'rm\\_/tmp/x'", "env -S"],
  ["X=rm; $X a.txt", "variable"],
  ['sudo r""m a.txt', "wrapper"],
];

test("a delete the shell assembles counts: resolved spelling, alias, function, process substitution, env -S", () => {
  for (const [cmd, why] of ASSEMBLED) assert.equal(destructiveKind(cmd), "rm", `${why}: ${cmd}`);
  assert.equal(destructiveKind("alias w='sed -i s/a/b/ f.txt'; w"), "sed -i");
  assert.equal(destructiveKind("f(){ git clean -fd; }; f"), "git clean");
  assert.equal(destructiveKind("alias save='echo x > notes.txt'; save"), ">", "a truncating redirect inside an alias");
});

test("a redirect target written as joined quotes is read as ONE word", () => {
  assert.deepEqual(overwriteTargets('echo x > "a""b"'), ["ab"]);
  assert.deepEqual(overwriteTargets("echo x > 'a b'\"c\"d"), ["a bcd"]);
  assert.deepEqual(overwriteTargets('echo x > ""notes.txt'), ["notes.txt"]);
  assert.deepEqual(overwriteTargets('echo x > a\\ b; echo y > "c\\"d"'), ["a b", 'c"d']);
  assert.equal(destructiveKind('echo x > ""notes.txt'), ">", "an empty quote before the name hid the target");
  assert.equal(destructiveKind('echo x > "/tmp/"out.txt'), null, "joined, it is still scratch");
  assert.equal(destructiveKind('echo x > "$OUT"/x'), null, "a variable target stays quiet");
});

test("look-alikes the shell does not run as a delete take no restore point", () => {
  for (const cmd of [
    "echo rm",
    "grep rm file",
    "grep -rn 'rm -rf' src",
    "echo 'rm -rf build'",
    "printf '%s\\n' \"rm -rf x\"",
    "cat <<'EOF'\nrm -rf build\nEOF",
    "git commit -F - <<'EOF'\nfix: rm -rf the old tree\nEOF",
    'git commit -m "rm the old file"',
    "git commit -m $'rm\\nthe old file'",
    "alias ll='ls -la'; ll",
    "f(){ echo rm x; }; f",
    "env -S 'echo rm x'",
    "X=rm; echo $X",
  ]) assert.equal(destructiveKind(cmd), null, cmd);
});

test("a command word nothing can resolve counts, conservatively — the gate asks on it too", () => {
  assert.equal(destructiveKind("$CMD a.txt"), "dynamic command");
  assert.equal(destructiveKind('X=$(pick); "$X" a.txt'), "dynamic command");
  assert.equal(destructiveKind("$CMD a.txt; rm b.txt"), "rm", "a kind the text names wins");
  assert.equal(destructiveKind("echo $CMD"), null, "a variable as an argument is not command position");
});

test("the paths a resolved delete names are kept for copying aside", () => {
  const posixish = (ps: string[]) => ps.map((p) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, ""));
  assert.deepEqual(posixish(namedPaths('r""m .env', "/r")), ["/r/.env"]);
  assert.deepEqual(posixish(namedPaths("alias zap='rm a.txt /abs/b.txt'; zap", "/r")), ["/r/a.txt", "/abs/b.txt"]);
  assert.deepEqual(posixish(namedPaths("r\"\"m 'it'\"'\"'s' \"a b\"", "/r")), ["/r/it's", "/r/a b"], "the resolver's re-quoting is read back exactly");
  assert.deepEqual(posixish(namedPaths("rm a.txt; r\"\"m a.txt", "/r")), ["/r/a.txt"], "no path twice");
});

test("pathological text never throws out of the checkpoint's reader", () => {
  for (const cmd of ["'", '"', "$(", "`", "r\"\"m '", "alias x='", "f(){ ", "> \"", "<(", "env -S '", "\\"]) {
    assert.doesNotThrow(() => destructiveKind(cmd), cmd);
    assert.doesNotThrow(() => namedPaths(cmd, "/r"), cmd);
  }
});

// The checkpoint runs on the gate path, after the decision: its readers (and the resolver it now asks) must stay
// linear. The same rule as path-guard-hardening.test.ts: under 200 ms passes; above it, doubling the input may at
// most triple the time, under a 1 s ceiling. (On the decide-deadline stack, redos-battery's `checkpointParse` entry
// covers both functions too.)
test("the checkpoint's readers stay linear on 200 KB of hostile text", () => {
  const rep = (unit: string, len: number, head = "") => { let s = head; while (s.length < len) s += unit; return s; };
  const best = (f: () => void): number => bestOf(f); // CPU time, so host load cannot fail it
  const shapes: Array<[string, string, string?]> = [
    [">", ">"], ["> ", "> "], ['> "', '> "'], ["joined target", '> "a""b" '], ["joined sq target", "> 'a''b' "], ["dq", '"'], ["sq", "'"],
    ["backslash", "\\"], ["joined rm", 'r""m x; '], ["ansi rm", "$'r\\x6d' x; "], ["alias", "alias a='rm x'; a; "], ["function", "f(){ rm x; }; f; "],
    ["env -S", "env -S '"], ["env -S rm", "env -S 'rm\\_x' "], ["process substitution", "<("], ["procsub rm", 'cat <(r""m x) '], ["dynamic", "$CMD x; "],
    ["subst", "$("], ["heredoc", "cat <<EOF\n"], ["open alias", "alias x='"], ["open function", "f(){ "], ["rm args", "a ", "rm "], ["mv args", "a ", "mv "],
  ];
  for (const [name, unit, head] of shapes) {
    for (const [label, run] of [["destructiveKind", (s: string) => destructiveKind(s)], ["namedPaths", (s: string) => namedPaths(s, "/p")]] as const) {
      const full = best(() => run(rep(unit, 200_000, head)));
      if (full < 200) continue;
      const half = best(() => run(rep(unit, 100_000, head)));
      assert.ok(full < 1000 && full / half < 3, `${label} on ${name}: ${full.toFixed(0)} ms, ${(full / half).toFixed(1)}× the half-size input`);
    }
    // Just under the cap the resolver IS asked: its share is bounded by RESOLVE_MAX, not by the input.
    const s = rep(unit, RESOLVE_MAX - 32, head).slice(0, RESOLVE_MAX);
    const ms = timed(() => { destructiveKind(s); namedPaths(s, "/p"); });
    assert.ok(ms < 1000, `under the cap, ${name}: ${ms.toFixed(0)} ms`);
  }
});

test("a command too long to hand the resolver counts unless its text already names the kind", () => {
  const pad = "a ".repeat(RESOLVE_MAX);
  assert.equal(destructiveKind(`echo ${pad}`), "long command");
  assert.equal(destructiveKind(`r""m x; echo ${pad}`), "long command", "padding never hides an assembled delete");
  assert.equal(destructiveKind(`rm x; echo ${pad}`), "rm", "a kind the text names wins");
  assert.deepEqual(namedPaths(`rm x; echo ${pad}`, "/r").map((p) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "")), ["/r/x"]);
});

test("an approved delete the shell assembles gets a real restore point, and the ignored file it names is copied aside", () => {
  const r = repo();
  const cp = takeCheckpoint('r""m untracked.txt .env', r.root, { home: r.home });
  assert.ok(cp && "id" in cp, JSON.stringify(cp));
  assert.equal(cp.kind, "rm");
  assert.equal(cp.copied, 1, ".env is ignored by git, so it is copied aside");
  r.cleanup();
});

test("a restore point is taken where the command runs: `cd repo && mv …` from outside it", () => {
  const r = repo();
  const outside = mkdtempSync(join(tmpdir(), "og-cp-out-"));
  const cp = takeCheckpoint(`cd ${r.root} && mv untracked.txt moved.txt`, outside, { home: r.home });
  assert.ok(cp && "id" in cp, JSON.stringify(cp));
  const rel = takeCheckpoint("cd repo && mv untracked.txt moved.txt", r.dir, { home: r.home });
  assert.ok(rel && "id" in rel, JSON.stringify(rel));
  rmTree(outside);
  r.cleanup();
});
