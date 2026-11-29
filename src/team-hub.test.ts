import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { FolderHub } from "./sync-hub.ts";
import { decideLayered, loadPolicy } from "./policy.ts";
import { route } from "./panel.ts";
import { rmTree } from "./fs.testkit.ts";
import { teamPolicyFile } from "./team-policy-layer.ts";
import { world, hubText, events, POLICY, call, type Person } from "./team-hub.testkit.ts";
import {
  _publishForTests, answerApproval, createInvite, createTeam, joinTeam, loadState, openTeam, pendingAsks, publishPolicy, readView,
  requestApproval, resolve, revokeMember, sync, teamApprover, waitForApproval, _loadKeysForTests, type Ctx, type TeamRole,
} from "./team-hub.ts";

test("invite -> join -> admit: roles and roster agree on every device; the hub holds no plaintext secrets", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    await sync(o.ctx); await sync(ali.ctx);
    for (const p of [o, ali, mert]) {
      const st = await loadState(p.ctx);
      assert.deepEqual(st.members.map((m) => `${m.name}:${m.role}`).sort(), ["ali:approver", "mert:member", "olga:owner"]);
      assert.equal(st.epoch, 1);
    }
    await requestApproval(mert.ctx, { toolName: "Bash", summary: "SECRET-SUMMARY-TEXT deploy" });
    assert.ok(!hubText(w.hubDir).includes("SECRET-SUMMARY-TEXT"), "ask text must be sealed");
    assert.ok(!hubText(w.hubDir).includes("deploy-prod"));
    assert.equal(events(o, "TeamMemberJoined").length, 2);
  } finally { w.cleanup(); }
});

test("invite: single use, expiry, tampered code, wrong role is not claimable", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const code = createInvite(o.ctx, { role: "member" });
    const a = w.mk("anna"); const b = w.mk("bora");
    const ja = await joinTeam(a.home, a.ledger, code, { name: "anna", hubImpl: w.hub(), now: w.now });
    const jb = await joinTeam(b.home, b.ledger, code, { name: "bora", hubImpl: w.hub(), now: w.now });
    const r = await sync(o.ctx);
    assert.deepEqual(r.admitted.length, 1, "second use of the same code is refused");
    assert.equal(r.joinsRefused, 1);
    await sync(ja); await sync(jb);
    // a flipped byte in the code
    const bad = code.slice(0, 40) + (code[40] === "A" ? "B" : "A") + code.slice(41);
    await assert.rejects(joinTeam(w.mk("x").home, w.mk("x2").ledger, bad, { name: "x", hubImpl: w.hub(), now: w.now }), /invite|garbled|signature/);
    // expiry
    const old = createInvite(o.ctx, { role: "member", ttlHours: 1 });
    w.tick(2 * 3_600_000);
    const c = w.mk("cem");
    await assert.rejects(joinTeam(c.home, c.ledger, old, { name: "cem", hubImpl: w.hub(), now: w.now }), /expired/);
    a.ledger.close(); b.ledger.close(); c.ledger.close();
  } finally { w.cleanup(); }
});

test("team policy: owner-signed, applied on every device with a PolicyChanged receipt, enforced above local policy", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    const pub = await publishPolicy(o.ctx, POLICY);
    assert.equal(pub.version, 1);
    for (const p of [o, ali, mert]) {
      const r = await sync(p.ctx);
      assert.equal(r.policyApplied?.version, 1);
      const rc = events(p, "PolicyChanged").filter((e) => e.via === "team-hub");
      assert.equal(rc.length, 1, `${p.name}: one PolicyChanged receipt`);
      assert.equal(rc[0]!.version, 1);
      assert.equal(call(p, "deploy-prod now").action, "deny");
      assert.equal(call(p, "ls").action, "allow");
    }
    // the owner sees who runs which version
    await sync(o.ctx);
    const v = readView(o.home) as { policy: { version: number; appliedBy: string[] } };
    assert.deepEqual([...v.policy.appliedBy].sort(), ["ali", "mert", "olga"]);
    // a member cannot publish; a forged policy record from a member is refused
    await assert.rejects(publishPolicy(mert.ctx, POLICY), /only the owner/);
    const st0 = await loadState(mert.ctx);
    await _publishForTests(mert.ctx, "policy", { body: { teamId: mert.ctx.cfg.teamId, version: 9, policy: { version: 1, default: "allow", rules: [] }, ts: "x" }, sig: "AAAA" }, { epoch: st0.epoch });
    const r = await sync(ali.ctx);
    assert.equal(r.policyApplied, null);
    assert.ok((r.refused["not-owner"] ?? 0) >= 1);
    assert.equal(call(ali, "deploy-prod").action, "deny");
  } finally { w.cleanup(); }
});

