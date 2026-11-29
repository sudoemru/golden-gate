import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { factHistory, fileHistory, renderFactHistory, renderFileHistory } from "./history.ts";
import { correctFact } from "./fact-ops.ts";
import { rmTree } from "./fs.testkit.ts";

const SECRET = "sk-ant-api03-" + "Q".repeat(40);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-hist-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const ev = (toolName: string, tool_input: Record<string, unknown>) =>
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName, cwd: "/p", payload: { tool_input } });

  const read = ev("Read", { file_path: "/p/a.ts" });
  const edit1 = ev("Edit", { file_path: "/p/a.ts", old_string: "const x = 1;", new_string: "const x = 2;" });
  const other = ev("Edit", { file_path: "/p/b.ts", old_string: "b", new_string: "c" });
  const bash = ev("Bash", { command: "sed -i '' s/2/3/ /p/a.ts" });
  const write = ev("Write", { file_path: "/p/a.ts", content: "const x = 3;\n".repeat(10) });
  // Big enough that the ledger's own 32 KiB cap truncates it: the real path, not a hand-made record.
  const truncated = ev("Write", { file_path: "/p/a.ts", content: "y".repeat(40_000) });
  const secretEdit = ev("Edit", { file_path: "/p/a.ts", old_string: `KEY=${SECRET}`, new_string: "KEY=env" });

  const store = new MemoryStore(ledger);
  const a = store.add({ kind: "fact", content: "runs tests with mocha", scope: "/p", confidence: 0.5, sourceEventIds: [read.id] });
  const b = store.add({ kind: "fact", content: "runs tests with node --test", scope: "/p", confidence: 0.7, sourceEventIds: [edit1.id] });
  const c = store.add({ kind: "fact", content: "runs tests with node --test, and lints first", scope: "/p", confidence: 0.8, sourceEventIds: [edit1.id, write.id] });
  const ab = ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: a.id, by: b.id } });
  store.supersede(a.id, b.id, ab.id);
  const bc = ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: b.id, by: c.id } });
  store.supersede(b.id, c.id, bc.id);
  const lone = store.add({ kind: "fact", content: `the api key is ${SECRET}`, scope: "/p", confidence: 0.5, sourceEventIds: [bash.id] });

  return {
    ledger, store, a, b, c, lone, read, edit1, other, bash, write, truncated, secretEdit,
    events: () => ledger.scanAll(),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

// ── Task 1: the fact chain, walked both ways ─────────────────────────────────

test("a fact's history is its whole supersede chain, oldest first, from any link", () => {
  // Asking from the MIDDLE must still return the root and the head. A chain
  // that only walks forward would lose what B replaced; one that only walks
  // back would lose what replaced B.
  const f = fixture();
  const h = factHistory(f.store, f.events(), String(f.b.id))!;
  assert.deepEqual(h.chain.map((l) => l.memory.id), [f.a.id, f.b.id, f.c.id]);
  assert.equal(h.chain[0]!.receipts.map((e) => e.id).join(","), String(f.read.id));
  assert.equal(h.chain[2]!.receipts.length, 2);
  f.cleanup();
});

test("an as-of history keeps the full chain but marks only the then-standing link", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hist-asof-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const source = ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read" });
  const store = new MemoryStore(ledger);
  const first = store.add({ kind: "fact", content: "temporal history one", scope: "/p", confidence: 1, sourceEventIds: [source.id] });
  const who = { agent: "test", sessionId: "s", cwd: "/p" };
  const second = correctFact(ledger, store, first.id, "temporal history two", who);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const boundary = store.get(first.id)!.invalidatedByEvent!;
  const event = ledger.scanAll().find((candidate) => candidate.id === boundary)!;
  const third = correctFact(ledger, store, second.newId, "temporal history three", who);
  assert.equal(third.ok, true);
  const h = factHistory(store, ledger.scanAll(), "temporal history", { asOf: { ts: event.ts, id: event.id } })!;
  assert.deepEqual(h.chain.map((link) => link.stoodAtCutoff), [false, true, false]);
  assert.equal(h.chain[0]!.knownAt, first.createdAt);
  assert.equal(h.chain[0]!.validFrom.event, first.validFromEvent);
  assert.equal(h.chain[0]!.invalidatedBy!.event, boundary);
  const out = renderFactHistory(h);
  assert.equal((out.match(/stood at cutoff/g) ?? []).length, 1);
  assert.match(out, /known .*\n  valid from #/);
  ledger.close();
  rmTree(dir);
});

test("a fact nobody replaced is a chain of one, and an unknown id is null", () => {
  const f = fixture();
  assert.equal(factHistory(f.store, f.events(), String(f.lone.id))!.chain.length, 1);
  assert.equal(factHistory(f.store, f.events(), "99999"), null);
  f.cleanup();
});

test("a fact can be asked for by its words, not only its id", () => {
  // Same matcher as `why`: nobody remembers row numbers.
  const f = fixture();
  const h = factHistory(f.store, f.events(), "lints first")!;
  assert.equal(h.chain.at(-1)!.memory.id, f.c.id);
  f.cleanup();
});

test("fact history uses why's resolver for m-prefixed ids", () => {
  const f = fixture();
  const h = factHistory(f.store, f.events(), `m#${f.b.id}`)!;
  assert.deepEqual(h.chain.map((link) => link.memory.id), [f.a.id, f.b.id, f.c.id]);
  f.cleanup();
});

// ── Task 2: the file, with its diffs ─────────────────────────────────────────

test("an Edit shows what changed, a Write shows how much, a truncated Write says so", () => {
  // 2,097 Edit events on the live ledger already carry old_string and
  // new_string. History that stops at "who wrote when" would be throwing
  // away the diff it already has.
  const f = fixture();
  const changes = fileHistory(f.events(), "/p/a.ts");
  const byId = new Map(changes.map((c) => [c.event.id, c]));

  const e = byId.get(f.edit1.id)!;
  assert.equal(e.kind, "edit");
  assert.equal(e.old, "const x = 1;");
  assert.equal(e.new, "const x = 2;");

  const w = byId.get(f.write.id)!;
  assert.equal(w.kind, "write");
  assert.equal(w.chars, "const x = 3;\n".repeat(10).length);
  assert.equal(w.new, undefined, "a full write's content is not replayed, only measured");

  assert.equal(byId.get(f.truncated.id)!.kind, "truncated");
  f.cleanup();
});

test("other files and non-writing tools are excluded, and order is chronological", () => {
  const f = fixture();
  const ids = fileHistory(f.events(), "/p/a.ts").map((c) => c.event.id);
  assert.ok(!ids.includes(f.other.id), "a different file leaked in");
  assert.ok(!ids.includes(f.read.id), "a Read is not a change");
  assert.ok(!ids.includes(f.bash.id), "a shell command naming the path is not a recorded change to it");
  assert.deepEqual(ids, [...ids].sort((x, y) => x - y));
  f.cleanup();
});

test("a relative path matches by suffix", () => {
  const f = fixture();
  assert.ok(fileHistory(f.events(), "a.ts").length > 0);
  assert.equal(fileHistory(f.events(), "z.ts").length, 0);
  f.cleanup();
});

// ── Task 3: redaction is not optional here either ────────────────────────────

test("a secret in an edited line does not reach the rendered history", () => {
  const f = fixture();
  const out = renderFileHistory("/p/a.ts", fileHistory(f.events(), "/p/a.ts"));
  assert.doesNotMatch(out, /sk-ant-api03-Q/);
  assert.match(out, /KEY=/, "the line itself still shows, only the secret is masked");
  f.cleanup();
});

test("a secret in a fact's content does not reach the rendered chain", () => {
  const f = fixture();
  const out = renderFactHistory(factHistory(f.store, f.events(), String(f.lone.id))!);
  assert.doesNotMatch(out, /sk-ant-api03-Q/);
  f.cleanup();
});

test("every line of a multi-line diff carries its sign", () => {
  // Seen on the live ledger: a three-line old_string rendered with one `-` and
  // two bare lines, which reads as one removal and two lines of nothing. The
  // diff is the whole point of file history; each line says which side it is.
  const dir = mkdtempSync(join(tmpdir(), "og-hist-ml-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Edit", cwd: "/p",
    payload: { tool_input: { file_path: "/p/m.ts", old_string: "one\ntwo\nthree", new_string: "uno\ndos" } } });
  const out = renderFileHistory("/p/m.ts", fileHistory(ledger.scanAll(), "/p/m.ts"));
  ledger.close(); rmTree(dir);
  assert.equal((out.match(/^\s+- /gm) ?? []).length, 3, out);
  assert.equal((out.match(/^\s+\+ /gm) ?? []).length, 2, out);
});

test("the rendered chain names every link and its receipts", () => {
  const f = fixture();
  const out = renderFactHistory(factHistory(f.store, f.events(), String(f.a.id))!);
  for (const m of [f.a, f.b, f.c]) assert.match(out, new RegExp(`#${m.id}\\b`));
  assert.match(out, /replaced by/i);
  assert.match(out, new RegExp(`#\\s*${f.read.id}\\b`));
  f.cleanup();
});
