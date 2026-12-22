/**
 * Scope matching (ADR-036 §4): real path, by segment, case-folded only where the filesystem folds, closed by default.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalDir, inScope, scopeProblem, type ScopeOptions } from "./scope.ts";
import { rmTree } from "../fs.testkit.ts";

/** Text-only options: no filesystem, POSIX, case-sensitive — the matcher's logic without a disk under it. */
const TEXT: ScopeOptions = { platform: "linux", home: "/home/u", exists: () => false, realpath: (p) => p };
const hit = (cwd: string, scopes: string[], o: ScopeOptions = TEXT): boolean => inScope(cwd, scopes, o).ok;

test("a sibling that merely starts with the same characters is NOT in scope: myproject does not cover myproject-old", () => {
  const scope = ["/home/u/work/myproject"];
  assert.equal(hit("/home/u/work/myproject", scope), true);
  assert.equal(hit("/home/u/work/myproject/", scope), true);
  assert.equal(hit("/home/u/work/myproject/src/deep/er", scope), true);
  for (const sibling of ["/home/u/work/myproject-old", "/home/u/work/myproject2", "/home/u/work/myproject.bak/src", "/home/u/work/myprojec", "/home/u/work", "/home/u", "/", "/home/u/work/other/myproject", "/x/home/u/work/myproject"]) {
    assert.equal(hit(sibling, scope), false, sibling);
  }
  assert.deepEqual(inScope("/home/u/work/myproject-old", scope, TEXT), { ok: false, why: "no-match" });
  assert.equal(hit("/home/u/work/myproject-old", ["~/work/myproject"]), false, "~ expands, the rule is the same");
  assert.equal(hit("/home/u/work/myproject/x", ["~/work/myproject"]), true);
  assert.equal(hit("/home/u", ["~"]), true);
  assert.equal(hit("/home/u2", ["~"]), false);
});

test("closed by default: no scope, no cwd, an unplaceable cwd and invalid entries match nothing; \"*\" alone means anywhere", () => {
  assert.deepEqual(inScope("/home/u/p", [], TEXT), { ok: false, why: "empty-scope" });
  assert.deepEqual(inScope(null, ["*"], TEXT), { ok: false, why: "no-cwd" });
  assert.deepEqual(inScope("", ["*"], TEXT), { ok: false, why: "no-cwd" });
  assert.deepEqual(inScope("relative/dir", ["*"], TEXT), { ok: false, why: "unplaceable-cwd" });
  assert.deepEqual(inScope("/home/u/p", ["*"], TEXT), { ok: true, matched: "*" });
  assert.deepEqual(inScope("/a/../../etc", ["/"], TEXT).ok, false, "a .. with nothing real under it cannot be placed");
  for (const bad of ["", "relative", "./x", "/a/../b", "/a/./b", "/a//b", "/a/*", "/a/b?", "**", "*/x", "/a\u0000b", "/a\nb", "x".repeat(2000), 3, null, undefined, ["/a"]]) {
    assert.notEqual(scopeProblem(bad, TEXT), null, `scopeProblem(${JSON.stringify(bad)?.slice(0, 30)})`);
    assert.equal(hit("/a/b", [bad as string]), false);
  }
  for (const good of ["*", "/", "/a", "/a/b/", "~", "~/work", "/with space/dir", "/ünï/çödé"]) assert.equal(scopeProblem(good, TEXT), null, good);
  assert.equal(hit("/a/b", ["/zzz", "bad entry", "/a"]), true, "an invalid entry is skipped, the others still decide");
  assert.equal(hit("/anything/at/all", ["/"]), true, "the root is written out when the root is meant");
});

test("case folding only where the filesystem folds", () => {
  const scope = ["/Users/Dave/Work/MyProject"];
  const mac: ScopeOptions = { ...TEXT, platform: "darwin" };
  assert.equal(hit("/users/dave/work/myproject/src", scope, mac), true);
  assert.equal(hit("/users/dave/work/myproject-old", scope, mac), false, "folding does not turn a sibling into a match");
  assert.equal(hit("/users/dave/work/myproject/src", scope, TEXT), false, "Linux: another case is another directory");
  assert.equal(hit("/Users/Dave/Work/MyProject/src", scope, TEXT), true);
  assert.equal(hit("/users/dave/work/myproject", scope, { ...TEXT, caseInsensitive: true }), true, "explicit option wins over the platform default");
  assert.equal(hit("/users/dave/work/myproject", scope, { ...mac, caseInsensitive: false }), false);
  const win: ScopeOptions = { platform: "win32", home: "C:\\Users\\u", exists: () => false, realpath: (p) => p };
  assert.equal(hit("c:\\users\\u\\work\\app\\src", ["C:\\Users\\u\\Work\\App"], win), true);
  assert.equal(hit("C:/Users/u/Work/App", ["C:\\Users\\u\\Work\\App"], win), true, "either separator on Windows");
  assert.equal(hit("C:\\Users\\u\\Work\\App-old", ["C:\\Users\\u\\Work\\App"], win), false);
  assert.equal(hit("D:\\Users\\u\\Work\\App", ["C:\\Users\\u\\Work\\App"], win), false, "another drive");
  assert.equal(hit("C:\\Users\\u\\Work\\App", ["~\\Work\\App"], win), true);
  assert.equal(hit("/home/u/a\\b", ["/home/u/a"], TEXT), false, "POSIX: a backslash is a character of the name, not a separator");
});

