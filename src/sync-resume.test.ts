import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { syncNow } from "./sync-engine.ts";
import { FolderHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { HANDOFF_MAX_BYTES, collectResumeOps, resumeBlock, syncHintLines, unpushedFromEvents } from "./sync-resume.ts";
import { writeSyncSettings } from "./sync-state.ts";
import { TaskStore } from "./tasks.ts";
import { estTokens } from "./recall.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

function device(root: string, name: string, hub: FolderHub): { home: string; ledger: Ledger; identity: Identity } {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  return { home, ledger, identity };
}
function trust(devices: Array<{ ledger: Ledger; identity: Identity }>): void {
  for (const t of devices) for (const p of devices) if (t !== p) addMember(t.ledger, { name: p.identity.name, publicKey: p.identity.publicKey, roles: ["device"] });
}
function repo(root: string, dir: string, remote = "git@example.com:acme/app.git"): string {
  const path = join(root, dir);
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(join(path, ".git", "config"), `[remote "origin"]\n\turl = ${remote}\n`);
  return path;
}

type Ev = { type: string; tool?: string; payload?: unknown };
function work(ledger: Ledger, session: string, cwd: string, evs: Ev[], ts = new Date()): void {
  for (const e of evs) ledger.append({ agent: "claude-code", sessionId: session, eventType: e.type, toolName: e.tool ?? null, cwd, payload: e.payload }, { ts: ts.toISOString() });
}
const prompt = (prompt: string): Ev => ({ type: "UserPromptSubmit", payload: { prompt } });
const edit = (file_path: string): Ev => ({ type: "PostToolUse", tool: "Edit", payload: { tool_input: { file_path } } });
const bash = (command: string, stdout = ""): Ev => ({ type: "PostToolUse", tool: "Bash", payload: { tool_input: { command }, tool_response: { stdout, stderr: "" } } });
const fail = (tool: string, error: string): Ev => ({ type: "PostToolUseFailure", tool, payload: { error } });

test("unpushedFromEvents: commits count, a push clears, failures and amends do not count", () => {
  const root = mkdtempSync(join(tmpdir(), "og-resume-git-"));
  const ledger = new Ledger(join(root, "l.db"));
  try {
    const cwd = repo(root, "p");
    work(ledger, "s", cwd, [
      bash("git commit -m one", "[main abc1234] one\n 1 file changed"),
      bash("git commit -m two", "[main bcd2345] two"),
      bash("git commit -m none", "nothing to commit, working tree clean"),
      bash("git commit --amend --no-edit", "[main cde3456] two"),
    ]);
    const all = (): ReturnType<typeof unpushedFromEvents> => unpushedFromEvents(ledger.scanAll());
    assert.deepEqual(all(), { unpushed: 2, last: "bcd2345 two" });
    work(ledger, "s", cwd, [bash("git push origin main", "To github.com:acme/app.git\n   a..b  main -> main")]);
    assert.equal(all().unpushed, 0);
    work(ledger, "s", cwd, [bash("git commit -m three", "[main def4567] three"), bash("git push", "! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs")]);
    assert.equal(all().unpushed, 1);
  } finally { ledger.close(); rmTree(root); }
});

test("story 1: device A works in P, B starts a session in P and is told; another project hears nothing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-resume-s1-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "pc-a", hub);
  const b = device(root, "mac-b", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  trust([a, b]);
  const secret = randomBytes(32);
  const pa = repo(root, "a-checkout/app");
  const pb = repo(root, "b-checkout/app"); // same origin remote, other path
  const other = repo(root, "b-checkout/other", "git@example.com:acme/other.git");
  const when = new Date(Date.now() - 3 * 3_600_000);
  work(a.ledger, "sess-1", pa, [
    prompt("add retry to the uploader"),
    prompt(`deploy with token ${SECRET} please`),
    edit(join(pa, "src/upload.ts")), edit(join(pa, "src/retry.ts")),
    bash("npm test", "ok"),
    fail("Bash", "tsc failed: TS2322 in retry.ts"),
    bash("git commit -m retry", "[main abc1234] add retry"),
    bash("git commit -m tests", "[main bcd2345] retry tests"),
    bash("git commit -m docs", "[main cde3456] docs"),
  ], when);
  a.ledger.append({ agent: "claude-code", sessionId: "sess-1", eventType: "Stop", cwd: pa }, { ts: when.toISOString() });
  new TaskStore(a.ledger).add({ content: "wire retry into the CLI", sessionId: "sess-1", sourceEventIds: [] });

  const r = await syncNow({ home: a.home, ledger: a.ledger, hubs: [hub], keys: keys(secret) });
  assert.ok(r.pushed >= 2, `brain + resume records pushed (${r.pushed})`);
  assert.deepEqual(r.problems, []);
  const got = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keys(secret) });
  assert.deepEqual(got.problems, []);

  const lines = syncHintLines(b.ledger, { cwd: pb, sessionId: "b-1" }, b.home);
  assert.equal(lines.length, 1);
  const text = lines[0]!;
  assert.match(text, /^Resume: pc-a worked here 3h ago/);
  assert.match(text, /retry/);
  assert.match(text, /src\/upload\.ts/);
  assert.match(text, /pc-a has 3 commits in this repo not pushed/);
  assert.ok(estTokens(text) <= 160, `${estTokens(text)} tokens`);
  assert.ok(!text.includes(SECRET) && !text.includes("ghp_"));
  // Shown once: a second start in the same project stays silent.
  assert.deepEqual(syncHintLines(b.ledger, { cwd: pb, sessionId: "b-2" }, b.home), []);
  // Receipted like the direction digest.
  const receipt = b.ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'SessionHint'").all() as Array<{ payload: string }>;
  assert.equal(receipt.length, 1);
  assert.ok(JSON.parse(receipt[0]!.payload).resume > 0);
  // Another project sees nothing from P.
  assert.equal(resumeBlock(b.ledger, other), null);
  assert.deepEqual(syncHintLines(b.ledger, { cwd: other, sessionId: "b-3" }, b.home), []);
  // The secret never reached the hub in clear or the other ledger.
  const hubText = readdirSync(join(root, "hub"), { recursive: true }).filter((p) => String(p).endsWith(".ogr")).map((p) => readFileSync(join(root, "hub", String(p)), "utf8")).join("\n");
  assert.ok(!hubText.includes("ghp_"));
  const stored = b.ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'SyncHandoff'").all() as Array<{ payload: string }>;
  assert.equal(stored.length, 1);
  assert.ok(!stored[0]!.payload.includes("ghp_") && !stored[0]!.payload.includes(SECRET));
  assert.ok(Buffer.byteLength(stored[0]!.payload) <= HANDOFF_MAX_BYTES + 200);
  // Applying twice (a replayed pull) stores nothing new.
  const again = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keys(secret) });
  assert.equal(again.applied, 0);
});

