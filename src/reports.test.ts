import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { ReportStore, titleOf } from "./reports.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-rep-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const file = (name: string, body = "# A report\n\nfindings") => {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const read = (path: string, session = "s1") =>
    ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse",
      toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: path } } });
  const write = (path: string, session = "s1") =>
    ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse",
      toolName: "Write", cwd: "/p", payload: { tool_input: { file_path: path } } });
  return { dir, ledger, file, read, write, store: new ReportStore(ledger),
           cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("the content is never copied — only the reference is stored", () => {
  // The file on disk is authoritative. Two representations of one lifecycle is
  // the exact failure this design avoids.
  const f = fixture();
  const body = "# Findings\n\n" + "x".repeat(50_000);
  const p = f.file("r1.md", body);
  const r = f.store.add({ path: p });
  assert.equal(r.path, p);
  assert.equal(r.bytes, Buffer.byteLength(body), "size is recorded, content is not");
  assert.ok(!Object.values(r).some((v) => typeof v === "string" && v.length > 1000), "content leaked into the row");
  f.cleanup();
});

test("the title comes from the first heading, falling back to the filename", () => {
  const f = fixture();
  assert.equal(titleOf(f.file("a.md", "# Waste audit, week 2\n\nbody")), "Waste audit, week 2");
  assert.equal(titleOf(f.file("b.md", "no heading here")), "b.md");
  f.cleanup();
});

test("a report registered in a session carries that session's events", () => {
  const f = fixture();
  for (let i = 0; i < 12; i++) f.read(`/p/f${i}.ts`);
  const r = f.store.add({ path: f.file("r.md"), sessionId: "s1" });
  assert.equal(r.sourceEventIds.length, 8);
  f.cleanup();
});

test("a report goes stale when the code it describes is rewritten", () => {
  // What a folder of 501 markdown files cannot do.
  const f = fixture();
  f.read("/p/auth.ts");
  f.store.add({ path: f.file("r.md"), sessionId: "s1" });
  f.write("/p/auth.ts");
  assert.equal(f.store.list(f.ledger.scanAll())[0]!.stale, true);
  f.cleanup();
});

test("a report whose subject has not moved is not stale", () => {
  const f = fixture();
  f.read("/p/auth.ts");
  f.store.add({ path: f.file("r.md"), sessionId: "s1" });
  f.write("/p/unrelated.ts");
  assert.equal(f.store.list(f.ledger.scanAll())[0]!.stale, false);
  f.cleanup();
});

test("a deleted file is reported missing, not silently listed", () => {
  // A reference to something that no longer exists is not a receipt.
  const f = fixture();
  const p = f.file("gone.md");
  f.store.add({ path: p });
  rmSync(p);
  assert.equal(f.store.list(f.ledger.scanAll())[0]!.missing, true);
  f.cleanup();
});

test("registering the same path again updates instead of duplicating", () => {
  // Reports get rewritten. A second row would split their history in two.
  const f = fixture();
  const p = f.file("r.md", "# First\n");
  f.store.add({ path: p });
  writeFileSync(p, "# Second, longer\n\nmore");
  f.store.add({ path: p });
  const all = f.store.list(f.ledger.scanAll());
  assert.equal(all.length, 1);
  assert.equal(all[0]!.title, "Second, longer");
  f.cleanup();
});

test("registering a path that does not exist is refused", () => {
  const f = fixture();
  assert.throws(() => f.store.add({ path: join(f.dir, "nope.md") }), /no such report/);
  f.cleanup();
});

test("scan registers a whole tree and reports what it skipped", () => {
  const f = fixture();
  f.file("reports/a.md");
  f.file("reports/nested/b.md");
  f.file("reports/c.png");           // not a report extension
  const { added } = f.store.scan(join(f.dir, "reports"));
  assert.equal(added, 2);
  f.cleanup();
});

test("scanned reports admit they have no provenance", () => {
  // Nothing links them to the work that produced them, and inventing a link
  // would be worse than saying there is none.
  const f = fixture();
  f.file("reports/a.md");
  f.store.scan(join(f.dir, "reports"));
  const r = f.store.list(f.ledger.scanAll())[0]!;
  assert.deepEqual(r.sourceEventIds, []);
  assert.equal(r.stale, false, "no sources means no basis to call it stale");
  f.cleanup();
});

test("reports can be searched by title or path", () => {
  const f = fixture();
  f.store.add({ path: f.file("golf-audit.md", "# Golf booking audit\n") });
  f.store.add({ path: f.file("other.md", "# Something else\n") });
  assert.equal(f.store.list(f.ledger.scanAll(), { query: "golf" }).length, 1);
  assert.equal(f.store.list(f.ledger.scanAll(), { query: "booking" }).length, 1);
  f.cleanup();
});

test("forgetting a report never touches the file", () => {
  const f = fixture();
  const p = f.file("keep.md");
  const r = f.store.add({ path: p });
  assert.equal(f.store.forget(r.id), true);
  assert.equal(f.store.list(f.ledger.scanAll()).length, 0);
  // titleOf() falls back to the basename when the file is unreadable, so it is
  // truthy for a deleted file too. Ask the filesystem, not the parser.
  assert.ok(existsSync(p), "the file must still be there");
  f.cleanup();
});
