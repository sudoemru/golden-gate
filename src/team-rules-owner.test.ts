/**
 * Team rules on the OWNER's own device (todo 366, decision #589): skipped by default, the owner opts in with
 * `rules owner-apply on`. Members are unaffected. Temp-root fixtures only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { world, events, type Person } from "./team-hub.testkit.ts";
import { publishRules, rulesSkipReason, rulesStatus, setOwnerApply, setRulesSkip, sync } from "./team-hub.ts";
import { ownerAppliesRules, teamRulesOwnerApplyFile } from "./team-rules.ts";

const TEXT = "Always answer in Turkish.\nOWNER-MARKER-3660\n";
type Member = Person & { uh: string };
const claude = (m: { uh: string }): string => join(m.uh, ".claude", "CLAUDE.md");
const read = (f: string): string => readFileSync(f, "utf8");
async function team() {
  const w = world();
  const o = await w.owner();
  const ali = await w.join(o, "ali", "member");
  const mem = (p: Person): Member => { const d = join(w.root, `${p.name}-HOME`); mkdirSync(d, { recursive: true }); return { ...p, uh: d }; };
  return { w, o: mem(o), ali: mem(ali) };
}
const syncAs = (m: Member) => sync(m.ctx, { userHome: m.uh });

test("owner device skips by default: his own CLAUDE.md is untouched, the member still gets the block", async () => {
  const { w, o, ali } = await team();
  try {
    mkdirSync(join(o.uh, ".claude"), { recursive: true });
    writeFileSync(claude(o), "# Mine\n");
    assert.equal(rulesSkipReason(o.ctx), "owner-default");
    await publishRules(o.ctx, { text: TEXT });
    const r = await syncAs(o);
    assert.equal(read(claude(o)), "# Mine\n");
    assert.equal(r.rules?.files.length, 0);
    assert.equal(events(o, "RulesApplied").length, 0);
    const st = await rulesStatus(o.ctx, { offline: true, userHome: o.uh });
    assert.equal(st.skipped, true);
    assert.equal(st.skipReason, "owner-default");
    assert.equal(rulesSkipReason(ali.ctx), null);
    await syncAs(ali);
    assert.ok(read(claude(ali)).includes("OWNER-MARKER-3660"));
  } finally { w.cleanup(); }
});

test("owner-apply on takes the rules on his own device; off takes them out again, file back as it was", async () => {
  const { w, o } = await team();
  try {
    mkdirSync(join(o.uh, ".claude"), { recursive: true });
    writeFileSync(claude(o), "# Mine\n\nkeep\n");
    await publishRules(o.ctx, { text: TEXT });
    assert.deepEqual(setOwnerApply(o.ctx, true), { changed: true, ownerApplies: true });
    assert.equal(statSync(teamRulesOwnerApplyFile(o.ctx.home)).mode & 0o777, 0o600);
    assert.equal(rulesSkipReason(o.ctx), null);
    await syncAs(o);
    assert.ok(read(claude(o)).includes("OWNER-MARKER-3660"));
    assert.equal(events(o, "RulesApplied").length, 1);
    assert.deepEqual(setOwnerApply(o.ctx, false), { changed: true, ownerApplies: false });
    await syncAs(o);
    assert.equal(read(claude(o)), "# Mine\n\nkeep\n");
    assert.equal(events(o, "RulesRemoved").length, 1);
    assert.equal(existsSync(teamRulesOwnerApplyFile(o.ctx.home)), false);
  } finally { w.cleanup(); }
});

test("migration: an owner whose block was applied before this default loses it on the next sync (opt in to keep it)", async () => {
  const { w, o } = await team();
  try {
    mkdirSync(join(o.uh, ".claude"), { recursive: true });
    writeFileSync(claude(o), "# Mine\n");
    await publishRules(o.ctx, { text: TEXT });
    setOwnerApply(o.ctx, true);
    await syncAs(o);
    assert.ok(read(claude(o)).includes("OWNER-MARKER-3660"));
    setOwnerApply(o.ctx, false); // = the state of an old install after upgrading: no opt-in file
    await syncAs(o);
    assert.equal(read(claude(o)), "# Mine\n");
  } finally { w.cleanup(); }
});

test("a device-level skip still wins over the owner's opt-in; opt-in is receipted once per change and owner-only", async () => {
  const { w, o, ali } = await team();
  try {
    await publishRules(o.ctx, { text: TEXT });
    setOwnerApply(o.ctx, true);
    assert.equal(setOwnerApply(o.ctx, true).changed, false);
    setRulesSkip(o.ctx, true);
    assert.equal(rulesSkipReason(o.ctx), "device");
    await syncAs(o);
    assert.equal(existsSync(claude(o)), false);
    assert.equal(events(o, "RulesOwnerApplyOn").length, 1);
    assert.equal(ownerAppliesRules(o.ctx.home), true);
    assert.throws(() => setOwnerApply(ali.ctx, true), /only the owner/);
    assert.equal(ownerAppliesRules(ali.ctx.home), false);
  } finally { w.cleanup(); }
});
