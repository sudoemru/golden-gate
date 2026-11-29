import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { NoteStore } from "./notes.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import {
  ForgeError, ForgeStore, afterAcceptance, agentsStart, census, forgeTargets, mine, mineDecisions, mineFriction,
  mineSequences, parseSkill, polishDraft, slug, stepsOf, withForgeBlock, type Draft,
} from "./forge.ts";
import { route } from "./panel.ts";
import { runAction } from "./panel-actions.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-forge-"));
  const ledger = new Ledger(join(dir, "ledger.db"), {});
  const skillsDir = join(dir, "skills");
  const agentsFile = join(dir, "codex", "AGENTS.md");
  return {
    dir, ledger, skillsDir, agentsFile, targets: { skillsDir, agentsFile },
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const bash = (ledger: Ledger, sessionId: string, command: string, ok = true) =>
  ledger.append({
    agent: "claude-code", sessionId, eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command }, tool_response: ok ? { stdout: "", stderr: "" } : "Error: Exit code 255\nconnection refused" },
  });

const skillLoad = (ledger: Ledger, sessionId: string, skill: string) =>
  ledger.append({ agent: "claude-code", sessionId, eventType: "PostToolUse", toolName: "Skill", cwd: "/p", payload: { tool_input: { skill } } });

const who = { sessionId: "forge-test" };

/** git add → git commit → kota (a local CLI — a chain of only universal tools is filtered), in the given sessions. */
function shipIn(ledger: Ledger, sessions: string[]) {
  for (const s of sessions) {
    bash(ledger, s, "git status");
    bash(ledger, s, "git add -A && git commit -m \"fix: a; b && c\"");
    bash(ledger, s, "kota --yenile");
  }
}

// ── steps ─────────────────────────────────────────────────────────────────────

test("steps: subcommands are kept, look-only steps and quoted/heredoc text are not", () => {
  assert.deepEqual(stepsOf("cd /p && npm test && git commit -m 'x; rm -rf y' && git push"), ["npm test", "git commit", "git push"]);
  assert.deepEqual(stepsOf("git status && ls && cat a | grep b"), []);
  // A heredoc body is data: its lines are not steps.
  assert.deepEqual(stepsOf("python3 - <<'EOF'\nimport os\nprint(1)\nEOF\nnpm test"), ["npm test"]);
  // A numbered commit-message line is not a program.
  assert.deepEqual(stepsOf("git commit -m \"1. first\n2. second\""), ["git commit"]);
});

// ── mining ────────────────────────────────────────────────────────────────────

test("a command chain in three separate sessions is proposed, with its receipts", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const drafts = mineSequences(f.ledger.scanAll());
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.key, "sequence:git add → git commit → kota");
  assert.deepEqual(d.sessionIds.sort(), ["s1", "s2", "s3"]);
  assert.ok(d.eventIds.length >= 3);
  const meta = parseSkill(d.markdown);
  assert.equal(meta?.name, d.name);
  assert.match(d.markdown, /## When to use[\s\S]*## Steps[\s\S]*## Pitfall[\s\S]*## Evidence/);
  f.cleanup();
});

test("one session repeating a chain is repetition, not evidence — nothing is proposed", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s1", "s1", "s2"]);
  assert.equal(mineSequences(f.ledger.scanAll()).length, 0);
  f.cleanup();
});

test("a call failing in three sessions becomes a pitfall draft that names the fix", () => {
  const f = fixture();
  for (const s of ["a", "b", "c"]) {
    bash(f.ledger, s, "ssh prod uptime", false);
    bash(f.ledger, s, "ssh -o ConnectTimeout=5 prod uptime", true);
  }
  const drafts = mineFriction(f.ledger.scanAll());
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.name, "ssh-network-pitfall");
  assert.match(drafts[0]!.markdown, /ConnectTimeout=5/);
  assert.match(drafts[0]!.markdown, /failed 3 times in 3 separate sessions/);
  assert.match(drafts[0]!.markdown, /What the harness said:\n- `connection refused` \(3x\)/);
  f.cleanup();
});

