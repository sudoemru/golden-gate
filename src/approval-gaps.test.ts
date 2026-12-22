/**
 * Two gaps left by the Phase 0 approval flow against plan v3 PR-3 / PR-4:
 *
 *  - PR-3 "migration receipt": the default `approvals.blanketExclude` grew, and the list is read at every use, so a blanket
 *    made before the change is narrowed at once — correctly, but silently. The first ask a live blanket no longer passes
 *    now leaves one `BlanketScopeNarrowed` receipt for that grant.
 *  - PR-4 "an old build is still wired": a hook / MCP / plugin path into ANOTHER install was only a note. When that install
 *    is an OLDER version than the CLI answering, it is a failure like the legacy directory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { blanketDoctorLine, createBlanket, grantViews, narrowedSince, standingFor } from "./standing.ts";
import { doctor, strayPaths, type DoctorInput } from "./doctor.ts";
import type { Harness } from "./adapters.ts";
import { PACKAGE_NAME } from "./pkg-name.ts";
import { rmTree } from "./fs.testkit.ts";

const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bshipit\\b" }, action: "ask", reason: "Operator's own rule" };
const policyWith = (approvals?: Record<string, unknown>): Policy => withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE], ...(approvals ? { approvals } : {}) } as Policy);
// assembled at run time: these are gate rules' own probes and this file is written through the gate
const RMRF = ["rm", "-rf", "/tmp/zz"].join(" ");
const DROP = `psql -c "${["DROP", "TABLE", "users"].join(" ")}"`;
const GOVERNANCE = "opengate policy allow x --for 1h";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-gaps-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}
const call = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command }, cwd: "/work/p" });
const gate = (ledger: Ledger, policy: Policy) => (command: string) => runGate(call(command), {
  policy, ledger, deferredApprovals: new DeferredApprovals(ledger), harness: "hermes", standing: standingFor(ledger, policy),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
});
const narrowed = (l: Ledger) => l.scanAll().filter((e) => e.eventType === "BlanketScopeNarrowed").map((e) => JSON.parse(e.payload!) as { grant: string; agent: string; klass: string; grantedExclude: string[]; exclude: string[]; added: string[]; source: string });

test("PR-3: a blanket made with the old reach is narrowed by today's default at once, and the first ask it no longer passes leaves ONE BlanketScopeNarrowed receipt", async () => {
  const f = fixture();
  try {
    const before = policyWith({ blanketExclude: ["governance"] }); // what the default was when the blanket was made
    const made = createBlanket(f.ledger, { agent: "hermes", forMs: 86_400_000, via: "cli", policy: before });
    assert.ok(made.ok);
    const g = made.ok ? made.grant : null;
    assert.deepEqual(g!.exclude, ["governance"], "the grant records the list it was made with");

    const today = policyWith(); // the upgrade: no list in the file, the new default decides
    const run = gate(f.ledger, today);
    assert.equal((await run("make shipit")).exitCode, 0, "an everyday ask still passes");
    assert.equal(narrowed(f.ledger).length, 0, "nothing narrowed for an ask it still passes");
    assert.equal((await run(GOVERNANCE)).exitCode, 2);
    assert.equal(narrowed(f.ledger).length, 0, "governance was never covered: not a change");

    assert.equal((await run(RMRF)).exitCode, 2, "the delete asks under the old blanket");
    const first = narrowed(f.ledger);
    assert.equal(first.length, 1);
    assert.deepEqual(first[0], { grant: g!.id, agent: "hermes", klass: "destructive", grantedExclude: ["governance"], exclude: ["governance", "destructive", "database", "deploy"], added: ["destructive", "database", "deploy"], source: "default" });

    assert.equal((await run(DROP)).exitCode, 2);
    assert.equal((await run(RMRF)).exitCode, 2);
    assert.equal(narrowed(f.ledger).length, 1, "once per grant, whatever asks next");

    assert.deepEqual(narrowedSince(grantViews(f.ledger, today)[0]!, today), ["destructive", "database", "deploy"]);
    assert.match(blanketDoctorLine(f.ledger, today)!.detail, /made when a blanket also passed destructive, database, deploy asks — those ask now \(BlanketScopeNarrowed receipt/);
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); }
});

test("PR-3: no receipt when the blanket was made under today's list, when the operator restored the old reach, or for a grant with no record", async () => {
  const same = fixture();
  try {
    const p = policyWith();
    assert.ok(createBlanket(same.ledger, { agent: "hermes", forMs: 86_400_000, via: "cli", policy: p }).ok);
    assert.equal((await gate(same.ledger, p)(RMRF)).exitCode, 2);
    assert.equal(narrowed(same.ledger).length, 0, "made and used under the same list: nothing changed for this grant");
    assert.equal(blanketDoctorLine(same.ledger, p)!.detail.includes("made when"), false);
  } finally { same.cleanup(); }

  const kept = fixture();
  try {
    const p = policyWith({ blanketExclude: ["governance"] });
    assert.ok(createBlanket(kept.ledger, { agent: "hermes", forMs: 86_400_000, via: "cli", policy: p }).ok);
    assert.equal((await gate(kept.ledger, p)(RMRF)).exitCode, 0, "the operator wrote the old list: the delete passes");
    assert.equal(narrowed(kept.ledger).length, 0);
  } finally { kept.cleanup(); }

  const policySource = fixture();
  try {
    assert.ok(createBlanket(policySource.ledger, { agent: "hermes", forMs: 86_400_000, via: "cli", policy: policyWith({ blanketExclude: [] }) }).ok);
    const tighter = policyWith({ blanketExclude: ["governance", "database"] });
    assert.equal((await gate(policySource.ledger, tighter)(DROP)).exitCode, 2);
    const n = narrowed(policySource.ledger);
    assert.equal(n.length, 1);
    assert.equal(n[0]!.source, "policy", "narrowed by the operator's own list, not the default");
    assert.deepEqual(n[0]!.added, ["governance", "database"]);
  } finally { policySource.cleanup(); }

  const other = fixture();
  try {
    // another agent's blanket is not this agent's: nothing to narrow
    assert.ok(createBlanket(other.ledger, { agent: "codex", forMs: 86_400_000, via: "cli", policy: policyWith({ blanketExclude: ["governance"] }) }).ok);
    assert.equal((await gate(other.ledger, policyWith())(RMRF)).exitCode, 2);
    assert.equal(narrowed(other.ledger).length, 0);
  } finally { other.cleanup(); }
});

// ── PR-4 ────────────────────────────────────────────────────────────────────

function tree() {
  const dir = mkdtempSync(join(tmpdir(), "og-gaps-paths-"));
  const pkg = (root: string, version: string | null): string => {
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: PACKAGE_NAME, ...(version ? { version } : {}) }));
    writeFileSync(join(root, "dist", "cli.js"), "");
    return join(root, "dist", "cli.js");
  };
  return {
    dir,
    current: pkg(join(dir, "lib", "node_modules", "@sudoemru", "open-gate"), "0.9.0-beta.34"),
    older: pkg(join(dir, "old-prefix", "lib", "node_modules", "@sudoemru", "open-gate"), "0.9.0-beta.33"),
    newer: pkg(join(dir, "work", "og-dev"), "0.9.0-beta.35"),
    same: pkg(join(dir, "work", "og-same"), "0.9.0-beta.34"),
    unversioned: pkg(join(dir, "work", "og-nover"), null),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function input(t: ReturnType<typeof tree>, o: { hook: string; mcp: string; entry?: string; version?: string }): DoctorInput {
  const home = join(t.dir, `home-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
  const settings = join(home, "settings.json");
  const hooks: Record<string, unknown[]> = {};
  for (const [event, tail] of [["PostToolUse", "hook"], ["SessionStart", "session-hint"], ["Stop", "closeout"], ["PreToolUse", "gate"]] as const) {
    hooks[event] = [{ hooks: [{ type: "command", command: `/usr/bin/node ${o.hook} ${tail}` }] }];
  }
  writeFileSync(settings, JSON.stringify({ hooks }));
  const mcp = join(home, "claude.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { opengate: { command: "/usr/bin/node", args: [o.mcp, "mcp"] } } }));
  const ledgerPath = join(home, "ledger.db");
  new Ledger(ledgerPath).close();
  const harnesses: Harness[] = [{ name: "fake", configPath: () => settings, detect: () => true, capabilities: { record: true, gate: true } } as Harness];
  const policy: Policy = { version: 1, default: "allow", rules: [] };
  return {
    expectedTails: ["hook", "session-hint", "closeout", "gate"], ledgerPath, mcpConfigPath: mcp, policy, harnesses, home,
    runner: () => ({ ok: true, detail: "exit 0" }), ...(o.entry ? { entry: o.entry } : {}), ...(o.version ? { version: { current: o.version } } : {}),
  };
}

test("PR-4: strayPaths carries the other install's version; doctor FAILS on an older build, only notes a same-version or newer one", () => {
  const t = tree();
  try {
    assert.deepEqual(strayPaths([{ where: "hooks", path: t.older }], t.current).map((s) => [s.why, s.version]), [["other-install", "0.9.0-beta.33"]]);
    assert.deepEqual(strayPaths([{ where: "hooks", path: t.unversioned }], t.current).map((s) => [s.why, s.version]), [["other-install", undefined]]);

    const old = doctor(input(t, { hook: t.older, mcp: t.older, entry: t.current }));
    const c = old.find((x) => x.name === "registered paths (older build)")!;
    assert.ok(c, "the check is reported");
    assert.equal(c.ok, false);
    assert.match(c.detail, /OLDER build \(0\.9\.0-beta\.33\) than the one answering now \(0\.9\.0-beta\.34\)/);
    for (const where of ["fake hooks", "MCP server"]) assert.ok(c.detail.includes(`${where}: ${t.older}`), where);
    assert.match(c.fix!, /^opengate init/);
    assert.equal(old.some((x) => x.name === "registered paths (other install)"), false, "nothing left to merely note");

    for (const p of [t.newer, t.same, t.unversioned]) {
      const checks = doctor(input(t, { hook: p, mcp: p, entry: t.current }));
      assert.equal(checks.some((x) => x.name === "registered paths (older build)"), false, `${p} is not older`);
      assert.equal(checks.find((x) => x.name === "registered paths (other install)")?.ok, true, "still a note");
    }
    // The MCP entry alone is enough, and the running version may come from the caller instead of the entry's package.json.
    const viaVersion = doctor(input(t, { hook: t.current, mcp: t.older, entry: t.current, version: "0.9.0-beta.34" }));
    const m = viaVersion.find((x) => x.name === "registered paths (older build)")!;
    assert.equal(m.ok, false);
    assert.ok(m.detail.includes(`MCP server: ${t.older}`));
  } finally { t.done(); }
});
