import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { mineCandidates } from "./skill-forge.ts";
import { rmTree } from "./fs.testkit.ts";
import { driftReport, parseAgents, placements, promoteToAgents, resolveTarget, retireSkill, skillUsage, renderUsage, type SkillAgent } from "./skill-sync.ts";

type Call = { s: string; tool?: string; input: Record<string, unknown>; bad?: boolean };
const sh = (s: string, command: string, bad = false): Call => ({ s, input: { command }, bad });

function routine(sessions: string[]): Call[] {
  const out: Call[] = [];
  for (const s of sessions) {
    out.push(sh(s, "npm run build"));
    out.push(sh(s, "npm test"));
    out.push(sh(s, "systemctl restart opengate-sync-agent"));
  }
  return out;
}

/** A temp HOME with every harness dir present, a project with .cursor, and a ledger holding a mined routine. */
function world(opts: { without?: SkillAgent[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "og-skillsync-"));
  const home = join(root, "home");
  const project = join(root, "proj");
  for (const d of [".claude/skills", ".codex", ".hermes/skills"]) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(join(project, ".cursor"), { recursive: true });
  for (const a of opts.without ?? []) {
    if (a === "claude") rmTree(join(home, ".claude"));
    if (a === "hermes") rmTree(join(home, ".hermes"));
  }
  writeFileSync(join(home, ".codex", "AGENTS.md"), "# My codex rules\n\nkeep this\n");
  const ledger = new Ledger(join(root, "ledger.db"));
  const seed = (calls: Call[], day: string, offset = 0) => calls.forEach((c, i) => {
    ledger.append(
      { agent: "claude-code", sessionId: c.s, eventType: c.bad ? "PostToolUseFailure" : "PostToolUse", toolName: c.tool ?? "Bash", cwd: "/p",
        payload: { tool_input: c.input, tool_response: c.bad ? "Error: failed" : { stdout: "ok" } } },
      { ts: `${day}T10:${String(Math.floor(i / 2) + offset).padStart(2, "0")}:${String((i % 2) * 20).padStart(2, "0")}.000Z`, sourceUuid: `${day}-${offset}-${i}` },
    );
  });
  seed(routine(["s1", "s2", "s3"]), "2026-08-01");
  const cand = mineCandidates(ledger.scanAll())[0]!;
  return { root, home, project, ledger, cand, seed, cleanup: () => { ledger.close(); rmTree(root); } };
}

const who = { sessionId: "t", cwd: "/p" };
const OP = { env: {} as Record<string, string>, tty: true };
const ALL: SkillAgent[] = ["claude", "codex", "hermes", "cursor"];

test("parseAgents: list, all, and unknown names are named", () => {
  assert.deepEqual(parseAgents("claude, codex"), ["claude", "codex"]);
  assert.deepEqual(parseAgents("all"), [...ALL]);
  assert.match((parseAgents("claude,vim") as { error: string }).error, /unknown agent/);
});

test("promote writes the skill into each harness location with one SkillPromoted receipt per target", () => {
  const w = world();
  const r = promoteToAgents(w.cand, w.ledger, who, { agents: ALL, where: { home: w.home, project: w.project, env: {} }, ...OP });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.lines.map((l) => l.status), ["written", "written", "written", "written"]);
  const claude = join(w.home, ".claude/skills", w.cand.name, "SKILL.md");
  const hermes = join(w.home, ".hermes/skills/opengate", w.cand.name, "SKILL.md");
  const cursor = join(w.project, ".cursor/rules", `${w.cand.name}.mdc`);
  for (const p of [claude, hermes, cursor]) assert.ok(existsSync(p), p);
  assert.match(readFileSync(claude, "utf8"), /^---\nname: /);
  assert.match(readFileSync(cursor, "utf8"), /alwaysApply: false/);
  const agentsMd = readFileSync(join(w.home, ".codex/AGENTS.md"), "utf8");
  assert.match(agentsMd, /keep this/);
  assert.match(agentsMd, new RegExp(`opengate-skill:${w.cand.name}:start`));
  const receipts = w.ledger.scanAll().filter((e) => e.eventType === "SkillPromoted").map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  assert.equal(receipts.length, 4);
  assert.deepEqual(receipts.map((p) => p.agent).sort(), [...ALL].sort());
  for (const p of receipts) { assert.match(String(p.sha256), /^[0-9a-f]{64}$/); assert.equal(p.id, w.cand.id); assert.ok(Array.isArray(p.steps)); }
  w.cleanup();
});

test("a harness that is not installed is skipped and its config dir is not created", () => {
  const w = world({ without: ["claude", "hermes"] });
  const r = promoteToAgents(w.cand, w.ledger, who, { agents: ALL, where: { home: w.home, project: w.project, env: {} }, ...OP });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.lines.map((l) => `${l.agent}:${l.status}`), ["claude:skipped", "codex:written", "hermes:skipped", "cursor:written"]);
  assert.equal(existsSync(join(w.home, ".claude")), false);
  assert.equal(existsSync(join(w.home, ".hermes")), false);
  assert.equal(w.ledger.scanAll().filter((e) => e.eventType === "SkillPromoted").length, 2);
  w.cleanup();
});

