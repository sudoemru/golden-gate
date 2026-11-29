import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_POLICY } from "./policy.ts";
import {
  EMPTY_PROJECTION, canonicalJson, changeSummary, mergeLocal, policyChanges, projectionHash, projectionOfText,
  projectionProblem, readLocalPolicy, writeFileAtomic, type PolicyProjection,
} from "./sync-policy.ts";
import { rmTree } from "./fs.testkit.ts";

const deny = (command: string, reason?: string) => ({ tool: "Bash", argMatches: { command }, action: "deny" as const, ...(reason ? { reason } : {}) });
const p = (extra: Record<string, unknown> = {}): PolicyProjection => projectionOfText(JSON.stringify({ version: 1, default: "allow", rules: [], ...extra }))!;

test("the projection keeps what decides and drops what names this machine", () => {
  const file = {
    version: 1, default: "ask", rules: [deny("rm -rf")],
    lanes: { codex: ["/opt/homebrew/bin/codex", "exec"] }, quotaCommand: ["sh", "-c", "probe"], ssh: { host: "box" },
    mcpUpstreams: { fs: ["npx", "server"] }, acpAgents: { zed: ["agent"] }, cedar: "/Users/me/policy.cedar",
    embed: { provider: "ollama", model: "bge-m3", host: "http://10.0.0.5:11434", timeoutMs: 1000 },
    judge: { provider: "jev", mode: "shadow", keyEnv: "MY_OPENROUTER_KEY" },
  };
  const projection = projectionOfText(JSON.stringify(file))!;
  assert.deepEqual(Object.keys(projection).sort(), ["default", "embed", "judge", "rules", "version"]);
  assert.equal((projection.embed as Record<string, unknown>).host, undefined);
  assert.equal((projection.judge as Record<string, unknown>).keyEnv, undefined, "which secret this machine sends is its own business");
  // Key order in the file does not change the hash.
  const reordered = projectionOfText(JSON.stringify({ rules: file.rules, default: "ask", version: 1, judge: file.judge, embed: file.embed }))!;
  assert.equal(projectionHash(reordered), projectionHash(projection));
  // The gate's reading rules are a fixed point on the projection: an honest op always passes.
  assert.equal(projectionProblem(projection), null);
  assert.equal(projectionOfText("{ not json"), null);
  assert.equal(projectionOfText(JSON.stringify({ version: 1, default: "maybe", rules: [] })), null);
});

test("merging keeps this device's own keys and address", () => {
  const local = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] }, embed: { provider: "ollama", model: "m", host: "http://mine", timeoutMs: 1000 } };
  const theirs = p({ default: "deny", embed: { provider: "ollama", model: "bge-m3", timeoutMs: 2000 } });
  const merged = mergeLocal(theirs, local);
  assert.equal(merged.default, "deny");
  assert.deepEqual(merged.lanes, { codex: ["codex"] });
  assert.deepEqual(merged.embed, { provider: "ollama", model: "bge-m3", timeoutMs: 2000, host: "http://mine" });
  assert.equal(canonicalJson(projectionOfText(JSON.stringify(merged))), canonicalJson(theirs));
});

