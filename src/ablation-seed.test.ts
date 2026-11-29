import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { deliveryOf, seedBrain } from "./ablation-seed.ts";
import { rmTree } from "./fs.testkit.ts";

test("seedBrain retires the stale fact through a real FactSuperseded receipt; the correct one stands", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-seed-")));
  t.after(() => rmTree(dir));
  const og = join(dir, ".opengate");
  const { ids } = seedBrain(og, [
    { content: "The project requires Node >= 22.5 and uses node:sqlite.", supersededBy: 1 },
    { content: "The project requires Node >= 22.13; the earlier 22.5 floor was wrong because node:sqlite is flagged before 22.13." },
    { content: "Release tags are cut by the operator only." },
  ], "/work");
  const ledger = new Ledger(join(og, "ledger.db"));
  t.after(() => ledger.close());
  const store = new MemoryStore(ledger);
  assert.equal(store.get(ids[0]!)!.supersededBy, ids[1]);
  assert.deepEqual(store.current("/work").map((m) => m.id), [ids[1], ids[2]]);
  assert.equal(ledger.scanAll().filter((e) => e.eventType === "FactSuperseded").length, 1);
});

test("deliveryOf never offers a superseded fact", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-seed-")));
  t.after(() => rmTree(dir));
  const og = join(dir, ".opengate");
  const { ids } = seedBrain(og, [
    { content: "The project requires Node >= 22.5 and uses node:sqlite.", supersededBy: 1 },
    { content: "The project requires Node >= 22.13; the earlier 22.5 floor was wrong because node:sqlite is flagged before 22.13." },
  ], "/work");
  const d = deliveryOf(og, "What is the minimum Node version the project requires for node:sqlite?", "/work");
  assert.ok(!d.hintFactIds.includes(ids[0]!) && !d.recallFactIds.includes(ids[0]!));
  assert.deepEqual(d.standingIds, [ids[1]]);
  assert.ok(d.recallFactIds.includes(ids[1]!), JSON.stringify(d));
});
