/**
 * One operator, several team hubs (one per client company) in one OPENGATE_HOME: named hubs, isolation between
 * them, the project→hub map the gate follows, the aggregated `team hubs list|status` view, and the governance
 * class of the verbs that create/join/hand over a hub or map a directory.
 *
 * Every state lives under a temp root; commands in the CLI test run with an explicit environment (no inherited
 * variables: no Telegram token, no keychain, no real home). Strings handed to decide() are DATA, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { FolderHub } from "./sync-hub.ts";
import { DEFAULT_POLICY, decide, decideLayered, loadPolicy } from "./policy.ts";
import { createInvite, createTeam, joinTeam, loadState, openTeam, publishPolicy, requestApproval, sync, _loadKeysForTests, _publishForTests, type Ctx, type TeamRole } from "./team-hub.ts";
import { DEFAULT_HUB, hubForDir, hubHome, mapDir, namedHubs, readHubMap, unmapDir } from "./team-hub-map.ts";
import { collectHubStatus, openHub, recordSync, summaryTr } from "./team-hubs.ts";
import { seal, unseal } from "./crypto.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const now = () => new Date(NOW);
const policyDeny = (needle: string, reason: string) => JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: needle }, action: "deny", reason }] });
const verdict = (home: string, cwd: string, command: string) => decideLayered(loadPolicy({ home, cwd }), null, "Bash", { command }, undefined, undefined, undefined, NOW).action;

function world() {
  const root = mkdtempSync(join(tmpdir(), "og-multihub-"));
  const op = join(root, "operator");
  mkdirSync(op, { recursive: true });
  const ledgers: Ledger[] = [];
  const led = (home: string) => { mkdirSync(home, { recursive: true }); const l = new Ledger(join(home, "ledger.db")); ledgers.push(l); return l; };
  const opLedger = led(op);
  const hubDir = (n: string) => join(root, "hubs", n);
  /** The operator creates hub `name` (undefined = the implicit default hub). */
  const create = async (name: string | undefined, dir: string, who = "olga"): Promise<Ctx> => {
    const home = hubHome(op, name);
    return createTeam(home, opLedger, { hub: `folder:${dir}`, name: who, hubImpl: new FolderHub(dir), now, ...(name ? { roster: false } : {}) });
  };
  const member = async (owner: Ctx, dir: string, name: string, role: TeamRole = "member") => {
    const home = join(root, name);
    const ledger = led(home);
    const ctx = await joinTeam(home, ledger, createInvite(owner, { role }), { name, hubImpl: new FolderHub(dir), now });
    await sync(owner);
    await sync(ctx);
    return { name, home, ledger, ctx };
  };
  return { root, op, opLedger, hubDir, create, member, led, cleanup: () => { for (const l of ledgers) l.close(); rmTree(root); } };
}

const filesUnder = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

test("hub homes: no name = the existing single-hub layout, a name = its own sub-home; bad names are refused", () => {
  assert.equal(hubHome("/h"), "/h");
  assert.equal(hubHome("/h", DEFAULT_HUB), "/h");
  assert.equal(hubHome("/h", "himex"), join("/h", "hubs", "himex"));
  for (const bad of ["../x", "A", "a b", "", "a/b", "x".repeat(33), ".hidden"]) assert.throws(() => hubHome("/h", bad), /invalid hub name/, bad);
});

