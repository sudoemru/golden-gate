import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GENESIS_HASH, Ledger, eventHash, truncatePayload, payloadSize } from "./ledger.ts";
import { makeAnchor, checkAnchor } from "./anchor.ts";
import { rmTree } from "./fs.testkit.ts";

function tempHome(): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "opengate-v2-"));
  return { dir, path: join(dir, "ledger.db"), cleanup: () => rmTree(dir) };
}

const ev = (i: number) => ({ agent: "t", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i, pad: "x".repeat(i) } });

/** Write a v1 (pre-payload_bytes-hash) event exactly as old code did, straight into the table. */
function legacyAppend(path: string, i: number): void {
  const raw = new DatabaseSync(path);
  const last = raw.prepare("SELECT hash FROM events ORDER BY id DESC LIMIT 1").get() as { hash: string } | undefined;
  const prev = last?.hash ?? GENESIS_HASH;
  const e = ev(i);
  const payload = truncatePayload(e.payload);
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const hash = eventHash(prev, ts, { agent: e.agent, sessionId: e.sessionId, eventType: e.eventType, toolName: e.toolName, cwd: null }, payload);
  raw.prepare("INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(ts, e.agent, e.sessionId, e.eventType, e.toolName, payload, payloadSize(e.payload), null, prev, hash);
  raw.close();
}

test("v2: a fresh ledger hashes payload_bytes from the first event, no receipt needed", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 0; i < 4; i++) l.append(ev(i));
  assert.equal(l.verify().ok, true);
  assert.equal(l.recent(10).some((e) => e.eventType === "HashSchemeUpgraded"), false);
  l.close(); h.cleanup();
});

test("v2: tampering payload_bytes on a v2 event is caught and named", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 0; i < 5; i++) l.append(ev(i + 1));
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET payload_bytes = 1 WHERE id = 3").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 3);
  l.close(); h.cleanup();
});

test("v2: setting payload_bytes NULL, or flipping the hash_scheme column, does not hide a change", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 0; i < 4; i++) l.append(ev(i + 1));
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET payload_bytes = NULL, hash_scheme = 1 WHERE id = 4").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 4);
  l.close(); h.cleanup();
});

test("v1 -> v2: an old chain is upgraded by a receipt on the next append; whole mixed chain verifies", () => {
  const h = tempHome();
  new Ledger(h.path).close(); // create schema
  for (let i = 0; i < 4; i++) legacyAppend(h.path, i + 1);
  const l = new Ledger(h.path);
  assert.equal(l.verify().ok, true, "v1 chain verifies with the v1 rule");
  const headBefore = (l.database.prepare("SELECT id, hash FROM events ORDER BY id DESC LIMIT 1").get() as { id: number; hash: string });
  const anchor = makeAnchor(l, h.dir);
  l.append(ev(9));
  l.append(ev(10));
  const types = l.recent(10).map((e) => e.eventType).reverse();
  assert.deepEqual(types, ["PostToolUse", "PostToolUse", "PostToolUse", "PostToolUse", "HashSchemeUpgraded", "PostToolUse", "PostToolUse"]);
  const r = l.verify();
  assert.deepEqual({ ok: r.ok, count: r.count }, { ok: true, count: 7 });
  // the old anchor (v1 head) is still honoured
  const chk = checkAnchor(l, anchor, { home: h.dir });
  assert.equal(chk.ok, true, chk.problems.join("; "));
  assert.equal((l.database.prepare("SELECT hash FROM events WHERE id = ?").get(headBefore.id) as { hash: string }).hash, headBefore.hash);
  l.close(); h.cleanup();
});

test("v1 -> v2: only one receipt is written; a second open does not add another", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  legacyAppend(h.path, 1);
  const l = new Ledger(h.path);
  l.append(ev(2)); l.close();
  const l2 = new Ledger(h.path);
  l2.append(ev(3));
  const n = (l2.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'HashSchemeUpgraded'").get() as { n: number }).n;
  assert.equal(n, 1);
  l2.close(); h.cleanup();
});

test("mixed chain: payload_bytes tamper on a v2 event after the receipt is caught", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  for (let i = 0; i < 3; i++) legacyAppend(h.path, i + 1);
  const l = new Ledger(h.path);
  l.append(ev(5)); l.append(ev(6));
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET payload_bytes = 7 WHERE id = 6").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 6);
  l.close(); h.cleanup();
});

test("mixed chain: payload_bytes of a legacy (v1) event is pinned by the receipt digest", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  for (let i = 0; i < 3; i++) legacyAppend(h.path, i + 1);
  const l = new Ledger(h.path);
  l.append(ev(5));
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET payload_bytes = 99999 WHERE id = 2").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 4, "the receipt (id 4) is where the legacy digest no longer matches");
  l.close(); h.cleanup();
});

test("downgrade: deleting the receipt, or relabelling it, breaks the chain", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  for (let i = 0; i < 2; i++) legacyAppend(h.path, i + 1);
  const l = new Ledger(h.path);
  l.append(ev(5)); l.append(ev(6));
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET event_type = 'PostToolUse' WHERE event_type = 'HashSchemeUpgraded'").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  l.close(); h.cleanup();
});

test("v2 events written without any receipt in a v1 chain do not verify (cannot forge an epoch by editing hash_scheme)", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  legacyAppend(h.path, 1);
  const l = new Ledger(h.path);
  l.append(ev(2)); // writes receipt + v2 event
  const raw = new DatabaseSync(h.path);
  raw.prepare("DELETE FROM events WHERE event_type = 'HashSchemeUpgraded'").run();
  raw.close();
  assert.equal(l.verify().ok, false);
  l.close(); h.cleanup();
});

test("sealed payloads: v2 stays plaintext-hashed and payload_bytes tamper is still caught", () => {
  const h = tempHome();
  const env = { OPENGATE_KEY: "a".repeat(64) } as Record<string, string>;
  const l = new Ledger(h.path, env);
  for (let i = 0; i < 3; i++) l.append(ev(i + 1));
  assert.equal(l.verify().ok, true);
  const raw = new DatabaseSync(h.path);
  raw.prepare("UPDATE events SET payload_bytes = 2 WHERE id = 2").run();
  raw.close();
  const r = l.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 2);
  l.close(); h.cleanup();
});

test("appendMany on a v1 chain also upgrades once", () => {
  const h = tempHome();
  new Ledger(h.path).close();
  legacyAppend(h.path, 1);
  const l = new Ledger(h.path);
  l.appendMany([{ event: ev(2) }, { event: ev(3) }]);
  assert.equal(l.verify().ok, true);
  assert.equal((l.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'HashSchemeUpgraded'").get() as { n: number }).n, 1);
  l.close(); h.cleanup();
});