test("a pitfall shows the segment that ran the program, and a same-form retry reads as transient", () => {
  const f = fixture();
  for (const s of ["a", "b", "c"]) {
    bash(f.ledger, s, "echo '== step 7' && ssh -n prod 'uptime'", false);
    bash(f.ledger, s, "echo '== step 7' && ssh -n prod 'uptime'", true);
  }
  const md = mineFriction(f.ledger.scanAll())[0]!.markdown;
  assert.match(md, /The form that failed: `ssh -n prod 'uptime'`/);
  assert.match(md, /the form was not the problem/);
  assert.doesNotMatch(md, /== step 7/);
  f.cleanup();
});

test("grep 'failing' is an empty search, not a pitfall; two sessions are not enough", () => {
  const f = fixture();
  for (const s of ["a", "b", "c"]) bash(f.ledger, s, "grep -r nothing .", false);
  for (const s of ["a", "b"]) for (let i = 0; i < 3; i++) bash(f.ledger, s, "rsync -a x y:", false);
  assert.equal(mineFriction(f.ledger.scanAll()).length, 0);
  f.cleanup();
});

test("decisions in one named area across three sessions become standing rules", () => {
  const f = fixture();
  const notes = new NoteStore(f.ledger);
  for (const s of ["a", "b", "c"]) {
    bash(f.ledger, s, "npm test");
    notes.add({ kind: "decision", content: `deploy decision from ${s} — because: measured`, area: "deploy", sessionId: s });
  }
  notes.add({ kind: "decision", content: "no area — because: x", sessionId: "d" });
  const drafts = mineDecisions(notes.all(100));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.name, "deploy-standing-rules");
  assert.match(drafts[0]!.markdown, /deploy decision from a/);
  f.cleanup();
});

test("drafts are redacted: a secret in a failing command never reaches the draft", () => {
  const f = fixture();
  const key = "sk-ant-api03-" + "A".repeat(40);
  for (const s of ["a", "b", "c"]) bash(f.ledger, s, `curl -H "x-api-key: ${key}" https://api.example.com`, false);
  const drafts = mine(f.ledger.scanAll(), []);
  assert.ok(drafts.length >= 1);
  for (const d of drafts) assert.ok(!d.markdown.includes(key), d.markdown);
  f.cleanup();
});

// ── the store: propose, accept, reject ───────────────────────────────────────

test("the schema carries the forge tables", () => {
  const f = fixture();
  assert.ok(SCHEMA_VERSION >= 17);
  const t = f.ledger.database.prepare("SELECT name FROM sqlite_master WHERE name IN ('forge_proposals','forge_sources')").all();
  assert.equal(t.length, 2);
  f.cleanup();
});

test("propose stores drafts with receipts; a re-run refreshes, a rejected key never returns", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const store = new ForgeStore(f.ledger);
  const first = store.propose(mine(f.ledger.scanAll(), []), who);
  assert.equal(first.created.length, 1);
  const p = first.created[0]!;
  assert.equal(p.status, "proposed");
  assert.ok(p.eventIds.length >= 3);
  const receipts = f.ledger.scanAll().filter((e) => e.eventType === "ForgeProposed");
  assert.equal(receipts.length, 1);
  assert.equal(JSON.parse(receipts[0]!.payload!).proposal, p.id);

  const again = store.propose(mine(f.ledger.scanAll(), []), who);
  assert.equal(again.created.length, 0);
  assert.equal(again.refreshed.length, 1);
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ForgeProposed").length, 1);

  assert.throws(() => store.reject(p.id, "  ", who), ForgeError);
  store.reject(p.id, "we already have a deploy script", who);
  assert.equal(store.get(p.id)!.status, "rejected");
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ForgeRejected").length, 1);
  const third = store.propose(mine(f.ledger.scanAll(), []), who);
  assert.equal(third.skipped, 1);
  assert.equal(third.created.length + third.refreshed.length, 0);
  assert.throws(() => store.accept(p.id, { targets: f.targets, who }), /rejected/);
  f.cleanup();
});

