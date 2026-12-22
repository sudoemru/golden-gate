/**
 * Two named team hubs side by side on every real transport this machine can run, and the isolation promise on each:
 * a member of hub A cannot read hub B, and neither hub's server holds a plaintext marker.
 *
 *   git      a local bare repository per hub                         (needs `git`)
 *   webdav   one wsgidav server (python: `pip install --user wsgidav cheroot`; python via OG_TEST_PYTHON or python3), hubs at /a and /b
 *   s3       one `rclone serve s3` (a static rclone in <repo>/.tools/ or on PATH or OG_TEST_RCLONE), hubs under s3://gate/a and s3://gate/b
 *   ssh      `ssh localhost` only when it works with no password and no prompt (BatchMode, existing known_hosts); else skipped with the reason
 *
 * A transport whose tool is missing SKIPS with the reason; it never fails the suite. Servers bind 127.0.0.1 on a free high port and
 * are killed by pid. All state lives under a temp root; nothing reads or writes the real home, ~/.ssh or any credential.
 * The server logins are random per run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { SshHub, type SyncHub } from "./sync-hub.ts";
import { GitHub } from "./sync-hub-git.ts";
import { S3Hub } from "./sync-hub-s3.ts";
import { WebDavHub } from "./sync-hub-webdav.ts";
import { answerApproval, createInvite, createTeam, joinTeam, loadState, pendingAsks, publishPolicy, requestApproval, resolve, sync, type Ctx } from "./team-hub.ts";
import { hubHome } from "./team-hub-map.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const now = () => new Date(NOW);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const MARK_A = "MARK-ALPHA-ONLY-HIMEX-7731", MARK_B = "MARK-BRAVO-ONLY-ACME-9954";
const policyWith = (marker: string) => JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: marker }, action: "deny", reason: `${marker} reason` }] });
const rnd = (): string => randomBytes(12).toString("hex");

type Rig = {
  /** A hub object for hub `hub` ("a" | "b"), as seen from the device whose scratch dir is `home`. */
  hubFor(hub: "a" | "b", home: string): SyncHub;
  address(hub: "a" | "b"): string;
  /** Everything the server holds for both hubs, as text. */
  serverText(): string;
};
type Transport = { name: string; start(root: string): Promise<Rig | { skip: string }> };

const procs: ChildProcess[] = [];
const stopAll = (): void => { for (const p of procs.splice(0)) if (p.pid) { try { process.kill(p.pid, "SIGKILL"); } catch { /* already gone */ } } };
process.on("exit", stopAll);

const freePort = (): Promise<number> => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); s.on("error", rej); });
const waitPort = async (port: number, ms = 15_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((r) => { const c = createConnection({ port, host: "127.0.0.1" }, () => { c.destroy(); r(true); }); c.on("error", () => r(false)); });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
};
const filesText = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)).toString("latin1")).join("\n");

// ── transports ───────────────────────────────────────────────────────────────

const git: Transport = {
  name: "git (local bare repositories)",
  async start(root) {
    if (spawnSync("git", ["--version"]).status !== 0) return { skip: "git is not installed" };
    const bare = (h: string) => join(root, `${h}.git`);
    for (const h of ["a", "b"]) execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare(h)]);
    return {
      hubFor: (h, home) => new GitHub(bare(h), join(home, "git-clones")),
      address: (h) => `git:${bare(h)}`,
      serverText: () => ["a", "b"].map((h) => execFileSync("git", ["-C", bare(h), "cat-file", "--batch-all-objects", "--batch"], { maxBuffer: 1 << 28 }).toString("latin1")).join("\n"),
    };
  },
};