test("tighten-only: a local allow cannot loosen the team policy; a local deny still tightens; an edited signed copy asks", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const mert = await w.join(o, "mert", "member");
    await publishPolicy(o.ctx, POLICY);
    await sync(mert.ctx);
    const loose = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy-prod" }, action: "allow" }] };
    assert.equal(call(mert, "deploy-prod x", loose).action, "deny", "local allow loses to team deny");
    const tight = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "make clean" }, action: "deny", reason: "local" }] };
    assert.equal(call(mert, "make clean", tight).action, "deny", "local deny still applies where the team allows");
    assert.equal(call(mert, "deploy-prod", tight).action, "deny");
    // tamper with the stored copy: the owner signature no longer verifies -> fail closed (ask), not open
    const f = teamPolicyFile(mert.home);
    const signed = JSON.parse(readFileSync(f, "utf8"));
    signed.body.policy.rules = [];
    writeFileSync(f, JSON.stringify(signed));
    assert.equal(call(mert, "deploy-prod", loose).action, "ask");
    // re-publishing repairs the copy
    await publishPolicy(o.ctx, POLICY);
    const r = await sync(mert.ctx);
    assert.equal(r.policyApplied?.version, 2, "a fresh owner-signed version repairs the broken copy");
    assert.equal(call(mert, "deploy-prod", loose).action, "deny");
  } finally { w.cleanup(); }
});

test("cross-member approval: member asks, approver answers from their own device, requester resolves; own ask and non-approver refused", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    const { requestId, needed } = await requestApproval(mert.ctx, { toolName: "Bash", summary: "deploy-prod --force", ruleId: "ask-deploy" });
    assert.equal(needed, 1);
    const pend = pendingAsks(await loadState(ali.ctx), ali.ctx.id.fingerprint, w.now().getTime());
    assert.equal(pend.length, 1);
    assert.equal(pend[0]!.requester.name, "mert");
    await assert.rejects(answerApproval(mert.ctx, requestId, true), /approver role/);
    // a member-role device forges an approval record anyway
    const st = await loadState(mert.ctx);
    await _publishForTests(mert.ctx, "appr", { requestId, askHash: st.asks[0]!.hash, approved: true, ts: w.now().toISOString() }, { epoch: st.epoch });
    assert.equal(resolve(await loadState(ali.ctx), requestId, w.now().getTime())!.state, "pending");
    w.tick(42_000);
    const res = await answerApproval(ali.ctx, requestId, true);
    assert.equal(res.state, "approved");
    assert.equal(res.latencyMs, 42_000);
    const mine = await waitForApproval(mert.ctx, requestId, { timeoutMs: 1000, pollMs: 10 });
    assert.deepEqual(mine.approvals, ["ali"]);
    assert.equal(events(mert, "TeamApprovalResolved").length, 1);
    assert.equal(events(ali, "TeamApprovalSigned").length, 1);
    // the requester cannot approve themself even as approver (owner asks, owner answers)
    const own = await requestApproval(o.ctx, { toolName: "Bash", summary: "x" });
    await assert.rejects(answerApproval(o.ctx, own.requestId, true), /your own/);
    await sync(mert.ctx);
    const view = readView(mert.home) as { approvals: { approved: number; latency: { n: number; p50Ms: number } } };
    assert.equal(view.approvals.approved, 1);
    assert.equal(view.approvals.latency.p50Ms, 42_000);
  } finally { w.cleanup(); }
});

test("quorum 2-of-N for a flagged rule; a deny wins; unflagged rules need one", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const ayse = await w.join(o, "ayse", "approver");
    const mert = await w.join(o, "mert", "member");
    await publishPolicy(o.ctx, POLICY, { default: 1, rules: { "prod-deploy": 2 } });
    for (const p of [ali, ayse, mert]) await sync(p.ctx);
    const a = await requestApproval(mert.ctx, { toolName: "Bash", summary: "deploy", ruleId: "prod-deploy" });
    assert.equal(a.needed, 2);
    assert.equal((await answerApproval(ali.ctx, a.requestId, true)).state, "pending");
    assert.equal((await answerApproval(ali.ctx, a.requestId, true)).state, "pending", "the same approver twice is one");
    const done = await answerApproval(ayse.ctx, a.requestId, true);
    assert.equal(done.state, "approved");
    assert.deepEqual([...done.approvals].sort(), ["ali", "ayse"]);
    const b = await requestApproval(mert.ctx, { toolName: "Bash", summary: "deploy again", ruleId: "prod-deploy" });
    await answerApproval(ali.ctx, b.requestId, true);
    const den = await answerApproval(ayse.ctx, b.requestId, false);
    assert.equal(den.state, "denied");
    assert.equal(den.deniedBy, "ayse");
    // the owner is an approver too, and answering must not trip the owner-log checks
    const own = await answerApproval(o.ctx, b.requestId, true);
    assert.equal(own.state, "denied");
    assert.deepEqual((await loadState(mert.ctx)).refused, [], "nothing refused in a healthy team");
    const c = await requestApproval(mert.ctx, { toolName: "Bash", summary: "plain", ruleId: "other" });
    assert.equal(c.needed, 1);
    // 2-of-N with a single eligible approver cannot be met: say so instead of waiting forever
    await revokeMember(o.ctx, "ayse");
    await revokeMember(o.ctx, "ali");
    await sync(mert.ctx);
    const d = await requestApproval(mert.ctx, { toolName: "Bash", summary: "x", ruleId: "prod-deploy" });
    assert.equal(resolve(await loadState(mert.ctx), d.requestId, w.now().getTime())!.state, "unsatisfiable");
  } finally { w.cleanup(); }
});