test("on disk: a symlink is judged by where it leads, in both directions, and .. steps out of the real directory", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "og-scope-")));
  try {
    const o: ScopeOptions = { caseInsensitive: false };
    for (const d of ["work/client", "work/client-old/src", "work/client/src", "elsewhere/secret", "links"]) mkdirSync(join(dir, d), { recursive: true });
    symlinkSync(join(dir, "elsewhere/secret"), join(dir, "work/client/alias"));    // inside the scope, leads OUT
    symlinkSync(join(dir, "work/client"), join(dir, "links/c"));                   // outside the scope, leads IN
    symlinkSync(join(dir, "work/client-old"), join(dir, "links/old"));
    const scope = [join(dir, "work/client")];
    assert.equal(hit(join(dir, "work/client/src"), scope, o), true);
    assert.equal(hit(join(dir, "work/client-old/src"), scope, o), false);
    assert.equal(hit(join(dir, "work/client/alias"), scope, o), false, "a link inside the scope that leads out is out");
    assert.equal(hit(join(dir, "links/c/src"), scope, o), true, "a link that leads in is in: the real directory is what is scoped");
    assert.equal(hit(join(dir, "links/old/src"), scope, o), false);
    assert.equal(hit(`${dir}/work/client/alias/../client`, scope, o), false, "`..` after a link steps out of the link's TARGET, not back into the scope");
    assert.equal(hit(`${dir}/work/client/src/../../client-old`, scope, o), false);
    assert.equal(hit(`${dir}/work/client/src/..`, scope, o), true);
    assert.equal(hit(`${dir}/work/client/src/../../../work/client/src`, scope, o), true);
    assert.equal(hit(`${dir}/work/client/alias/..`, [`${dir}/elsewhere`], o), true, "…it lands in the target's parent");
    assert.equal(hit(join(dir, "work/client/not/yet/created"), scope, o), true, "a directory not on disk yet is placed by its text under the real parent");
    assert.equal(hit(join(dir, "work/client-new/not/yet"), scope, o), false);
    // The scope entry itself may be written through a link.
    assert.equal(hit(join(dir, "work/client/src"), [join(dir, "links/c")], o), true);
    assert.equal(hit(join(dir, "work/client-old"), [join(dir, "links/c")], o), false);
    assert.deepEqual(canonicalDir(join(dir, "links/c/src"), o), canonicalDir(join(dir, "work/client/src"), o));
  } finally { rmTree(dir); }
});

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test("PROPERTY: in scope ⇔ the scope's segments are a prefix of the cwd's segments (5000 generated pairs, text paths)", () => {
  const rand = prng(20261217);
  const alphabet = ["a", "b", "ab", "a-b", "a.b", "a b", "A", "my", "myproject", "myproject-old", "x", "src", "é", "0"];
  const segs = (n: number): string[] => Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]!);
  let inside = 0, siblings = 0;
  for (let i = 0; i < 5000; i++) {
    const scope = segs(1 + Math.floor(rand() * 4));
    let cwd: string[];
    const r = rand();
    if (r < 0.35) cwd = [...scope, ...segs(Math.floor(rand() * 3))];                               // inside
    else if (r < 0.6) { cwd = [...scope]; cwd[cwd.length - 1] = cwd.at(-1)! + (rand() < 0.5 ? "-old" : "2"); cwd.push(...segs(Math.floor(rand() * 2))); siblings++; } // sibling prefix
    else if (r < 0.75) cwd = scope.slice(0, -1);                                                    // parent
    else cwd = segs(1 + Math.floor(rand() * 5));                                                    // unrelated (may coincide)
    const expected = scope.length <= cwd.length && scope.every((s, k) => s === cwd[k]);
    const got = hit(`/${cwd.join("/")}`, [`/${scope.join("/")}`]);
    assert.equal(got, expected, `scope /${scope.join("/")} vs cwd /${cwd.join("/")}`);
    if (expected) inside++;
    // The string-prefix mistake this module exists to avoid would say yes to every sibling.
    if (!expected && `/${cwd.join("/")}`.startsWith(`/${scope.join("/")}`)) assert.equal(got, false);
  }
  assert.ok(inside > 1000 && siblings > 800, `coverage: inside ${inside}, siblings ${siblings}`);
});