test("CODEX_HOME / HERMES_HOME redirect the targets", () => {
  const w = world();
  const alt = join(w.root, "alt-codex");
  mkdirSync(join(alt, "skills"), { recursive: true });
  const t = resolveTarget("codex", "x", { home: w.home, project: w.project, env: { CODEX_HOME: alt } });
  assert.equal(t.path, join(alt, "skills", "x", "SKILL.md"));
  assert.equal(t.mode, "skill-dir");
  const h = resolveTarget("hermes", "x", { home: w.home, project: w.project, env: { HERMES_HOME: join(w.root, "nope") } });
  assert.equal(h.detected, false);
  w.cleanup();
});

test("a *_HOME that points outside HOME is refused before any write, unless --allow-outside-home", () => {
  const w = world();
  const outside = join(w.root, "elsewhere");
  mkdirSync(join(outside, "skills"), { recursive: true });
  const where = { home: w.home, project: w.project, env: { HERMES_HOME: outside } };
  const seen: string[] = [];
  const r = promoteToAgents(w.cand, w.ledger, who, { agents: ["claude", "hermes"], where, ...OP, announce: (ts) => { for (const t of ts) seen.push(t.path); } });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.refused, /outside HOME/);
  assert.equal(seen.length, 2, "targets were announced before the refusal");
  assert.ok(seen[1]!.startsWith(outside));
  assert.equal(existsSync(join(w.home, ".claude/skills", w.cand.name)), false, "nothing written, not even the in-HOME target");
  assert.equal(existsSync(join(outside, "skills", "opengate")), false);
  const ok = promoteToAgents(w.cand, w.ledger, who, { agents: ["hermes"], where, ...OP, allowOutsideHome: true });
  assert.equal(ok.ok, true);
  assert.ok(existsSync(join(outside, "skills", "opengate", w.cand.name, "SKILL.md")));
  w.cleanup();
});

test("an agent session cannot promote: refused, nothing written, and the attempt is a receipt", () => {
  const w = world();
  const where = { home: w.home, project: w.project, env: {} };
  for (const [env, tty] of [[{ CLAUDECODE: "1" }, true], [{ OPENGATE_AGENT: "codex" }, true], [{}, false]] as const) {
    const r = promoteToAgents(w.cand, w.ledger, who, { agents: ALL, where, env, tty });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.refused, /operator's call/);
  }
  assert.equal(existsSync(join(w.home, ".claude/skills", w.cand.name)), false);
  assert.equal(existsSync(join(w.project, ".cursor/rules")), false);
  assert.equal(readFileSync(join(w.home, ".codex/AGENTS.md"), "utf8"), "# My codex rules\n\nkeep this\n");
  const evs = w.ledger.scanAll();
  assert.equal(evs.filter((e) => e.eventType === "SkillPromoted").length, 0);
  const refused = evs.filter((e) => e.eventType === "SkillPromoteRefused").map((e) => JSON.parse(e.payload!) as { actor: string });
  assert.deepEqual(refused.map((p) => p.actor), ["agent:claude-code", "agent:codex", "unknown"]);
  w.cleanup();
});

test("an existing different file is not overwritten without force; identical content is unchanged", () => {
  const w = world();
  const where = { home: w.home, project: w.project, env: {} };
  const claude = join(w.home, ".claude/skills", w.cand.name, "SKILL.md");
  mkdirSync(join(claude, ".."), { recursive: true });
  writeFileSync(claude, "someone else's skill\n");
  const r = promoteToAgents(w.cand, w.ledger, who, { agents: ["claude"], where, ...OP });
  assert.ok(r.ok && r.lines[0]!.status === "failed");
  assert.equal(readFileSync(claude, "utf8"), "someone else's skill\n");
  assert.equal(w.ledger.scanAll().filter((e) => e.eventType === "SkillPromoted").length, 0);
  const f = promoteToAgents(w.cand, w.ledger, who, { agents: ["claude"], where, force: true, ...OP });
  assert.ok(f.ok && f.lines[0]!.status === "replaced");
  const again = promoteToAgents(w.cand, w.ledger, who, { agents: ["claude"], where, ...OP });
  assert.ok(again.ok && again.lines[0]!.status === "unchanged");
  w.cleanup();
});

test("sync --check: ok, then modified / missing / retired-but-present", () => {
  const w = world();
  const where = { home: w.home, project: w.project, env: {} };
  promoteToAgents(w.cand, w.ledger, who, { agents: ALL, where, ...OP });
  assert.ok(driftReport(w.ledger.scanAll()).every((r) => r.state === "ok"));
  writeFileSync(join(w.home, ".claude/skills", w.cand.name, "SKILL.md"), "edited by hand\n");
  rmTree(join(w.home, ".hermes/skills/opengate"));
  const rows = driftReport(w.ledger.scanAll());
  const st = Object.fromEntries(rows.map((r) => [r.agent, r.state]));
  assert.deepEqual(st, { claude: "modified", codex: "ok", cursor: "ok", hermes: "missing" });
  w.cleanup();
});

