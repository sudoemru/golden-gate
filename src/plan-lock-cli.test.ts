import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const cli = join(import.meta.dirname, "cli.ts");

test("`policy prune`: the dry run prints a plan hash, a stale --expect-plan exits 2 and writes nothing, the matching one applies and the receipt carries it", () => {
  const home = mkdtempSync(join(tmpdir(), "og-planlock-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    const path = join(og, "policy.json");
    const write = (n: number) => writeFileSync(path, JSON.stringify({ version: 1, default: "allow", rules: DEFAULT_POLICY.rules.slice(0, n) }), { mode: 0o600 });
    const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...process.env, HOME: home, OPENGATE_HOME: og }, cwd: home, encoding: "utf8" });
    write(2);
    const dry = run("policy", "prune");
    assert.equal(dry.status, 0, dry.stderr);
    const hash = /^plan ([0-9a-f]{12}) — apply with: opengate policy prune --apply --expect-plan \1$/m.exec(dry.stdout)?.[1];
    assert.ok(hash, dry.stdout);

    write(3); // the state moves between preview and apply
    const before = readFileSync(path, "utf8");
    const stale = run("policy", "prune", "--apply", "--expect-plan", hash);
    assert.equal(stale.status, 2);
    assert.match(stale.stderr, new RegExp(`expected ${hash}`));
    assert.match(stale.stderr, /preview again/i);
    assert.equal(readFileSync(path, "utf8"), before, "nothing written");

    const fresh = /^plan ([0-9a-f]{12}) /m.exec(run("policy", "prune").stdout)![1]!;
    const ok = run("policy", "prune", "--apply", "--expect-plan", fresh);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`plan ${fresh}`));
    const ledger = new Ledger(join(og, "ledger.db"));
    const receipt = ledger.recent(5).find((e) => e.eventType === "PolicyPruned");
    ledger.close();
    assert.equal((JSON.parse(receipt!.payload!) as { plan: string }).plan, fresh);

    write(2); // without the flag it still applies, and says which plan it applied
    const bare = run("policy", "prune", "--apply");
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /^plan [0-9a-f]{12} \(applied\)$/m);
  } finally {
    rmTree(home);
  }
});

test("`fact rescope` and `fact recite`: dry run prints the hash, a wrong --expect-plan exits 2", () => {
  const home = mkdtempSync(join(tmpdir(), "og-planlock-fact-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    const ledger = new Ledger(join(og, "ledger.db"));
    const e = ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" } }, cwd: "/repo" });
    new MemoryStore(ledger).add({ kind: "fact", content: "x", scope: "/repo/.claude/worktrees/a1", confidence: 0.5, sourceEventIds: [e.id] });
    ledger.close();
    const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...process.env, HOME: home, OPENGATE_HOME: og }, cwd: home, encoding: "utf8" });
    const dry = run("fact", "rescope");
    assert.equal(dry.status, 0, dry.stderr);
    const hash = /^plan ([0-9a-f]{12}) — apply with: opengate fact rescope --apply --expect-plan \1$/m.exec(dry.stdout)?.[1];
    assert.ok(hash, dry.stdout);
    const bad = run("fact", "rescope", "--apply", "--expect-plan", "000000000000");
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, new RegExp(`now ${hash}`));
    const ok = run("fact", "rescope", "--apply", "--expect-plan", hash);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`plan ${hash}`));
    const bad2 = run("fact", "recite", "--apply", "--expect-plan", "000000000000");
    assert.equal(bad2.status, 2);
    assert.match(bad2.stderr, /preview again/i);
  } finally {
    rmTree(home);
  }
});
