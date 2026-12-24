/**
 * `team hubs status` without --refresh: a vanished folder hub is an ERROR (the hub root is checked with one stat, no
 * network), and every hub row carries the team-rules version / in-sync state from `rulesStatus` (offline).
 * Everything under a temp root; user homes are temp dirs (nothing touches the real ~/.claude).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { FolderHub } from "./sync-hub.ts";
import { createTeam, publishRules, setOwnerApply, sync } from "./team-hub.ts";
import { hubHome } from "./team-hub-map.ts";
import { collectHubStatus } from "./team-hubs.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const now = () => new Date(NOW);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "og-hubstatus-"));
  const op = join(root, "operator"); mkdirSync(op, { recursive: true });
  const ledger = new Ledger(join(op, "ledger.db"));
  const uh = join(root, "user-home"); mkdirSync(uh, { recursive: true });
  const dir = (n: string) => join(root, "hubs", n);
  const create = (name: string) => createTeam(hubHome(op, name), ledger, { hub: `folder:${dir(name)}`, name: "olga", hubImpl: new FolderHub(dir(name)), now, roster: false });
  return { root, op, ledger, uh, dir, create, cleanup: () => { ledger.close(); rmTree(root); } };
}

test("hubs status: a vanished folder hub is an error without --refresh, the healthy hub stays ok", async () => {
  const s = setup();
  try {
    const a = await s.create("himex"); const b = await s.create("acme");
    await sync(a); await sync(b);
    const before = await collectHubStatus(s.op, s.ledger, { now });
    assert.deepEqual(before.map((r) => [r.name, r.error]), [["acme", null], ["himex", null]]);
    rmTree(s.dir("himex"));
    const after = await collectHubStatus(s.op, s.ledger, { now });
    const himex = after.find((r) => r.name === "himex")!, acme = after.find((r) => r.name === "acme")!;
    assert.match(himex.error ?? "", /not reachable/);
    assert.equal(acme.error, null);
    assert.equal(himex.synced, true, "the cached view is still shown beside the error");
  } finally { s.cleanup(); }
});

test("hubs status: JSON rows carry the team-rules version and in-sync state of each hub (offline)", async () => {
  const s = setup();
  try {
    const a = await s.create("himex"); const b = await s.create("acme");
    await publishRules(a, { text: "Rule one.\n" });
    setOwnerApply(a, true); // owner device skips team rules by default (todo 366)
    await sync(a, { userHome: s.uh }); await sync(b, { userHome: s.uh });
    let rows = await collectHubStatus(s.op, s.ledger, { now, userHome: s.uh });
    const himex = () => rows.find((r) => r.name === "himex")!;
    assert.equal(himex().rules.version, 1);
    assert.equal(himex().rules.appliedVersion, 1);
    assert.equal(himex().rules.inSync, true);
    assert.equal(himex().rules.hubVersion, null, "without --refresh the hub's own version is not known");
    assert.deepEqual(rows.find((r) => r.name === "acme")!.rules, { version: 0, hubVersion: null, appliedVersion: 0, inSync: true, withdrawn: false, files: 0 }, "a hub with no rules is in sync with nothing");
    // The member edits the block by hand: not in sync any more.
    const f = join(s.uh, ".claude", "CLAUDE.md");
    writeFileSync(f, "# edited\n");
    rows = await collectHubStatus(s.op, s.ledger, { now, userHome: s.uh });
    assert.equal(himex().rules.inSync, false);
    // --refresh also reports the hub's version.
    rows = await collectHubStatus(s.op, s.ledger, { now, userHome: s.uh, refresh: true });
    assert.equal(himex().rules.hubVersion, 1);
  } finally { s.cleanup(); }
});
