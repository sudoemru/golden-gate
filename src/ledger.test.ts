import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { GENESIS_HASH, Ledger, MAX_PAYLOAD_BYTES, transactionEventSql, truncatePayload } from "./ledger.ts";
import { isSealed } from "./crypto.ts";
import { rmTree } from "./fs.testkit.ts";

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "opengate-"));
  return { path: join(dir, "ledger.db"), cleanup: () => rmTree(dir) };
}

/** A ledger in a temp dir, with its cleanup. */
function fresh() {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  return { ledger, cleanup: () => { ledger.close(); cleanup(); } };
}

test("appends chain onto the genesis hash", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  const a = ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" } } });
  const b = ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Read" });
  assert.equal(a.prevHash, GENESIS_HASH);
  assert.equal(b.prevHash, a.hash);
  assert.notEqual(a.hash, b.hash);
  ledger.close();
  cleanup();
});

test("append, appendDerived, and transactEvent produce byte-identical hashes", () => {
  const fixtures = [fresh(), fresh(), fresh()];
  const input = { agent: "test", sessionId: "s1", eventType: "ApprovalPending", toolName: "Bash", payload: { code: "1234" }, cwd: "/work" };
  const ts = "2026-09-27T12:00:00.000Z";
  try {
    const direct = fixtures[0]!.ledger.append(input, { ts });
    const derived = fixtures[1]!.ledger.appendDerived(input, () => null, { ts }).event;
    const transacted = fixtures[2]!.ledger.transactEvent(
      () => ({ event: input, value: null }),
      { ts, window: { sessionId: "s1", since: "2026-09-27T11:50:00.000Z", eventTypes: ["ApprovalPending"] } },
    ).event!;
    assert.equal(derived.hash, direct.hash);
    assert.equal(transacted.hash, direct.hash);
    assert.deepEqual(
      [derived.prevHash, derived.payload, derived.payloadBytes],
      [direct.prevHash, direct.payload, direct.payloadBytes],
    );
    assert.deepEqual(
      [transacted.prevHash, transacted.payload, transacted.payloadBytes],
      [direct.prevHash, direct.payload, direct.payloadBytes],
    );
  } finally {
    for (const f of fixtures) f.cleanup();
  }
});

test("transactEvent reads only requested session events inside its time window", () => {
  const f = fresh();
  try {
    const old = f.ledger.append({ agent: "a", sessionId: "wanted", eventType: "ApprovalPending" }, { ts: "2026-09-27T11:49:59.999Z" });
    const unrelated = f.ledger.append({ agent: "a", sessionId: "wanted", eventType: "PostToolUse" }, { ts: "2026-09-27T11:55:00.000Z" });
    const otherSession = f.ledger.append({ agent: "a", sessionId: "other", eventType: "ApprovalPending" }, { ts: "2026-09-27T11:56:00.000Z" });
    const pending = f.ledger.append({ agent: "a", sessionId: "wanted", eventType: "ApprovalPending" }, { ts: "2026-09-27T11:57:00.000Z" });
    const approved = f.ledger.append({ agent: "a", sessionId: "wanted", eventType: "ApprovalApproved" }, { ts: "2026-09-27T11:58:00.000Z" });
    let seen: number[] = [];
    f.ledger.transactEvent(
      (events) => { seen = events.map((event) => event.id); return { event: null, value: null }; },
      {
        window: {
          sessionId: "wanted",
          since: "2026-09-27T11:50:00.000Z",
          eventTypes: ["ApprovalPending", "ApprovalApproved"],
        },
      },
    );
    assert.deepEqual(seen, [pending.id, approved.id]);
    assert.ok(!seen.includes(old.id));
    assert.ok(!seen.includes(unrelated.id));
    assert.ok(!seen.includes(otherSession.id));
  } finally {
    f.cleanup();
  }
});

test("transactEvent window query uses the timestamp index, not the session index", () => {
  const f = fresh();
  try {
    const plan = f.ledger.database.prepare(`EXPLAIN QUERY PLAN ${transactionEventSql(2)}`)
      .all("2026-09-27T11:50:00.000Z", "s1", "ApprovalPending", "ApprovalApproved") as Array<{ detail: string }>;
    assert.ok(plan.some((row) => /USING INDEX idx_events_ts \(ts>\?\)/.test(row.detail)), JSON.stringify(plan));
    assert.ok(plan.every((row) => !/idx_events_session/.test(row.detail)), JSON.stringify(plan));
  } finally {
    f.cleanup();
  }
});

