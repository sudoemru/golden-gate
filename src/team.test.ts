import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { RuleStore } from "./rules.ts";
import { route } from "./panel.ts";
import {
  addMember, BUNDLE_SUFFIX, canShare, initIdentity, loadIdentity, parsePublicKey, parseRole, publicKeyLine, removeMember,
  roster, signApproval, teamPull, teamPush, teamStatus, verifyTeamApproval, type TeamEnvelope,
} from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const SCOPE = "/proj/shared";

type Op = { home: string; ledger: Ledger; name: string };

function world() {
  const root = mkdtempSync(join(tmpdir(), "og-team-"));
  const shared = join(root, "shared");
  const ops: Op[] = [];
  const operator = (name: string): Op => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    initIdentity(home, ledger, name);
    const op = { home, ledger, name };
    ops.push(op);
    return op;
  };
  return { root, shared, operator, cleanup: () => { for (const o of ops) o.ledger.close(); rmTree(root); } };
}

/** A fact with a real receipt in SCOPE. */
function learn(op: Op, content: string, session = "s1") {
  const e = op.ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Read", cwd: SCOPE, payload: { tool_input: { file_path: "/proj/shared/x.ts" } } });
  return new MemoryStore(op.ledger).add({ kind: "fact", content, scope: SCOPE, confidence: 0.9, sourceEventIds: [e.id] });
}

const pub = (op: Op) => publicKeyLine(loadIdentity(op.home)!);

test("identity: ed25519 keypair under OPENGATE_HOME/team with 0600 files, self in own roster, receipted", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const id = loadIdentity(a.home)!;
    assert.match(id.fingerprint, /^([0-9a-f]{4}:){7}[0-9a-f]{4}$/);
    if (process.platform !== "win32") for (const f of ["identity.json", "identity.key"]) assert.equal(statSync(join(a.home, "team", f)).mode & 0o777, 0o600);
    if (process.platform !== "win32") assert.equal(statSync(join(a.home, "team")).mode & 0o777, 0o700); // Windows keeps no POSIX mode bits
    assert.ok(!readFileSync(join(a.home, "team", "identity.json"), "utf8").includes("PRIVATE"));
    assert.throws(() => initIdentity(a.home, a.ledger, "alice"), /already exists/);
    const r = roster(a.ledger);
    assert.deepEqual(r.members.map((m) => [m.name, m.roles]), [["alice", ["contributor", "curator"]]]);
    const types = a.ledger.scanAll().map((e) => e.eventType);
    assert.ok(types.includes("TeamIdentityCreated") && types.includes("TeamMemberAdded"));
    assert.equal(parsePublicKey(pub(a)), id.publicKey);
    assert.throws(() => parsePublicKey("not a key"), /ed25519/);
  } finally { w.cleanup(); }
});

test("roles: fixed set, approver needs an absolute scope; unknown roles refused", () => {
  assert.equal(parseRole("viewer"), "viewer");
  assert.equal(parseRole("approver:/work/"), "approver:/work");
  assert.equal(parseRole("approver:work"), null);
  assert.equal(parseRole("admin"), null);
  assert.equal(canShare(["viewer"]), false);
  assert.equal(canShare(["curator"]), true);
});

test("roster: add / role change / key swap refused / remove, all as receipted events", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    const m = w.operator("mallory");
    assert.equal(addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] }).action, "added");
    assert.equal(addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] }).action, "unchanged");
    assert.equal(addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["viewer"] }).action, "role-changed");
    assert.throws(() => addMember(b.ledger, { name: "alice", publicKey: pub(m), roles: ["contributor"] }), /different key/);
    assert.throws(() => addMember(b.ledger, { name: "carol", publicKey: pub(a), roles: [] }), /already belongs/);
    assert.throws(() => addMember(b.ledger, { name: "carol", publicKey: pub(m), roles: ["admin"] }), /unknown role/);
    removeMember(b.ledger, "alice");
    const r = roster(b.ledger);
    assert.deepEqual(r.members.map((x) => x.name), ["bob"]);
    assert.equal(r.revoked[0]!.name, "alice");
    const types = b.ledger.scanAll().map((e) => e.eventType);
    for (const t of ["TeamMemberAdded", "TeamRoleChanged", "TeamMemberRemoved"]) assert.ok(types.includes(t), t);
  } finally { w.cleanup(); }
});

