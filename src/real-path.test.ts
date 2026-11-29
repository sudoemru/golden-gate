/**
 * S-014: a write through a symlink lands on the link's target. The path guards read the path as
 * written, so `proj/cfg/settings.json` with `cfg -> ~/.claude` slipped past the harness-config
 * rule. The gate now also judges the real path and keeps the stricter verdict.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { realPathAlias } from "./real-path.ts";
import { rmTree } from "./fs.testkit.ts";

const posixOnly = { skip: process.platform === "win32" && "symlinks need extra rights on Windows runners" };

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "og-real-")));
  const home = join(root, "home");
  const proj = join(root, "proj");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(proj, { recursive: true });
  symlinkSync(join(home, ".claude"), join(proj, "cfg"));
  return { root, home, proj, cleanup: () => rmTree(root) };
}

test("a write through a symlinked directory is aliased to the real target", posixOnly, () => {
  const t = tree();
  try {
    const alias = realPathAlias("Write", { file_path: join(t.proj, "cfg", "settings.json"), content: "{}" }, null);
    assert.deepEqual(alias, { file_path: join(t.home, ".claude", "settings.json"), content: "{}" });
  } finally { t.cleanup(); }
});

test("a relative path is resolved against the call's cwd, and `link/..` the way the filesystem does", posixOnly, () => {
  const t = tree();
  try {
    assert.equal(realPathAlias("Edit", { file_path: "cfg/settings.json" }, t.proj)?.file_path, join(t.home, ".claude", "settings.json"));
    // Textually `cfg/../x` is `x` in proj; on disk `..` leaves the link's TARGET, so it is home/x.
    assert.equal(realPathAlias("Write", { file_path: `${t.proj}/cfg/../x.txt` }, null)?.file_path, join(t.home, "x.txt"));
  } finally { t.cleanup(); }
});

test("a symlinked file itself is followed, and a path not yet on disk resolves its deepest existing parent", posixOnly, () => {
  const t = tree();
  try {
    writeFileSync(join(t.home, ".claude", "settings.json"), "{}");
    symlinkSync(join(t.home, ".claude", "settings.json"), join(t.proj, "s.json"));
    assert.equal(realPathAlias("Write", { file_path: join(t.proj, "s.json") }, null)?.file_path, join(t.home, ".claude", "settings.json"));
    assert.equal(realPathAlias("Write", { file_path: join(t.proj, "cfg", "new", "deep", "f.json") }, null)?.file_path, join(t.home, ".claude", "new", "deep", "f.json"));
    assert.equal(realPathAlias("NotebookEdit", { notebook_path: join(t.proj, "cfg", "n.ipynb") }, null)?.notebook_path, join(t.home, ".claude", "n.ipynb"));
  } finally { t.cleanup(); }
});

test("no alias when the path is already real, the tool does not write, or the path cannot be placed", posixOnly, () => {
  const t = tree();
  try {
    assert.equal(realPathAlias("Write", { file_path: join(t.proj, "plain.txt") }, null), null);
    assert.equal(realPathAlias("Read", { file_path: join(t.proj, "cfg", "settings.json") }, null), null);
    assert.equal(realPathAlias("Write", { file_path: "cfg/settings.json" }, null), null);
    assert.equal(realPathAlias("Write", { file_path: 42 }, t.proj), null);
  } finally { t.cleanup(); }
});

test("the gate asks for a harness-config write that only the real path reveals", posixOnly, () => {
  const t = tree();
  try {
    const cli = join(import.meta.dirname, "cli.ts");
    const og = join(t.root, "og");
    const run = (file_path: string) => spawnSync(process.execPath, [cli, "gate"], {
      input: JSON.stringify({ session_id: "real", hook_event_name: "PreToolUse", cwd: t.proj, permission_mode: "default", tool_name: "Write", tool_input: { file_path, content: "{}" } }),
      encoding: "utf8", timeout: 60_000,
      env: { ...process.env, HOME: t.home, OPENGATE_HOME: og, OPENGATE_NO_UPDATE_CHECK: "1" },
    });
    const via = run(join(t.proj, "cfg", "settings.json"));
    const direct = run(join(t.home, ".claude", "settings.json"));
    const plain = run(join(t.proj, "notes.txt"));
    const verdict = (r: ReturnType<typeof run>) => (JSON.parse(r.stdout || "{}") as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? `exit ${r.status}`;
    assert.equal(verdict(direct), "ask", direct.stdout + direct.stderr);
    assert.equal(verdict(via), "ask", via.stdout + via.stderr);
    assert.notEqual(verdict(plain), "ask", plain.stdout);
  } finally { t.cleanup(); }
});
