import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { world, events } from "./team-hub.testkit.ts";
import { _publishForTests, answerApproval, createInvite, loadState, requestApproval, setRole, sync } from "./team-hub.ts";
import { can, capsOf, effectiveRole } from "./team-roles.ts";
import { ownerView, serveOwnerApi } from "./owner-api.ts";

const TOKEN = "o".repeat(40);

test("role matrix: approver is admin; viewer reads only; unknown roles get nothing", () => {
  assert.equal(effectiveRole("approver"), "admin");
  assert.equal(effectiveRole("root"), null);
  assert.equal(can("viewer", "ask"), false);
  assert.equal(can("viewer", "approve"), false);
  assert.equal(can("viewer", "read-roster"), true);
  assert.equal(can("member", "ask"), true);
  assert.equal(can("member", "approve"), false);
  assert.equal(can("admin", "approve"), true);
  assert.equal(can("admin", "manage-members"), false);
  assert.equal(can("admin", "owner-api"), false);
  assert.equal(can("owner", "owner-api"), true);
  assert.deepEqual(capsOf("nope"), []);
});

test("hub: viewer cannot ask (locally refused, and a forged ask record is refused on replay); admin can approve; legacy approver still can", async () => {
  const w = world();
  try {
    const o = await w.owner("olga");
    const ada = await w.join(o, "ada", "admin");
    const old = await w.join(o, "old", "approver");
    const mia = await w.join(o, "mia", "member");
    const vic = await w.join(o, "vic", "viewer");
    for (const p of [o, ada, old, mia, vic]) await sync(p.ctx);
    const roles = Object.fromEntries((await loadState(o.ctx)).members.map((m) => [m.name, m.role]));
    assert.deepEqual(roles, { olga: "owner", ada: "admin", old: "approver", mia: "member", vic: "viewer" });

    await assert.rejects(requestApproval(vic.ctx, { toolName: "Bash", summary: "x" }), /viewer role cannot ask/);
    // a viewer's device forges an ask record anyway
    const st = await loadState(vic.ctx);
    await _publishForTests(vic.ctx, "ask", { requestId: "forged-1", toolName: "Bash", summary: "rm -rf /", cwd: "", ruleId: "", ts: w.now().toISOString(), ttlSec: 900 }, { epoch: st.epoch });
    const after = await loadState(o.ctx);
    assert.equal(after.asks.some((a) => a.requestId === "forged-1"), false);
    assert.ok(after.refused.some((r) => r.reason === "role-cannot-ask"));

    const { requestId } = await requestApproval(mia.ctx, { toolName: "Bash", summary: "deploy" });
    await assert.rejects(answerApproval(vic.ctx, requestId, true), /approver role/);
    assert.equal((await answerApproval(ada.ctx, requestId, true)).state, "approved");
    const second = await requestApproval(mia.ctx, { toolName: "Bash", summary: "deploy 2" });
    assert.equal((await answerApproval(old.ctx, second.requestId, true)).state, "approved");
  } finally { w.cleanup(); }
});

test("a role change is an owner-signed op with a receipt; a non-owner cannot sign one; an unknown role is refused", async () => {
  const w = world();
  try {
    const o = await w.owner("olga");
    const mia = await w.join(o, "mia", "member");
    await sync(o.ctx);
    await setRole(o.ctx, "mia", "viewer");
    await sync(mia.ctx);
    assert.equal((await loadState(mia.ctx)).members.find((m) => m.name === "mia")!.role, "viewer");
    assert.deepEqual(events(o, "TeamRoleSet").map((p) => `${p.name}:${p.from}->${p.to}`), ["mia:member->viewer"]);
    await assert.rejects(setRole(o.ctx, "mia", "root" as never), /role must be one of/);
    await assert.rejects(setRole(mia.ctx, "olga", "viewer"), /only the owner/);
    // mia forges an owner op promoting herself
    const st = await loadState(mia.ctx);
    const me = st.members.find((m) => m.name === "mia")!;
    await _publishForTests(mia.ctx, "op", { op: "role", fp: me.fp, role: "admin" }, { epoch: st.epoch });
    assert.equal((await loadState(o.ctx)).members.find((m) => m.name === "mia")!.role, "viewer", "still a viewer");
    // an invite for a made-up role is not claimable
    assert.throws(() => createInvite(o.ctx, { role: "root" as never }), /invite role/);
  } finally { w.cleanup(); }
});