test("accept writes the skill and a Codex block, and leaves a receipt", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  mkdirSync(join(f.dir, "codex"), { recursive: true });
  writeFileSync(f.agentsFile, "# my own guidance\n\nkeep this\n");
  const store = new ForgeStore(f.ledger);
  const p = store.propose(mine(f.ledger.scanAll(), []), who).created[0]!;
  const done = store.accept(p.id, { targets: f.targets, who });
  assert.equal(done.status, "accepted");
  const skill = readFileSync(join(f.skillsDir, p.name, "SKILL.md"), "utf8");
  assert.equal(parseSkill(skill)?.name, p.name);
  assert.match(skill, /forged by opengate forge \(proposal #\d+\)/);
  const agents = readFileSync(f.agentsFile, "utf8");
  assert.match(agents, /^# my own guidance\n\nkeep this\n/);
  assert.ok(agents.includes(agentsStart(p.name)));
  const r = f.ledger.scanAll().filter((e) => e.eventType === "ForgeAccepted");
  assert.equal(r.length, 1);
  assert.equal(JSON.parse(r[0]!.payload!).name, p.name);
  assert.throws(() => store.accept(p.id, { targets: f.targets, who }), /accepted/);
  f.cleanup();
});

test("one owner: a skill the forge did not write is never overwritten", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const store = new ForgeStore(f.ledger);
  const p = store.propose(mine(f.ledger.scanAll(), []), who).created[0]!;
  mkdirSync(join(f.skillsDir, p.name), { recursive: true });
  writeFileSync(join(f.skillsDir, p.name, "SKILL.md"), "---\nname: mine\ndescription: the operator's\n---\n");
  assert.throws(() => store.accept(p.id, { targets: f.targets, who }), /did not write it/);
  assert.equal(readFileSync(join(f.skillsDir, p.name, "SKILL.md"), "utf8"), "---\nname: mine\ndescription: the operator's\n---\n");
  assert.equal(store.get(p.id)!.status, "proposed");
  assert.equal(existsSync(f.agentsFile), false, "a refused accept writes nothing at all");
  f.cleanup();
});

test("one owner: a forge skill edited by hand after acceptance is the operator's now", () => {
  const f = fixture();
  const store = new ForgeStore(f.ledger);
  bash(f.ledger, "s1", "npm test");
  const draft = (key: string): Draft => ({
    key, kind: "sequence", name: "ship-it", description: "Use when shipping",
    markdown: "---\nname: ship-it\ndescription: \"Use when shipping\"\n---\n\n# ship\n", sessionIds: ["a", "b", "c"], eventIds: [1], evidence: "x",
  });
  const a = store.propose([draft("k1")], who).created[0]!;
  store.accept(a.id, { targets: { ...f.targets, agentsFile: null }, who });
  // A second proposal for the same name may replace an untouched forge file…
  const b = store.propose([draft("k2")], who).created[0]!;
  store.accept(b.id, { targets: { ...f.targets, agentsFile: null }, who });
  // …but not one the operator has edited since.
  const file = join(f.skillsDir, "ship-it", "SKILL.md");
  writeFileSync(file, readFileSync(file, "utf8") + "\nmy own line\n");
  const c = store.propose([draft("k3")], who).created[0]!;
  assert.throws(() => store.accept(c.id, { targets: { ...f.targets, agentsFile: null }, who }), /edited after the forge wrote it/);
  assert.match(readFileSync(file, "utf8"), /my own line/);
  f.cleanup();
});

test("accept --edit: the operator's text wins, but it must be a real SKILL.md", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const store = new ForgeStore(f.ledger);
  const p = store.propose(mine(f.ledger.scanAll(), []), who).created[0]!;
  assert.throws(() => store.accept(p.id, { targets: f.targets, editedMarkdown: "no frontmatter", who }), /frontmatter/);
  assert.throws(() => store.accept(p.id, { targets: f.targets, editedMarkdown: "---\nname: Bad Name\ndescription: x\n---\n", who }), /not a usable skill name/);
  const done = store.accept(p.id, { targets: f.targets, editedMarkdown: "---\nname: release\ndescription: \"Use when releasing\"\n---\n\n# Release\n", who });
  assert.equal(done.name, "release");
  assert.match(readFileSync(join(f.skillsDir, "release", "SKILL.md"), "utf8"), /# Release/);
  f.cleanup();
});

test("a Codex block the forge did not write is refused", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const store = new ForgeStore(f.ledger);
  const p = store.propose(mine(f.ledger.scanAll(), []), who).created[0]!;
  mkdirSync(join(f.dir, "codex"), { recursive: true });
  writeFileSync(f.agentsFile, withForgeBlock("", p.name, "---\nname: x\n---\nforeign\n"));
  assert.throws(() => store.accept(p.id, { targets: f.targets, who }), /did not write/);
  assert.equal(existsSync(join(f.skillsDir, p.name, "SKILL.md")), false);
  f.cleanup();
});

