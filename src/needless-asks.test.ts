/**
 * `opengate asks --needless` (needless-asks.ts): classification from approval receipts, and the promise that the
 * report only suggests — the policy file is never created or changed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { needlessAsks, renderNeedless, suggestRule } from "./needless-asks.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const NOW = Date.parse("2026-12-18T09:00:00Z");
const at = (secondsAgo: number, base: number = NOW): { ts: string } => ({ ts: new Date(base - secondsAgo * 1000).toISOString() });

function fresh(): { home: string; ledger: Ledger } {
  const home = mkdtempSync(join(tmpdir(), "og-needless-"));
  return { home, ledger: new Ledger(join(home, "ledger.db")) };
}
let n = 0;
/** One remote ask: asked `ago` seconds before NOW, answered `after` seconds later (or never). */
function remote(l: Ledger, o: { ago: number; after?: number; decision?: "approve" | "deny"; tool?: string; summary: string; reason?: string; cmdHash?: string; via?: string; base?: number }): string {
  const nonce = `nonce-${++n}`;
  l.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalRequested", payload: { via: o.via ?? "telegram", nonce, toolName: o.tool ?? "Bash", summary: o.summary, reason: o.reason ?? "Pushes to a remote", ...(o.cmdHash ? { cmdHash: o.cmdHash } : {}), expiresAt: NOW } }, at(o.ago, o.base));
  if (o.after !== undefined) l.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalDecision", payload: { nonce, decision: o.decision ?? "approve", via: o.via ?? "telegram" } }, at(o.ago - o.after, o.base));
  return nonce;
}

test("needless = approved within the quick window, or a repeat of an approved identical call; a slow first approval is not", () => {
  const { ledger: l } = fresh();
  remote(l, { ago: 5000, after: 3, summary: "Bash: git push origin main" });              // quick
  remote(l, { ago: 4000, after: 90, summary: "Bash: git push origin main" });             // slow, but a repeat
  remote(l, { ago: 3000, after: 4, summary: "Bash: git push origin main" });              // quick and a repeat: counted once
  remote(l, { ago: 2000, after: 45, summary: "Bash: npm publish", reason: "Publishes a package" }); // slow, first: not needless
  remote(l, { ago: 1000, summary: "Bash: terraform destroy", reason: "Destroys infrastructure" }); // unanswered
  const r = needlessAsks(l, { days: 7, now: NOW });
  assert.deepEqual(r.asks, { total: 5, approved: 4, denied: 0, unanswered: 1 });
  assert.deepEqual(r.needless, { total: 3, quick: 2, repeat: 2, share: 3 / 4 });
  const push = r.groups[0]!;
  assert.deepEqual([push.example, push.asks, push.approved, push.quick, push.repeat, push.needless, push.medianApproveMs], ["Bash: git push origin main", 3, 3, 2, 2, 3, 4000]);
  assert.equal(push.suggestion, "opengate policy allow 'git push origin main' --for 7d");
  assert.deepEqual(r.byReason[0], { reason: "Pushes to a remote", asks: 3, approved: 3, denied: 0, needless: 3 });
  const publish = r.groups.find((g) => g.example === "Bash: npm publish")!;
  assert.deepEqual([publish.needless, publish.suggestion], [0, null]);
  l.close();
});

test("a call that was denied even once is never needless, however fast it was approved elsewhere", () => {
  const { ledger: l } = fresh();
  remote(l, { ago: 900, after: 2, summary: "Bash: rm -r build" });
  remote(l, { ago: 800, after: 2, decision: "deny", summary: "Bash: rm -r build" });
  remote(l, { ago: 700, after: 2, summary: "Bash: rm -r build" });
  const r = needlessAsks(l, { now: NOW });
  assert.deepEqual(r.asks, { total: 3, approved: 2, denied: 1, unanswered: 0 });
  assert.deepEqual(r.needless, { total: 0, quick: 0, repeat: 0, share: 0 });
  assert.equal(r.groups[0]!.suggestion, null);
  assert.match(renderNeedless(r), /Needless: 0 of 3 answered \(0%\)/);
  l.close();
});

test("the window, the quick threshold and the first answer are honoured; identical calls group by cmdHash when the receipt has one", () => {
  const { ledger: l } = fresh();
  remote(l, { ago: 9 * 86_400, after: 1, summary: "Bash: old" });                         // outside 7 days
  const twice = remote(l, { ago: 500, after: 20, summary: "Bash: make deploy", cmdHash: "h1" });
  l.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalDecision", payload: { nonce: twice, decision: "deny" } }, at(100)); // a later answer changes nothing
  remote(l, { ago: 400, after: 20, summary: "Bash: make deploy  ", cmdHash: "h1" });       // same hash, other spacing
  const r = needlessAsks(l, { days: 7, now: NOW });
  assert.equal(r.asks.total, 2);
  assert.deepEqual([r.groups.length, r.groups[0]!.asks, r.groups[0]!.denied, r.groups[0]!.repeat, r.groups[0]!.quick], [1, 2, 0, 1, 0]);
  assert.equal(needlessAsks(l, { days: 7, now: NOW, quickSeconds: 30 }).needless.quick, 2);
  assert.equal(needlessAsks(l, { days: 10, now: NOW }).asks.total, 3);
  l.close();
});