function get(port: number, path: string, o: { token?: string; method?: string; host?: string } = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve2, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.host ? { host: o.host } : {}) } }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve2({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("Owner API: read-only, loopback, bearer token; lists members, policy and approvals; refuses writes, wrong hosts and non-owners", async () => {
  const w = world();
  try {
    const o = await w.owner("olga");
    const ada = await w.join(o, "ada", "admin");
    const mia = await w.join(o, "mia", "member");
    await w.join(o, "vic", "viewer");
    for (const p of [o, ada, mia]) await sync(p.ctx);
    const { requestId } = await requestApproval(mia.ctx, { toolName: "Bash", summary: "deploy with token=sk-" + "Ab12Cd34Ef56Gh78Ij90Kl" });
    await sync(ada.ctx);
    await answerApproval(ada.ctx, requestId, true);
    await requestApproval(mia.ctx, { toolName: "Bash", summary: "second, still open" });
    await sync(o.ctx);

    assert.throws(() => ownerView(ada.ctx), /owner's device only/);
    await assert.rejects(serveOwnerApi({ token: TOKEN, view: ownerView(o.ctx), host: "0.0.0.0" }), /loopback-only/);
    await assert.rejects(serveOwnerApi({ token: "short", view: ownerView(o.ctx) }), /at least 32/);

    const before = o.ledger.scanAll().length;
    const h = await serveOwnerApi({ port: 0, token: TOKEN, view: ownerView(o.ctx, 0), ledger: o.ledger });
    try {
      assert.equal((await get(h.port, "/v1/members")).status, 401);
      assert.equal((await get(h.port, "/v1/members", { token: "x".repeat(40) })).status, 401);
      assert.equal((await get(h.port, `/v1/members?token=${TOKEN}`)).status, 401, "a token in the URL is not accepted");
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await get(h.port, "/v1/members", { token: TOKEN, method })).status, 405, method);
      assert.equal((await get(h.port, "/v1/members", { token: TOKEN, host: "evil.example" })).status, 403, "DNS rebinding");

      const ping = JSON.parse((await get(h.port, "/v1/ping", { token: TOKEN })).body);
      assert.equal(ping.role, "owner");
      const mem = await get(h.port, "/v1/members", { token: TOKEN });
      assert.equal(mem.status, 200);
      assert.equal(mem.headers["access-control-allow-origin"], undefined, "no CORS: a web page cannot read it");
      const members = JSON.parse(mem.body).members as Array<{ name: string; role: string; effectiveRole: string; capabilities: string[] }>;
      assert.deepEqual(members.map((m) => `${m.name}:${m.role}`).sort(), ["ada:admin", "mia:member", "olga:owner", "vic:viewer"]);
      assert.equal(members.find((m) => m.name === "vic")!.capabilities.includes("ask"), false);
      assert.equal(members.find((m) => m.name === "ada")!.capabilities.includes("approve"), true);

      const pol = JSON.parse((await get(h.port, "/v1/policies", { token: TOKEN })).body);
      assert.equal(pol.current, null, "no policy published yet");

      const all = await get(h.port, "/v1/approvals", { token: TOKEN });
      const rows = JSON.parse(all.body).approvals as Array<{ state: string; approvedBy: string[]; summary: string }>;
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((r) => r.state).sort(), ["approved", "pending"]);
      assert.equal(all.body.includes("Ab12Cd34Ef56Gh78Ij90Kl"), false, "secrets in ask text are redacted");
      assert.deepEqual(rows.find((r) => r.state === "approved")!.approvedBy, ["ada"]);
      assert.equal(JSON.parse((await get(h.port, "/v1/approvals?state=pending", { token: TOKEN })).body).approvals.length, 1);
      assert.equal((await get(h.port, "/v1/approvals?state=bogus", { token: TOKEN })).status, 400);
      const roles = JSON.parse((await get(h.port, "/v1/roles", { token: TOKEN })).body);
      assert.deepEqual(roles.capabilities.viewer, ["read-roster", "read-policy", "read-approvals"]);
      assert.equal((await get(h.port, "/v1/nothing", { token: TOKEN })).status, 404);
      assert.ok(h.requests() >= 6);
    } finally { await h.close(); }

    // Read-only means read-only: nothing but the API's own receipts was written, and none carries the token or a body.
    const added = o.ledger.scanAll().slice(before);
    assert.deepEqual([...new Set(added.map((e) => e.eventType))].sort(), ["OwnerApiAuthFailed", "OwnerApiStarted", "OwnerApiStopped"]);
    assert.equal(JSON.stringify(added).includes(TOKEN), false);
    // and the team itself is unchanged by every request above
    assert.equal((await loadState(o.ctx)).members.length, 4);
  } finally { w.cleanup(); }
});

test("Owner API: 20 wrong guesses a minute are answered 429", async () => {
  const w = world();
  try {
    const o = await w.owner("olga");
    const h = await serveOwnerApi({ port: 0, token: TOKEN, view: ownerView(o.ctx), ledger: o.ledger });
    try {
      for (let i = 0; i < 20; i++) assert.equal((await get(h.port, "/v1/ping", { token: "y".repeat(40) })).status, 401);
      assert.equal((await get(h.port, "/v1/ping", { token: "y".repeat(40) })).status, 429);
      assert.equal((await get(h.port, "/v1/ping", { token: TOKEN })).status, 429, "locked out even with the right token until the window passes");
    } finally { await h.close(); }
  } finally { w.cleanup(); }
});