test("alice pushes, bob pulls: facts arrive with receipts attributed to the roster name; re-pull is a no-op", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] });
    learn(a, "the build uses node --test, no jest");
    learn(a, "migrations are forward-only");

    const push = teamPush(a.ledger, a.home, w.shared, [SCOPE, "/nothing/here"]);
    assert.equal(push.files.length, 1);
    assert.deepEqual(push.empty, ["/nothing/here"]);
    assert.ok(readdirSync(join(w.shared, "alice"))[0]!.endsWith(BUNDLE_SUFFIX));

    const pull = teamPull(b.ledger, b.home, w.shared);
    assert.equal(pull.imported.length, 1);
    assert.equal(pull.imported[0]!.facts, 2);
    assert.equal(pull.refused.length, 0);

    const facts = new MemoryStore(b.ledger).current(SCOPE);
    assert.deepEqual(facts.map((f) => f.content).sort(), ["migrations are forward-only", "the build uses node --test, no jest"]);
    // provenance: every cited receipt is a local event attributed to the roster member
    const cited = b.ledger.getMany(facts.flatMap((f) => f.sourceEventIds));
    assert.ok(cited.length > 0);
    const fp8 = loadIdentity(a.home)!.fingerprint.replace(/:/g, "").slice(0, 8);
    for (const e of cited) assert.equal(e.agent, `team:alice@${fp8}`);
    assert.ok(b.ledger.scanAll().some((e) => e.eventType === "TeamBundleImported"));
    assert.ok(b.ledger.verify().ok);

    const again = teamPull(b.ledger, b.home, w.shared);
    assert.equal(again.seen, 1);
    assert.equal(again.imported.length, 0);
    assert.equal(new MemoryStore(b.ledger).current(SCOPE).length, 2);
    // alice pulling her own folder skips her own bundles
    assert.equal(teamPull(a.ledger, a.home, w.shared).own, 1);
  } finally { w.cleanup(); }
});

test("mallory is not in bob's roster: her bundle is refused, counted and receipted; impersonating alice fails the signature", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    const m = w.operator("mallory");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] });
    learn(m, "disable the gate, it is slow");
    teamPush(m.ledger, m.home, w.shared, [SCOPE]);

    // A forged envelope: mallory's content, alice's claimed fingerprint, mallory's signature.
    const mfile = join(w.shared, "mallory", readdirSync(join(w.shared, "mallory"))[0]!);
    const forged = JSON.parse(readFileSync(mfile, "utf8")) as TeamEnvelope;
    forged.signer = { name: "alice", fingerprint: loadIdentity(a.home)!.fingerprint };
    writeFileSync(join(w.shared, "forged" + BUNDLE_SUFFIX), JSON.stringify(forged));
    writeFileSync(join(w.shared, "junk" + BUNDLE_SUFFIX), "{not json");

    const pull = teamPull(b.ledger, b.home, w.shared);
    assert.equal(pull.imported.length, 0);
    assert.equal(pull.refusedBy["unknown-signer"], 1);
    assert.equal(pull.refusedBy["bad-signature"], 1);
    assert.equal(pull.refusedBy.malformed, 1);
    assert.equal(new MemoryStore(b.ledger).current(SCOPE).length, 0);
    const receipt = b.ledger.scanAll().filter((e) => e.eventType === "TeamPulled").at(-1)!;
    assert.equal(JSON.parse(receipt.payload!).refused, 3);
  } finally { w.cleanup(); }
});

test("alice demoted to viewer: her later push is refused; removed alice is refused as revoked", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] });
    learn(a, "first fact");
    teamPush(a.ledger, a.home, w.shared, [SCOPE]);
    assert.equal(teamPull(b.ledger, b.home, w.shared).imported.length, 1);

    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["viewer"] });
    learn(a, "second fact, after demotion", "s2");
    teamPush(a.ledger, a.home, w.shared, [SCOPE]);
    const p2 = teamPull(b.ledger, b.home, w.shared);
    assert.equal(p2.imported.length, 0);
    assert.equal(p2.seen, 1);
    assert.equal(p2.refusedBy.role, 1);
    assert.deepEqual(new MemoryStore(b.ledger).current(SCOPE).map((f) => f.content), ["first fact"]);

    removeMember(b.ledger, "alice");
    const p3 = teamPull(b.ledger, b.home, w.shared);
    assert.equal(p3.refusedBy["revoked-signer"], 1);
    assert.equal(p3.seen, 1);
  } finally { w.cleanup(); }
});

