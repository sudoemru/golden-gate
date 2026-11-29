import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { ForgeStore, type Draft } from "./forge.ts";
import { runSkills } from "./skill-forge-cli.ts";
import { rmTree } from "./fs.testkit.ts";

function capture(fn: () => number): { code: number; out: string; err: string } {
  const out: string[] = [], err: string[] = [];
  const lo = console.log, le = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  try { const code = fn(); return { code, out: out.join("\n"), err: err.join("\n") }; } finally { console.log = lo; console.error = le; }
}

test("skills candidates lists pending forge proposals; show reads one; promote/reject point at forge", () => {
  const home = mkdtempSync(join(tmpdir(), "og-unify-"));
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = home;
  try {
    const ledger = new Ledger(join(home, "ledger.db"));
    const draft: Draft = {
      key: "friction:test-step", kind: "friction", name: "retry-test-step", description: "Use when the test step fails",
      markdown: "---\nname: retry-test-step\ndescription: Use when the test step fails\n---\n\nRun it again.\n",
      sessionIds: ["a", "b", "c"], eventIds: [], evidence: "failed in 3 sessions",
    };
    new ForgeStore(ledger).propose([draft], { sessionId: "t" });
    ledger.close();
    const who = { sessionId: "t", cwd: "/p" };

    const list = capture(() => runSkills(["candidates"], who));
    assert.equal(list.code, 0);
    assert.match(list.out, /No skill candidates/);
    assert.match(list.out, /forge:1\s+friction\s+retry-test-step/);

    const show = capture(() => runSkills(["show", "forge:1"], who));
    assert.equal(show.code, 0);
    assert.match(show.out, /retry-test-step/);

    const promote = capture(() => runSkills(["promote", "forge:1", "--to", join(home, "skills")], who));
    assert.equal(promote.code, 2);
    assert.match(promote.err, /opengate forge accept 1/);

    const reject = capture(() => runSkills(["reject", "forge:1"], who));
    assert.equal(reject.code, 2);
    assert.match(reject.err, /opengate forge reject 1/);

    assert.equal(capture(() => runSkills(["show", "forge:99"], who)).code, 1);
  } finally {
    if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev;
    rmTree(home);
  }
});