test("verify passes on an untouched ledger", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  for (let i = 0; i < 25; i++) {
    ledger.append({ agent: "test", sessionId: `s${i % 3}`, eventType: "PostToolUse", toolName: "Bash", payload: { i } });
  }
  const res = ledger.verify();
  assert.equal(res.ok, true);
  assert.equal(res.count, 25);
  ledger.close();
  cleanup();
});

test("verify names the row where tampering happened", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  for (let i = 0; i < 5; i++) {
    ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i } });
  }
  // Rewrite history behind the ledger's back.
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE events SET payload = ? WHERE id = 3").run(JSON.stringify({ i: 999 }));
  raw.close();
  const res = ledger.verify();
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtId, 3);
  ledger.close();
  cleanup();
});

test("deleting a row breaks the chain at the next row", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  for (let i = 0; i < 5; i++) {
    ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i } });
  }
  const raw = new DatabaseSync(path);
  raw.prepare("DELETE FROM events WHERE id = 2").run();
  raw.close();
  const res = ledger.verify();
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtId, 3);
  ledger.close();
  cleanup();
});

test("oversized payloads are truncated with an explicit marker", () => {
  const big = { data: "x".repeat(MAX_PAYLOAD_BYTES * 2) };
  const stored = truncatePayload(big);
  assert.ok(stored);
  // The marker now sits on the oversized FIELD, so the rest of the payload
  // survives; see "truncation sacrifices the oversized field" below.
  const parsed = JSON.parse(stored!);
  assert.equal(parsed.data.__opengate_truncated, true);
  assert.ok(parsed.data.originalBytes > MAX_PAYLOAD_BYTES);
  assert.ok(typeof parsed.data.head === "string" && parsed.data.head.length > 0);
  // Small payloads pass through byte-identical.
  assert.equal(truncatePayload({ a: 1 }), '{"a":1}');
  assert.equal(truncatePayload(null), null);
  assert.equal(truncatePayload(undefined), null);
});

test("truncation sacrifices the oversized field, not its small neighbours", () => {
  // Found by end-to-end test: a 40 KB tool_response used to take the whole
  // payload with it, including the ~20-byte effort level we specifically
  // record — and the calls with huge responses are exactly the ones whose
  // effort we most want to see.
  const stored = truncatePayload({
    tool_input: { file_path: "/a.ts" },
    effort: { level: "high" },
    tool_response: { content: "x".repeat(MAX_PAYLOAD_BYTES * 2) },
  });
  const p = JSON.parse(stored!) as Record<string, any>;
  assert.deepEqual(p.effort, { level: "high" });
  assert.deepEqual(p.tool_input, { file_path: "/a.ts" });
  assert.equal(p.tool_response.__opengate_truncated, true);
  assert.ok(p.tool_response.originalBytes > MAX_PAYLOAD_BYTES * 2);
  assert.ok(Buffer.byteLength(stored!, "utf8") <= MAX_PAYLOAD_BYTES);
});

test("a payload that is huge in every field still degrades to a whole-payload marker", () => {
  const big = "y".repeat(MAX_PAYLOAD_BYTES);
  const stored = truncatePayload(Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`f${i}`, big]),
  ));
  assert.ok(Buffer.byteLength(stored!, "utf8") <= MAX_PAYLOAD_BYTES + 200);
  assert.equal(JSON.parse(stored!).__opengate_truncated, true);
});

test("a non-object payload that is too big still truncates", () => {
  const stored = truncatePayload("z".repeat(MAX_PAYLOAD_BYTES * 2));
  assert.equal(JSON.parse(stored!).__opengate_truncated, true);
});

test("recent() filters by session and tool", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash" });
  ledger.append({ agent: "test", sessionId: "s2", eventType: "PostToolUse", toolName: "Read" });
  ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Read" });
  assert.equal(ledger.recent(10, { sessionId: "s1" }).length, 2);
  assert.equal(ledger.recent(10, { toolName: "Read" }).length, 2);
  assert.equal(ledger.recent(10, { sessionId: "s1", toolName: "Read" }).length, 1);
  ledger.close();
  cleanup();
});

