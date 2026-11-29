import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { buildPack, writePack, verifyPack, parseBound, FRAMEWORKS } from "./compliance.ts";
import { rmTree } from "./fs.testkit.ts";

const FAKE_TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;

function seed(dir: string): Ledger {
  const l = new Ledger(join(dir, "ledger.db"));
  const t = (ms: number): string => new Date(Date.UTC(2026, 9, 1) + ms).toISOString();
  const add = (eventType: string, payload: unknown, o: { agent?: string; tool?: string; sid?: string; ms: number }): number =>
    l.append({ agent: o.agent ?? "claude-code", sessionId: o.sid ?? "s1", eventType, toolName: o.tool ?? null, cwd: "/p", payload }, { ts: t(o.ms) }).id;
  add("SessionStart", {}, { ms: 0 });
  add("GateDecision", { decision: "allow", policy_action: "allow", reason: "ok", rule: "reads are fine", summary: "cat README" }, { tool: "Read", ms: 1000 });
  add("GateDecision", { decision: "deny", policy_action: "deny", reason: `Secret lockdown: would expose the content of a secret/credential file ${FAKE_TOKEN}`, rule: "Secret lockdown: would expose", summary: `cat .env ${FAKE_TOKEN}` }, { tool: "Bash", ms: 2000 });
  add("GateDecision", { decision: "deny", policy_action: "deny", reason: "halted by operator", halted: true, rule: null, summary: "rm x" }, { tool: "Bash", ms: 3000 });
  add("GateDecision", { decision: "allow", policy_action: "ask", reason: "ask", approver: { scope: "default", via: "telegram", to: "someone@example.com" }, rule: "shell asks", summary: "git push" }, { tool: "Bash", agent: "codex", ms: 4000 });
  add("ApprovalRequested", { via: "telegram", nonce: "n1", toolName: "Bash", summary: `git push ${FAKE_TOKEN}` }, { sid: "telegram-approval", agent: "opengate", ms: 4100 });
  add("ApprovalDecision", { nonce: "n1", decision: "approve", via: "telegram" }, { sid: "telegram-approval", agent: "opengate", ms: 4900 });
  add("ApprovalRequested", { via: "panel", nonce: "n2", toolName: "Write", summary: "x" }, { sid: "panel-approval", agent: "opengate", ms: 5000 });
  add("PolicyChanged", { path: "/h/policy.json", scope: "home", before_sha256: null, after_sha256: "ab".repeat(32), from: null, to: "abababababab", first: true, loosened: [], tightened: ["deny rm"], other: [], actor: "operator", via: "cli" }, { sid: "gate", agent: "opengate", ms: 6000 });
  add("HaltSet", { id: "h1", until: null, reason: `stop ${FAKE_TOKEN}`, by: "operator" }, { agent: "opengate", ms: 7000 });
  add("HaltCleared", { id: "h2", by: "operator", was: "h1" }, { agent: "opengate", ms: 8000 });
  add("McpToolManifestChanged", { server: "fs", added: [], changed: [{ tool: "read", from: "a", to: "b" }], missing: [], action: "ask" }, { agent: "opengate", ms: 9000 });
  add("BackupMade", { file: "b.db", events: 3, head_id: 3, head: "x", sha256: "y", bytes: 1, unverifiable: 0, removed: 0 }, { agent: "opengate", ms: 10000 });
  // Outside the period used below.
  l.append({ agent: "claude-code", sessionId: "s9", eventType: "GateDecision", toolName: "Edit", cwd: "/p", payload: { decision: "deny", policy_action: "deny", reason: "late", rule: null } }, { ts: "2026-12-01T00:00:00.000Z" });
  return l;
}

const setup = (): { dir: string; l: Ledger } => { const dir = mkdtempSync(join(tmpdir(), "og-comp-")); return { dir, l: seed(dir) }; };

test("parseBound: a bare --to day is inclusive; garbage throws", () => {
  assert.equal(parseBound("2026-10-01", false), "2026-10-01T00:00:00.000Z");
  assert.equal(parseBound("2026-10-01", true), "2026-10-01T23:59:59.999Z");
  assert.throws(() => parseBound("yesterday-ish", false), /not a date/);
});

