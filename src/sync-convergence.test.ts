// Plan 2026-09-27 section 6: once every device applied the same records, derived state is
// identical whatever order the devices synced in.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GoalStore } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { syncNow } from "./sync-engine.ts";
import { FolderHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { writeSyncSettings } from "./sync-state.ts";
import { TaskStore } from "./tasks.ts";
import { addMember, initIdentity, roster, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

type Dev = { home: string; ledger: Ledger; identity: Identity };
const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });

function device(root: string, name: string, hub: FolderHub): Dev {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  return { home, ledger, identity };
}

const trust = (x: Dev, y: Dev): void => {
  for (const [target, peer] of [[x, y], [y, x]] as const) {
    addMember(target.ledger, { name: peer.identity.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  }
};

const T0 = "2024-01-01T00:00:00.000Z";
const T1 = "2024-01-10T00:00:00.000Z";
const T2 = "2024-01-20T00:00:00.000Z";
const EARLY = "2099-02-01T00:00:00.000Z";
const LATE = "2099-03-01T00:00:00.000Z";
const CUTOFFS = ["2024-01-05T00:00:00.000Z", "2024-01-15T00:00:00.000Z", "2024-01-25T00:00:00.000Z"];

function addFact(d: Dev, content: string): void {
  const evidence = d.ledger.append({ agent: "x", sessionId: "s", eventType: "PostToolUse", payload: { content } }, { ts: T0 });
  new MemoryStore(d.ledger).add({ kind: "fact", content, scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
}

function supersede(d: Dev, oldContent: string, byContent: string, ts: string): void {
  const store = new MemoryStore(d.ledger);
  const id = (content: string) => store.all().find((f) => f.content === content)!.id;
  const [oldId, newId] = [id(oldContent), id(byContent)];
  d.ledger.appendDerived({
    agent: "operator", sessionId: "s", eventType: "FactSuperseded", cwd: "/known/scope",
    payload: { old: oldId, by: newId, because: null, via: "operator" },
  }, (_db, receipt) => store.supersedeInTransaction(oldId, newId, receipt.id), { ts });
}

function snapshot(d: Dev) {
  const facts = new MemoryStore(d.ledger);
  const byContent = (list: Array<{ content: string }>) => list.map((x) => x.content).sort();
  return {
    current: byContent(facts.current()),
    at: CUTOFFS.map((ts) => byContent(facts.at({ ts, id: Number.MAX_SAFE_INTEGER }))),
    tasks: new TaskStore(d.ledger).all().map((x) => `${x.content}|${x.closedAt}`).sort(),
    goals: new GoalStore(d.ledger).all().map((x) => `${x.content}|${x.closedAt}`).sort(),
    // Keys are fresh per world, so cross-world comparison is by name; fingerprints are checked per world below.
    roster: roster(d.ledger).members.map((m) => m.name).sort(),
    notes: new NoteStore(d.ledger).all(1000).map((n) => n.content).sort(),
  };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

test("derived state is identical on every device for every sync order (plan section 6)", async (t) => {
  const snapshots: Array<{ label: string; snap: ReturnType<typeof snapshot> }> = [];
  for (const order of permutations(["a", "b", "c"])) {
    const root = mkdtempSync(join(tmpdir(), "og-sync-conv-"));
    const hub = new FolderHub(join(root, "hub"));
    const devs: Record<string, Dev> = {};
    for (const name of ["a", "b", "c"]) devs[name] = device(root, name, hub);
    t.after(() => { Object.values(devs).forEach((d) => d.ledger.close()); rmTree(root); });
    const { a, b, c } = devs as Record<"a" | "b" | "c", Dev>;
    trust(a, b); // c is paired to a only; b learns c through a's introduction
    trust(a, c);
    const secret = randomBytes(32);
    let unresolved = 0;
    const round = async () => {
      let changed = false;
      unresolved = 0;
      for (const name of order) {
        const r = await syncNow({ home: devs[name]!.home, ledger: devs[name]!.ledger, hubs: [hub], keys: keys(secret) });
        // Hearing of a device before its introducer has synced is transient, anything else is a bug.
        assert.deepEqual(r.problems.filter((p) => p.kind !== "unresolved"), [], `order ${order.join("")}: problems syncing ${name}`);
        unresolved += r.problems.length;
        if (r.applied > 0 || r.pushed > 0 || r.queued > 0) changed = true;
      }
      return changed;
    };
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        if (await round()) continue;
        assert.equal(unresolved, 0, `order ${order.join("")}: settled with unresolved devices`);
        return;
      }
      assert.fail(`order ${order.join("")} did not settle within 5 rounds`);
    };

    // Phase 1: local creations.
    addFact(a, "F1"); addFact(a, "F2"); addFact(b, "F3");
    new TaskStore(a.ledger).add({ content: "task", sessionId: "s" });
    new GoalStore(a.ledger).add({ content: "goal", sessionId: "s" });
    for (const [name, d] of Object.entries(devs)) new NoteStore(d.ledger).add({ kind: "decision", content: `note from ${name}`, sessionId: "s" });
    await settle();

    // Phase 2: conflicting edits made on devices that already hold the entities.
    supersede(a, "F1", "F2", T1);
    supersede(b, "F1", "F3", T2);
    new TaskStore(b.ledger).close(new TaskStore(b.ledger).all()[0]!.id, EARLY);
    new TaskStore(c.ledger).close(new TaskStore(c.ledger).all()[0]!.id, LATE);
    new GoalStore(b.ledger).close(new GoalStore(b.ledger).all()[0]!.id, undefined, EARLY);
    new GoalStore(c.ledger).close(new GoalStore(c.ledger).all()[0]!.id, undefined, LATE);
    await settle();

    const fingerprints = (d: Dev) => roster(d.ledger).members.map((m) => m.fingerprint).sort();
    const expected = [a, b, c].map((d) => d.identity.fingerprint).sort();
    for (const d of [a, b, c]) assert.deepEqual(fingerprints(d), expected, `order ${order.join("")}: roster fingerprints of ${d.identity.name}`);
    for (const name of order) snapshots.push({ label: `order ${order.join("")} device ${name}`, snap: snapshot(devs[name]!) });
  }
  assert.equal(snapshots.length, 18);
  const [first, ...rest] = snapshots;
  for (const field of Object.keys(first!.snap) as Array<keyof typeof first.snap>) {
    for (const other of rest) {
      assert.deepEqual(other.snap[field], first!.snap[field], `${field}: ${other.label} differs from ${first!.label}`);
    }
  }
  // Sanity: the converged state is the interesting one, not an empty world.
  assert.deepEqual(first!.snap.current, ["F2", "F3"]);
  assert.deepEqual(first!.snap.at, [["F1", "F2", "F3"], ["F2", "F3"], ["F2", "F3"]]);
  assert.equal(first!.snap.notes.length, 3);
  assert.deepEqual(first!.snap.tasks, [`task|${EARLY}`]);
  assert.deepEqual(first!.snap.goals, [`goal|${EARLY}`]);
  assert.deepEqual(first!.snap.roster, ["a", "b", "c"]);
});
