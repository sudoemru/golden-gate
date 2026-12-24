/**
 * Team rules: a device can opt out (`team hub rules skip on`). The owner's own publish used to rewrite his own
 * ~/.claude/CLAUDE.md on his next sync (todo 320). Same temp-root fixtures as team-rules.test.ts; nothing touches the real
 * ~/.claude, ~/.codex or ~/.opengate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { world, events, type Person } from "./team-hub.testkit.ts";
import { publishRules, rulesStatus, setOwnerApply, setRulesSkip, sync } from "./team-hub.ts";
import { rulesSkipped, teamRulesSkipFile } from "./team-rules.ts";

const TEXT = "Always answer in Turkish.\nSKIP-MARKER-4410\n";
type Member = Person & { uh: string };
const uhOf = (w: ReturnType<typeof world>, p: Person): string => { const d = join(w.root, `${p.name}-HOME`); mkdirSync(d, { recursive: true }); return d; };
const claude = (m: { uh: string }): string => join(m.uh, ".claude", "CLAUDE.md");
const read = (f: string): string => readFileSync(f, "utf8");
async function team() {
  const w = world();
  const o = await w.owner();
  const ali = await w.join(o, "ali", "member");
  const mem = (p: Person): Member => ({ ...p, uh: uhOf(w, p) });
  return { w, o: mem(o), ali: mem(ali) };
}
const syncAs = (m: Member) => sync(m.ctx, { userHome: m.uh });

test("skip on before the first sync: the owner publishes, his own file is never touched, a member still gets the block", async () => {
  const { w, o, ali } = await team();
  try {
    mkdirSync(join(o.uh, ".claude"), { recursive: true });
    writeFileSync(claude(o), "# Mine\n");
    assert.deepEqual(setRulesSkip(o.ctx, true), { changed: true, skipped: true });
    assert.equal(statSync(teamRulesSkipFile(o.ctx.home)).mode & 0o777, 0o600);
    await publishRules(o.ctx, { text: TEXT });
    const r = await syncAs(o);
    assert.equal(read(claude(o)), "# Mine\n");
    assert.equal(r.rules?.files.length, 0);
    assert.equal(events(o, "RulesApplied").length, 0);
    assert.equal((await rulesStatus(o.ctx, { offline: true, userHome: o.uh })).skipped, true);
    await syncAs(ali);
    assert.ok(read(claude(ali)).includes("SKIP-MARKER-4410"));
  } finally { w.cleanup(); }
});

test("skip on after the block was applied: the next sync takes it out and the file comes back as it was; skip off puts it back", async () => {
  const { w, o } = await team();
  try {
    mkdirSync(join(o.uh, ".claude"), { recursive: true });
    writeFileSync(claude(o), "# Mine\n\nkeep this line\n");
    setOwnerApply(o.ctx, true); // the owner's own device skips team rules unless he opts in (todo 366)
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(o);
    assert.ok(read(claude(o)).includes("SKIP-MARKER-4410"));
    setRulesSkip(o.ctx, true);
    await syncAs(o);
    assert.equal(read(claude(o)), "# Mine\n\nkeep this line\n");
    assert.equal(events(o, "RulesRemoved").length, 1);
    await syncAs(o); // idempotent
    assert.equal(read(claude(o)), "# Mine\n\nkeep this line\n");
    assert.deepEqual(setRulesSkip(o.ctx, false), { changed: true, skipped: false });
    assert.equal(existsSync(teamRulesSkipFile(o.ctx.home)), false);
    await syncAs(o);
    assert.ok(read(claude(o)).includes("SKIP-MARKER-4410"));
    assert.equal(events(o, "RulesApplied").length, 2);
  } finally { w.cleanup(); }
});

test("skip is receipted once per change and is a no-op the second time; the device's other state is untouched", async () => {
  const { w, o } = await team();
  try {
    assert.equal(rulesSkipped(o.ctx.home), false);
    assert.equal(setRulesSkip(o.ctx, false).changed, false);
    setRulesSkip(o.ctx, true);
    assert.equal(setRulesSkip(o.ctx, true).changed, false);
    assert.equal(events(o, "RulesSkipOn").length, 1);
    setRulesSkip(o.ctx, false);
    assert.equal(events(o, "RulesSkipOff").length, 1);
  } finally { w.cleanup(); }
});
