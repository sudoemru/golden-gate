import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { ACK_KINDS, AckStore, isAckKind } from "./ack.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-ack-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { store: new AckStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("an acknowledged finding is settled at the size it was seen at", () => {
  const f = fixture();
  f.store.ack("waste", "/p/index.md", 7);
  assert.equal(f.store.settled("waste", "/p/index.md", 7), true);
  assert.equal(f.store.settled("waste", "/p/index.md", 3), true, "getting better must stay settled");
  f.cleanup();
});

test("growing past the acknowledged size re-raises it", () => {
  // The reason this is not a dismiss button. A dismiss hides the finding on the
  // day it starts mattering.
  const f = fixture();
  f.store.ack("waste", "/p/index.md", 7);
  assert.equal(f.store.settled("waste", "/p/index.md", 12), false);
  f.cleanup();
});

test("an unmeasurable finding is never done", () => {
  // A rule others use, taken outright. The failure mode of a dismiss is hiding
  // something real, so uncertainty resolves towards showing it.
  const f = fixture();
  f.store.ack("skill", "orchestration", 99);
  assert.equal(f.store.settled("skill", "orchestration", null), false);
  f.cleanup();
});

test("a finding that was never acknowledged is not settled", () => {
  const f = fixture();
  assert.equal(f.store.settled("waste", "/p/never-seen", 1), false);
  f.cleanup();
});

test("acknowledging again moves the bar instead of duplicating", () => {
  const f = fixture();
  f.store.ack("waste", "/p/a", 5);
  f.store.ack("waste", "/p/a", 20, "deliberate: it is a hub file");
  assert.equal(f.store.all().length, 1);
  assert.equal(f.store.settled("waste", "/p/a", 20), true);
  assert.equal(f.store.get("waste", "/p/a")!.note, "deliberate: it is a hub file");
  f.cleanup();
});

test("keys do not collide across kinds", () => {
  const f = fixture();
  f.store.ack("waste", "loop", 5);
  assert.equal(f.store.settled("skill", "loop", 1), false);
  f.cleanup();
});

test("unack removes it, and reports honestly when there was nothing", () => {
  const f = fixture();
  f.store.ack("gate", "Recursive force delete", 1);
  assert.equal(f.store.unack("gate", "Recursive force delete"), true);
  assert.equal(f.store.unack("gate", "Recursive force delete"), false);
  assert.equal(f.store.settled("gate", "Recursive force delete", 1), false);
  f.cleanup();
});

test("only the documented kinds are accepted", () => {
  for (const k of ACK_KINDS) assert.ok(isAckKind(k));
  assert.equal(isAckKind("whatever"), false);
});
