/**
 * Two named team hubs served by ONE `opengate hub serve` process (127.0.0.1, free port): the operator's own host serves every
 * client's hub. Hub `himex` lives under <dir>/hubs/himex, hub `acme` under <dir>/hubs/acme (separate files, separate authorized
 * keys), reached as http://127.0.0.1:<port>/himex and /acme (in production: https://hub.example.com/himex behind a reverse proxy).
 *
 * Covers: owner create (first attempt refused with the fingerprint to authorize), policy + rules publish, invite, a member who
 * has NO shell on the hub host joining with only the URL + invite code, approve flow, sync both ways, and isolation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { HttpHub } from "./sync-hub-http.ts";
import { runHubCommand, startHubServer, type RunningHub } from "./sync-hub-serve.ts";
import { answerApproval, createInviteOnHub, createTeam, joinTeam, loadState, pendingAsks, publishPolicy, publishRules, requestApproval, resolve, sync, type Ctx } from "./team-hub.ts";
import { hubHome } from "./team-hub-map.ts";
import { loadConfig } from "./team-hub.ts";
import { initIdentity } from "./team.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const now = () => new Date(NOW);
const MARK_A = "MARK-ALPHA-ONLY-HIMEX-7731", MARK_B = "MARK-BRAVO-ONLY-ACME-9954";
const policyWith = (marker: string) => JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: marker }, action: "deny", reason: `${marker} reason` }] });
const quiet = { log: () => undefined, err: () => undefined };

test("two named team hubs on one `hub serve` process: create, policy, rules, invite, join, approve, isolation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-hubhttp-"));
  const ledgers: Ledger[] = [];
  let server: RunningHub | undefined;
  t.after(async () => { for (const l of ledgers) l.close(); await server?.close(); rmTree(root); });
  const led = (home: string) => { mkdirSync(home, { recursive: true }); const l = new Ledger(join(home, "ledger.db")); ledgers.push(l); return l; };

  const dir = join(root, "server");
  server = await startHubServer({ dir, port: 0, host: "127.0.0.1" });
  const url = (name: string) => `${server!.url}/${name}`;
  const hubFor = (name: string, home: string) => new HttpHub(url(name), { home });
  const authorizeOnHost = async (name: string, fp: string, label: string) => {
    assert.equal(await runHubCommand(["authorize", fp, "--hub", name, "--dir", dir, "--name", label], quiet), 0);
  };

  // ── owner of each hub: the first attempt is refused and says exactly what to run on the hub host ──
  const op = join(root, "operator"); const opL = led(op);
  const create = (name: string) => createTeam(hubHome(op, name), opL, { hub: url(name), name: "olga", hubImpl: hubFor(name, hubHome(op, name)), now, roster: false });
  const owners: Record<string, Ctx> = {};
  for (const name of ["himex", "acme"]) {
    const home = hubHome(op, name);
    let fp = "";
    await assert.rejects(create(name), (err: Error) => {
      const m = new RegExp(`hub authorize (([a-f0-9]{4}:){7}[a-f0-9]{4}) --hub ${name}`).exec(err.message);
      assert.ok(m, `the refusal names the fingerprint and the hub: ${err.message}`);
      fp = m![1]!;
      return true;
    });
    assert.equal(loadConfig(home), null, "a refused create leaves no half-made team behind");
    await authorizeOnHost(name, fp, `owner-${name}`);
    owners[name] = await create(name);
  }
  const A = owners.himex!, B = owners.acme!;
  assert.notEqual(A.cfg.teamId, B.cfg.teamId);
  assert.notEqual(A.id.fingerprint, B.id.fingerprint);

  // ── policy + rules per hub ──
  await publishPolicy(A, policyWith(MARK_A), undefined, { all: true });
  await publishPolicy(B, policyWith(MARK_B));
  await publishRules(A, { text: `rules for himex ${MARK_A}` });
  await sync(A); await sync(B);

  // ── members: only the https URL + invite code; no shell on the hub host ──
  const joinAs = async (owner: Ctx, name: string, who: string): Promise<{ ctx: Ctx; uh: string }> => {
    const home = join(root, who); const uh = join(root, `${who}-userhome`); mkdirSync(uh, { recursive: true });
    const code = await createInviteOnHub(owner, { role: "admin" });
    const ctx = await joinTeam(home, led(home), code, { name: who, hubImpl: hubFor(name, home), now });
    await sync(owner, { userHome: join(root, "owner-userhome") });
    await sync(ctx, { userHome: uh });
    return { ctx, uh };
  };
  const ali = await joinAs(A, "himex", "ali"), bob = await joinAs(B, "acme", "bob");
  assert.equal((await loadState(ali.ctx)).members.some((m) => m.name === "ali"), true, "the owner admitted ali");
  const stA = await loadState(ali.ctx), stB = await loadState(bob.ctx);
  assert.ok(JSON.stringify(stA.policy!.body.policy).includes(MARK_A));
  assert.ok(JSON.stringify(stB.policy!.body.policy).includes(MARK_B));
  assert.equal(stA.rules?.version, 1);
  assert.equal(stB.rules, null);
  assert.ok(readFileSync(join(ali.uh, ".claude", "CLAUDE.md"), "utf8").includes(MARK_A), "ali got himex's rules in his own user home");

  // ── approve flow on hub A ──
  const { requestId } = await requestApproval(A, { toolName: "Bash", summary: "deploy himex", ruleId: "r" });
  const ask = pendingAsks(await loadState(ali.ctx), ali.ctx.id.fingerprint, NOW).find((a) => a.requestId === requestId)!;
  assert.ok(ask && !ask.mine);
  await answerApproval(ali.ctx, requestId, true);
  assert.equal(resolve(await loadState(A), requestId, NOW)!.state, "approved");
  assert.equal((await loadState(bob.ctx)).asks.length, 0);
  assert.equal((await loadState(B)).asks.length, 0);

  // ── isolation ──
  // ali's device (authorized on himex only) is refused by acme, and bob's by himex: 403 from the server, nothing read.
  await assert.rejects(hubFor("acme", join(root, "ali")).heads(), /refused this device .*not authorized/);
  await assert.rejects(hubFor("himex", join(root, "bob")).heads(), /refused this device .*not authorized/);
  // a stranger's fresh identity: 403; an unsigned request: 401; an unknown hub name: 404
  const stranger = join(root, "stranger"); initIdentity(stranger, led(stranger), "eve", "test", { roster: false });
  await assert.rejects(hubFor("himex", stranger).heads(), /refused this device/);
  assert.equal((await fetch(`${url("himex")}/v1/heads`)).status, 401);
  assert.equal((await fetch(`${url("nosuch")}/v1/heads`)).status, 404);
  assert.equal(existsSync(join(dir, "hubs", "nosuch")), false, "an unknown name creates nothing on the server");
  // separate directories: each hub's records and authorized keys are its own files
  const files = (name: string) => readdirSync(join(dir, "hubs", name), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  const textOf = (name: string) => files(name).map((f) => readFileSync(f).toString("latin1")).join("\n");
  const authFp = (name: string) => (JSON.parse(readFileSync(join(dir, "hubs", name, ".hub", "authorized.json"), "utf8")) as { keys: Array<{ fingerprint: string }> }).keys.map((k) => k.fingerprint);
  for (const fp of [ali.ctx.id.fingerprint, A.id.fingerprint]) { assert.ok(authFp("himex").includes(fp)); assert.ok(!authFp("acme").includes(fp)); }
  for (const fp of [bob.ctx.id.fingerprint, B.id.fingerprint]) { assert.ok(authFp("acme").includes(fp)); assert.ok(!authFp("himex").includes(fp)); }
  assert.ok(!textOf("himex").includes(MARK_A) && !textOf("acme").includes(MARK_B), "ciphertext only");
  // the server root holds no record of either hub
  assert.deepEqual(readdirSync(dir).filter((n) => /^[a-f0-9]{8}$/.test(n)), []);
});

test("named hubs on one server: --hub keeps authorized keys per hub; an invite key admits one device only; a plain server is unchanged", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-hubhttp2-"));
  const ledgers: Ledger[] = [];
  let server: RunningHub | undefined;
  t.after(async () => { for (const l of ledgers) l.close(); await server?.close(); rmTree(root); });
  const led = (home: string) => { mkdirSync(home, { recursive: true }); const l = new Ledger(join(home, "ledger.db")); ledgers.push(l); return l; };
  const lines: string[] = [];
  const io = { log: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const dir = join(root, "server");
  server = await startHubServer({ dir, port: 0, host: "127.0.0.1" });
  const idOf = (name: string) => initIdentity(join(root, name), led(join(root, name)), name, "test", { roster: false });
  const owner = idOf("owner"), other = idOf("other");

  // a server with no hubs/ and no keys: nothing exists under a name until the operator authorizes someone for it
  assert.equal((await fetch(`${server.url}/himex/v1/heads`)).status, 404);
  assert.equal(existsSync(join(dir, "hubs")), false);
  assert.equal(await runHubCommand(["authorize", owner.fingerprint, "--hub", "himex", "--dir", dir], io), 0);
  assert.equal(await runHubCommand(["authorize", other.fingerprint, "--hub", "acme", "--dir", dir], io), 0);
  lines.length = 0;
  assert.equal(await runHubCommand(["keys", "--hub", "himex", "--dir", dir], io), 0);
  assert.ok(lines.join("\n").includes(owner.fingerprint) && !lines.join("\n").includes(other.fingerprint), "keys --hub himex lists himex's keys only");
  lines.length = 0;
  assert.equal(await runHubCommand(["keys", "--dir", dir], io), 0);
  assert.ok(!lines.join("\n").includes(owner.fingerprint), "the unnamed hub has its own (empty) list");
  assert.equal(await runHubCommand(["authorize", owner.fingerprint, "--hub", "../x", "--dir", dir], io), 1, "a hub name cannot climb out of hubs/");
  assert.deepEqual((await new HttpHub(`${server.url}/himex`, { home: join(root, "owner") }).heads()), {});
  await assert.rejects(new HttpHub(`${server.url}/acme`, { home: join(root, "owner") }).heads(), /refused this device/);
  await assert.rejects(new HttpHub(`${server.url}/himex`, { home: join(root, "other") }).heads(), /refused this device/);
  // a signed request to an unknown name says what to run, creates nothing
  await assert.rejects(new HttpHub(`${server.url}/zzz`, { home: join(root, "owner") }).heads(), /hub authorize .* --hub zzz/);
  assert.equal(existsSync(join(dir, "hubs", "zzz")), false);
  // symlinked hub directory is not a hub
  symlinkSync(join(dir, "hubs", "himex"), join(dir, "hubs", "linked"));
  await assert.rejects(new HttpHub(`${server.url}/linked`, { home: join(root, "owner") }).heads(), /refused this device/);

  // an invite key admits one device, the second is refused
  const inviteKey = generateKeyPairSync("ed25519");
  const signer = { publicKey: inviteKey.publicKey.export({ type: "spki", format: "der" }).toString("base64"), privateKey: inviteKey.privateKey };
  const asOwner = new HttpHub(`${server.url}/himex`, { home: join(root, "owner") });
  await asOwner.authorize(signer.publicKey, "invite-abc");
  const viaInvite = asOwner.withIdentity(signer);
  const dev = (n: string) => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64") + n.slice(0, 0);
  await viaInvite.authorize!(dev("1"), "first");
  await assert.rejects(viaInvite.authorize!(dev("2"), "second"), /already admitted a device/);
});
