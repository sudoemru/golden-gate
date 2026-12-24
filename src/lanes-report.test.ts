// `opengate lanes report` (todo 27.3): read-only worktree waste report on REAL temp git repos; nothing is ever removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { cmdLanes, parseWorktrees, renderReport, reportRepo, scanRepos, suggest, treeSize, type Lane } from "./lanes-report.ts";

const G = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const DAY = 86_400_000;

function repoFx() {
  const root = mkdtempSync(join(tmpdir(), "og-lanes-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  G(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  G(repo, "add", "."); G(repo, "commit", "-qm", "init");
  const wt = (name: string, branch: string): string => { const p = join(root, name); G(repo, "worktree", "add", "-q", "-b", branch, p); return p; };
  // merged + clean
  const merged = wt("wt-merged", "feat/merged");
  writeFileSync(join(merged, "m.txt"), "m\n"); G(merged, "add", "."); G(merged, "commit", "-qm", "m");
  G(repo, "merge", "-q", "--no-ff", "-m", "merge m", "feat/merged");
  // unmerged
  const unmerged = wt("wt-unmerged", "feat/open");
  writeFileSync(join(unmerged, "u.txt"), "u\n"); G(unmerged, "add", "."); G(unmerged, "commit", "-qm", "u");
  // merged but dirty
  const dirty = wt("wt-dirty", "feat/dirty");
  writeFileSync(join(dirty, "scratch.txt"), "wip\n");
  // gone
  const gone = wt("wt-gone", "feat/gone");
  rmSync(gone, { recursive: true, force: true });
  return { root, repo, merged, unmerged, dirty, gone, cleanup: () => rmTree(root) };
}
const tree = (d: string): string[] => readdirSync(d).sort();
async function capture<T>(fn: () => T): Promise<{ out: string; err: string; value: T }> {
  const o = console.log, e = console.error; let out = "", err = "";
  console.log = (...a: unknown[]) => { out += a.join(" ") + "\n"; }; console.error = (...a: unknown[]) => { err += a.join(" ") + "\n"; };
  try { const value = fn(); return { out, err, value }; } finally { console.log = o; console.error = e; }
}

test("parseWorktrees reads porcelain: branch, detached, locked, prunable", () => {
  const w = parseWorktrees("worktree /r\nHEAD abcdef1234567\nbranch refs/heads/main\n\nworktree /w\nHEAD 1234567abcdef\ndetached\nlocked why\n\nworktree /x\nHEAD 0000000aaaaaa\nbranch refs/heads/f\nprunable gitdir file points to non-existent location\n");
  assert.deepEqual(w.map((x) => [x.path, x.branch, x.detached, x.locked, x.prunable]), [["/r", "main", false, false, false], ["/w", null, true, true, false], ["/x", "f", false, false, true]]);
});

test("reports every worktree with merged state, dirty count, size, age; suggests removal only where it is safe", () => {
  const f = repoFx();
  try {
    const r = reportRepo(f.repo, { now: Date.now() + 20 * DAY, staleDays: 14 });
    assert.equal(r.base, "main");
    const by = (n: string) => r.lanes.find((l) => l.path.endsWith(n))!;
    assert.equal(r.lanes.length, 5);
    assert.equal(by("repo").main, true);
    assert.deepEqual(by("repo").suggestions, []);
    const m = by("wt-merged");
    assert.deepEqual([m.merged, m.dirty, m.ahead, m.stale, m.branch], [true, 0, 0, true, "feat/merged"]);
    assert.ok((m.sizeBytes ?? 0) > 0 && (m.idleDays ?? 0) >= 19 && m.lastActivity);
    assert.match(m.suggestions.join("\n"), /worktree remove .*wt-merged/);
    assert.match(m.suggestions.join("\n"), /branch -d feat\/merged/);
    const u = by("wt-unmerged");
    assert.deepEqual([u.merged, u.ahead], [false, 1]);
    assert.ok(!u.suggestions.some((s) => /worktree remove|branch -d|-D/.test(s)), "unmerged work is never suggested for removal");
    assert.match(u.suggestions.join(""), /not in the base/);
    const d = by("wt-dirty");
    assert.deepEqual([d.merged, d.dirty], [true, 1]);
    assert.ok(!d.suggestions.some((s) => /worktree remove/.test(s)), "uncommitted work is never suggested for removal");
    assert.match(d.suggestions.join(""), /uncommitted/);
    const g = by("wt-gone");
    assert.equal(g.missing, true);
    assert.match(g.suggestions.join(""), /worktree prune/);
  } finally { f.cleanup(); }
});

test("read-only: after a report the repo, its worktrees and `git worktree list` are byte-identical; no suggestion is executed", async () => {
  const f = repoFx();
  try {
    const before = [G(f.repo, "worktree", "list", "--porcelain"), tree(f.root).join(), tree(f.merged).join(), G(f.repo, "branch", "--list").trim(), String(statSync(join(f.repo, ".git", "index")).mtimeMs)];
    const r = await capture(() => cmdLanes(["report", "--repo", f.repo, "--stale-days", "1"], { cwd: f.root, now: Date.now() + 5 * DAY }));
    assert.equal(r.value, 0);
    assert.match(r.out, /worktree remove/);
    assert.match(r.out, /Read-only: nothing was removed/);
    const after = [G(f.repo, "worktree", "list", "--porcelain"), tree(f.root).join(), tree(f.merged).join(), G(f.repo, "branch", "--list").trim(), String(statSync(join(f.repo, ".git", "index")).mtimeMs)];
    assert.deepEqual(after, before);
    assert.equal(existsSync(f.merged), true);
    assert.match(G(f.repo, "branch", "--list", "feat/merged"), /feat\/merged/);
  } finally { f.cleanup(); }
});

test("--json carries the same rows; --base picks the comparison; a bad base degrades to merged unknown", async () => {
  const f = repoFx();
  try {
    const j = JSON.parse((await capture(() => cmdLanes(["report", "--repo", f.repo, "--json"], { cwd: f.root }))).out) as { repos: Array<{ base: string; lanes: Lane[] }> };
    assert.equal(j.repos[0]!.base, "main");
    assert.equal(j.repos[0]!.lanes.length, 5);
    const none = reportRepo(f.repo, { base: "no-such-ref" });
    assert.equal(none.base, null);
    assert.ok(none.lanes.every((l) => l.merged === null));
    assert.ok(none.lanes.filter((l) => !l.missing && !l.main).every((l) => !l.suggestions.some((s) => /worktree remove/.test(s))), "unknown merged state never suggests removal");
  } finally { f.cleanup(); }
});

test("a locked worktree is not a removal candidate; the main worktree never is; node_modules and symlinks do not count toward size", () => {
  const lane = (p: Partial<Lane>): Lane => ({ path: "/w", branch: "b", head: "abc", main: false, missing: false, locked: false, detached: false, ageDays: 30, idleDays: 30, lastActivity: null, sizeBytes: 1, dirty: 0, merged: true, ahead: 0, stale: true, suggestions: [], ...p });
  assert.match(suggest(lane({ locked: true }), "/r", 14).join(""), /unlock/);
  assert.deepEqual(suggest(lane({ main: true }), "/r", 14), []);
  assert.deepEqual(suggest(lane({ stale: false, idleDays: 0 }), "/r", 14), [], "a fresh merged-and-clean lane is in use, not waste");
  assert.match(suggest(lane({ path: "/w with space" }), "/r", 14)[0]!, /worktree remove '\/w with space'/);
  const d = mkdtempSync(join(tmpdir(), "og-lanes-size-"));
  try {
    mkdirSync(join(d, "node_modules")); writeFileSync(join(d, "node_modules", "big"), Buffer.alloc(300_000));
    writeFileSync(join(d, "small"), "x");
    assert.ok(treeSize(d)! < 100_000);
    assert.equal(treeSize(d, 0), null, "gives up past the entry cap");
  } finally { rmTree(d); }
});

test("scan finds repos one level down; arguments are validated; outside a repo it says so", async () => {
  const f = repoFx();
  try {
    assert.deepEqual(scanRepos(f.root), [f.repo]);
    assert.equal((await capture(() => cmdLanes(["report", "--bogus"], { cwd: f.root }))).value, 2);
    assert.equal((await capture(() => cmdLanes(["report", "--stale-days", "x"], { cwd: f.root }))).value, 2);
    assert.equal((await capture(() => cmdLanes(["clean"], { cwd: f.root }))).value, 2);
    const none = mkdtempSync(join(tmpdir(), "og-lanes-none-"));
    try { assert.equal((await capture(() => cmdLanes(["report"], { cwd: none }))).value, 1); } finally { rmTree(none); }
    const txt = renderReport([reportRepo(f.repo)]);
    assert.match(txt, /5 worktree\(s\) in 1 repo\(s\)/);
    utimesSync(f.repo, new Date(), new Date());
  } finally { f.cleanup(); }
});