test("revoke + re-key: the revoked device keeps epoch 1 only, cannot read epoch 2, and its later records are refused", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    const ask = await requestApproval(mert.ctx, { toolName: "Bash", summary: "before revoke" });
    await answerApproval(ali.ctx, ask.requestId, true);
    const rv = await revokeMember(o.ctx, "ali");
    assert.equal(rv.epoch, 2);
    assert.equal(resolve(await loadState(mert.ctx), ask.requestId, w.now().getTime())!.state, "approved", "an approval given before the cutoff stays valid history");
    const rs = await sync(mert.ctx);
    assert.deepEqual(rs.keysHeld, [1, 2]);
    assert.equal(rs.epoch, 2);
    await publishPolicy(o.ctx, POLICY);
    // ali is out: the new policy and the new asks are unreadable to her
    const ra = await sync(ali.ctx);
    assert.deepEqual(ra.keysHeld, [1]);
    assert.equal(ra.policyApplied, null);
    assert.equal(call(ali, "deploy-prod").action, "allow", "no team policy reached the revoked device");
    // a new ask after the revocation; ali (still holding the key) cannot count
    const ask2 = await requestApproval(mert.ctx, { toolName: "Bash", summary: "after revoke" });
    const aliSt = await loadState(ali.ctx);
    await _publishForTests(ali.ctx, "appr", { requestId: ask2.requestId, askHash: "x", approved: true, ts: w.now().toISOString() }, { epoch: 1 });
    const st = await loadState(mert.ctx);
    assert.equal(resolve(st, ask2.requestId, w.now().getTime())!.state, "pending");
    assert.ok(st.refused.some((r) => r.reason === "revoked"), "ali's post-revocation record is refused");
    assert.ok(aliSt.members.length >= 0);
    assert.deepEqual(st.members.map((m) => m.name).sort(), ["mert", "olga"]);
    assert.equal(st.revoked[0]!.name, "ali");
    assert.equal(events(o, "TeamKeyRotated").length, 1);
    // the owner cannot be revoked, members cannot revoke
    await assert.rejects(revokeMember(o.ctx, "olga"), /no member|owner/);
    await assert.rejects(revokeMember(mert.ctx, "olga"), /only the owner/);
  } finally { w.cleanup(); }
});