test("withForgeBlock replaces its own block and keeps everything around it", () => {
  const one = withForgeBlock("before\n", "a", "---\nname: a\n---\nv1\n");
  const two = withForgeBlock(one + "after\n", "a", "---\nname: a\n---\nv2\n");
  assert.match(two, /^before\n\n/);
  assert.match(two, /v2/);
  assert.doesNotMatch(two, /v1/);
  assert.match(two, /after\n$/);
});

// ── after acceptance ─────────────────────────────────────────────────────────

test("after acceptance: loads are counted, and an unused skill is flagged retire?", () => {
  const f = fixture();
  shipIn(f.ledger, ["s1", "s2", "s3"]);
  const store = new ForgeStore(f.ledger);
  const p = store.propose(mine(f.ledger.scanAll(), []), who).created[0]!;
  const accepted = store.accept(p.id, { targets: f.targets, who });
  const fresh = afterAcceptance(accepted, f.ledger.scanAll())!;
  assert.equal(fresh.invocations, 0);
  assert.equal(fresh.retire, false, "a skill accepted today is not stale");
  const later = new Date(Date.now() + 20 * 86_400_000);
  assert.equal(afterAcceptance(accepted, f.ledger.scanAll(), { now: later })!.retire, true);

  skillLoad(f.ledger, "s4", accepted.name);
  bash(f.ledger, "s4", "git push");
  const used = afterAcceptance(accepted, f.ledger.scanAll())!;
  assert.equal(used.invocations, 1);
  assert.equal(used.sessions, 1);
  assert.ok(used.lastUsed);
  assert.equal(afterAcceptance(accepted, f.ledger.scanAll(), { now: later })!.retire, true, "unused for 20 days after its last load");
  assert.equal(afterAcceptance(accepted, f.ledger.scanAll(), { now: new Date(Date.now() + 5 * 86_400_000) })!.retire, false);
  f.cleanup();
});

test("census: how many installed skills were ever invoked", () => {
  const f = fixture();
  for (const n of ["alpha", "beta", "gamma"]) {
    mkdirSync(join(f.skillsDir, n), { recursive: true });
    writeFileSync(join(f.skillsDir, n, "SKILL.md"), `---\nname: ${n}\ndescription: d\n---\n`);
  }
  mkdirSync(join(f.skillsDir, "not-a-skill"), { recursive: true });
  skillLoad(f.ledger, "s1", "beta");
  skillLoad(f.ledger, "s2", "plugin:gamma");
  const c = census(f.skillsDir, f.ledger.scanAll());
  assert.equal(c.installed, 3);
  assert.equal(c.invoked, 2);
  assert.deepEqual(c.never, ["alpha"]);
  assert.equal(census(join(f.dir, "missing"), []).installed, 0);
  f.cleanup();
});

// ── the optional polish ──────────────────────────────────────────────────────

test("polish: a good reply is taken; a rename, a dropped receipt or an error keeps the draft", async () => {
  const d: Draft = {
    key: "k", kind: "sequence", name: "ship-it", description: "d",
    markdown: "---\nname: ship-it\ndescription: \"d\"\n---\n\n# x\n\n## Evidence\n\n#1\n", sessionIds: ["a", "b", "c"], eventIds: [1], evidence: "e",
  };
  const good = await polishDraft(d, async () => "---\nname: ship-it\ndescription: \"Use when shipping a release\"\n---\n\n# Ship\n\n## Evidence\n\n#1\n");
  assert.equal(good.polished, true);
  assert.equal(good.draft.description, "Use when shipping a release");
  assert.equal((await polishDraft(d, async () => "---\nname: other\ndescription: x\n---\n## Evidence\n")).polished, false);
  assert.equal((await polishDraft(d, async () => "---\nname: ship-it\ndescription: x\n---\nno receipts\n")).polished, false);
  const failed = await polishDraft(d, async () => { throw new Error("claude CLI not found on PATH"); });
  assert.equal(failed.polished, false);
  assert.equal(failed.draft, d);
});

