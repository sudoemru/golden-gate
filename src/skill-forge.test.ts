import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { findCandidate, mineCandidates, renderCandidate, renderSkill, statusFromEvents, writeSkill } from "./skill-forge.ts";
import { rmTree } from "./fs.testkit.ts";

type Call = { s: string; tool?: string; input: Record<string, unknown>; response?: unknown; bad?: boolean };

function build(calls: Call[]) {
  const dir = mkdtempSync(join(tmpdir(), "og-skillforge-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  calls.forEach((c, i) => {
    ledger.append(
      { agent: "claude-code", sessionId: c.s, eventType: c.bad ? "PostToolUseFailure" : "PostToolUse", toolName: c.tool ?? "Bash", cwd: "/p",
        payload: { tool_input: c.input, tool_response: c.bad ? (c.response ?? "Error: failed") : (c.response ?? { stdout: "ok" }) } },
      { ts: `2026-08-0${1 + Math.floor(i / 100)}T10:${String(Math.floor((i % 100) / 2)).padStart(2, "0")}:${String((i % 2) * 20).padStart(2, "0")}.000Z`, sourceUuid: `u${i}` },
    );
  });
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const sh = (s: string, command: string, bad = false, response?: unknown): Call => ({ s, input: { command }, bad, response });
const read = (s: string): Call => ({ s, tool: "Read", input: { file_path: "/p/a.ts" } });

/** A release routine run in four sessions; two of them stumble on the test step first. */
function routine(): Call[] {
  const out: Call[] = [];
  for (const s of ["s1", "s2", "s3", "s4"]) {
    out.push(sh(s, "npm run build"));
    out.push(read(s));
    if (s === "s1" || s === "s2") out.push(sh(s, "npm test -- --bail", true, "Error: Cannot find module './dist/x.js'"));
    out.push(sh(s, s === "s1" ? "npm test -- --bail" : "npm test"));
    out.push(sh(s, "systemctl restart opengate-sync-agent"));
  }
  return out;
}

test("a workflow recurring in >= 3 occurrences across sessions becomes a candidate with receipts", () => {
  const f = build(routine());
  const all = f.ledger.scanAll();
  const cands = mineCandidates(all);
  assert.equal(cands.length, 1);
  const c = cands[0]!;
  assert.deepEqual(c.steps, ["npm run", "npm test", "systemctl restart"]);
  assert.equal(c.occurrences, 4);
  assert.equal(c.sessions, 4);
  assert.match(c.id, /^sk-[0-9a-f]{8}$/);
  // Every receipt is a real ledger event.
  const ids = new Set(all.map((e) => e.id));
  assert.ok(c.receipts.length > 0 && c.receipts.every((r) => ids.has(r)));
  f.cleanup();
});

test("benefit is measured from observed retries, detours and failures", () => {
  const f = build(routine());
  const c = mineCandidates(f.ledger.scanAll())[0]!;
  assert.equal(c.benefit.failedCalls, 2);
  assert.equal(c.benefit.retryCalls, 2); // two extra `npm test` attempts
  assert.equal(c.benefit.detourCalls, 4); // the Read between build and test, in every session
  assert.equal(c.benefit.callsSavedObserved, 6);
  assert.equal(c.benefit.callsSavedPerUse, 1.5);
  f.cleanup();
});

test("pitfalls come from the failed calls, with the call that fixed them", () => {
  const f = build(routine());
  const c = mineCandidates(f.ledger.scanAll())[0]!;
  assert.equal(c.pitfalls.length, 1);
  assert.equal(c.pitfalls[0]!.step, "npm test");
  assert.match(c.pitfalls[0]!.error, /Cannot find module/);
  assert.equal(c.pitfalls[0]!.fix, "npm test -- --bail");
  const md = renderSkill(c);
  assert.match(md, /^---\nname: [a-z0-9-]+\ndescription: Use when /);
  assert.match(md, /## Steps\n1\. `npm run build`\n2\. `npm test`\n3\. `systemctl restart opengate-sync-agent`/);
  assert.match(md, /## Pitfalls/);
  assert.match(md, /Learned from ledger events: \d/);
  f.cleanup();
});

test("a workflow seen only twice, or in one session, is not proposed", () => {
  const calls: Call[] = [];
  for (const s of ["a", "b"]) { calls.push(sh(s, "npm run build"), sh(s, "npm test"), sh(s, "systemctl restart x")); }
  for (let i = 0; i < 4; i++) { calls.push(sh("only", "make lint"), sh("only", "make fmt")); }
  const f = build(calls);
  assert.equal(mineCandidates(f.ledger.scanAll()).length, 0);
  f.cleanup();
});

test("secrets in the recorded commands never reach a candidate", () => {
  const calls: Call[] = [];
  for (const s of ["s1", "s2", "s3"]) {
    calls.push(sh(s, "psql postgres://app:TEST-VALUE-0001@db.internal/prod -c 'select 1'"));
    calls.push(sh(s, "systemctl reload app"));
  }
  const f = build(calls);
  const cands = mineCandidates(f.ledger.scanAll());
  assert.equal(cands.length, 1);
  const everything = JSON.stringify(cands) + renderCandidate(cands[0]!);
  assert.doesNotMatch(everything, /TEST-VALUE-0001/);
  f.cleanup();
});

test("reject and promote are remembered; promote writes only to the given dir and never overwrites", () => {
  const f = build(routine());
  const c = mineCandidates(f.ledger.scanAll())[0]!;
  assert.equal(c.status, "candidate");

  const out = mkdtempSync(join(tmpdir(), "og-skillout-"));
  const w = writeSkill(c, out);
  assert.equal(w.path, join(out, c.name, "SKILL.md"));
  assert.equal(readFileSync(w.path, "utf8"), renderSkill(c));
  assert.throws(() => writeSkill(c, out), /already exists/);
  writeSkill(c, out, true);

  f.ledger.append({ agent: "opengate", sessionId: "m", eventType: "SkillCandidateRejected", payload: { id: c.id } });
  assert.equal(mineCandidates(f.ledger.scanAll(), { status: statusFromEvents(f.ledger.scanAll()) })[0]!.status, "rejected");
  f.ledger.append({ agent: "opengate", sessionId: "m", eventType: "SkillPromoted", payload: { id: c.id } });
  assert.equal(statusFromEvents(f.ledger.scanAll()).get(c.id), "promoted");
  rmTree(out);
  f.cleanup();
});

test("mining and showing write nothing: no skill file, no ledger event", () => {
  const f = build(routine());
  const before = f.ledger.scanAll().length;
  const cands = mineCandidates(f.ledger.scanAll());
  renderCandidate(cands[0]!);
  assert.equal(f.ledger.scanAll().length, before);
  const probe = findCandidate(cands, cands[0]!.id.slice(3, 7));
  assert.ok(!("error" in probe));
  assert.ok("error" in findCandidate(cands, "sk-zzzz"));
  assert.equal(existsSync(join(f.dir, "SKILL.md")), false);
  f.cleanup();
});

// ── candidate quality (round 6): generic Unix sequences are noise, near-duplicates fold, paths become parameters ──
test("a sequence of generic Unix tools alone is not a candidate (kept behind all)", () => {
  const calls: Call[] = [];
  for (const s of ["a", "b", "c"]) calls.push(sh(s, "grep -rn foo src"), sh(s, "sed -n 1,20p src/x.ts"), sh(s, "cat notes.md"));
  const f = build(calls);
  const ev = f.ledger.scanAll();
  assert.equal(mineCandidates(ev).length, 0);
  const raw = mineCandidates(ev, { all: true });
  assert.ok(raw.length >= 1 && raw.every((c) => c.generic && c.domainSteps === 0));
  f.cleanup();
});

test("one domain-specific step is enough; git alone is generic, a project script is domain-specific", () => {
  const gitOnly: Call[] = [];
  for (const s of ["a", "b", "c"]) gitOnly.push(sh(s, "git add -A"), sh(s, "git commit -m x"), sh(s, "git push"));
  const f1 = build(gitOnly);
  assert.equal(mineCandidates(f1.ledger.scanAll()).length, 0);
  f1.cleanup();
  const script: Call[] = [];
  for (const s of ["a", "b", "c"]) script.push(sh(s, "grep -c TODO src/a.ts"), sh(s, "python3 scripts/release_check.py --strict"), sh(s, "git push"));
  const f2 = build(script);
  const c = mineCandidates(f2.ledger.scanAll());
  assert.equal(c.length, 1);
  assert.deepEqual(c[0]!.steps, ["grep", "python3 scripts/release_check.py", "git push"]);
  assert.equal(c[0]!.domainSteps, 1);
  f2.cleanup();
});

test("wrappers do not hide the program: sudo / env / timeout / systemd-run", () => {
  const calls: Call[] = [];
  for (const s of ["a", "b", "c"]) calls.push(sh(s, "env -u X systemd-run --user --scope -q -p MemoryMax=3G -- nice node scripts/gate-check.mjs"), sh(s, "timeout 30 sudo systemctl restart app"));
  const f = build(calls);
  const c = mineCandidates(f.ledger.scanAll());
  assert.equal(c.length, 1);
  assert.deepEqual(c[0]!.steps, ["node scripts/gate-check.mjs", "systemctl restart"]);
  f.cleanup();
});

test("personal paths become parameters in the commands and the same routine from two checkouts is one candidate", () => {
  const f = build([]);
  const mk = (s: string, cwd: string, command: string, i: number) =>
    f.ledger.append({ agent: "claude-code", sessionId: s, eventType: "PostToolUse", toolName: "Bash", cwd, payload: { tool_input: { command }, tool_response: { stdout: "ok" } } }, { ts: `2026-08-01T10:${String(i).padStart(2, "0")}:00.000Z`, sourceUuid: `p${i}` });
  let i = 0;
  for (const [s, repo] of [["s1", "/home/alice/work/app-one"], ["s2", "/home/alice/work/app-two"], ["s3", "/home/alice/work/app-one"]] as const) {
    mk(s, repo, `cd ${repo} && python3 ${repo}/scripts/ship.py --to /home/alice/out`, i++);
    mk(s, repo, `systemctl --user restart app`, i++);
  }
  const c = mineCandidates(f.ledger.scanAll());
  assert.equal(c.length, 1);
  const all = JSON.stringify(c[0]) + renderSkill(c[0]!);
  assert.doesNotMatch(all, /alice/);
  assert.match(c[0]!.commands[0]!, /\{worktree\}\/scripts\/ship\.py --to \{home\}\/out/);
  f.cleanup();
});

test("loop keywords are not programs, `sg group -c` shows the inner command, an agent's own tools are not domain steps", () => {
  const calls: Call[] = [];
  for (const s of ["a", "b", "c"]) calls.push(sh(s, "for d in x y; do grep -c foo $d; done"), sh(s, "sg docker -c \"docker ps --format '{{.Names}}'\""), sh(s, "[ -n \"$X\" ] && kubectl get pods"));
  const f = build(calls);
  const c = mineCandidates(f.ledger.scanAll());
  assert.equal(c.length, 1);
  assert.deepEqual(c[0]!.steps, ["grep", "docker ps", "kubectl get"]);
  f.cleanup();
  // two harness tools and a generic command: nothing workflow-specific in it
  const tools: Call[] = [];
  for (const s of ["a", "b", "c"]) tools.push({ s, tool: "browser_exec", input: { action: "open" } }, { s, tool: "vision_analyze", input: { action: "look" } }, sh(s, "grep -c x y"));
  const f2 = build(tools);
  assert.equal(mineCandidates(f2.ledger.scanAll()).length, 0);
  assert.ok(mineCandidates(f2.ledger.scanAll(), { all: true }).length > 0);
  f2.cleanup();
});

test("near-duplicate candidates fold into one family and the list is ranked by measured benefit", () => {
  const calls: Call[] = [];
  // two variants of one release routine (same first three steps, different last step), three sessions each
  for (const s of ["s1", "s2", "s3"]) calls.push(sh(s, "docker build ."), sh(s, "docker push img"), sh(s, "systemctl restart app"), sh(s, "kubectl rollout status deploy/x"));
  for (const s of ["s4", "s5", "s6"]) calls.push(sh(s, "docker build ."), sh(s, "docker push img"), sh(s, "systemctl restart app"), sh(s, "gh release create v1"));
  // an unrelated routine with failures: it must rank above the clean one
  for (const s of ["t1", "t2", "t3"]) {
    calls.push(sh(s, "helm lint chart"), sh(s, "helm upgrade app chart", true, "Error: locked"), sh(s, "helm upgrade app chart"), sh(s, "aws s3 sync out s3://b"));
  }
  const f = build(calls);
  const c = mineCandidates(f.ledger.scanAll());
  assert.equal(c.length, 2, JSON.stringify(c.map((x) => x.steps)));
  assert.deepEqual(c[0]!.steps, ["helm", "aws"], "the routine with failures ranks first");
  assert.ok(c[0]!.score > c[1]!.score);
  assert.ok(c[1]!.variants.length >= 2, "the two release variants fold into the family of their shared core");
  const raw = mineCandidates(f.ledger.scanAll(), { all: true });
  assert.ok(raw.length > c.length, "all keeps the raw sequences");
  f.cleanup();
});