test("forged approvals: tampered bytes, outsider key, impersonated author, replay on another ask, withheld owner log", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    const a1 = await requestApproval(mert.ctx, { toolName: "Bash", summary: "one" });
    const a2 = await requestApproval(mert.ctx, { toolName: "Bash", summary: "two" });
    await answerApproval(ali.ctx, a1.requestId, true);
    const now = w.now().getTime();
    // (1) a byte flipped in ali's approval record by the hub
    const dev = readdirSync(w.hubDir).find((d) => d === ali.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8))!;
    const files = readdirSync(join(w.hubDir, dev)).filter((f) => f.endsWith(".ogr")).sort((x, y) => parseInt(y) - parseInt(x));
    const path = join(w.hubDir, dev, files[0]!);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(rec.kind, "appr");
    const flipped = { ...rec, sealed: rec.sealed.slice(0, -4) + (rec.sealed.endsWith("AAAA") ? "BBBB" : "AAAA") };
    writeFileSync(path, JSON.stringify(flipped));
    let st = await loadState(mert.ctx);
    assert.equal(resolve(st, a1.requestId, now)!.state, "pending");
    assert.ok(st.refused.some((r) => r.reason === "bad-signature"));
    writeFileSync(path, JSON.stringify(rec)); // hub heals
    assert.equal(resolve(await loadState(mert.ctx), a1.requestId, now)!.state, "approved");
    // (2) a replay of that approval on the other ask: bound to the ask hash, counts for nothing
    const body = { requestId: a2.requestId, askHash: (await loadState(mert.ctx)).asks[0]!.hash, approved: true, ts: w.now().toISOString() };
    await _publishForTests(ali.ctx, "appr", body, { epoch: 1 });
    st = await loadState(mert.ctx);
    assert.equal(resolve(st, a2.requestId, now)!.state, "pending");
    assert.ok(st.refused.some((r) => r.reason === "ask-mismatch"));
    // (3) an outsider with their own keys and even the team key writes an approval
    const evil = w.mk("evil");
    const code = createInvite(o.ctx, { role: "approver" });
    const ctx = await joinTeam(evil.home, evil.ledger, code, { name: "evil", hubImpl: w.hub(), now: w.now }); // never admitted: owner does not sync
    const keys = _loadKeysForTests(mert.home);
    writeFileSync(join(evil.home, "team-hub", "keys.json"), JSON.stringify({ 1: keys.get(1)!.toString("base64") }));
    const real = (await loadState(mert.ctx)).asks.find((x) => x.requestId === a2.requestId)!;
    await _publishForTests(ctx, "appr", { requestId: a2.requestId, askHash: real.hash, approved: true, ts: w.now().toISOString() }, { epoch: 1 });
    st = await loadState(mert.ctx);
    assert.equal(resolve(st, a2.requestId, now)!.state, "pending");
    assert.ok(st.refused.some((r) => r.reason === "unknown-author"));
    // (4) the same record, claiming ali's author id, sits in the wrong directory: dropped, not counted
    const forgedRec = JSON.parse(readFileSync(join(w.hubDir, ctx.id.fingerprint.replaceAll(":", "").slice(0, 8), "2.ogr"), "utf8"));
    forgedRec.author = ali.ctx.id.fingerprint;
    mkdirSync(join(w.hubDir, "ffffffff"), { recursive: true });
    writeFileSync(join(w.hubDir, "ffffffff", "1.ogr"), JSON.stringify(forgedRec));
    assert.equal(resolve(await loadState(mert.ctx), a2.requestId, now)!.state, "pending");
    evil.ledger.close();
  } finally { w.cleanup(); }
});

test("a hole in the owner log (withheld revoke) is reported, not silently skipped", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    await w.join(o, "mert", "member");
    const odev = o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(w.hubDir, odev, "2.ogr"));
    const st = await loadState(ali.ctx);
    assert.ok(st.gaps.some((g) => /hole/.test(g)), "gap reported");
  } finally { w.cleanup(); }
});

test("teamApprover: the gate's Approver interface over the team", async () => {
  const w = world();
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    const approver = teamApprover(mert.ctx, { timeoutMs: 5000, pollMs: 20 });
    assert.equal(approver.available(), true);
    const pending = approver.ask({ toolName: "Bash", summary: "rm build/", reason: "ask rule" });
    for (let i = 0; i < 100; i++) {
      const p = pendingAsks(await loadState(ali.ctx), ali.ctx.id.fingerprint, w.now().getTime());
      if (p.length) { await answerApproval(ali.ctx, p[0]!.requestId, true); break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    const out = await pending;
    assert.equal(out.approved, true);
    assert.equal(out.via, "team-hub");
  } finally { w.cleanup(); }
});

test("panel: /api/team-hub serves the cached, decrypted team view (members, devices, last sync, pending, stats)", async () => {
  const w = world();
  const prev = process.env.OPENGATE_HOME;
  try {
    const o = await w.owner();
    const ali = await w.join(o, "ali", "approver");
    const mert = await w.join(o, "mert", "member");
    o.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: {} });
    await sync(o.ctx, { stats: true });
    await sync(ali.ctx, { stats: true });
    await requestApproval(mert.ctx, { toolName: "Bash", summary: "ship it" });
    await sync(o.ctx);
    process.env.OPENGATE_HOME = o.home;
    const r = route("/api/team-hub", new URLSearchParams(), o.ledger);
    assert.equal(r.status, 200);
    const body = r.body as { members: Array<{ name: string; role: string; lastSeen: string | null; events7d: number | null }>; pending: Array<{ requester: string }>; totals: { events7d: number }; team: { epoch: number } };
    assert.deepEqual(body.members.map((m) => m.name).sort(), ["ali", "mert", "olga"]);
    assert.ok(body.members.find((m) => m.name === "ali")!.lastSeen);
    assert.equal(body.pending.length, 1);
    assert.equal(body.pending[0]!.requester, "mert");
    assert.ok(body.totals.events7d >= 1);
    assert.equal(body.team.epoch, 1);
    assert.ok(!JSON.stringify(body).includes("-----BEGIN"), "no key material in the view");
  } finally {
    if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev;
    w.cleanup();
  }
});

test("a home that never joined a team is untouched: no teamLayer, same verdicts", () => {
  const home = mkdtempSync(join(tmpdir(), "og-teamhub-none-"));
  try {
    const pol = loadPolicy({ home });
    assert.equal(pol.teamLayer, undefined);
    assert.throws(() => openTeam(home, new Ledger(join(home, "l.db"))), /not in a team/);
  } finally { rmTree(home); }
});