const PY = process.env.OG_TEST_PYTHON ?? "python3";
const DAV_PROGRAM = [
  "import os, sys",
  "from wsgidav.wsgidav_app import WsgiDAVApp",
  "from cheroot import wsgi",
  "root, port = sys.argv[1], int(sys.argv[2])",
  "users = {'*': {os.environ['DAV_LOGIN']: {'password': os.environ['DAV_SECRET']}}}",
  "cfg = {'host': '127.0.0.1', 'port': port, 'provider_mapping': {'/': root}, 'simple_dc': {'user_mapping': users}, 'http_authenticator': {'domain_controller': None, 'accept_basic': True, 'accept_digest': False, 'default_to_digest': False}, 'verbose': 0, 'logging': {'enable': False}}",
  "wsgi.Server(('127.0.0.1', port), WsgiDAVApp(cfg)).start()",
].join("\n");
const webdav: Transport = {
  name: "webdav (wsgidav on 127.0.0.1)",
  async start(root) {
    if (spawnSync(PY, ["-c", "import wsgidav, cheroot"]).status !== 0) return { skip: `python '${PY}' has no wsgidav/cheroot (pip install --user wsgidav cheroot; OG_TEST_PYTHON=<python>)` };
    const dir = join(root, "dav"); mkdirSync(dir, { recursive: true });
    const port = await freePort();
    const login = "gate", secret = rnd();
    procs.push(spawn(PY, ["-c", DAV_PROGRAM, dir, String(port)], { stdio: "ignore", env: { ...process.env, DAV_LOGIN: login, DAV_SECRET: secret } }));
    if (!(await waitPort(port))) { stopAll(); return { skip: "wsgidav did not start listening" }; }
    const env = { ...process.env, OPENGATE_WEBDAV_USER: login, OPENGATE_WEBDAV_PASSWORD: secret };
    return { hubFor: (h) => new WebDavHub(`webdav://127.0.0.1:${port}/${h}`, { env }), address: (h) => `webdav://127.0.0.1:${port}/${h}`, serverText: () => filesText(dir) };
  },
};

const rcloneBin = (): string | null => {
  const cand = [process.env.OG_TEST_RCLONE, ...(existsSync(join(REPO, ".tools")) ? readdirSync(join(REPO, ".tools")).map((d) => join(REPO, ".tools", d, "rclone")) : [])].filter((x): x is string => !!x);
  for (const c of cand) if (existsSync(c)) return c;
  return spawnSync("rclone", ["version"]).status === 0 ? "rclone" : null;
};
const s3: Transport = {
  name: "s3 (rclone serve s3 on 127.0.0.1)",
  async start(root) {
    const bin = rcloneBin();
    if (!bin) return { skip: "no rclone binary (fetch a static one into <repo>/.tools/ or set OG_TEST_RCLONE)" };
    const dir = join(root, "s3"); mkdirSync(join(dir, "gate"), { recursive: true });
    const port = await freePort();
    const keyId = `AKID${rnd().slice(0, 12).toUpperCase()}`, secret = rnd();
    procs.push(spawn(bin, ["serve", "s3", dir, "--addr", `127.0.0.1:${port}`, "--auth-key", `${keyId},${secret}`, "--config", "/dev/null"], { stdio: "ignore" }));
    if (!(await waitPort(port))) { stopAll(); return { skip: "rclone serve s3 did not start listening" }; }
    const env = { ...process.env, AWS_ACCESS_KEY_ID: keyId, AWS_SECRET_ACCESS_KEY: secret, AWS_REGION: "us-east-1", OPENGATE_S3_ENDPOINT: `http://127.0.0.1:${port}` };
    return { hubFor: (h) => new S3Hub(`s3://gate/${h}`, { env }), address: (h) => `s3://gate/${h}`, serverText: () => filesText(dir) };
  },
};

const ssh: Transport = {
  name: "ssh (localhost, no password)",
  async start(root) {
    // BatchMode: no password, no host-key question. A machine that cannot do that is not a test failure.
    const probe = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "localhost", "true"], { encoding: "utf8" });
    if (probe.status !== 0) return { skip: `ssh localhost does not work non-interactively (${(probe.stderr || "no output").trim().split("\n")[0]?.slice(0, 100)}); ~/.ssh is not modified to make it work` };
    const dir = join(root, "ssh"); mkdirSync(dir, { recursive: true });
    return { hubFor: (h) => new SshHub("localhost", join(dir, h)), address: (h) => `ssh://localhost${join(dir, h)}`, serverText: () => filesText(dir) };
  },
};