test("writeEvents and getMany narrow provenance reads in SQL", () => {
  const f = fresh();
  const read = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" });
  const write = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Write" });
  const edit = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Edit" });
  const multi = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "MultiEdit" });
  const notebook = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "NotebookEdit" });
  f.ledger.append({ agent: "a", sessionId: "s", eventType: "PreToolUse", toolName: "Write" });

  assert.deepEqual(f.ledger.writeEvents().map((event) => event.id), [write.id, edit.id, multi.id, notebook.id]);
  assert.deepEqual(f.ledger.getMany([notebook.id, read.id, read.id, 999_999]).map((event) => event.id), [read.id, notebook.id]);
  f.cleanup();
});

test("appendMany keeps the chain valid across a batch", () => {
  const f = fresh();
  f.ledger.appendMany([1, 2, 3].map((i) => ({
    event: { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { i } },
    ts: `2026-08-0${i}T10:00:00.000Z`,
    sourceUuid: `u${i}`,
  })));
  assert.equal(f.ledger.verify().ok, true);
  assert.equal(f.ledger.scanAll().length, 3);
  f.cleanup();
});

test("re-importing the same history writes nothing and leaves the chain valid", () => {
  // The whole point of source_uuid. A second run must be a no-op, not a second
  // copy of the operator's past.
  const f = fresh();
  const items = [1, 2].map((i) => ({
    event: { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { i } },
    ts: `2026-08-0${i}T10:00:00.000Z`,
    sourceUuid: `u${i}`,
  }));
  assert.equal(f.ledger.appendMany(items), 2);
  assert.equal(f.ledger.appendMany(items), 0);
  assert.equal(f.ledger.scanAll().length, 2);
  assert.equal(f.ledger.verify().ok, true);
  f.cleanup();
});

test("a skipped duplicate does not break the chain for the rows after it", () => {
  // If a skipped row advanced prevHash, every later row would link to a hash
  // that is not in the table and verify() would fail.
  const f = fresh();
  const mk = (i: number) => ({
    event: { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { i } },
    ts: `2026-08-0${i}T10:00:00.000Z`,
    sourceUuid: `u${i}`,
  });
  f.ledger.appendMany([mk(1)]);
  assert.equal(f.ledger.appendMany([mk(1), mk(2), mk(3)]), 2);
  assert.equal(f.ledger.verify().ok, true);
  assert.equal(f.ledger.scanAll().length, 3);
  f.cleanup();
});

test("an imported event keeps the timestamp it actually happened at", () => {
  const f = fresh();
  f.ledger.appendMany([{
    event: { agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read" },
    ts: "2026-01-15T08:30:00.000Z",
    sourceUuid: "old",
  }]);
  assert.equal(f.ledger.scanAll()[0]!.ts, "2026-01-15T08:30:00.000Z");
  f.cleanup();
});

// ── at-rest encryption ──────────────────────────────────────────────────────

const KEY = randomBytes(32).toString("hex");

test("with no OPENGATE_KEY, behaviour is byte-for-byte unchanged", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path, {});
  assert.equal(ledger.keyStatus, "absent");
  const a = ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 1 } });
  assert.equal(a.encrypted, false);
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT payload FROM events WHERE id = ?").get(a.id) as { payload: string };
  assert.equal(isSealed(row.payload), false);
  assert.equal(row.payload, a.payload);
  raw.close();
  ledger.close();
  cleanup();
});

test("with a key, the stored payload is sealed and reads come back decrypted", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path, { OPENGATE_KEY: KEY });
  assert.equal(ledger.keyStatus, "ok");
  const plaintext = { tool_input: { command: "ls -la" } };
  const a = ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: plaintext });

  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT payload FROM events WHERE id = ?").get(a.id) as { payload: string };
  assert.equal(isSealed(row.payload), true);
  raw.close();

  const back = ledger.scanAll()[0]!;
  assert.equal(back.encrypted, false);
  assert.equal(back.payload, JSON.stringify(plaintext));
  ledger.close();
  cleanup();
});

test("the hash of an event is identical whether or not it is stored encrypted", () => {
  const { path: plainPath, cleanup: cleanup1 } = tempDb();
  const { path: encPath, cleanup: cleanup2 } = tempDb();
  const plain = new Ledger(plainPath, {});
  const enc = new Ledger(encPath, { OPENGATE_KEY: KEY });
  const input = { agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { cmd: "ls" } } as const;
  const ts = "2026-09-16T10:00:00.000Z";
  const a = plain.append(input, { ts });
  const b = enc.append(input, { ts });
  assert.equal(a.hash, b.hash);
  assert.equal(a.payloadBytes, b.payloadBytes);
  plain.close(); enc.close();
  cleanup1(); cleanup2();
});