test("two named hubs by one owner: separate team ids, owner keys, epoch keys, device keys; the default layout is untouched", async () => {
  const w = world();
  try {
    const a = await w.create("himex", w.hubDir("himex"));
    const b = await w.create("acme", w.hubDir("acme"));
    assert.notEqual(a.cfg.teamId, b.cfg.teamId);
    assert.notEqual(a.id.fingerprint, b.id.fingerprint, "each hub has its own owner identity");
    assert.notEqual(a.x.publicKey, b.x.publicKey, "each hub has its own device X25519 key");
    assert.notDeepEqual([..._loadKeysForTests(a.home).values()][0], [..._loadKeysForTests(b.home).values()][0], "epoch keys differ");
    assert.deepEqual(namedHubs(w.op), ["acme", "himex"]);
    // Backward compatibility: nothing was written to the single-hub paths.
    for (const p of ["team-hub", "team", "sync"]) assert.equal(existsSync(join(w.op, p)), false, `${p} must not exist for a home that only has named hubs`);
    // Creating the same name twice is refused; a name already used by a hub cannot be re-created.
    await assert.rejects(() => w.create("himex", w.hubDir("other")), /already in a team/);
    // The implicit default hub still works beside them, with the original paths.
    const d = await w.create(undefined, w.hubDir("own"));
    assert.ok(existsSync(join(w.op, "team-hub", "config.json")));
    assert.equal(openTeam(w.op, w.opLedger).cfg.teamId, d.cfg.teamId);
    assert.deepEqual(namedHubs(w.op), ["acme", "himex"], "the default hub is not listed as a named hub");
  } finally { w.cleanup(); }
});

test("isolation: a member of hub A cannot read hub B, and an op signed for A is refused by B", async () => {
  const w = world();
  try {
    const a = await w.create("himex", w.hubDir("himex"));
    const b = await w.create("acme", w.hubDir("acme"));
    await publishPolicy(a, policyDeny("deploy-prod", "himex only"));
    await publishPolicy(b, policyDeny("drop-database", "acme secret rule"));
    await sync(a); await sync(b);
    const ada = await w.member(a, w.hubDir("himex"), "ada", "admin");
    const stA = await loadState(ada.ctx);
    assert.equal(stA.policy?.version, 1);
    assert.equal(stA.haveKey, true);

    // (1) Nothing of B is readable from A's side: B's hub bytes hold no plaintext…
    const bText = filesUnder(w.hubDir("acme")).map((f) => readFileSync(f, "utf8")).join("\n");
    assert.ok(!bText.includes("drop-database") && !bText.includes("acme secret rule"));
    // …and pointing Ada's own device (A's keys) at B's hub shows her no members, no policy, no asks.
    const peek = openTeam(ada.home, ada.ledger, { hub: new FolderHub(w.hubDir("acme")), now });
    const stPeek = await loadState(peek);
    assert.equal(stPeek.members.length, 0);
    assert.equal(stPeek.policy, null);
    assert.equal(stPeek.asks.length, 0);
    // …and A's epoch key does not open one of B's sealed records.
    const keyA = _loadKeysForTests(ada.home).get(1)!;
    const sealedB = filesUnder(w.hubDir("acme")).map((f) => JSON.parse(readFileSync(f, "utf8")) as { sealed?: string }).find((r) => r.sealed)!;
    assert.throws(() => unseal(keyA, sealedB.sealed!, "any|aad"));
    assert.throws(() => unseal(keyA, seal(_loadKeysForTests(b.home).get(1)!, "x", "aad"), "aad"));

    // (2) An op signed for A (A's own policy record, byte for byte, and a copy re-labelled for B) planted in B's hub changes nothing.
    const aDev = readdirSync(w.hubDir("himex")).find((d) => readdirSync(join(w.hubDir("himex"), d)).length > 0)!;
    const aRec = readFileSync(join(w.hubDir("himex"), aDev, "1.ogr"));
    const bDevs = readdirSync(w.hubDir("acme"));
    mkdirSync(join(w.hubDir("acme"), aDev), { recursive: true });
    writeFileSync(join(w.hubDir("acme"), aDev, "1.ogr"), aRec);
    const relabelled = { ...JSON.parse(aRec.toString()), team: b.cfg.teamId };
    for (const dev of bDevs) writeFileSync(join(w.hubDir("acme"), dev, "99.ogr"), JSON.stringify({ ...relabelled, seq: 99 }));
    const before = await loadState(b);
    assert.equal(before.members.length, 1, "B still has only its owner");
    assert.equal(before.policy?.version, 1, "B's policy is still B's own");
    assert.equal(before.policy?.body.teamId, b.cfg.teamId);
    // And a fresh joiner of B, replaying B, never sees A's owner as a member.
    assert.ok(!before.members.some((m) => m.fp === a.id.fingerprint));
    // The signed op of A is not valid at B either when published through B's own channel: B's op author must be B's owner.
    const forged = await _publishForTests(Object.assign({}, a, { hub: new FolderHub(w.hubDir("acme")) }), "op", { op: "add", member: { name: "mallory", device: "main", edPub: a.id.publicKey, xPub: a.x.publicKey, role: "admin" } }, { epoch: 1 }).catch(() => null);
    void forged;
    const after = await loadState(b);
    assert.ok(!after.members.some((m) => m.name === "mallory"), "an op signed with A's owner key is not an op of B");
  } finally { w.cleanup(); }
});

