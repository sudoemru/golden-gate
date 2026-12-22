/**
 * Team approvals across SEVERAL named hubs (one per client): the gate routes an ask to the hub the project directory is
 * mapped to and that hub's approvers resolve it; the phone/panel bridge mirrors and answers the asks of EVERY hub this
 * operator belongs to, each labelled with the hub name; the default hub is unchanged.
 * Everything lives under a temp root (folder hubs, fake Bot API, no network, no real home).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { FolderHub } from "./sync-hub.ts";
import { runGate } from "./gate.ts";
import type { Policy } from "./policy.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { handleUpdate } from "./telegram-chat.ts";
import { answerApproval, createInvite, createTeam, joinTeam, loadState, pendingAsks, publishPolicy, requestApproval, resolve, sync, teamNonce, type Ctx, type TeamRole } from "./team-hub.ts";
import { hubHome, mapDir } from "./team-hub-map.ts";
import { bridgeAllHubs } from "./team-hubs.ts";
import { teamGateFor, telegramTeamSeam } from "./team-gate.ts";
import { route } from "./panel.ts";
import { runAction } from "./panel-actions.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const now = () => new Date(NOW);
const ASK_ALL: Policy = { version: 1, default: "ask", rules: [] };
const raw = (command: string, cwd: string) => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command }, permission_mode: "auto" });
const out = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };

function world() {
  const root = mkdtempSync(join(tmpdir(), "og-hubroute-"));
  const ledgers: Ledger[] = [];
  const led = (home: string) => { mkdirSync(home, { recursive: true }); const l = new Ledger(join(home, "ledger.db")); ledgers.push(l); return l; };
  const dir = (n: string) => join(root, "hubs", n);
  const hubImpl = (n: string) => new FolderHub(dir(n));
  /** Owner `who` of a hub in `home` (named when `name` is given, else the default layout). */
  const own = async (home: string, ledger: Ledger, name: string | undefined, folder: string, who = "olga"): Promise<Ctx> =>
    createTeam(hubHome(home, name), ledger, { hub: `folder:${dir(folder)}`, name: who, hubImpl: hubImpl(folder), now, ...(name ? { roster: false } : {}) });
  /** `who` joins `owner`'s hub in `home` (named or default layout). */
  const joinHub = async (owner: Ctx, home: string, ledger: Ledger, name: string | undefined, folder: string, who: string, role: TeamRole): Promise<Ctx> => {
    const ctx = await joinTeam(hubHome(home, name), ledger, createInvite(owner, { role }), { name: who, hubImpl: hubImpl(folder), now, ...(name ? { roster: false } : {}) });
    await sync(owner); await sync(ctx);
    return ctx;
  };
  return { root, dir, led, own, joinHub, cleanup: () => { for (const l of ledgers) l.close(); rmTree(root); } };
}