test("payload_bytes reflects the plaintext size, unaffected by encryption", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path, { OPENGATE_KEY: KEY });
  const payload = { data: "x".repeat(500) };
  const a = ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload });
  assert.equal(a.payloadBytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));
  ledger.close();
  cleanup();
});

test("a mixed ledger — plain rows followed by encrypted rows — verifies clean", () => {
  const { path, cleanup } = tempDb();
  const noKey = new Ledger(path, {});
  noKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 1 } });
  noKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 2 } });
  noKey.close();

  const withKey = new Ledger(path, { OPENGATE_KEY: KEY });
  withKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 3 } });
  withKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 4 } });
  const res = withKey.verify();
  assert.equal(res.ok, true);
  assert.equal(res.count, 4);
  assert.equal(res.unverifiable, 0);
  assert.deepEqual(withKey.scanAll().map((e) => e.payload), ['{"i":1}', '{"i":2}', '{"i":3}', '{"i":4}']);
  withKey.close();
  cleanup();
});

test("verify() without the key reports encrypted rows as unverifiable, not tampered", () => {
  const { path, cleanup } = tempDb();
  const withKey = new Ledger(path, { OPENGATE_KEY: KEY });
  for (let i = 0; i < 3; i++) {
    withKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i } });
  }
  withKey.close();

  const noKey = new Ledger(path, {});
  const res = noKey.verify();
  assert.equal(res.brokenAtId, null); // NOT reported as tampering
  assert.equal(res.unverifiable, 3);
  assert.equal(res.ok, false); // honest: cannot claim the chain verified when 3 rows could not be checked
  assert.equal(res.count, 3);
  noKey.close();
  cleanup();
});

test("verify() with the WRONG key also reports unverifiable, not tampered", () => {
  const { path, cleanup } = tempDb();
  const withKey = new Ledger(path, { OPENGATE_KEY: KEY });
  withKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 1 } });
  withKey.close();

  const wrongKey = new Ledger(path, { OPENGATE_KEY: randomBytes(32).toString("hex") });
  const res = wrongKey.verify();
  assert.equal(res.brokenAtId, null);
  assert.equal(res.unverifiable, 1);
  assert.equal(res.ok, false);
  wrongKey.close();
  cleanup();
});

test("a malformed OPENGATE_KEY refuses the write — the event is not recorded", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path, { OPENGATE_KEY: "not-a-valid-key" });
  assert.equal(ledger.keyStatus, "malformed");
  assert.ok(ledger.keyError);
  assert.throws(() => ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 1 } }));
  assert.equal(ledger.scanAll().length, 0); // nothing written — no silent plaintext fallback
  ledger.close();
  cleanup();
});

test("a malformed key does not stop reads of an already-plain ledger", () => {
  const { path, cleanup } = tempDb();
  const noKey = new Ledger(path, {});
  noKey.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i: 1 } });
  noKey.close();

  const bad = new Ledger(path, { OPENGATE_KEY: "not-a-valid-key" });
  assert.equal(bad.scanAll().length, 1);
  assert.equal(bad.verify().ok, true);
  bad.close();
  cleanup();
});

// ── tool rate reservations ────────────────────────────────────────────────────────────────────────

test("toolCountSince counts reservations and isolates every bucket key", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const base = { now, agent: "codex", sessionId: "s", cwd: "/p" as string | null, toolName: "Bash", rules: [{ ruleId: "r", windowS: 60, max: 10, layer: "home" as const }] };
  for (let i = 0; i < 4; i++) assert.equal(ledger.reserveToolRates(base).ok, true);
  const q = { since: "2026-09-27T11:59:00.000Z", agent: "codex", cwd: "/p" as string | null, toolName: "Bash", ruleId: "r" };
  assert.equal(ledger.toolCountSince(q), 4);
  assert.equal(ledger.toolCountSince({ ...q, agent: "other" }), 0);
  assert.equal(ledger.toolCountSince({ ...q, cwd: "/other" }), 0);
  assert.equal(ledger.toolCountSince({ ...q, toolName: "Read" }), 0);
  assert.equal(ledger.toolCountSince({ ...q, ruleId: "other" }), 0);
  assert.equal(ledger.toolCountSince({ ...q, cwd: null }), 0);
  cleanup();
});