test("evidence counts: decisions, lockdown, halt, approvals with latency, policy, MCP, backup — and the period filter", () => {
  const { dir, l } = setup();
  const pack = buildPack(l, dir, { framework: "owasp-asi", range: { from: "2026-10-01T00:00:00.000Z", to: "2026-10-31T23:59:59.999Z" }, version: "t" });
  const e = pack.evidence;
  assert.equal(e.gate.total, 4, "the December decision is outside the period");
  assert.deepEqual(e.gate.byDecision.map((d) => [d.key, d.n]), [["allow", 2], ["deny", 2]]);
  assert.equal(e.gate.halted, 1);
  assert.equal(e.gate.secretLockdown, 1);
  assert.equal(e.gate.asks, 1);
  assert.equal(e.gate.asksApproved, 1);
  assert.equal(e.approvals.requested, 2);
  assert.equal(e.approvals.approved, 1);
  assert.equal(e.approvals.unmatchedRequests, 1);
  assert.equal(e.approvals.latency.p50, 800);
  assert.match(e.approvals.approverIdentity, /channel only/);
  assert.equal(e.policy.changes.length, 1);
  assert.equal(e.policy.tightened, 1);
  assert.equal(e.halt.sets.length, 1);
  assert.equal(e.halt.clears.length, 1);
  assert.equal(e.mcp.changed.length, 1);
  assert.equal(e.backup.made, 1);
  assert.equal(e.chain.ok, true);
  assert.ok(e.chain.head && /^[0-9a-f]{64}$/.test(e.chain.head), "chain head survives redaction intact");
  rmTree(dir);
});

test("every framework: controls state their gaps; the not-applicable and no-receipt cases are honest", () => {
  const { dir, l } = setup();
  for (const fw of FRAMEWORKS) {
    const p = buildPack(l, dir, { framework: fw, version: "t" });
    assert.ok(p.controls.length >= 7, fw);
    for (const c of p.controls) {
      assert.ok(c.text.length > 20 && c.source.startsWith("http"), `${fw} ${c.id} cites its text`);
      if (c.status !== "not_applicable") assert.ok(c.gaps.length > 0 || c.status === "evidenced", `${fw} ${c.id} has gaps stated`);
    }
    assert.ok(!p.controls.some((c) => c.status === "evidenced" && c.gaps.length), "evidenced means no stated gap");
  }
  const ai = buildPack(l, dir, { framework: "ai-act-art12", version: "t" });
  assert.equal(ai.controls.find((c) => c.id === "Art.12(3)")!.status, "not_applicable");
  assert.match(ai.files.get("summary.md")!, /2 December 2027/);
  // An empty period has no evidence, and says so rather than 0 incidents.
  const none = buildPack(l, dir, { framework: "owasp-asi", range: { from: "2030-01-01T00:00:00.000Z", to: null }, version: "t" });
  assert.equal(none.controls.find((c) => c.id === "ASI09")!.status, "not_evidenced");
  rmTree(dir);
});

test("no secrets, no gate free text without --content; with --content it is redacted", () => {
  const { dir, l } = setup();
  const quiet = buildPack(l, dir, { framework: "soc2", version: "t" });
  for (const [name, text] of quiet.files) assert.ok(!text.includes(FAKE_TOKEN), `${name} must not contain the token`);
  assert.ok(![...quiet.files.values()].some((t) => t.includes("cat .env")), "summary text of calls is not exported");
  assert.ok(![...quiet.files.values()].some((t) => t.includes("someone@example.com")), "approver address is not exported");
  const loud = buildPack(l, dir, { framework: "soc2", content: true, version: "t" });
  for (const [name, text] of loud.files) assert.ok(!text.includes(FAKE_TOKEN), `${name} (content) must not contain the token`);
  assert.ok(loud.files.has("denials.csv") && !quiet.files.has("denials.csv"), "denial reasons only with --content");
  assert.match(loud.files.get("denials.csv")!, /halted by operator/);
  rmTree(dir);
});