test("in-session codes are counted from their own receipts and never get a suggestion", () => {
  const { ledger: l } = fresh();
  for (const ago of [300, 200]) {
    const p = l.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalPending", toolName: "Bash", payload: { code: "1234", call: "f".repeat(64), expires_at: new Date(NOW).toISOString() } }, at(ago));
    l.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalApproved", payload: { pending: p.id } }, at(ago - 5));
  }
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalPending", toolName: "Write", payload: { code: "9999", call: "a".repeat(64), expires_at: new Date(NOW).toISOString() } }, at(100));
  const r = needlessAsks(l, { now: NOW });
  assert.deepEqual(r.asks, { total: 3, approved: 2, denied: 0, unanswered: 1 });
  const g = r.groups[0]!;
  assert.deepEqual([g.flow, g.tool, g.needless, g.example, g.suggestion], ["session-code", "Bash", 2, "", null]);
  assert.match(renderNeedless(r), /in-session code; no command text on the receipt/);
  l.close();
});

test("suggestRule: only a whole one-line Bash command; regex characters are escaped and the shell quoting survives a quote", () => {
  assert.equal(suggestRule("Bash", "Bash: curl https://api.example.com/v1?x=1", 7), "opengate policy allow 'curl https://api\\.example\\.com/v1\\?x=1' --for 7d");
  assert.equal(suggestRule("Bash", "Bash: echo 'hi'", 90), "opengate policy allow 'echo '\\''hi'\\''' --for 30d");
  assert.equal(suggestRule("Write", "Write: /tmp/a.txt", 7), null);
  assert.equal(suggestRule("Bash", `Bash: ${"x".repeat(300)}…`, 7), null, "a clipped command cannot be turned into an exact rule");
  assert.equal(suggestRule("Bash", "Bash: curl -H [redacted] https://x.test", 7), null, "a masked command cannot either");
  assert.equal(suggestRule("Bash", "Bash: a\nb", 7), null);
});

test("every string is redacted, and the empty ledger says there is nothing to measure", () => {
  const { ledger: l } = fresh();
  assert.match(renderNeedless(needlessAsks(l, { now: NOW })), /nothing to measure/);
  const value = ["s", "k", "-", "a", "n", "t", "-"].join("") + Buffer.from(`needless-${process.pid}-0123456789abcdefgh`).toString("base64url");
  for (const ago of [50, 40]) remote(l, { ago, after: 1, summary: `Bash: deploy --key ${value}`, reason: `Uses ${value}` });
  const r = needlessAsks(l, { now: NOW });
  const all = JSON.stringify(r) + renderNeedless(r);
  assert.equal(all.includes(value), false);
  assert.equal(r.groups[0]!.needless, 2);
  assert.equal(r.groups[0]!.suggestion, null, "no rule is suggested from a masked command");
  l.close();
});

test("CLI: opengate asks --needless [--json] reads and suggests — and writes no policy file, no receipt", () => {
  const { home, ledger: l } = fresh();
  for (const ago of [600, 500, 400]) remote(l, { ago, after: 2, summary: "Bash: git push origin main", base: Date.now() });
  const before = l.scanAll().length;
  l.close();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX_)/i.test(k)) env[k] = v;
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "asks", ...args], { env: { ...env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" }, encoding: "utf8" as const });
  const text = run("--needless", "--days", "30");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Needless: 3 of 3 answered \(100%\)/);
  assert.match(text.stdout, /suggestion \(your terminal; nothing was written\): opengate policy allow 'git push origin main' --for 30d/);
  const j = JSON.parse(run("--needless", "--days", "30", "--json").stdout) as { needless: { total: number }; groups: Array<{ suggestion: string | null }> };
  assert.equal(j.needless.total, 3);
  assert.equal(run().status, 2, "without --needless: usage");
  assert.equal(run("--needless", "--days", "abc").status, 2);
  assert.equal(existsSync(join(home, "policy.json")), false, "the suggestion was not applied");
  assert.deepEqual(readdirSync(home).filter((f) => /policy/.test(f)), []);
  const after = new Ledger(join(home, "ledger.db"));
  assert.equal(after.scanAll().length, before, "a read-only report leaves no event");
  after.close();
});