test("map: a directory maps to a named hub; longest prefix wins; unmapped is none; unreadable map is reported, not guessed", async () => {
  const w = world();
  try {
    await w.create("himex", w.hubDir("himex"));
    await w.create("acme", w.hubDir("acme"));
    const proj = join(w.root, "proj"), sub = join(proj, "acme-sub", "deep"), other = join(w.root, "other");
    for (const d of [sub, other]) mkdirSync(d, { recursive: true });
    assert.throws(() => mapDir(w.op, proj, "nope"), /no hub named/);
    assert.throws(() => mapDir(w.op, proj, "default"), /NAMED hub/);
    mapDir(w.op, proj, "himex");
    mapDir(w.op, join(proj, "acme-sub"), "acme");
    assert.deepEqual(hubForDir(w.op, proj), { state: "hub", name: "himex", dir: proj });
    assert.equal((hubForDir(w.op, sub) as { name: string }).name, "acme");
    assert.equal((hubForDir(w.op, proj + "-twin") as { state: string }).state, "none", "a sibling that merely shares the prefix is not inside");
    assert.equal(hubForDir(w.op, other).state, "none");
    assert.equal(unmapDir(w.op, join(proj, "acme-sub")).was, "acme");
    assert.equal((hubForDir(w.op, sub) as { name: string }).name, "himex");
    writeFileSync(join(w.op, "team-hub-map.json"), "{not json");
    assert.equal(readHubMap(w.op).state, "corrupt");
    assert.equal(hubForDir(w.op, proj).state, "corrupt");
  } finally { w.cleanup(); }
});

