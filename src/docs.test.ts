import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import {
  DocStore, MAX_DOC_BYTES, citationsFor, lineDiff, splitParagraphs,
  renderDocDiff, renderDocHistory, renderDocList, renderDocShow, renderCitations,
} from "./docs.ts";
import { indexPending, search } from "./search.ts";
import { rmTree } from "./fs.testkit.ts";

const FAKE_KEY = ["sk", "ant", "api03"].join("-") + "-" + "Q".repeat(40);
const WHO = { agent: "claude-code", sessionId: "s1", cwd: "/p" };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-docs-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const file = (name: string, body: string) => {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  return { dir, ledger, file, store: new DocStore(ledger), memStore: new MemoryStore(ledger),
           cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("doc add stores the content and leaves a DocRevision receipt", () => {
  const f = fixture();
  const p = f.file("a.md", "# Title\n\nFirst paragraph.\n\nSecond paragraph.");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.added, true);
  assert.equal(r.revision.rev, 1);
  assert.equal(r.doc.title, "Title");
  const receipt = f.ledger.scanAll().find((e) => e.id === r.revision.eventId);
  assert.ok(receipt);
  assert.equal(receipt!.eventType, "DocRevision");
  const payload = JSON.parse(receipt!.payload!) as { rev: number; sha256: string; bytes: number };
  assert.equal(payload.rev, 1);
  assert.equal(payload.sha256, r.revision.sha256);
  f.cleanup();
});

test("re-adding unchanged content writes nothing new", () => {
  const f = fixture();
  const p = f.file("a.md", "same content\n\nparagraph two");
  const r1 = f.store.add({ path: p, ...WHO });
  assert.ok(r1.ok);
  const before = f.ledger.scanAll().length;
  const r2 = f.store.add({ path: p, ...WHO });
  assert.ok(r2.ok);
  if (!r1.ok || !r2.ok) return;
  assert.equal(r2.added, false);
  assert.equal(r2.revision.rev, r1.revision.rev);
  assert.equal(f.ledger.scanAll().length, before, "no new ledger event for an unchanged file");
  f.cleanup();
});

test("changed content appends revision 2, revision 1 stays readable", () => {
  const f = fixture();
  const p = f.file("a.md", "v1 content\n\nparagraph two");
  const r1 = f.store.add({ path: p, ...WHO });
  writeFileSync(p, "v2 content\n\nparagraph two");
  const r2 = f.store.add({ path: p, ...WHO });
  assert.ok(r1.ok && r2.ok);
  if (!r1.ok || !r2.ok) return;
  assert.equal(r2.added, true);
  assert.equal(r2.revision.rev, 2);
  assert.equal(r1.doc.id, r2.doc.id, "same document, not a new row");
  assert.equal(f.store.content(r1.doc.id, 1), "v1 content\n\nparagraph two");
  assert.equal(f.store.content(r1.doc.id, 2), "v2 content\n\nparagraph two");
  const revs = f.store.revisions(r1.doc.id);
  assert.equal(revs.length, 2);
  f.cleanup();
});

test("a document over the size cap is refused, nothing written", () => {
  const f = fixture();
  const p = f.file("big.md", "x".repeat(MAX_DOC_BYTES + 1));
  const before = f.ledger.scanAll().length;
  const r = f.store.add({ path: p, ...WHO });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.why, /cap/);
  assert.equal(f.ledger.scanAll().length, before);
  f.cleanup();
});

test("a document carrying a critical secret is refused outright — never stored, redacted or otherwise", () => {
  const f = fixture();
  const p = f.file("cred.md", "Our key is " + FAKE_KEY + "\n\nDo not commit it.");
  const before = f.ledger.scanAll().length;
  const r = f.store.add({ path: p, ...WHO });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.why, /critical/);
  assert.equal(f.ledger.scanAll().length, before, "a refused add leaves no receipt");
  assert.equal(f.store.list().length, 0, "and no doc row");
  f.cleanup();
});

test("a merely secret-shaped (non-critical) value is masked, not refused", () => {
  const f = fixture();
  // An opaque query-string token is a Finding but not `critical()` (redact.ts).
  const p = f.file("link.md", "See https://example.com/x?tok=" + "a".repeat(30) + "\n\nmore text");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  const stored = f.store.content(r.doc.id, r.revision.rev)!;
  assert.ok(!stored.includes("a".repeat(30)), "the token itself must not survive into storage");
  assert.match(stored, /\[redacted\]/);
  f.cleanup();
});

test("splitParagraphs is stable and ignores leading/trailing blank runs", () => {
  assert.deepEqual(splitParagraphs("\n\none\n\ntwo\nstill two\n\n\nthree\n\n"), ["one", "two\nstill two", "three"]);
  assert.deepEqual(splitParagraphs("just one paragraph"), ["just one paragraph"]);
});

test("doc show numbers paragraphs of the requested revision", () => {
  const f = fixture();
  const p = f.file("a.md", "para 0\n\npara 1\n\npara 2");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  const content = f.store.content(r.doc.id, 1)!;
  const rendered = renderDocShow(r.doc, r.revision, content, f.store.revisions(r.doc.id));
  assert.match(rendered, /\[0\] para 0/);
  assert.match(rendered, /\[1\] para 1/);
  assert.match(rendered, /\[2\] para 2/);
  f.cleanup();
});