test("a device does not read its own handoff, and a stale one is silent", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-resume-own-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "pc-a", hub);
  const b = device(root, "mac-b", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  trust([a, b]);
  const secret = randomBytes(32);
  const p = repo(root, "app");
  work(a.ledger, "old", p, [prompt("ancient work"), edit(join(p, "x.ts"))], new Date(Date.now() - 20 * 86_400_000));
  work(a.ledger, "new", p, [prompt("fresh work"), edit(join(p, "y.ts"))], new Date(Date.now() - 60_000));
  await syncNow({ home: a.home, ledger: a.ledger, hubs: [hub], keys: keys(secret) });
  assert.equal(resumeBlock(a.ledger, p), null);
  await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keys(secret) });
  const block = resumeBlock(b.ledger, p);
  assert.ok(block);
  assert.match(block.text, /fresh work/);
  assert.doesNotMatch(block.text, /ancient/);
});

test("handoff size is bounded and measured on a heavy session", () => {
  const root = mkdtempSync(join(tmpdir(), "og-resume-size-"));
  const ledger = new Ledger(join(root, "l.db"));
  try {
    const cwd = repo(root, "p");
    const evs: Ev[] = [];
    for (let i = 0; i < 150; i++) evs.push(prompt(`prompt number ${i} `.padEnd(400, "x")), edit(join(cwd, `src/deep/path/file-${i}.ts`)), bash(`npm run some-long-command-${i} -- --flag ${"y".repeat(200)}`), fail("Bash", "z".repeat(500)));
    work(ledger, "big", cwd, evs);
    const { ops } = collectResumeOps(ledger, undefined);
    assert.equal(ops.length, 1);
    const bytes = Buffer.byteLength(JSON.stringify(ops[0]));
    assert.ok(bytes <= HANDOFF_MAX_BYTES, `${bytes} bytes`);
    assert.equal(ops[0]!.fileCount, 100); // the newest EVENTS_PER_SESSION (400) events are read
    // Unchanged session: nothing again.
    const { state } = collectResumeOps(ledger, undefined);
    assert.equal(collectResumeOps(ledger, state).ops.length, 0);
  } finally { ledger.close(); rmTree(root); }
});

test("story 5: queued but unpushed records are admitted at session start", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-resume-offline-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "pc-a", hub);
  t.after(() => a.ledger.close());
  const p = repo(root, "app");
  work(a.ledger, "s", p, [prompt("offline work"), edit(join(p, "a.ts"))]);
  assert.deepEqual(syncHintLines(a.ledger, { cwd: p }, a.home), []);
  const dead = { address: "dead:", put: async () => { throw new Error("offline"); }, get: async () => { throw new Error("offline"); }, list: async () => { throw new Error("offline"); }, heads: async () => { throw new Error("offline"); } } as unknown as FolderHub;
  await syncNow({ home: a.home, ledger: a.ledger, hubs: [dead], keys: keys(randomBytes(32)) });
  const lines = syncHintLines(a.ledger, { cwd: p }, a.home);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^Sync: \d+ changes? not pushed yet \(\d+ records? queued/);
  assert.ok(estTokens(lines[0]!) <= 40);
});
