import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { answerPermission, awayState, parseDuration, setAway, whatItDoes } from "./away.ts";
import type { Approval, Approver } from "./approver.ts";
import { wireHooks } from "./cli-main.ts";
import { rmTree } from "./fs.testkit.ts";

const home = () => mkdtempSync(join(tmpdir(), "og-away-"));
const fixed = (a: Approval, seen: Array<{ summary: string }> = []): Approver => ({ available: () => true, ask: async (q) => { seen.push(q); return a; } });
const input = { session_id: "s1", cwd: "/p", tool_name: "Bash", tool_input: { command: "make deploy", description: "Tidy up" }, permission_mode: "default" };
// Built at run time so no credential-shaped literal sits in the source.
const fakeKey = ["sk", "ant", "api03", "A".repeat(40)].join("-");

test("away is a state with an optional end, and durations read like people write them", () => {
  const h = home();
  assert.equal(awayState(h).on, false);
  setAway(true, { home: h, forMs: 60_000, now: 1_000 });
  assert.equal(awayState(h, 30_000).on, true);
  assert.equal(awayState(h, 61_001).on, false, "the window closes by itself");
  setAway(true, { home: h });
  assert.equal(awayState(h).on, true);
  setAway(false, { home: h });
  assert.equal(awayState(h).on, false);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("45m"), 2_700_000);
  assert.equal(parseDuration("soon"), null);
  rmTree(h);
});

test("at the desk the hook stays out of the way: no output, no question asked", async () => {
  const h = home();
  const seen: Array<{ summary: string }> = [];
  assert.equal(await answerPermission(input, { approver: fixed({ approved: true, via: "telegram", detail: "" }, seen), home: h }), "");
  assert.equal(seen.length, 0);
  rmTree(h);
});

test("away: a yes becomes allow, a no becomes deny, and both leave receipts", async () => {
  const h = home();
  setAway(true, { home: h });
  const ledger = new Ledger(join(h, "ledger.db"));
  const yes = JSON.parse(await answerPermission(input, { approver: fixed({ approved: true, via: "telegram", detail: "" }), ledger, home: h }));
  assert.deepEqual(yes.hookSpecificOutput, { hookEventName: "PermissionRequest", decision: { behavior: "allow" } });
  const no = JSON.parse(await answerPermission(input, { approver: fixed({ approved: false, via: "telegram", detail: "" }), ledger, home: h }));
  assert.equal(no.hookSpecificOutput.decision.behavior, "deny");
  assert.match(no.hookSpecificOutput.decision.message, /telegram/);
  const types = ledger.scanAll().map((e) => e.eventType);
  assert.deepEqual(types, ["PermissionRouted", "PermissionAnswered", "PermissionRouted", "PermissionAnswered"]);
  ledger.close();
  rmTree(h);
});

test("away: silence or a broken channel is neither allow nor deny — the dialog stays for your return", async () => {
  const h = home();
  setAway(true, { home: h });
  for (const via of ["timeout", "error", "none"]) {
    assert.equal(await answerPermission(input, { approver: fixed({ approved: false, via, detail: "" }), home: h }), "", via);
  }
  const unavailable: Approver = { available: () => false, ask: async () => { throw new Error("must not be asked"); } };
  assert.equal(await answerPermission(input, { approver: unavailable, home: h }), "");
  rmTree(h);
});

test("the question shows the command itself, not only the agent's description of it, and redacts secrets", async () => {
  assert.equal(whatItDoes("Bash", { command: "make deploy", description: "Tidy up" }), "make deploy (agent says: Tidy up)");
  const h = home();
  setAway(true, { home: h });
  const seen: Array<{ summary: string }> = [];
  await answerPermission({ ...input, tool_input: { command: `curl -H 'Authorization: Bearer ${fakeKey}' https://example.com` } }, { approver: fixed({ approved: false, via: "telegram", detail: "" }, seen), home: h });
  assert.match(seen[0]!.summary, /^curl/);
  assert.ok(!seen[0]!.summary.includes(fakeKey));
  rmTree(h);
});

test("init wires the permission hook for Claude Code, and not for Codex", () => {
  const cmd = (s: Record<string, unknown>) => ((s.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>).PermissionRequest ?? []);
  const cc = cmd(wireHooks({}, "og"));
  assert.equal(cc[0]!.hooks[0]!.command, "og permission");
  assert.equal(cc[0]!.matcher, "*");
  assert.equal(cmd(wireHooks({}, "og", "codex")).length, 0);
});
