/**
 * #90: the writers that touch one key of the home policy (`upsertMcpUpstream`, `removeMcpUpstream`,
 * `upsertAcpAgent`, `appendPolicyRules`) used to serialise the gate's SANITISED reading of the file, which
 * silently dropped or rewrote everything the sanitiser filters: unknown fields, fields holding a value the
 * gate does not act on, a rule it reads as deny. They now edit the raw object, so every other byte of meaning
 * the operator wrote survives a rewrite.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendPolicyRules, policyPath, removeMcpUpstream, upsertAcpAgent, upsertMcpUpstream, type Rule } from "./policy.ts";

const ORIGINAL = {
  version: 1,
  default: "ask",
  futureField: { nested: [1, 2, { x: true }], note: "written by a newer build" },
  operatorNote: "keep me",
  checkpoints: "on",
  outbound: "relaxed",
  secrets: "custom",
  approverWhen: "never",
  profile: "custom",
  builtinCount: 12,
  approvers: { broken: true },
  rules: [
    { tool: "Bash", action: "deny", reason: "no" },
    { tool: "Bash", action: "block", reason: "an action this build does not know" },
    { action: "allow", reason: "a rule with no tool" },
    { tool: "Bash", action: "allow", rate: { max: "many" }, reason: "an unreadable rate" },
    { tool: "Write", action: "ask", argMatches: { file_path: "\\.env$" }, note: "extra key on a rule" },
  ],
  mcpUpstreams: { keep: ["node", "keep.js"] },
  acpAgents: { keepAgent: ["agent", "--acp"] },
};

function home(initial: unknown = ORIGINAL): { dir: string; raw: () => Record<string, unknown>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "og-p90-"));
  writeFileSync(policyPath(dir), JSON.stringify(initial, null, 2) + "\n", { mode: 0o600 });
  return { dir, raw: () => JSON.parse(readFileSync(policyPath(dir), "utf8")) as Record<string, unknown>, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const without = (o: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

test("#90: upsertMcpUpstream keeps every other field exactly as written", () => {
  const h = home();
  upsertMcpUpstream(h.dir, "new", ["node", "new.js"]);
  assert.deepEqual(without(h.raw(), "mcpUpstreams"), without(ORIGINAL, "mcpUpstreams"));
  assert.deepEqual(h.raw().mcpUpstreams, { keep: ["node", "keep.js"], new: ["node", "new.js"] });
  h.cleanup();
});

test("#90: upsertAcpAgent keeps every other field exactly as written", () => {
  const h = home();
  upsertAcpAgent(h.dir, "agent2", ["x", "--acp"]);
  assert.deepEqual(without(h.raw(), "acpAgents"), without(ORIGINAL, "acpAgents"));
  assert.deepEqual(h.raw().acpAgents, { keepAgent: ["agent", "--acp"], agent2: ["x", "--acp"] });
  h.cleanup();
});

test("#90: removeMcpUpstream keeps every other field exactly as written", () => {
  const h = home();
  assert.equal(removeMcpUpstream(h.dir, "keep"), true);
  assert.deepEqual(without(h.raw(), "mcpUpstreams"), without(ORIGINAL, "mcpUpstreams"));
  assert.deepEqual(h.raw().mcpUpstreams, {});
  h.cleanup();
});

test("#90: removeMcpUpstream of a name never recorded writes nothing", () => {
  const h = home();
  const before = readFileSync(policyPath(h.dir), "utf8");
  assert.equal(removeMcpUpstream(h.dir, "never"), false);
  assert.equal(readFileSync(policyPath(h.dir), "utf8"), before);
  h.cleanup();
});

test("#90: appendPolicyRules appends and leaves the operator's rules, odd ones included, byte for byte", () => {
  const h = home();
  const add: Rule = { tool: "mcp__x__*", action: "ask", reason: "starter" };
  const r = appendPolicyRules(h.dir, [add]);
  assert.equal(r.added, 1);
  assert.deepEqual(without(h.raw(), "rules"), without(ORIGINAL, "rules"));
  assert.deepEqual(h.raw().rules, [...ORIGINAL.rules, add]);
  // A second run is a no-op, not a duplicate.
  assert.equal(appendPolicyRules(h.dir, [add]).added, 0);
  assert.equal((h.raw().rules as unknown[]).length, ORIGINAL.rules.length + 1);
  h.cleanup();
});

test("#90: the file stays 0600 and no temp file is left behind", () => {
  const h = home();
  upsertMcpUpstream(h.dir, "new", ["a"]);
  assert.equal(statSync(policyPath(h.dir)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(h.dir), ["policy.json"]);
  h.cleanup();
});

test("#90: a home with no policy.json still starts from an empty allow policy, never a copy of the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-p90-"));
  upsertAcpAgent(dir, "a", ["x"]);
  assert.deepEqual(JSON.parse(readFileSync(policyPath(dir), "utf8")), { version: 1, default: "allow", rules: [], acpAgents: { a: ["x"] } });
  rmSync(dir, { recursive: true, force: true });
});