test("toolCountSince excludes the exact lower boundary and includes one millisecond newer", () => {
  const { ledger, cleanup } = fresh();
  const rule = { ruleId: "r", windowS: 60, max: 10, layer: "home" as const };
  ledger.reserveToolRates({ now: new Date("2026-09-27T11:59:00.000Z"), agent: "a", sessionId: "s", cwd: null, toolName: "Bash", rules: [rule] });
  ledger.reserveToolRates({ now: new Date("2026-09-27T11:59:00.001Z"), agent: "a", sessionId: "s", cwd: null, toolName: "Bash", rules: [rule] });
  assert.equal(ledger.toolCountSince({ since: "2026-09-27T11:59:00.000Z", agent: "a", cwd: null, toolName: "Bash", ruleId: "r" }), 1);
  cleanup();
});

test("concurrent ledgers cannot both consume the last rate slot", async () => {
  const { path, cleanup } = tempDb();
  const a = new Ledger(path);
  const b = new Ledger(path);
  const q = { now: new Date("2026-09-27T12:00:00.000Z"), agent: "a", sessionId: "s", cwd: "/p" as string | null, toolName: "Bash", rules: [{ ruleId: "r", windowS: 60, max: 1, layer: "home" as const }] };
  const results = await Promise.all([Promise.resolve().then(() => a.reserveToolRates(q)), Promise.resolve().then(() => b.reserveToolRates(q))]);
  assert.equal(results.filter((x) => x.ok).length, 1);
  assert.equal(results.filter((x) => !x.ok).length, 1);
  assert.equal(a.scanAll().filter((e) => e.eventType === "ToolRateReserved").length, 1);
  a.close(); b.close(); cleanup();
});

test("encrypted rate payloads count with the key and cannot be counted with a missing or wrong key", () => {
  const { path, cleanup } = tempDb();
  const key = randomBytes(32).toString("base64");
  const writer = new Ledger(path, { OPENGATE_KEY: key });
  writer.reserveToolRates({ now: new Date("2026-09-27T12:00:00.000Z"), agent: "a", sessionId: "s", cwd: null, toolName: "Bash", rules: [{ ruleId: "r", windowS: 60, max: 2, layer: "home" }] });
  const q = { since: "2026-09-27T11:59:00.000Z", agent: "a", cwd: null, toolName: "Bash", ruleId: "r" };
  assert.equal(writer.toolCountSince(q), 1);
  writer.close();
  assert.throws(() => new Ledger(path, {}).toolCountSince(q));
  assert.throws(() => new Ledger(path, { OPENGATE_KEY: randomBytes(32).toString("base64") }).toolCountSince(q));
  cleanup();
});

// ── counters() — budget rules (2.21) ────────────────────────────────────────

test("counters(): calls_this_session counts only this session's PostToolUse rows", () => {
  const { ledger, cleanup } = fresh();
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash" });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Read" });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PreToolUse", toolName: "Bash" }); // not a call
  ledger.append({ agent: "a", sessionId: "s2", eventType: "PostToolUse", toolName: "Bash" }); // other session
  assert.equal(ledger.counters("s1", null).callsThisSession, 2);
  cleanup();
});

test("counters(): calls_today is the UTC day, independent of session", () => {
  const { ledger, cleanup } = fresh();
  const today = "2026-09-16T10:00:00.000Z";
  const yesterday = "2026-09-15T23:59:00.000Z";
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash" }, { ts: today });
  ledger.append({ agent: "a", sessionId: "s2", eventType: "PostToolUse", toolName: "Read" }, { ts: today });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash" }, { ts: yesterday });
  assert.equal(ledger.counters("nobody-in-particular", null, new Date(today)).callsToday, 2);
  cleanup();
});

test("counters(): the UTC day is half-open — its last millisecond counts, the next midnight does not", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-16T12:00:00.000Z");
  for (const ts of ["2026-09-16T00:00:00.000Z", "2026-09-16T23:59:59.999Z", "2026-09-17T00:00:00.000Z", "2026-09-15T23:59:59.999Z"]) {
    ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p" }, { ts });
  }
  const c = ledger.counters("s1", "/p", now);
  assert.equal(c.callsToday, 2);
  assert.equal(c.eventsThisScopeToday, 2);
  cleanup();
});