test("slug and targets", () => {
  assert.equal(slug("Bash:ssh — pitfall!"), "bash-ssh-pitfall");
  assert.equal(slug("***"), "forged-skill");
  const t = forgeTargets({ OPENGATE_FORGE_SKILLS_DIR: "/tmp/x", OPENGATE_FORGE_AGENTS_FILE: "/tmp/a.md" }, "/home/u");
  assert.deepEqual(t, { skillsDir: "/tmp/x", agentsFile: "/tmp/a.md" });
  const d = forgeTargets({}, "/home/u");
  assert.deepEqual({ skillsDir: d.skillsDir.replace(/\\/g, "/"), agentsFile: d.agentsFile.replace(/\\/g, "/") }, { skillsDir: "/home/u/.claude/skills", agentsFile: "/home/u/.codex/AGENTS.md" });
});

// ── panel ────────────────────────────────────────────────────────────────────

test("panel: /api/forge lists proposals and the census; accept and reject are receipted actions", () => {
  const f = fixture();
  const saved = { s: process.env.OPENGATE_FORGE_SKILLS_DIR, a: process.env.OPENGATE_FORGE_AGENTS_FILE };
  process.env.OPENGATE_FORGE_SKILLS_DIR = f.skillsDir;
  process.env.OPENGATE_FORGE_AGENTS_FILE = f.agentsFile;
  try {
    shipIn(f.ledger, ["s1", "s2", "s3"]);
    for (const s of ["a", "b", "c"]) bash(f.ledger, s, "ssh prod uptime", false);
    const store = new ForgeStore(f.ledger);
    const created = store.propose(mine(f.ledger.scanAll(), []), who).created;
    assert.equal(created.length, 2);
    const body = route("/api/forge", new URLSearchParams(), f.ledger).body as {
      proposals: Array<{ id: number; status: string; draft: string; sessions: number }>; census: { installed: number };
    };
    assert.equal(body.proposals.length, 2);
    assert.equal(body.proposals[0]!.sessions, 3);
    assert.equal(body.census.installed, 0);

    const [x, y] = created;
    assert.equal(runAction(f.ledger, { op: "forge.reject", id: x!.id }).status, 400, "no reason, no rejection");
    assert.equal(runAction(f.ledger, { op: "forge.reject", id: x!.id, because: "not useful" }).status, 200);
    const ok = runAction(f.ledger, { op: "forge.accept", id: y!.id });
    assert.equal(ok.status, 200, ok.body.message);
    assert.ok(existsSync(join(f.skillsDir, y!.name, "SKILL.md")));
    assert.equal(runAction(f.ledger, { op: "forge.accept", id: y!.id }).status, 409);
    const panelReceipts = f.ledger.scanAll().filter((e) => e.eventType === "PanelAction").map((e) => JSON.parse(e.payload!).op);
    assert.deepEqual(panelReceipts, ["forge.reject", "forge.accept"]);
    const after = route("/api/forge", new URLSearchParams(), f.ledger).body as { census: { installed: number } };
    assert.equal(after.census.installed, 1);
  } finally {
    if (saved.s === undefined) delete process.env.OPENGATE_FORGE_SKILLS_DIR; else process.env.OPENGATE_FORGE_SKILLS_DIR = saved.s;
    if (saved.a === undefined) delete process.env.OPENGATE_FORGE_AGENTS_FILE; else process.env.OPENGATE_FORGE_AGENTS_FILE = saved.a;
    f.cleanup();
  }
});

// ── CLI ──────────────────────────────────────────────────────────────────────

