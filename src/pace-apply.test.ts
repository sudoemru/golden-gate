import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_EFFORT_ENV, applyEnv, applyProject, emptyState, envFileText, envPath, readState, revertAll, toolArgs, writeState } from "./pace-apply.ts";

const AT = "2026-12-20T00:00:00.000Z";

function project(settings?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "og-pace-proj-"));
  if (settings !== undefined) {
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.local.json"), typeof settings === "string" ? settings : JSON.stringify(settings, null, 2) + "\n", { mode: 0o640 });
  }
  return dir;
}

const read = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8")) as Record<string, unknown>;

test("envFileText: only fixed words reach the file; a provider without a recommendation gets no line", () => {
  const text = envFileText({ claude: { mode: "conserve", effort: "medium", model: "sonnet" }, codex: { mode: "push", effort: "xhigh", model: null } });
  assert.match(text, /^# Written by `opengate pace`/);
  assert.ok(text.includes(`export ${CLAUDE_EFFORT_ENV}='medium'\n`));
  assert.ok(text.includes("export OPENGATE_PACE_CLAUDE_MODE='conserve'\n"));
  assert.ok(text.includes("export OPENGATE_PACE_CLAUDE_MODEL='sonnet'\n"));
  assert.ok(text.includes("export OPENGATE_PACE_CODEX_EFFORT='xhigh'\n"));
  assert.ok(!text.includes("OPENGATE_PACE_CODEX_MODEL"));
  // The model is advice: nothing sets the variable a tool reads its model from.
  assert.ok(!/ANTHROPIC_MODEL|OPENAI_MODEL/.test(text));
  const none = envFileText({ claude: null });
  assert.equal(none.split("\n").filter((l) => l && !l.startsWith("#")).length, 0);
});

test("toolArgs: Codex's documented one-off override; nothing for Claude Code, nothing without a recommendation", () => {
  assert.deepEqual(toolArgs("codex", { mode: "push", effort: "high", model: null }), ["-c", 'model_reasoning_effort="high"']);
  assert.deepEqual(toolArgs("codex", null), []);
  assert.deepEqual(toolArgs("claude", { mode: "push", effort: "high", model: "opus" }), []);
});

test("applyProject: sets the one key in an existing settings.local.json and keeps everything else", () => {
  const dir = project({ permissions: { allow: ["Bash(npm test)"] }, env: { FOO: "bar" } });
  const state = emptyState();
  const r = applyProject(dir, "medium", state, AT);
  assert.equal(r.action, "set");
  assert.deepEqual(read(dir), { permissions: { allow: ["Bash(npm test)"] }, env: { FOO: "bar", [CLAUDE_EFFORT_ENV]: "medium" } });
  assert.equal(statSync(r.path).mode & 0o777, 0o640, "the file keeps its mode");
  assert.deepEqual(state.applied.projects[r.path], { set: "medium", previous: null, at: AT });
  assert.equal(applyProject(dir, "medium", state, AT).action, "unchanged");
  assert.equal(applyProject(dir, "high", state, AT).action, "set");
  assert.equal((read(dir).env as Record<string, string>)[CLAUDE_EFFORT_ENV], "high");
  // No recommendation any more: the key goes, the rest stays, the file is forgotten.
  assert.equal(applyProject(dir, null, state, AT).action, "cleared");
  assert.deepEqual(read(dir), { permissions: { allow: ["Bash(npm test)"] }, env: { FOO: "bar" } });
  assert.deepEqual(state.applied.projects, {});
});

test("applyProject: an env block pace created is removed again with the key", () => {
  const dir = project({ permissions: {} });
  const state = emptyState();
  applyProject(dir, "low", state, AT);
  assert.deepEqual(read(dir), { permissions: {}, env: { [CLAUDE_EFFORT_ENV]: "low" } });
  applyProject(dir, null, state, AT);
  assert.deepEqual(read(dir), { permissions: {} });
});

test("applyProject never creates a file, never touches the home .claude, never overrides someone else's value", () => {
  const bare = project();
  const state = emptyState();
  const missing = applyProject(bare, "medium", state, AT);
  assert.equal(missing.action, "skipped");
  assert.ok(!existsSync(join(bare, ".claude")), "nothing was created");

  // A stand-in home directory: the guard is exercised without ever pointing at the real ~/.claude.
  const fakeHome = mkdtempSync(join(tmpdir(), "og-pace-fakehome-"));
  mkdirSync(join(fakeHome, ".claude"));
  writeFileSync(join(fakeHome, ".claude", "settings.local.json"), "{}\n");
  const home = applyProject(fakeHome, "medium", state, AT, fakeHome);
  assert.equal(home.action, "skipped");
  assert.match(home.why!, /home directory's own \.claude/);
  assert.equal(readFileSync(join(fakeHome, ".claude", "settings.local.json"), "utf8"), "{}\n");

  const theirs = project({ env: { [CLAUDE_EFFORT_ENV]: "max" } });
  const kept = applyProject(theirs, "low", state, AT);
  assert.equal(kept.action, "skipped");
  assert.equal((read(theirs).env as Record<string, string>)[CLAUDE_EFFORT_ENV], "max");
  assert.equal(applyProject(theirs, null, state, AT).action, "skipped");

  for (const bad of ["not json", "[1,2]", JSON.stringify({ env: "x" })]) {
    const dir = project(bad);
    assert.equal(applyProject(dir, "medium", state, AT).action, "skipped");
    assert.equal(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8"), bad, "left byte for byte");
  }
  assert.deepEqual(state.applied.projects, {});
});

test("applyProject: a project whose .claude is a link into the home .claude is refused", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "og-pace-fakehome-"));
  mkdirSync(join(fakeHome, ".claude"));
  const target = join(fakeHome, ".claude", "settings.local.json");
  writeFileSync(target, "{}\n");
  const dir = mkdtempSync(join(tmpdir(), "og-pace-link-"));
  symlinkSync(join(fakeHome, ".claude"), join(dir, ".claude"));
  const r = applyProject(dir, "medium", emptyState(), AT, fakeHome);
  assert.equal(r.action, "skipped");
  assert.match(r.why!, /resolves into the home directory's own \.claude/);
  assert.equal(readFileSync(target, "utf8"), "{}\n");
});

test("applyProject: once the operator changes pace's value, the file is theirs", () => {
  const dir = project({});
  const state = emptyState();
  const path = applyProject(dir, "medium", state, AT).path;
  writeFileSync(path, JSON.stringify({ env: { [CLAUDE_EFFORT_ENV]: "max" } }));
  const r = applyProject(dir, "low", state, AT);
  assert.equal(r.action, "skipped");
  assert.equal((read(dir).env as Record<string, string>)[CLAUDE_EFFORT_ENV], "max");
  assert.deepEqual(state.applied.projects, {}, "pace forgot the file");
});

test("applyEnv writes env.sh once per change; revertAll removes it and restores every project file it still owns", () => {
  const home = mkdtempSync(join(tmpdir(), "og-pace-home-"));
  const state = emptyState();
  assert.equal(applyEnv({ claude: { mode: "conserve", effort: "medium", model: null } }, state, home), true);
  assert.equal(applyEnv({ claude: { mode: "conserve", effort: "medium", model: null } }, state, home), false, "same text, no rewrite");
  assert.equal(statSync(envPath(home)).mode & 0o777, 0o600);
  assert.equal(state.applied.env, true);

  const mine = project({ keep: 1 });
  const changed = project({});
  applyProject(mine, "medium", state, AT);
  const changedPath = applyProject(changed, "medium", state, AT).path;
  writeFileSync(changedPath, JSON.stringify({ env: { [CLAUDE_EFFORT_ENV]: "xhigh" } }));
  writeState(state, home);
  assert.deepEqual(readState(home), state);

  const done = revertAll(state, home);
  assert.equal(done.env, true);
  assert.ok(!existsSync(envPath(home)));
  assert.deepEqual(read(mine), { keep: 1 });
  assert.equal((read(changed).env as Record<string, string>)[CLAUDE_EFFORT_ENV], "xhigh", "a value the operator changed is left alone");
  assert.deepEqual(done.projects.map((p) => p.action).sort(), ["cleared", "skipped"]);
  assert.deepEqual(state.applied, { env: false, projects: {} });
  assert.equal(revertAll(state, home).env, false, "a second revert has nothing to do");
});

test("readState: a missing or damaged state file is an empty state, and junk entries are dropped", () => {
  const home = mkdtempSync(join(tmpdir(), "og-pace-home-"));
  assert.deepEqual(readState(home), emptyState());
  mkdirSync(join(home, "pace"));
  writeFileSync(join(home, "pace", "state.json"), "{ nope");
  assert.deepEqual(readState(home), emptyState());
  writeFileSync(join(home, "pace", "state.json"), JSON.stringify({ last: { claude: { mode: "sprint", effort: "medium" }, codex: { mode: "push", effort: "max" } }, hold: "yes", applied: { env: 1, projects: { "/x": { set: 5 } } } }));
  assert.deepEqual(readState(home), emptyState());
});