const firstOpenAsk = async (c: Ctx) => {
  for (let i = 0; i < 100; i++) {
    const a = pendingAsks(await loadState(c), c.id.fingerprint, c.now().getTime()).find((x) => !x.mine && !x.answered);
    if (a) return a;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("the ask never reached this hub");
};

test("gate: an ask in a project mapped to hub himex is published to himex and approved by himex's approver; acme never sees it", async () => {
  const w = world();
  try {
    const op = join(w.root, "operator"); const opL = w.led(op);
    const himex = await w.own(op, opL, "himex", "himex");
    const acme = await w.own(op, opL, "acme", "acme");
    const ali = await w.joinHub(himex, join(w.root, "ali"), w.led(join(w.root, "ali")), undefined, "himex", "ali", "approver");
    const bob = await w.joinHub(acme, join(w.root, "bob"), w.led(join(w.root, "bob")), undefined, "acme", "bob", "approver");
    await publishPolicy(himex, JSON.stringify(ASK_ALL), undefined, { all: true });
    await publishPolicy(acme, JSON.stringify(ASK_ALL), undefined, { all: true });
    for (const c of [himex, acme, ali, bob]) await sync(c);
    const proj = join(w.root, "clients", "himex-app"); mkdirSync(proj, { recursive: true });
    mapDir(op, proj, "himex");

    const gate = teamGateFor(op, opL, { now, pollMs: 40, cwd: proj })!;
    assert.ok(gate, "a home with only NAMED hubs and a map still has a team gate");
    const hit = gate.route([], "Bash");
    assert.equal(hit?.hub, "himex");

    const [res] = await Promise.all([
      runGate(raw("deploy himex", proj), { policy: ASK_ALL, team: gate, ledger: opL, deadlineMs: 20_000 }),
      firstOpenAsk(ali).then((a) => answerApproval(ali, a.requestId, true)),
    ]);
    assert.equal(out(res).permissionDecision, "allow");
    assert.match(out(res).permissionDecisionReason, /via team-hub \(approved by ali\)/);
    assert.equal((await loadState(bob)).asks.length, 0, "the other client's hub got nothing");
    assert.equal((await loadState(acme)).asks.length, 0);
  } finally { w.cleanup(); }
});

test("gate: bob (acme's approver) cannot resolve an ask that went to himex; a denial by himex's approver denies", async () => {
  const w = world();
  try {
    const op = join(w.root, "operator"); const opL = w.led(op);
    const himex = await w.own(op, opL, "himex", "himex");
    const acme = await w.own(op, opL, "acme", "acme");
    const ali = await w.joinHub(himex, join(w.root, "ali"), w.led(join(w.root, "ali")), undefined, "himex", "ali", "approver");
    const bob = await w.joinHub(acme, join(w.root, "bob"), w.led(join(w.root, "bob")), undefined, "acme", "bob", "approver");
    await publishPolicy(himex, JSON.stringify(ASK_ALL), undefined, { all: true });
    for (const c of [himex, ali, bob]) await sync(c);
    const proj = join(w.root, "clients", "himex-app"); mkdirSync(proj, { recursive: true });
    mapDir(op, proj, "himex");
    const gate = teamGateFor(op, opL, { now, pollMs: 40, cwd: proj })!;
    const [res] = await Promise.all([
      runGate(raw("deploy himex", proj), { policy: ASK_ALL, team: gate, ledger: opL, deadlineMs: 20_000 }),
      (async () => { const a = await firstOpenAsk(ali); await assert.rejects(() => answerApproval(bob, a.requestId, true)); await answerApproval(ali, a.requestId, false); })(),
    ]);
    assert.equal(out(res).permissionDecision, "deny");
  } finally { w.cleanup(); }
});

test("gate: default hub behaviour is unchanged - an unmapped directory goes to the default hub, hit has no hub name", async () => {
  const w = world();
  try {
    const op = join(w.root, "operator"); const opL = w.led(op);
    const def = await w.own(op, opL, undefined, "own");
    const himex = await w.own(op, opL, "himex", "himex");
    const ali = await w.joinHub(def, join(w.root, "ali"), w.led(join(w.root, "ali")), undefined, "own", "ali", "approver");
    await publishPolicy(def, JSON.stringify(ASK_ALL), undefined, { all: true });
    await publishPolicy(himex, JSON.stringify(ASK_ALL), undefined, { all: true });
    for (const c of [def, himex, ali]) await sync(c);
    const proj = join(w.root, "clients", "himex-app"); mkdirSync(proj, { recursive: true });
    mapDir(op, proj, "himex");
    const elsewhere = join(w.root, "elsewhere"); mkdirSync(elsewhere);

    const gate = teamGateFor(op, opL, { now, pollMs: 40, cwd: elsewhere })!;
    const hit = gate.route([], "Bash")!;
    assert.equal(hit.hub, undefined);
    assert.ok(!("hub" in hit), "the default-hub hit object is the same shape as before");
    const [res] = await Promise.all([
      runGate(raw("anything", elsewhere), { policy: ASK_ALL, team: gate, ledger: opL, deadlineMs: 20_000 }),
      firstOpenAsk(ali).then((a) => answerApproval(ali, a.requestId, true)),
    ]);
    assert.equal(out(res).permissionDecision, "allow");
    assert.equal((await loadState(himex)).asks.length, 0, "nothing went to the named hub");
  } finally { w.cleanup(); }
});

test("bridge + phone: asks of every hub the operator belongs to are mirrored with the hub name, and the Telegram button answers the right hub", async () => {
  const w = world();
  try {
    const home = join(w.root, "ali"); const aliL = w.led(home);
    const oH = await w.own(join(w.root, "oh"), w.led(join(w.root, "oh")), undefined, "himex", "olga");
    const oA = await w.own(join(w.root, "oa"), w.led(join(w.root, "oa")), undefined, "acme", "omar");
    const aH = await w.joinHub(oH, home, aliL, "himex", "himex", "ali", "approver");
    await w.joinHub(oA, home, aliL, "acme", "acme", "ali", "approver");
    const rH = await requestApproval(oH, { toolName: "Bash", summary: "deploy himex", ruleId: "r" });
    const rA = await requestApproval(oA, { toolName: "Bash", summary: "deploy acme", ruleId: "r" });

    const res = await bridgeAllHubs(home, aliL, { now });
    assert.equal(res.mirrored, 2);
    const live = pendingApprovals(aliL);
    const h = live.find((a) => a.summary === "deploy himex")!, a = live.find((x) => x.summary === "deploy acme")!;
    assert.equal(h.hub, "himex"); assert.equal(a.hub, "acme");
    assert.match(h.reason, /\[hub himex\]/); assert.match(a.reason, /\[hub acme\]/);

    // Telegram: press Approve on the himex ask only.
    const nonce = teamNonce(aH.cfg.teamId, rH.requestId);
    assert.equal(nonce, h.nonce);
    const bound = { nonce, cmdHash: commandHash(h.toolName, h.summary), expiresAt: h.expiresAt };
    const seam = telegramTeamSeam(home, aliL, { now })!;
    assert.deepEqual(seam.member("himex"), { name: "ali", role: "approver" });
    const click: Parameters<typeof handleUpdate>[0] = { update_id: 1, callback_query: { id: "cq", data: signCallback(approvalSecret(home), bound, "approve"), from: { id: 7 }, message: { chat: { id: 42 }, message_id: 7 } } };
    await handleUpdate(click, { api: (async () => ({})) as never, chat: "42", ledger: aliL, home, users: "7", team: seam } as never);
    assert.equal(resolve(await loadState(oH), rH.requestId, NOW)!.state, "approved", "himex's ask is answered on himex");
    assert.equal(resolve(await loadState(oA), rA.requestId, NOW)!.state, "pending", "acme's ask is untouched");
    assert.deepEqual(resolve(await loadState(oH), rH.requestId, NOW)!.approvals, ["ali"]);
  } finally { w.cleanup(); }
});

test("bridge: the default hub's mirrored ask carries no hub label (byte-identical reason and payload)", async () => {
  const w = world();
  try {
    const home = join(w.root, "ali"); const aliL = w.led(home);
    const oH = await w.own(join(w.root, "oh"), w.led(join(w.root, "oh")), undefined, "own", "olga");
    await w.joinHub(oH, home, aliL, undefined, "own", "ali", "approver");
    await requestApproval(oH, { toolName: "Bash", summary: "deploy", ruleId: "r" });
    const res = await bridgeAllHubs(home, aliL, { now });
    assert.equal(res.mirrored, 1);
    const p = pendingApprovals(aliL)[0]!;
    assert.equal(p.hub, undefined);
    assert.equal(p.reason, "Team approval for olga (0/1 so far)");
  } finally { w.cleanup(); }
});

test("panel: /api/team-hub lists every named hub with its asks, and team.decide with a hub name answers that hub's ask", async () => {
  const w = world();
  const prev = process.env.OPENGATE_HOME;
  try {
    const home = join(w.root, "ali"); const aliL = w.led(home);
    const oH = await w.own(join(w.root, "oh"), w.led(join(w.root, "oh")), undefined, "himex", "olga");
    const oA = await w.own(join(w.root, "oa"), w.led(join(w.root, "oa")), undefined, "acme", "omar");
    const aH = await w.joinHub(oH, home, aliL, "himex", "himex", "ali", "approver");
    const aA = await w.joinHub(oA, home, aliL, "acme", "acme", "ali", "approver");
    const rH = await requestApproval(oH, { toolName: "Bash", summary: "deploy himex", ruleId: "r" });
    const rA = await requestApproval(oA, { toolName: "Bash", summary: "deploy acme", ruleId: "r" });
    await sync(aH); await sync(aA);
    process.env.OPENGATE_HOME = home;

    const body = route("/api/team-hub", new URLSearchParams(), aliL).body as { team: unknown; hubs?: Array<{ name: string; view: { pending: Array<{ requestId: string }> } }> };
    assert.deepEqual(body.hubs!.map((h) => h.name), ["acme", "himex"]);
    assert.equal(body.hubs!.find((h) => h.name === "himex")!.view.pending[0]!.requestId, rH.requestId);
    assert.equal(body.team, null, "no default hub here: the default slot stays empty");

    // the same request id is NOT answerable on the wrong hub, nor without a hub name
    assert.equal(runAction(aliL, { op: "team.decide", requestId: rH.requestId, decision: "approve" }).status, 409);
    assert.equal(runAction(aliL, { op: "team.decide", hub: "acme", requestId: rH.requestId, decision: "approve" }).status, 409);
    assert.equal(runAction(aliL, { op: "team.decide", hub: "../x", requestId: rH.requestId, decision: "approve" }).status, 400);
    const r = runAction(aliL, { op: "team.decide", hub: "himex", requestId: rH.requestId, decision: "approve" });
    assert.equal(r.body.ok, true, r.body.message);
    assert.match(r.body.message, /himex/);
    const n = await bridgeAllHubs(home, aliL, { now });
    assert.equal(n.forwarded, 1);
    assert.equal(resolve(await loadState(oH), rH.requestId, NOW)!.state, "approved");
    assert.equal(resolve(await loadState(oA), rA.requestId, NOW)!.state, "pending");
  } finally { if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; w.cleanup(); }
});