test("CLI: propose, list, show, accept into a temp skills dir, reject", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-forge-cli-"));
  const home = join(dir, "home");
  const skills = join(dir, "skills");
  const agents = join(dir, "AGENTS.md");
  const env = { ...process.env, OPENGATE_HOME: home, CLAUDE_CODE_SESSION_ID: "cli-forge", OPENGATE_FORGE_SKILLS_DIR: skills, OPENGATE_FORGE_AGENTS_FILE: agents };
  delete (env as Record<string, string | undefined>).OPENGATE_KEY;
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: dir, env, encoding: "utf8" });
  try {
    mkdirSync(home, { recursive: true });
    const ledger = new Ledger(join(home, "ledger.db"), {});
    shipIn(ledger, ["s1", "s2", "s3"]);
    for (const s of ["a", "b", "c"]) bash(ledger, s, "ssh prod uptime", false);
    ledger.close();

    const dry = run("forge", "propose", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /2 draft\(s\).*dry run/);
    const proposed = run("forge", "propose");
    assert.equal(proposed.status, 0, proposed.stderr);
    assert.match(proposed.stdout, /2 new proposal\(s\)/);
    const show = run("forge", "show", "1");
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /Sessions \(3\)/);
    const accepted = run("forge", "accept", "1");
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /Accepted #1/);
    const noReason = run("forge", "reject", "2");
    assert.equal(noReason.status, 1);
    assert.equal(run("forge", "reject", "2", "--because", "not needed").status, 0);
    const list = run("forge", "list");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /accepted/);
    assert.match(list.stdout, /rejected because: not needed/);
    assert.match(list.stdout, /Installed skills: 1 in /);
    assert.match(run("help").stdout, /opengate forge/);
  } finally {
    rmTree(dir);
  }
});

// ── quality rules, measured 26.09 on the real ledger ──
import { UNIVERSAL_TOOLS as __U, errorClass as __ec, isUniversalStep as __iu } from "./forge.ts";

test("a chain made only of tools every agent knows is not a skill; one local step makes it one", () => {
  assert.equal(__iu("git add"), true);
  assert.equal(__iu("npm test"), true);
  assert.equal(__iu("opengate note"), false);
  assert.equal(__iu("kota"), false);
  assert.ok(__U.has("ssh") && __U.has("git"));
});

test("failure causes are told apart, so one pitfall says one thing", () => {
  assert.equal(__ec("kex_exchange_identification: read: Operation timed out"), "timeout");
  assert.equal(__ec("Error: Permission for this action was denied by the Claude Code auto mode classifier."), "blocked");
  assert.equal(__ec("(eval):25: parse error near '}'"), "syntax");
  assert.equal(__ec("ssh: Could not resolve hostname nohost"), "not-found");
  assert.equal(__ec("Connection refused"), "network");
  assert.equal(__ec("Permission denied (publickey)"), "auth");
});

test("a PostToolUseFailure's error message is what the pitfall quotes; a bare exit code is not a reason", () => {
  const f = fixture();
  const failure = (s: string, message: string) => f.ledger.append({
    agent: "claude-code", sessionId: s, eventType: "PostToolUseFailure", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: "ssh prod uptime" }, tool_use_error: { type: "execution_error", message } },
  });
  for (const s of ["a", "b", "c"]) failure(s, "Command failed with exit code 255\nssh: connect to host prod port 22: Connection refused");
  const drafts = mineFriction(f.ledger.scanAll());
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!.markdown, /Connection refused/);
  f.cleanup();
  const g = fixture();
  for (const s of ["a", "b", "c"]) g.ledger.append({
    agent: "claude-code", sessionId: s, eventType: "PostToolUseFailure", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: "ssh prod uptime" }, tool_use_error: { type: "execution_error", message: "Command failed with exit code 1" } },
  });
  assert.equal(mineFriction(g.ledger.scanAll()).length, 0);
  g.cleanup();
});

test("the live failure shape — an `error` string opening with a bare exit code — quotes the reason, not the code", () => {
  const f = fixture();
  for (const s of ["a", "b", "c"]) f.ledger.append({
    agent: "claude-code", sessionId: s, eventType: "PostToolUseFailure", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: "ssh prod uptime" }, error: "Exit code 255\nssh: connect to host prod port 22: Connection refused", is_interrupt: false },
  });
  const drafts = mineFriction(f.ledger.scanAll());
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!.markdown, /Connection refused/);
  assert.doesNotMatch(drafts[0]!.markdown, /`Exit code 255`/);
  f.cleanup();
});