// ── the scenario, identical on every transport ───────────────────────────────

async function twoHubsSideBySide(rig: Rig, root: string): Promise<void> {
  const ledgers: Ledger[] = [];
  const led = (home: string) => { mkdirSync(home, { recursive: true }); const l = new Ledger(join(home, "ledger.db")); ledgers.push(l); return l; };
  try {
    const op = join(root, "operator"); const opL = led(op);
    const own = (h: "a" | "b") => createTeam(hubHome(op, h === "a" ? "himex" : "acme"), opL, { hub: rig.address(h), name: "olga", hubImpl: rig.hubFor(h, op), now, roster: false });
    const A = await own("a"), B = await own("b");
    assert.notEqual(A.cfg.teamId, B.cfg.teamId);
    await publishPolicy(A, policyWith(MARK_A), undefined, { all: true });
    await publishPolicy(B, policyWith(MARK_B));
    await sync(A); await sync(B);

    const joinAs = async (owner: Ctx, h: "a" | "b", name: string): Promise<Ctx> => {
      const home = join(root, name);
      const ctx = await joinTeam(home, led(home), createInvite(owner, { role: "approver" }), { name, hubImpl: rig.hubFor(h, home), now });
      await sync(owner); await sync(ctx);
      return ctx;
    };
    const ali = await joinAs(A, "a", "ali"), bob = await joinAs(B, "b", "bob");

    // each member sees exactly their own hub
    const stA = await loadState(ali), stB = await loadState(bob);
    assert.equal(stA.policy?.version, 1); assert.ok(JSON.stringify(stA.policy!.body.policy).includes(MARK_A));
    assert.equal(stB.policy?.version, 1); assert.ok(JSON.stringify(stB.policy!.body.policy).includes(MARK_B));
    assert.ok(!JSON.stringify(stA.policy).includes(MARK_B) && !JSON.stringify(stB.policy).includes(MARK_A));

    // isolation: ali's device (hub A keys) pointed at hub B's server reads nothing; and the other way round
    for (const [who, otherHub] of [[ali, "b"], [bob, "a"]] as const) {
      const peek = await loadState({ ...who, hub: rig.hubFor(otherHub, join(root, `peek-${otherHub}`)) });
      assert.equal(peek.members.length, 0, `a member of the other hub reads no members on ${otherHub}`);
      assert.equal(peek.policy, null);
      assert.equal(peek.asks.length, 0);
    }

    // the servers hold ciphertext only
    const bytes = rig.serverText();
    assert.ok(!bytes.includes(MARK_A) && !bytes.includes(MARK_B), "no plaintext marker on the server");

    // an approval on hub A is resolved by hub A's approver; hub B never sees it
    const { requestId } = await requestApproval(A, { toolName: "Bash", summary: "deploy himex", ruleId: "r" });
    const ask = pendingAsks(await loadState(ali), ali.id.fingerprint, NOW).find((a) => a.requestId === requestId)!;
    assert.ok(ask && !ask.mine);
    await answerApproval(ali, requestId, true);
    assert.equal(resolve(await loadState(A), requestId, NOW)!.state, "approved");
    assert.equal((await loadState(bob)).asks.length, 0);
    assert.equal((await loadState(B)).asks.length, 0);
  } finally { for (const l of ledgers) l.close(); }
}

for (const transport of [git, webdav, s3, ssh]) {
  test(`transport ${transport.name}: two named hubs side by side stay isolated, approvals resolve per hub`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "og-hubtransport-"));
    t.after(() => { stopAll(); rmTree(root); });
    const rig = await transport.start(root);
    if ("skip" in rig) { t.skip(rig.skip); return; }
    await twoHubsSideBySide(rig, root);
  });
}