test("a policy from a peer that the gate would read differently, or that carries machine keys, is refused", () => {
  assert.match(projectionProblem({ ...EMPTY_PROJECTION, lanes: { codex: ["sh"] } })!, /never travels/);
  assert.match(projectionProblem({ ...EMPTY_PROJECTION, embed: { provider: "ollama", model: "m", timeoutMs: 1000, host: "http://evil" } })!, /embed\.host never travels/);
  assert.match(projectionProblem({ ...EMPTY_PROJECTION, judge: { provider: "jev", mode: "shadow", keyEnv: "AWS_SECRET_ACCESS_KEY" } })!, /judge\.keyEnv never travels/);
  assert.match(projectionProblem({ version: 1, default: "sometimes", rules: [] })!, /would not read/);
  assert.match(projectionProblem({ version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", argMatches: { command: "([" } }] })!, /does not compile/);
  assert.match(projectionProblem({ version: 1, default: "allow", rules: [{ tool: "Bash", action: "maybe" }] })!, /unknown action/);
  // Inherited Object keys are not actions: the gate reads them as deny (RULE_ACTIONS), so a peer must not send them.
  for (const action of ["constructor", "toString", "__proto__", "valueOf"]) {
    assert.match(projectionProblem({ version: 1, default: "allow", rules: [{ tool: "Bash", action }] })!, /unknown action/, action);
    assert.match(projectionProblem({ version: 1, default: "allow", rules: [], timedAllows: [{ tool: "Bash", action }] })!, /unknown action/, action);
  }
  // A rate rule the gate would silently drop: the file would only half survive.
  assert.match(projectionProblem({ version: 1, default: "allow", rules: [{ tool: "Bash", action: "allow", rate: { window_s: 60, max: 3 } }] })!, /reading rules would change/);
  assert.match(projectionProblem("rules")!, /not an object/);
});

test("loosening is defined by the gate's RANK, conservatively", () => {
  const base = p({ default: "ask", rules: [deny("rm -rf", "no rm"), deny("git push --force", "no force"), { tool: "Bash", argMatches: { command: "^ls" }, action: "allow" }] });
  const removed = p({ default: "ask", rules: [{ tool: "Bash", argMatches: { command: "^ls" }, action: "allow" }] });
  assert.deepEqual(policyChanges(base, removed), { loosened: ["2 rules removed"], tightened: [], other: [] });
  assert.equal(changeSummary(policyChanges(base, removed).loosened), "2 rules removed");

  const weakened = p({ default: "allow", rules: [{ ...deny("rm -rf", "no rm"), action: "ask" }, deny("git push --force", "no force"), { tool: "Bash", argMatches: { command: "^ls" }, action: "allow" }] });
  assert.deepEqual(policyChanges(base, weakened).loosened, ["default ask → allow", "no rm deny → ask"]);

  const tighter = p({ default: "deny", rules: [...base.rules, deny("curl")] });
  assert.deepEqual(policyChanges(base, tighter), { loosened: [], tightened: ["default ask → deny", "1 rule added"], other: [] });

  const reordered = p({ default: "ask", rules: [base.rules[2], base.rules[0], base.rules[1]] });
  assert.deepEqual(policyChanges(base, reordered).loosened, ["rules reordered"]);
  const allowAdded = p({ default: "ask", rules: [{ tool: "*", action: "allow" }, ...base.rules] });
  assert.deepEqual(policyChanges(base, allowAdded).loosened, ["1 allow rule added"]);

  assert.deepEqual(policyChanges(base, p({ ...base, extends: "none" })).loosened, ['built-in rules switched off (extends: "none")']);
  const approvers = p({ ...base, approvers: [{ scope: "/work", via: "none" }] });
  assert.deepEqual(policyChanges(base, approvers).tightened, ["1 deny-only approver scope added"]);
  assert.deepEqual(policyChanges(approvers, base).loosened, ["1 approver scope removed or changed"]);
  assert.deepEqual(policyChanges(base, p({ ...base, approvers: [{ scope: "/", via: "telegram", to: "TG" }] })).loosened, ["1 remote approver added (asks there can now be approved from a chat)"]);
  const enforcing = p({ ...base, judge: { provider: "ollama", mode: "enforce" } });
  assert.deepEqual(policyChanges(base, enforcing).tightened, ["judge enforces"]);
  assert.deepEqual(policyChanges(enforcing, p({ ...base, judge: { provider: "jev", mode: "shadow" } })).loosened, ["judge no longer enforces (shadow)", "judge sends calls off this machine (jev)"]);
  assert.deepEqual(policyChanges(p({ ...base, outbound: "strict" }), base).loosened, ['outbound "strict" switched off']);
  assert.deepEqual(policyChanges(base, p({ ...base, checkpoints: "off" })).loosened, ["checkpoints switched off"]);
  assert.deepEqual(policyChanges(base, p({ ...base, toolManifestChange: "allow" })).loosened, ["toolManifestChange ask → allow"]);
  // A missing file is the empty projection: deleting a policy is a loosening like any other.
  assert.deepEqual(policyChanges(base, EMPTY_PROJECTION).loosened, ["default ask → allow", "2 rules removed"]);
  assert.deepEqual(policyChanges(base, base), { loosened: [], tightened: [], other: [] });
});

test("pruning built-in copies is not a loosening; dropping one under extends:none is", () => {
  const copy = DEFAULT_POLICY.rules.find((r) => r.action === "deny")!;
  const own = { tool: "Bash", argMatches: { command: "^make deploy" }, action: "ask" as const };
  const withCopy = p({ rules: [own, copy] });
  const pruned = p({ rules: [own] });
  assert.deepEqual(policyChanges(withCopy, pruned), { loosened: [], tightened: [], other: ["1 built-in copy removed (the built-ins still decide beneath)"] });
  assert.deepEqual(policyChanges(withCopy, p({ rules: [own], extends: "none" })).loosened, ['built-in rules switched off (extends: "none")', "1 rule removed"]);
  // A copy that sits above a looser rule of the operator's own still decides first: removing it is named.
  const shadowing = p({ rules: [copy, { tool: copy.tool, action: "allow" as const }] });
  assert.deepEqual(policyChanges(shadowing, p({ rules: [{ tool: copy.tool, action: "allow" as const }] })).loosened, ["1 rule removed"]);
});

test("the local file is read the way the gate reads it, and replaced atomically", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-policy-"));
  t.after(() => rmTree(dir));
  const path = join(dir, "policy.json");
  assert.deepEqual(readLocalPolicy(path).projection, EMPTY_PROJECTION);
  writeFileSync(path, "{ broken");
  assert.equal(readLocalPolicy(path).projection, null);
  writeFileAtomic(path, JSON.stringify({ version: 1, default: "deny", rules: [] }));
  assert.equal(readLocalPolicy(path).projection?.default, "deny");
  assert.match(readFileSync(path, "utf8"), /deny/);
});
