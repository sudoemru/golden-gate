import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { atOrBefore, isAfter, isStale, isStaleAt, provenanceOf, resolveAsOf, writeTimeline } from "./provenance.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-prov-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const ev = (tool: string, path: string, ts?: string) =>
    ledger.append(
      { agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: tool, cwd: "/p",
        payload: { tool_input: { file_path: path } } },
      ts ? { ts, sourceUuid: `${tool}-${path}-${ts}` } : {},
    );
  return { ledger, ev, cleanup: () => { ledger.close(); rmTree(dir) } };
}

test("time decides, not row order", () => {
  assert.equal(isAfter({ ts: "2026-09-05T00:00:00Z", id: 1 }, { ts: "2026-06-01T00:00:00Z", id: 9999 }), true);
  assert.equal(isAfter({ ts: "2026-06-01T00:00:00Z", id: 9999 }, { ts: "2026-09-05T00:00:00Z", id: 1 }), false);
});

test("the id breaks a tie within the same timestamp", () => {
  const ts = "2026-09-05T00:00:00Z";
  assert.equal(isAfter({ ts, id: 2 }, { ts, id: 1 }), true);
  assert.equal(isAfter({ ts, id: 1 }, { ts, id: 2 }), false);
});

test("an imported write from months ago does not invalidate today's knowledge", () => {
  // THE REGRESSION. `import` gave historical events higher row ids than live
  // ones already in the ledger: here the live read is row 1 and dated today,
  // while the imported write is row 2 and dated June. Comparing rows would
  // call today's knowledge stale because of something that happened in June.
  const f = fixture();
  const read = f.ev("Read", "/p/a.ts", "2026-09-05T10:00:00.000Z");
  f.ev("Write", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  const events = f.ledger.scanAll();
  const p = provenanceOf([read.id], new Map(events.map((e) => [e.id, e])));
  assert.equal(isStale(p, writeTimeline(events)), false);
  f.cleanup();
});

test("a write that really is later still invalidates", () => {
  const f = fixture();
  const read = f.ev("Read", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  f.ev("Write", "/p/a.ts", "2026-09-05T10:00:00.000Z");
  const events = f.ledger.scanAll();
  const p = provenanceOf([read.id], new Map(events.map((e) => [e.id, e])));
  assert.equal(isStale(p, writeTimeline(events)), true);
  f.cleanup();
});

test("a write to another file never invalidates", () => {
  const f = fixture();
  const read = f.ev("Read", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  f.ev("Write", "/p/b.ts", "2026-09-05T10:00:00.000Z");
  const events = f.ledger.scanAll();
  const p = provenanceOf([read.id], new Map(events.map((e) => [e.id, e])));
  assert.equal(isStale(p, writeTimeline(events)), false);
  f.cleanup();
});

test("a source event we no longer have still advances the mark", () => {
  // A compacted ledger must not make knowledge look more current than it is.
  const p = provenanceOf([1, 500], new Map());
  assert.equal(p.asOf.id, 500);
  assert.equal(p.targets.size, 0);
});

const lookupIn = (ledger: { getMany(ids: number[]): Array<{ id: number; ts: string }> }) => (id: number) => ledger.getMany([id])[0];

test("resolveAsOf accepts exact event ids and normalizes inclusive ISO timestamps", () => {
  const f = fixture();
  const event = f.ev("Read", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  assert.deepEqual(resolveAsOf(String(event.id), lookupIn(f.ledger)), {
    raw: String(event.id), stamp: { ts: event.ts, id: event.id }, eventId: event.id, ts: event.ts,
  });
  assert.deepEqual(resolveAsOf("2026-06-24T12:00:00+02:00", lookupIn(f.ledger)), {
    raw: "2026-06-24T12:00:00+02:00",
    stamp: { ts: "2026-06-24T10:00:00.000Z", id: Number.MAX_SAFE_INTEGER },
    eventId: null, ts: "2026-06-24T10:00:00.000Z",
  });
  assert.equal(atOrBefore({ ts: event.ts, id: event.id }, { ts: event.ts, id: event.id }), true);
  f.cleanup();
});

test("resolveAsOf rejects malformed, future, zero, and missing cutoffs", () => {
  const f = fixture();
  f.ev("Read", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  assert.equal(resolveAsOf("not-a-time", lookupIn(f.ledger)), null);
  assert.equal(resolveAsOf("0", lookupIn(f.ledger)), null);
  assert.equal(resolveAsOf("999999", lookupIn(f.ledger)), null);
  assert.equal(resolveAsOf("2999-01-01T00:00:00Z", lookupIn(f.ledger)), null);
  f.cleanup();
});

test("a time that is not on the calendar is refused, never rolled into the next day or month", () => {
  const none = () => undefined;
  for (const raw of ["2026-02-30T12:00:00Z", "2026-02-29T12:00:00Z", "2026-06-31T00:00:00Z", "2026-06-24T24:00:00Z", "2026-13-01T00:00:00Z"]) {
    assert.equal(resolveAsOf(raw, none), null, raw);
  }
  assert.equal(resolveAsOf("2024-02-29T12:00:00Z", none)?.ts, "2024-02-29T12:00:00.000Z");
  // The calendar check reads the wall clock as written; the offset still shifts the instant.
  assert.equal(resolveAsOf("2026-06-24T23:30:00-02:00", none)?.ts, "2026-06-25T01:30:00.000Z");
});

test("an ISO cutoff never consults the ledger; an event id looks up exactly that one event", () => {
  const asked: number[] = [];
  const lookup = (id: number) => { asked.push(id); return id === 7 ? { id: 7, ts: "2026-06-24T10:00:00.000Z" } : undefined; };
  assert.ok(resolveAsOf("2026-06-24T12:00:00Z", lookup));
  assert.deepEqual(asked, []);
  assert.equal(resolveAsOf("7", lookup)?.eventId, 7);
  assert.deepEqual(asked, [7]);
});

test("historical staleness ignores writes after the cutoff", () => {
  const f = fixture();
  const read = f.ev("Read", "/p/a.ts", "2026-06-24T10:00:00.000Z");
  const write = f.ev("Write", "/p/a.ts", "2026-06-24T12:00:00.000Z");
  const events = f.ledger.scanAll();
  const p = provenanceOf([read.id], new Map(events.map((event) => [event.id, event])));
  const writes = writeTimeline(events);
  assert.equal(isStaleAt(p, writes, { ts: "2026-06-24T11:00:00.000Z", id: Number.MAX_SAFE_INTEGER }), false);
  assert.equal(isStaleAt(p, writes, { ts: write.ts, id: write.id }), true);
  f.cleanup();
});