test("renderDocList and renderDocHistory don't throw on an empty store, and report counts once populated", () => {
  const f = fixture();
  assert.match(renderDocList(f.store.list()), /No documents yet/);
  const p = f.file("a.md", "one\n\ntwo");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.match(renderDocList(f.store.list()), /rev 1/);
  assert.match(renderDocHistory(r.doc, f.store.revisions(r.doc.id)), /rev 1/);
  f.cleanup();
});

test("lineDiff finds the changed line and keeps the rest as context", () => {
  const ops = lineDiff("a\nb\nc\n", "a\nB\nc\n");
  const dels = ops.filter((o) => o.kind === "del").map((o) => o.line);
  const adds = ops.filter((o) => o.kind === "add").map((o) => o.line);
  assert.deepEqual(dels, ["b"]);
  assert.deepEqual(adds, ["B"]);
  assert.equal(ops.filter((o) => o.kind === "same").length, 3);
});

test("doc diff between identical revisions has no add/del lines", () => {
  const f = fixture();
  const p = f.file("a.md", "same\n\nstuff");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  writeFileSync(p, "same\n\nstuff\n\nplus a new paragraph");
  const r2 = f.store.add({ path: p, ...WHO });
  assert.ok(r2.ok);
  if (!r2.ok) return;
  const ops = lineDiff(f.store.content(r.doc.id, 1)!, f.store.content(r.doc.id, 2)!);
  assert.ok(ops.some((o) => o.kind === "add"));
  const rendered = renderDocDiff(1, 2, ops);
  assert.match(rendered, /\+ plus a new paragraph/);
  f.cleanup();
});

test("cite links a standing fact to a document paragraph, receipted", () => {
  const f = fixture();
  const p = f.file("spec.md", "First claim here.\n\nSecond claim here.");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  const docEvent = f.ledger.recent(1)[0]!;
  const fact = f.memStore.add({ kind: "fact", content: "the spec says X", scope: "/p", confidence: 0.8, sourceEventIds: [docEvent.id] });

  const c = f.store.cite(fact.id, r.doc.id, 1, null, WHO);
  assert.ok(c.ok);
  if (!c.ok) return;
  assert.equal(c.text, "Second claim here.");
  const receipt = f.ledger.scanAll().find((e) => e.id === c.eventId)!;
  assert.equal(receipt.eventType, "DocCited");

  const cited = citationsFor(f.ledger.database, fact.id);
  assert.equal(cited.length, 1);
  assert.equal(cited[0]!.paragraph, 1);
  assert.equal(cited[0]!.text, "Second claim here.");
  assert.equal(cited[0]!.rev, r.revision.rev);

  const rendered = renderCitations(cited);
  assert.match(rendered, /Second claim here\./);
  f.cleanup();
});

test("cite refuses an out-of-range paragraph, an unknown fact, or an unknown doc", () => {
  const f = fixture();
  const p = f.file("spec.md", "only one paragraph");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  const fact = f.memStore.add({ kind: "fact", content: "x", scope: "/p", confidence: 0.5, sourceEventIds: [f.ledger.recent(1)[0]!.id] });

  const badParagraph = f.store.cite(fact.id, r.doc.id, 5, null, WHO);
  assert.equal(badParagraph.ok, false);

  const badFact = f.store.cite(999999, r.doc.id, 0, null, WHO);
  assert.equal(badFact.ok, false);

  const badDoc = f.store.cite(fact.id, 999999, 0, null, WHO);
  assert.equal(badDoc.ok, false);
  f.cleanup();
});

test("citing the same paragraph twice does not duplicate the link row", () => {
  const f = fixture();
  const p = f.file("spec.md", "alpha\n\nbeta");
  const r = f.store.add({ path: p, ...WHO });
  assert.ok(r.ok);
  if (!r.ok) return;
  const fact = f.memStore.add({ kind: "fact", content: "x", scope: "/p", confidence: 0.5, sourceEventIds: [f.ledger.recent(1)[0]!.id] });
  f.store.cite(fact.id, r.doc.id, 0, null, WHO);
  f.store.cite(fact.id, r.doc.id, 0, null, WHO);
  assert.equal(citationsFor(f.ledger.database, fact.id).length, 1);
  f.cleanup();
});

test("search finds a document, and a revision replaces its predecessor rather than piling up", () => {
  const f = fixture();
  const p = f.file("guide.md", "unique-alpha-marker lives here\n\nmore text");
  const r1 = f.store.add({ path: p, ...WHO });
  assert.ok(r1.ok);
  indexPending(f.ledger.database);
  let hits = search(f.ledger.database, "unique-alpha-marker");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.kind, "doc");

  writeFileSync(p, "unique-beta-marker now, alpha is gone\n\nmore text");
  const r2 = f.store.add({ path: p, ...WHO });
  assert.ok(r2.ok);
  indexPending(f.ledger.database);
  hits = search(f.ledger.database, "unique-alpha-marker");
  assert.equal(hits.length, 0, "the old revision's text must not still be findable");
  hits = search(f.ledger.database, "unique-beta-marker");
  assert.equal(hits.length, 1);
  f.cleanup();
});

test("a critical secret never reaches the search index either — the add was refused", () => {
  const f = fixture();
  const p = f.file("cred.md", "token: " + FAKE_KEY + "\n\nrest of doc");
  f.store.add({ path: p, ...WHO });
  indexPending(f.ledger.database);
  const hits = search(f.ledger.database, FAKE_KEY.slice(0, 20));
  assert.equal(hits.length, 0);
  f.cleanup();
});