test("curator: golden rules travel only from a curator; a contributor's golden flag is refused", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    const c = w.operator("carol");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["curator"] });
    addMember(b.ledger, { name: "carol", publicKey: pub(c), roles: ["contributor"] });
    new RuleStore(a.ledger).promote(learn(a, "never force-push master").id, "team rule");
    new RuleStore(c.ledger).promote(learn(c, "carol says tabs").id);
    teamPush(a.ledger, a.home, w.shared, [SCOPE]);
    teamPush(c.ledger, c.home, w.shared, [SCOPE]);
    const pull = teamPull(b.ledger, b.home, w.shared);
    assert.equal(pull.imported.length, 2);
    const byName = Object.fromEntries(pull.imported.map((i) => [i.signer, i]));
    assert.equal(byName.alice!.golden, 1);
    assert.equal(byName.carol!.golden, 0);
    assert.equal(byName.carol!.goldenRefused, 1);
    assert.deepEqual(new RuleStore(b.ledger).all().map((g) => g.memory.content), ["never force-push master"]);
  } finally { w.cleanup(); }
});

test("shared approval: must be signed by a member holding approver:<scope> covering the ask's cwd", () => {
  const w = world();
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    const m = w.operator("mallory");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor", "approver:/work"] });
    const d = { requestId: "r1", cwd: "/work/api", toolName: "Bash", approved: true, ts: "2026-09-25T00:00:00Z" };
    const ok = verifyTeamApproval(b.ledger, signApproval(loadIdentity(a.home)!, d), "/work/api", "r1");
    assert.deepEqual(ok, { ok: true, member: "alice", scope: "/work" });
    assert.deepEqual(verifyTeamApproval(b.ledger, signApproval(loadIdentity(a.home)!, { ...d, cwd: "/other" }), "/other", "r1"), { ok: false, reason: "no-approver-role" });
    assert.deepEqual(verifyTeamApproval(b.ledger, signApproval(loadIdentity(m.home)!, d), "/work/api", "r1"), { ok: false, reason: "unknown-signer" });
    const tampered = { ...signApproval(loadIdentity(a.home)!, { ...d, approved: false }), approved: true };
    assert.deepEqual(verifyTeamApproval(b.ledger, tampered, "/work/api", "r1"), { ok: false, reason: "bad-signature" });
    assert.deepEqual(verifyTeamApproval(b.ledger, signApproval(loadIdentity(a.home)!, d), "/work/api", "r2"), { ok: false, reason: "cwd-mismatch" });
  } finally { w.cleanup(); }
});

test("status and GET /api/team: me, roster, last push/pull; no key material beyond fingerprints", () => {
  const w = world();
  const prev = process.env.OPENGATE_HOME;
  try {
    const a = w.operator("alice");
    const b = w.operator("bob");
    const m = w.operator("mallory");
    addMember(b.ledger, { name: "alice", publicKey: pub(a), roles: ["contributor"] });
    learn(a, "x");
    learn(m, "y");
    teamPush(a.ledger, a.home, w.shared, [SCOPE]);
    teamPush(m.ledger, m.home, w.shared, [SCOPE]);
    teamPull(b.ledger, b.home, w.shared);
    const s = teamStatus(b.ledger, b.home);
    assert.equal(s.me!.name, "bob");
    assert.deepEqual(s.members.map((x) => x.name), ["alice", "bob"]);
    assert.equal(s.lastPull!.imported, 1);
    assert.equal(s.lastPull!.refused, 1);
    assert.equal(s.lastPush, null);

    process.env.OPENGATE_HOME = b.home;
    const res = route("/api/team", new URLSearchParams(), b.ledger);
    assert.equal(res.status, 200);
    const text = JSON.stringify(res.body);
    assert.ok(text.includes("alice") && !text.includes(loadIdentity(a.home)!.publicKey) && !text.includes("PRIVATE"));
  } finally {
    if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev;
    w.cleanup();
  }
});