test("counters(): events_this_scope_today counts any event type matching cwd, today only", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-16T12:00:00.000Z");
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p" }, { ts: now.toISOString() });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", cwd: "/p" }, { ts: now.toISOString() });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/other" }, { ts: now.toISOString() });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p" }, { ts: "2026-09-15T00:00:00.000Z" });
  assert.equal(ledger.counters("s1", "/p", now).eventsThisScopeToday, 2);
  cleanup();
});

test("counters(): spend_usd_today sums today's distill cost_usd, and skips events with none", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-16T12:00:00.000Z");
  ledger.append({ agent: "a", sessionId: "s1", eventType: "distill", payload: { cost_usd: 1.25 } }, { ts: now.toISOString() });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "distill", payload: { cost_usd: 0.5 } }, { ts: now.toISOString() });
  ledger.append({ agent: "a", sessionId: "s1", eventType: "distill", payload: { batches: 1 } }, { ts: now.toISOString() }); // no cost_usd
  ledger.append({ agent: "a", sessionId: "s1", eventType: "distill", payload: { cost_usd: 9 } }, { ts: "2026-09-15T00:00:00.000Z" }); // yesterday
  const c = ledger.counters("s1", null, now);
  assert.equal(c.spendUsdToday, 1.75);
  assert.equal(c.spendUsdTodayKnown, true);
  cleanup();
});

test("counters(): with no distill events today, spend is honestly 0 and unknown — never estimated", () => {
  const { ledger, cleanup } = fresh();
  ledger.append({ agent: "a", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash" });
  const c = ledger.counters("s1", null, new Date());
  assert.equal(c.spendUsdToday, 0);
  assert.equal(c.spendUsdTodayKnown, false);
  cleanup();
});

test("a busy database is waited for, not failed on: the connection carries a busy timeout", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-busy-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const row = ledger.database.prepare("PRAGMA busy_timeout").get() as { timeout: number };
  assert.equal(row.timeout, 5000);
  ledger.close();
});

test("reserveToolRates reports every breach; a deny breach reserves nothing, an ask-only breach reserves every rule", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const ask = { ruleId: "ask", windowS: 60, max: 1, layer: "home" as const, action: "ask" as const };
  const deny = { ruleId: "deny", windowS: 60, max: 2, layer: "project" as const, action: "deny" as const };
  const q = { now, agent: "a", sessionId: "s", cwd: "/p" as string | null, toolName: "Bash", rules: [ask, deny] };
  assert.equal(ledger.reserveToolRates(q).ok, true);
  const askOnly = ledger.reserveToolRates(q);
  assert.equal(askOnly.ok, false);
  assert.deepEqual(!askOnly.ok && askOnly.breached, ["ask"]);
  assert.notEqual(!askOnly.ok && askOnly.eventId, null);
  const both = ledger.reserveToolRates(q);
  assert.deepEqual(!both.ok && both.breached, ["ask", "deny"]);
  assert.equal(!both.ok && both.eventId, null);
  const count = (ruleId: string) => ledger.toolCountSince({ since: "2026-09-27T11:59:00.000Z", agent: "a", cwd: "/p", toolName: "Bash", ruleId });
  assert.equal(count("ask"), 2);
  assert.equal(count("deny"), 2);
  assert.equal(ledger.verify().ok, true);
  cleanup();
});

test("an all-tools rate rule counts reservations of every tool", () => {
  const { ledger, cleanup } = fresh();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const all = { ruleId: "all", windowS: 60, max: 2, layer: "home" as const, action: "deny" as const, allTools: true };
  const q = (toolName: string) => ({ now, agent: "a", sessionId: "s", cwd: "/p" as string | null, toolName, rules: [all] });
  assert.equal(ledger.reserveToolRates(q("Bash")).ok, true);
  assert.equal(ledger.reserveToolRates(q("Read")).ok, true);
  assert.equal(ledger.reserveToolRates(q("Edit")).ok, false);
  assert.equal(ledger.toolCountSince({ since: "2026-09-27T11:59:00.000Z", agent: "a", cwd: "/p", toolName: null, ruleId: "all" }), 2);
  cleanup();
});