test("retire removes what we wrote, keeps the rest of AGENTS.md, refuses hand-edited files without force", () => {
  const w = world();
  const where = { home: w.home, project: w.project, env: {} };
  promoteToAgents(w.cand, w.ledger, who, { agents: ALL, where, ...OP });
  writeFileSync(join(w.project, ".cursor/rules", `${w.cand.name}.mdc`), "my own tweak\n");
  const r = retireSkill(w.cand.id, w.ledger, who, OP);
  assert.ok(r.ok);
  if (!r.ok) return;
  const by = Object.fromEntries(r.lines.map((l) => [l.agent, l.status]));
  assert.deepEqual(by, { claude: "removed", codex: "removed", hermes: "removed", cursor: "refused" });
  assert.equal(existsSync(join(w.home, ".claude/skills", w.cand.name)), false);
  const md = readFileSync(join(w.home, ".codex/AGENTS.md"), "utf8");
  assert.match(md, /keep this/);
  assert.doesNotMatch(md, /opengate-skill/);
  assert.equal(readFileSync(join(w.project, ".cursor/rules", `${w.cand.name}.mdc`), "utf8"), "my own tweak\n");
  const retiredEvents = w.ledger.scanAll().filter((e) => e.eventType === "SkillRetired");
  assert.equal(retiredEvents.length, 3);
  // The refused one is still active; --force finishes it.
  assert.equal(placements(w.ledger.scanAll()).active.length, 1);
  const f = retireSkill(w.cand.name, w.ledger, who, { ...OP, force: true });
  assert.ok(f.ok && f.lines[0]!.status === "removed");
  assert.equal(placements(w.ledger.scanAll()).active.length, 0);
  assert.deepEqual(driftReport(w.ledger.scanAll()), []);
  // Someone puts it back: reported.
  mkdirSync(join(w.home, ".claude/skills", w.cand.name), { recursive: true });
  writeFileSync(join(w.home, ".claude/skills", w.cand.name, "SKILL.md"), "back\n");
  assert.equal(driftReport(w.ledger.scanAll()).filter((r2) => r2.state === "retired-but-present").length, 1);
  w.cleanup();
});

test("an agent cannot retire either", () => {
  const w = world();
  promoteToAgents(w.cand, w.ledger, who, { agents: ["claude"], where: { home: w.home, project: w.project, env: {} }, ...OP });
  const r = retireSkill(w.cand.id, w.ledger, who, { env: { CLAUDECODE: "1" }, tty: true });
  assert.equal(r.ok, false);
  assert.ok(existsSync(join(w.home, ".claude/skills", w.cand.name, "SKILL.md")));
  w.cleanup();
});

test("usage: loads since promotion and the workflow's failures/retries before vs after", () => {
  const w = world();
  // Placed on Aug 1 12:00 (receipt written by hand at that ts: promote stamps 'now').
  w.ledger.append(
    { agent: "opengate", sessionId: "t", eventType: "SkillPromoted", cwd: "/p",
      payload: { id: w.cand.id, name: w.cand.name, agent: "claude", mode: "skill-dir", path: join(w.home, ".claude/skills", w.cand.name, "SKILL.md"), sha256: "0".repeat(64), steps: w.cand.steps } },
    { ts: "2026-08-01T12:00:00.000Z", sourceUuid: "promo" },
  );
  // After: two clean runs, loaded the skill in one of them.
  w.seed(routine(["a1", "a2"]), "2026-08-02");
  w.ledger.append(
    { agent: "claude-code", sessionId: "a1", eventType: "PostToolUse", toolName: "Skill", cwd: "/p", payload: { tool_input: { skill: w.cand.name }, tool_response: "ok" } },
    { ts: "2026-08-02T09:00:00.000Z", sourceUuid: "load1" },
  );
  const [u] = skillUsage(w.ledger.scanAll(), { now: Date.parse("2026-08-03T12:00:00.000Z") });
  assert.ok(u);
  assert.equal(u.loads, 1);
  assert.deepEqual(u.byAgent, { "claude-code": 1 });
  assert.equal(u.before.occurrences, 3);
  assert.equal(u.after.occurrences, 2);
  assert.equal(u.after.failedCalls, 0);
  assert.match(u.note, /association/);
  assert.match(renderUsage([u]), /loaded: 1x in 1 session/);
  w.cleanup();
});

test("usage flags a skill that was never loaded", () => {
  const w = world();
  w.ledger.append(
    { agent: "opengate", sessionId: "t", eventType: "SkillPromoted", cwd: "/p", payload: { id: w.cand.id, name: w.cand.name, agent: "codex", mode: "agents-block", path: "/x/AGENTS.md", sha256: "0".repeat(64), steps: w.cand.steps } },
    { ts: "2026-08-01T12:00:00.000Z", sourceUuid: "promo" },
  );
  const rows = skillUsage(w.ledger.scanAll(), { now: Date.parse("2026-08-10T00:00:00.000Z"), ref: w.cand.name });
  assert.equal(rows[0]!.loads, 0);
  assert.match(renderUsage(rows), /never loaded since promotion/);
  w.cleanup();
});
