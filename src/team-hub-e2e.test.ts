/**
 * Team hub end to end, through the real CLI (`opengate team hub …`), one child process per command, four people each
 * with their own HOME, HERMES_HOME and OPENGATE_HOME under a temp root, sharing a folder hub.
 *
 *   owner create → invite admin / member / viewer → join → owner admits → role change (signed, receipted, seen by the
 *   member after sync) → policy push → ask that needs an admin → viewer / member refusals → admin approves → the
 *   Owner API (read-only, loopback) with its token kept in the encrypted-file vault (OPENGATE_VAULT_PASSPHRASE),
 *   i.e. the headless path with no keychain.
 *
 * Children get an explicit environment (no inherited variables, a PATH holding only `node`), so nothing here can
 * reach a real keychain, ~/.opengate, ~/.hermes, ~/.claude or ~/.codex, or a Telegram bot.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { openTeam } from "./team-hub.ts";
import { ownerView, provisionOwnerToken, readOwnerToken, serveOwnerApi } from "./owner-api.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const PASSPHRASE = "correct-horse-battery-staple";

test("team hub end to end: roles, receipts, policy, approvals, Owner API", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "og-team-e2e-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const hub = join(root, "hub");
  mkdirSync(hub);

  type P = { name: string; og: string; env: Record<string, string> };
  const person = (name: string): P => {
    const og = join(root, name, "opengate");
    const home = join(root, name, "home");
    const hermes = join(root, name, "hermes");
    for (const d of [og, home, hermes]) mkdirSync(d, { recursive: true });
    return { name, og, env: { PATH: bin, HOME: home, HERMES_HOME: hermes, OPENGATE_HOME: og } };
  };
  const run = (p: P, ...args: string[]) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "team", "hub", ...args], { env: p.env, encoding: "utf8", cwd: join(import.meta.dirname, "..") });
    return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
  };
  const ok = (p: P, ...args: string[]) => { const r = run(p, ...args); assert.equal(r.status, 0, `${p.name}: team hub ${args.join(" ")} → ${r.err}`); return r; };
  const refused = (p: P, pattern: RegExp, ...args: string[]) => { const r = run(p, ...args); assert.notEqual(r.status, 0, `${p.name}: team hub ${args.join(" ")} should have been refused`); assert.match(r.err, pattern); return r; };
  const receipts = (p: P, type: string) => {
    const l = new Ledger(join(p.og, "ledger.db"));
    try { return l.ofTypeAfter(type, 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>); } finally { l.close(); }
  };

  const olga = person("olga"), ada = person("ada"), mia = person("mia"), vic = person("vic");
  try {
    // 1. owner creates the team
    const created = ok(olga, "create", "--hub", `folder:${hub}`, "--name", "olga");
    assert.match(created.out, /you are the owner/);
    assert.equal(receipts(olga, "TeamCreated").length, 1);

    // 2. invites for each role, 3. joins
    for (const [p, role] of [[ada, "admin"], [mia, "member"], [vic, "viewer"]] as const) {
      const code = ok(olga, "invite", "--role", role).out;
      assert.match(code, /^\S+$/, "the invite is one opaque code on stdout");
      const joined = ok(p, "join", code, "--name", p.name);
      assert.match(joined.out, /Join request sent/);
    }
    assert.deepEqual(receipts(olga, "TeamInviteIssued").map((r) => r.inviteId).length, 3);
    assert.match(ok(olga, "sync").out, /admitted [a-z,]*ada/);
    for (const p of [ada, mia, vic]) ok(p, "sync");
    const roster = JSON.parse(ok(olga, "status", "--json").out) as { members: Array<{ name: string; role: string }> };
    assert.deepEqual(roster.members.map((m) => `${m.name}:${m.role}`).sort(), ["ada:admin", "mia:member", "olga:owner", "vic:viewer"]);
    assert.equal(receipts(olga, "TeamMemberJoined").length, 3);

    // 4. role change: signed by the owner, receipted, and seen by the member after sync; a viewer cannot ask
    ok(olga, "role", "mia", "viewer");
    assert.deepEqual(receipts(olga, "TeamRoleSet").map((r) => `${r.name}:${r.from}>${r.to}`), ["mia:member>viewer"]);
    ok(mia, "sync");
    const asMia = JSON.parse(ok(mia, "status", "--json").out) as { members: Array<{ name: string; role: string }> };
    assert.equal(asMia.members.find((m) => m.name === "mia")!.role, "viewer");
    refused(mia, /cannot ask/, "ask", "--tool", "Bash", "--summary", "while a viewer");
    refused(ada, /only the owner/, "role", "mia", "member");
    ok(olga, "role", "mia", "member");
    assert.equal(receipts(olga, "TeamRoleSet").length, 2);
    ok(mia, "sync");

    // 5. policy push (owner signs; members apply on sync)
    const policyFile = join(root, "team-policy.json");
    writeFileSync(policyFile, JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy-prod" }, action: "deny", reason: "no prod deploys" }] }));
    assert.match(ok(olga, "policy", "publish", policyFile).out, /team policy v1 signed and published/);
    refused(ada, /only the owner|owner/i, "policy", "publish", policyFile);
    for (const p of [ada, mia, vic]) assert.match(ok(p, "sync").out, /policy v1 applied/);
    assert.match(ok(mia, "policy", "show").out, /v1 /);

    // 6. an ask needs an admin: member asks, viewer and member cannot answer, the admin can
    const asked = ok(mia, "ask", "--tool", "Bash", "--summary", "run the migration on staging");
    const requestId = /asked \(need 1\): ([0-9a-f-]{36})/.exec(asked.out)?.[1];
    assert.ok(requestId, asked.out);
    refused(vic, /cannot ask/, "ask", "--tool", "Bash", "--summary", "viewer asks");
    ok(vic, "sync"); ok(ada, "sync");
    assert.match(ok(ada, "pending").out, new RegExp(requestId!));
    refused(vic, /approver role/, "approve", requestId!);
    refused(mia, /approver role|own ask/, "approve", requestId!);
    assert.match(ok(ada, "approve", requestId!).out, /approved — ask is now approved \(1\/1\)/);
    ok(mia, "sync");
    assert.equal(receipts(ada, "TeamApprovalSigned").length, 1);
    assert.equal(receipts(mia, "TeamApprovalRequested").length, 1);

    // nothing readable leaked into the shared hub
    const hubFiles = readdirSync(hub, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "utf8")).join("\n");
    assert.equal(hubFiles.includes("run the migration on staging"), false, "ask text is encrypted on the hub");

    // 7. Owner API, read-only, token in the encrypted-file vault (headless: no keychain on PATH)
    const saved = { OPENGATE_HOME: process.env.OPENGATE_HOME, PATH: process.env.PATH, OPENGATE_VAULT_PASSPHRASE: process.env.OPENGATE_VAULT_PASSPHRASE };
    process.env.OPENGATE_HOME = olga.og;
    process.env.PATH = "";
    process.env.OPENGATE_VAULT_PASSPHRASE = PASSPHRASE;
    const ledger = new Ledger(join(olga.og, "ledger.db"));
    try {
      const token = provisionOwnerToken();
      assert.equal(readOwnerToken(), token);
      const vaultDir = join(olga.og, "vault");
      assert.ok(existsSync(vaultDir), "the file vault lives under the temp OPENGATE_HOME");
      const blob = readdirSync(vaultDir).map((f) => readFileSync(join(vaultDir, f), "utf8")).join("");
      assert.equal(blob.includes(token), false, "the token is encrypted at rest");

      const c = openTeam(olga.og, ledger);
      const h = await serveOwnerApi({ port: 0, token, view: ownerView(c, 0), ledger });
      try {
        const get = (path: string, init: RequestInit = {}) => fetch(`${h.url}${path}`, { ...init, headers: { ...(init.headers as object | undefined) } });
        const auth = { authorization: `Bearer ${token}` };
        assert.equal((await get("/v1/members")).status, 401);
        assert.equal((await get("/v1/members", { method: "POST", headers: auth })).status, 405, "read-only");
        const members = (await (await get("/v1/members", { headers: auth })).json()) as { members: Array<{ name: string; role: string }> };
        assert.deepEqual(members.members.map((m) => `${m.name}:${m.role}`).sort(), ["ada:admin", "mia:member", "olga:owner", "vic:viewer"]);
        const pol = (await (await get("/v1/policies", { headers: auth })).json()) as { current: { version: number } | null };
        assert.equal(pol.current?.version, 1);
        const apprs = (await (await get("/v1/approvals", { headers: auth })).json()) as { approvals: Array<{ state: string; approvedBy: string[] }> };
        assert.equal(apprs.approvals.length, 1);
        assert.equal(apprs.approvals[0]!.state, "approved");
        assert.deepEqual(apprs.approvals[0]!.approvedBy, ["ada"]);
      } finally { await h.close(); }
    } finally {
      ledger.close();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  } finally {
    rmTree(root);
  }
});