test("pack writes, verifies, and any edit, deletion or extra file is caught", () => {
  const { dir, l } = setup();
  const out = join(dir, "pack");
  const pack = buildPack(l, dir, { framework: "owasp-asi", version: "t" });
  const names = writePack(pack, out);
  assert.deepEqual(names, ["chain-anchor.json", "approvals.csv", "controls.csv", "events.csv", "evidence.json", "gate-decisions.csv", "manifest.json", "policy-changes.csv", "signature.json", "summary.md"].sort());
  const ok = verifyPack(out, { ledger: l });
  assert.equal(ok.ok, true, ok.problems.join("; "));
  assert.ok(ok.lines.some((x) => /still event #\d+ of this ledger/.test(x)));
  assert.throws(() => writePack(pack, out), /not empty/);

  writeFileSync(join(out, "controls.csv"), readFileSync(join(out, "controls.csv"), "utf8").replace("partial", "evidenced"));
  const edited = verifyPack(out);
  assert.equal(edited.ok, false);
  assert.match(edited.problems.join(), /controls\.csv: content differs/);

  const out2 = join(dir, "pack2");
  writePack(buildPack(l, dir, { framework: "soc2", version: "t" }), out2);
  writeFileSync(join(out2, "extra.txt"), "x");
  assert.match(verifyPack(out2).problems.join(), /extra\.txt: present but not listed/);
  rmTree(dir);
});

test("a re-signed pack by another key fails when the signer is pinned; a rewritten ledger fails --ledger", () => {
  const { dir, l } = setup();
  const out = join(dir, "pack");
  writePack(buildPack(l, dir, { framework: "ai-act-art12", version: "t" }), out);
  const sig = JSON.parse(readFileSync(join(out, "signature.json"), "utf8")) as { publicKey: string };
  assert.equal(verifyPack(out, { expectPublicKey: sig.publicKey }).ok, true);
  assert.equal(verifyPack(out, { expectPublicKey: "AAAA" }).ok, false);
  // A different ledger with the same length but other history.
  const other = mkdtempSync(join(tmpdir(), "og-comp-other-"));
  const l2 = new Ledger(join(other, "ledger.db"));
  for (let i = 0; i < 20; i++) l2.append({ agent: "x", sessionId: "s", eventType: "Note", cwd: null, payload: { i } });
  const bad = verifyPack(out, { ledger: l2 });
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(), /ledger check/);
  rmTree(dir); rmTree(other);
});

test("CSV cells that start like a formula are neutralised", () => {
  const { dir, l } = setup();
  l.append({ agent: "opengate", sessionId: "gate", eventType: "PolicyChanged", cwd: null, payload: { path: "=HYPERLINK(1)", scope: "home", to: "z", actor: "+cmd", via: "cli" } });
  const csvText = buildPack(l, dir, { framework: "soc2", version: "t" }).files.get("policy-changes.csv")!;
  assert.match(csvText, /'=HYPERLINK/);
  assert.match(csvText, /'\+cmd/);
  rmTree(dir);
});

test("CLI: export then verify against a temp home; exit codes; receipt left", () => {
  const { dir, l } = setup();
  l.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir } });
  const out = join(dir, "cli-pack");
  const ex = run("compliance", "export", "--framework", "soc2", "--from", "2026-10-01", "--to", "2026-10-31", "--out", out);
  assert.equal(ex.status, 0, ex.stderr);
  assert.match(ex.stdout, /manifest\.json/);
  assert.ok(existsSync(join(out, "summary.md")));
  const v = run("compliance", "verify", out, "--ledger");
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /OK/);
  const l2 = new Ledger(join(dir, "ledger.db"));
  assert.equal(l2.ofTypeAfter("ComplianceExported", 0).length, 1);
  l2.close();
  writeFileSync(join(out, "evidence.json"), "{}");
  assert.equal(run("compliance", "verify", out).status, 1);
  assert.equal(run("compliance", "export", "--framework", "nope", "--out", join(dir, "x")).status, 2);
  assert.equal(run("compliance", "export", "--framework", "soc2").status, 2, "--out is required");
  assert.equal(run("compliance", "export", "--framework", "soc2", "--from", "garbage", "--out", join(dir, "y")).status, 2);
  assert.ok(readdirSync(dir).includes("cli-pack"));
  rmTree(dir);
});