test("gate: each hub's policy applies to the projects mapped to it; unmapped uses the default hub only; layers only tighten", async () => {
  const w = world();
  try {
    const d = await w.create(undefined, w.hubDir("own"));
    const a = await w.create("himex", w.hubDir("himex"));
    const b = await w.create("acme", w.hubDir("acme"));
    await publishPolicy(d, policyDeny("wipe-everything", "own hub rule"));
    await publishPolicy(a, policyDeny("deploy-prod", "himex rule"));
    await publishPolicy(b, policyDeny("drop-database", "acme rule"));
    for (const c of [d, a, b]) await sync(c);
    const himex = join(w.root, "clients", "himex"), acme = join(w.root, "clients", "acme"), free = join(w.root, "scratch");
    for (const p of [himex, acme, free]) mkdirSync(p, { recursive: true });
    mapDir(w.op, himex, "himex");
    mapDir(w.op, acme, "acme");

    assert.equal(verdict(w.op, himex, "deploy-prod now"), "deny", "himex project: himex policy");
    assert.equal(verdict(w.op, himex, "drop-database x"), "allow", "himex project: acme policy does NOT apply");
    assert.equal(verdict(w.op, acme, "drop-database x"), "deny");
    assert.equal(verdict(w.op, acme, "deploy-prod now"), "allow");
    assert.equal(verdict(w.op, free, "deploy-prod now"), "allow", "unmapped: no named hub applies");
    assert.equal(verdict(w.op, free, "drop-database x"), "allow");
    // The default hub stays the floor everywhere, mapped or not (today's behaviour is unchanged).
    for (const dir of [himex, acme, free]) assert.equal(verdict(w.op, dir, "wipe-everything"), "deny", dir);
    // A subdirectory is inside the mapping.
    mkdirSync(join(himex, "src"), { recursive: true });
    assert.equal(verdict(w.op, join(himex, "src"), "deploy-prod now"), "deny");

    // Only tightens: a hub policy that allows what the home policy denies loosens nothing.
    await publishPolicy(a, JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy-prod" }, action: "allow", reason: "x" }] }));
    await sync(a);
    writeFileSync(join(w.op, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy-prod" }, action: "deny", reason: "home says no" }] }));
    assert.equal(verdict(w.op, himex, "deploy-prod now"), "deny");

    // A tampered named-hub policy asks (fail closed) in its projects only.
    const f = join(hubHome(w.op, "acme"), "team-hub", "policy.signed.json");
    const signed = JSON.parse(readFileSync(f, "utf8")) as { body: { version: number } };
    signed.body.version = 99;
    writeFileSync(f, JSON.stringify(signed));
    assert.equal(verdict(w.op, acme, "echo hello"), "ask");
    assert.equal(verdict(w.op, free, "echo hello"), "allow");
    // An unreadable map fails closed too, instead of silently dropping every mapped floor.
    writeFileSync(join(w.op, "team-hub-map.json"), "{broken");
    assert.equal(verdict(w.op, free, "echo hello"), "ask");
  } finally { w.cleanup(); }
});

test("a home with no hub map and no named hubs behaves exactly as before (loadPolicy has no hub layer)", () => {
  const root = mkdtempSync(join(tmpdir(), "og-multihub-plain-"));
  try {
    const p = loadPolicy({ home: root, cwd: root });
    assert.equal(p.teamLayer, undefined);
    assert.equal((p as { hubLayer?: unknown }).hubLayer, undefined);
  } finally { rmTree(root); }
});

test("status: one row per hub with the aggregated fields; a hub that cannot be reached shows its error and the others still report", async () => {
  const w = world();
  try {
    const d = await w.create(undefined, w.hubDir("own"));
    const a = await w.create("himex", w.hubDir("himex"));
    const b = await w.create("acme", w.hubDir("acme"));
    await publishPolicy(a, policyDeny("deploy-prod", "himex rule"));
    await sync(a);
    const ada = await w.member(a, w.hubDir("himex"), "ada", "admin");
    const mia = await w.member(a, w.hubDir("himex"), "mia", "member");
    await sync(a);
    await requestApproval(mia.ctx, { toolName: "Bash", summary: "deploy-prod to himex", ttlSec: 3600 });
    await sync(a);
    await sync(b); await sync(d);
    for (const [n, c] of [["himex", a], ["acme", b]] as const) recordSync(w.op, n, { ok: true, at: now().toISOString() });
    recordSync(w.op, DEFAULT_HUB, { ok: true, at: now().toISOString() });
    mapDir(w.op, join(w.root), "himex");

    const rows = await collectHubStatus(w.op, w.opLedger, { now });
    assert.deepEqual(rows.map((r) => r.name), ["default", "acme", "himex"]);
    const him = rows.find((r) => r.name === "himex")!;
    assert.equal(him.role, "owner");
    assert.equal(him.kind, "folder");
    assert.equal(him.members, 3);
    assert.equal(him.devices, 3);
    assert.equal(him.policyVersion, 1);
    assert.equal(him.pendingAsks, 1);
    assert.equal(typeof him.approvalLag.oldestPendingSec, "number");
    assert.ok(him.lastSeen.oldest && him.lastSeen.oldestMember);
    assert.equal(him.lastSync.ok, true);
    assert.equal(him.error, null);
    assert.deepEqual(him.mappedDirs, [w.root]);
    assert.equal(rows.find((r) => r.name === "acme")!.members, 1);
    assert.equal(rows.find((r) => r.name === "acme")!.pendingAsks, 0);
    assert.equal(rows.find((r) => r.name === "default")!.policyVersion, 0);
    // No credentials, no addresses, in any row.
    assert.ok(!JSON.stringify(rows).includes(w.hubDir("himex")), "the hub address is never part of the status");
    void ada;

    // Now himex's hub folder disappears: with --refresh (live, read-only) its row carries the error; acme and default still report.
    rmTree(w.hubDir("himex"));
    const live = await collectHubStatus(w.op, w.opLedger, { now, refresh: true });
    const lh = live.find((r) => r.name === "himex")!;
    assert.match(lh.error ?? "", /not reachable|ENOENT|ENOTDIR/i);
    assert.equal(live.find((r) => r.name === "acme")!.error, null);
    assert.equal(live.find((r) => r.name === "default")!.error, null);
    assert.equal(live.find((r) => r.name === "acme")!.members, 1);
    // …and the cached view still tells what was last known for the broken hub.
    assert.equal(lh.members, 3);

    // A failed `team hub sync` is recorded and shown without any refresh.
    recordSync(w.op, "himex", { ok: false, at: new Date(NOW + 60_000).toISOString(), error: "hub folder is not reachable" });
    const cached = await collectHubStatus(w.op, w.opLedger, { now });
    assert.equal(cached.find((r) => r.name === "himex")!.lastSync.ok, false);
    assert.equal(cached.find((r) => r.name === "himex")!.lastSync.error, "hub folder is not reachable");
    assert.equal(cached.find((r) => r.name === "himex")!.error, "hub folder is not reachable");
    // The Turkish one-liner: counts, the broken hub, no addresses.
    const tr = summaryTr(cached, NOW);
    assert.match(tr, /3 hub/);
    assert.match(tr, /himex/);
    assert.match(tr, /hata|ulaşılamıyor/i);
    assert.ok(!tr.includes("\n"));
    assert.ok(!tr.includes(w.root));
  } finally { w.cleanup(); }
});

test("a hub that was never synced is listed with what its config knows, not dropped", async () => {
  const w = world();
  try {
    await w.create("fresh", w.hubDir("fresh"));
    const rows = await collectHubStatus(w.op, w.opLedger, { now });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.name, "fresh");
    assert.equal(rows[0]!.role, "owner");
    assert.equal(rows[0]!.lastSync.at, null);
    assert.equal(rows[0]!.members, 0);
    assert.equal(rows[0]!.synced, false);
  } finally { w.cleanup(); }
});

test("openHub opens the named hub's own context", async () => {
  const w = world();
  try {
    const a = await w.create("himex", w.hubDir("himex"));
    const c = openHub(w.op, "himex", w.opLedger, { now });
    assert.equal(c.cfg.teamId, a.cfg.teamId);
    assert.throws(() => openHub(w.op, "nope", w.opLedger), /no hub named 'nope'|not in a team/);
  } finally { w.cleanup(); }
});

// ── governance classification ────────────────────────────────────────────────

const verdictOf = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const GOV = "Changes the gate's own governance";

test("governance: creating, joining, handing over a hub and mapping a directory ask; hubs list/status stay allow", () => {
  const asks = [
    "opengate team hub create --hub folder:/srv/hubs/himex --name olga --hub-name himex",
    "opengate team hub create --hub folder:/srv/hubs/me --name olga",
    "opengate team hub join ogt1.AAAA --name olga --hub-name himex",
    "opengate team hub transfer give ogx1.AAAA",
    "opengate team hub transfer give ogx1.AAAA --hub-name himex",
    "opengate team hub transfer accept --hub-name himex",
    "opengate team hub map /home/me/clients/himex --hub-name himex",
    "opengate team hub unmap /home/me/clients/himex",
    "env OPENGATE_HOME=/x opengate team hub map . --hub-name acme",
    "node dist/cli.js team hub map . --hub-name acme",
  ];
  for (const c of asks) { const v = verdictOf(c); assert.equal(v.action, "ask", c); assert.equal(v.reason, GOV, c); }
  const free = [
    "opengate team hubs list",
    "opengate team hubs status",
    "opengate team hubs status --json",
    "opengate team hubs status --refresh --json",
    "opengate team hub status --hub-name himex",
    "git commit -m 'document team hub create and team hub map'",
    "echo team hub map",
  ];
  for (const c of free) assert.equal(verdictOf(c).action, "allow", c);
});

// ── CLI, end to end, isolated ────────────────────────────────────────────────

test("CLI: create two named hubs, join one, map, list and status (--json), with an isolated environment", { timeout: 240_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "og-multihub-cli-"));
  try {
    const bin = join(root, "bin"); mkdirSync(bin); symlinkSync(process.execPath, join(bin, "node"));
    const mk = (n: string) => { const og = join(root, n, "og"); const home = join(root, n, "home"); const hermes = join(root, n, "hermes"); for (const d of [og, home, hermes]) mkdirSync(d, { recursive: true }); return { og, env: { PATH: bin, HOME: home, HERMES_HOME: hermes, OPENGATE_HOME: og } }; };
    const CLI = join(import.meta.dirname, "cli.ts");
    const run = (p: { env: Record<string, string> }, ...args: string[]) => { const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "team", ...args], { env: p.env, encoding: "utf8", cwd: join(import.meta.dirname, "..") }); return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() }; };
    const ok = (p: { env: Record<string, string> }, ...args: string[]) => { const r = run(p, ...args); assert.equal(r.status, 0, `team ${args.join(" ")} → ${r.err}`); return r; };
    const op = mk("op"), ada = mk("ada");
    const hubA = join(root, "hubA"), hubB = join(root, "hubB");
    mkdirSync(hubA); mkdirSync(hubB);
    ok(op, "hub", "create", "--hub", `folder:${hubA}`, "--name", "olga", "--hub-name", "himex");
    ok(op, "hub", "create", "--hub", `folder:${hubB}`, "--name", "olga", "--hub-name", "acme");
    assert.equal(existsSync(join(op.og, "team-hub")), false, "named hubs never touch the single-hub paths");
    const code = ok(op, "hub", "invite", "--role", "admin", "--hub-name", "himex").out;
    ok(ada, "hub", "join", code, "--name", "ada");
    ok(op, "hub", "sync", "--hub-name", "himex");
    ok(ada, "hub", "sync");
    ok(op, "hub", "sync", "--hub-name", "acme");
    const proj = join(root, "proj"); mkdirSync(proj);
    const mapped = ok(op, "hub", "map", proj, "--hub-name", "himex");
    assert.match(mapped.out, /himex/);
    assert.equal(run(op, "hub", "map", proj, "--hub-name", "ghost").status, 1);
    // The hub that was never given a name still errors as before when the home has no default hub.
    assert.equal(run(op, "hub", "status").status, 1);
    assert.match(ok(op, "hub", "status", "--hub-name", "himex").out, /team [0-9a-f]+/);

    const list = ok(op, "hubs", "list").out;
    assert.match(list, /himex/); assert.match(list, /acme/); assert.match(list, /folder/);
    assert.ok(!list.includes(hubA), "no hub address in the list");
    const st = JSON.parse(ok(op, "hubs", "status", "--json").out) as { hubs: Array<{ name: string; kind: string; members: number; role: string; lastSync: { ok: boolean | null }; mappedDirs: string[] }>; summaryTr: string };
    assert.deepEqual(st.hubs.map((h) => h.name), ["acme", "himex"]);
    const him = st.hubs.find((h) => h.name === "himex")!;
    assert.equal(him.members, 2); assert.equal(him.role, "owner"); assert.equal(him.kind, "folder"); assert.equal(him.lastSync.ok, true);
    assert.equal(him.mappedDirs.length, 1);
    assert.match(st.summaryTr, /2 hub/);
    assert.ok(!JSON.stringify(st).includes(hubA));
    assert.match(ok(op, "hubs", "status").out, /himex/);
    // Read-only: no approval ask, no receipt of a governance verb, the state files are unchanged by status.
    const before = JSON.stringify(readdirSync(op.og, { recursive: true }).sort());
    ok(op, "hubs", "status", "--json");
    assert.equal(JSON.stringify(readdirSync(op.og, { recursive: true }).sort()), before);
    // A hub folder that vanishes is an error row on --refresh while the other hub keeps reporting.
    rmTree(hubA);
    const live = JSON.parse(ok(op, "hubs", "status", "--json", "--refresh").out) as { hubs: Array<{ name: string; error: string | null }> };
    assert.ok(live.hubs.find((h) => h.name === "himex")!.error);
    assert.equal(live.hubs.find((h) => h.name === "acme")!.error, null);
    // Unmap
    ok(op, "hub", "unmap", proj);
    assert.equal(run(op, "hub", "unmap", proj).status, 1);
    assert.match(ok(op, "hubs", "help").out, /team hubs <verb>[\s\S]*list \[--json\]/);
  } finally { rmTree(root); }
});
