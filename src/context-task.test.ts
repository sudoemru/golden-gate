import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { compileTaskContext, bm25, tokenize } from "./context-task.ts";
import { factTimes, knownAt, parseRecordedAt } from "./bitemporal.ts";
import { rmTree } from "./fs.testkit.ts";

const SCOPE = "/p";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-ctask-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new MemoryStore(ledger);
  const tasks = new TaskStore(ledger);
  const goals = new GoalStore(ledger);
  const notes = new NoteStore(ledger);
  const event = (ts: string, session = "s") =>
    ledger.append({ agent: "t", sessionId: session, eventType: "PostToolUse", toolName: "Read", cwd: SCOPE, payload: { tool_input: { file_path: `/p/${ts}` } } }, { ts });
  const fact = (content: string, ts = "2026-08-01T00:00:00.000Z") =>
    store.add({ kind: "fact", content, scope: SCOPE, confidence: 0.8, sourceEventIds: [event(ts).id] }, { createdAt: ts });
  const compile = (task: string, budget?: number, similarity?: (t: string, x: string[]) => Promise<number[] | null>, similarityFloor?: number) =>
    compileTaskContext({ store, tasks, goals, ledger, db: ledger.database }, { scope: SCOPE, task, now: new Date("2026-08-02T00:00:00Z"), ...(budget !== undefined ? { budget } : {}), ...(similarity ? { similarity } : {}), ...(similarityFloor !== undefined ? { similarityFloor } : {}) });
  return { dir, ledger, store, tasks, goals, notes, event, fact, compile, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("bm25 ranks the document that holds the rare query term first", () => {
  const docs = ["the deploy pipeline uses systemd units", "apples and pears", "systemd restart of the sync agent"].map(tokenize);
  const s = bm25(docs, tokenize("restart sync agent"));
  assert.ok(s[2]! > s[0]! && s[0]! >= s[1]!);
});

test("task context ranks by relevance across facts, notes, decisions, tasks, goals — each line carries receipts", async () => {
  const f = fixture();
  f.fact("the sync agent restarts via systemctl --user restart opengate-sync-agent");
  f.fact("clipper renders shorts with ffmpeg at 1080x1920");
  const e = f.event("2026-08-01T01:00:00.000Z");
  f.notes.add({ kind: "decision", content: "sync agent stays a user unit, never root", sessionId: "s" });
  f.notes.add({ kind: "friction", content: "ffmpeg encode took forever", sessionId: "s" });
  f.tasks.add({ content: "restart the sync agent after update", scope: SCOPE, sessionId: "s" });
  f.goals.add({ content: "ship v1 of the clipper", scope: SCOPE, sessionId: "s" });
  void e;
  const out = await f.compile("restart the sync agent");
  const lines = out.text.split("\n").filter((l) => l.startsWith("- ["));
  assert.ok(lines.every((l) => /← e#\d/.test(l)), "every item line has a receipt");
  assert.match(out.text, /## decisions/);
  assert.match(out.text, /## open work/);
  const rank = (needle: string): number => out.text.indexOf(needle);
  assert.ok(rank("sync agent restarts") >= 0, "relevant fact is in");
  assert.equal(rank("clipper renders"), -1, "a fact that matches nothing is not padded in");
  assert.equal(rank("ffmpeg encode took forever"), -1);
  assert.match(out.text, /## goal/, "an open goal of this scope stays on the table");
  assert.equal(out.report.ranking, "bm25");
  f.cleanup();
});

test("the task decides, not the scope: a fact from another project is found by its words, snake_case and plurals included", async () => {
  const f = fixture();
  const other = (content: string) => f.store.add({ kind: "fact", content, scope: "/elsewhere/shop-a", confidence: 0.8, sourceEventIds: [f.event("2026-08-01T00:00:00.000Z").id] }, { createdAt: "2026-08-01T00:00:00.000Z" });
  other("rows land in the stripe_webhook_events table with a process_status");
  other("the checkout page is rendered by React");
  f.fact("lunch is at noon");
  const out = await f.compile("stripe webhooks");
  assert.deepEqual(out.report.ranked.length, 1, out.text);
  assert.match(out.text, /stripe_webhook_events/);
  assert.equal(out.report.dropped.irrelevant, 2);
  const none = await f.compile("kubernetes ingress");
  assert.equal(none.report.ranked.length, 0);
  assert.match(none.text, /nothing the brain holds matches this task/);
  f.cleanup();
});

test("a fact whose file was written after it was current is dropped as stale, and only shortlisted facts are checked", async () => {
  const f = fixture();
  const read = f.event("2026-08-01T00:00:00.000Z");
  f.store.add({ kind: "fact", content: "retry limit is three in conf.json", scope: SCOPE, confidence: 0.8, sourceEventIds: [read.id] }, { createdAt: "2026-08-01T00:00:00.000Z" });
  f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: SCOPE, payload: { tool_input: { file_path: "/p/2026-08-01T00:00:00.000Z" } } }, { ts: "2026-08-01T12:00:00.000Z" });
  const out = await f.compile("retry limit");
  assert.equal(out.report.dropped.stale, 1);
  assert.equal(out.report.ranked.length, 0);
  f.cleanup();
});

test("the budget is a hard cap and drops are reported with reasons", async () => {
  const f = fixture();
  const words = ["amber", "birch", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kestrel", "lagoon", "marble", "nectar", "onyx", "pewter", "quartz", "russet", "saffron", "tundra"];
  words.forEach((w, i) => f.fact(`${w} service number ${i} uses ${words[(i + 7) % 20]} cache plus ${words[(i + 3) % 20]} queue settings in production`));
  const out = await f.compile("service number cache queue production", 300);
  assert.ok(out.report.tokens <= 300, `tokens ${out.report.tokens}`);
  assert.ok(out.report.dropped.budget > 0);
  assert.match(out.text, /dropped \d+: \d+ over budget/);
  assert.match(out.text, /\[m#\d+\] \w+ service number \d+ /);
  f.cleanup();
});

test("near-duplicate items are dropped and named", async () => {
  const f = fixture();
  f.fact("the gate asks before any force push to master");
  f.fact("the gate asks before any force push to master branch");
  const out = await f.compile("force push");
  assert.equal(out.report.dropped.duplicate, 1);
  assert.equal(out.report.kept.fact, 1);
  assert.equal(out.report.droppedItems.find((d) => d.reason === "duplicate")?.of?.startsWith("m#"), true);
  f.cleanup();
});

test("embeddings fuse with BM25 when supplied; a failing embedder falls back to BM25", async () => {
  const f = fixture();
  f.fact("alpha quokka");
  f.fact("beta wombat");
  const emb = await f.compile("marsupial", undefined, async (_t, texts) => texts.map((x) => (x.includes("wombat") ? 0.9 : 0.1)));
  assert.equal(emb.report.ranking, "bm25+embeddings");
  assert.ok(emb.text.indexOf("beta wombat") < emb.text.indexOf("alpha quokka"));
  const broken = await f.compile("marsupial", undefined, async () => { throw new Error("down"); });
  assert.equal(broken.report.ranking, "bm25");
  f.cleanup();
});

test("secrets in stored text are redacted in the compiled context", async () => {
  const f = fixture();
  f.fact("db is postgres://app:TEST-VALUE-0001@db.internal/prod");
  const out = await f.compile("db");
  assert.doesNotMatch(out.text, /TEST-VALUE-0001/);
  f.cleanup();
});

test("bitemporal: every fact has valid_from/valid_to and recorded_at; knownAt answers the recorded axis", () => {
  const f = fixture();
  const old = f.fact("port is 8080", "2026-08-01T00:00:00.000Z");
  const later = f.event("2026-08-05T00:00:00.000Z");
  const fresh = f.store.add({ kind: "fact", content: "port is 9090", scope: SCOPE, confidence: 0.8, sourceEventIds: [later.id] }, { createdAt: "2026-08-05T00:00:01.000Z" });
  f.store.supersede(old.id, fresh.id, later.id);

  const times = factTimes(f.ledger.database, SCOPE);
  assert.equal(times.length, 2);
  assert.ok(times.every((t) => t.validFrom && t.recordedAt));
  assert.equal(times.find((t) => t.id === old.id)!.validTo, "2026-08-05T00:00:00.000Z");
  assert.equal(times.find((t) => t.id === fresh.id)!.validTo, null);

  const ids = (iso: string) => knownAt(f.store, f.ledger.database, iso, SCOPE).map((m) => m.content);
  assert.deepEqual(ids("2026-08-03T00:00:00.000Z"), ["port is 8080"]); // fresh fact not recorded yet
  assert.deepEqual(ids("2026-08-06T00:00:00.000Z"), ["port is 9090"]); // old one retired by then
  assert.deepEqual(ids("2026-07-01T00:00:00.000Z"), []);
  // Both axes: recorded late, but asked about validity before the change.
  const both = knownAt(f.store, f.ledger.database, "2026-08-06T00:00:00.000Z", SCOPE, { ts: "2026-08-03T00:00:00.000Z", id: 1_000_000 });
  assert.deepEqual(both.map((m) => m.content), []); // 8080 is retired as known at that time; 9090 was not valid yet
  assert.equal(parseRecordedAt("nope"), null);
  assert.equal(parseRecordedAt("2026-08-03"), "2026-08-03T23:59:59.999Z");
  f.cleanup();
});

test("RRF: an item both lists like outranks the top of either list alone; a neighbour below the floor adds nothing", async () => {
  const f = fixture();
  f.fact("rollback procedure for deploys");       // words only
  f.fact("undo the release by hand");              // meaning only
  f.fact("rollback undo release");                 // both
  f.fact("lunch menu for friday");                 // noise, cosine below the floor
  const cos = (x: string): number => (x.includes("undo the release") ? 0.9 : x.includes("rollback undo release") ? 0.8 : x.includes("lunch") ? 0.3 : 0.2);
  const out = await f.compile("rollback", 400, async (_t, texts) => texts.map(cos), 0.5);
  assert.equal(out.report.ranking, "bm25+embeddings");
  const at = (needle: string) => out.text.indexOf(needle);
  assert.ok(at("rollback undo release") >= 0 && at("rollback undo release") < at("rollback procedure"), "both-lists item first");
  assert.ok(at("rollback undo release") < at("undo the release by hand"));
  assert.ok(at("undo the release by hand") >= 0, "a semantic-only neighbour above the floor is kept");
  assert.ok(at("lunch menu") < 0 || at("lunch menu") > at("undo the release by hand"), "noise below the floor ranks last or not at all");
  // The same call with no embedder is plain BM25 and still answers.
  const plain = await f.compile("rollback", 400);
  assert.equal(plain.report.ranking, "bm25");
  assert.ok(plain.text.includes("rollback procedure"));
  f.cleanup();
});

test("embeddings that were asked for and did not answer are said so in the footer and the report; no embedder says nothing", async () => {
  const f = fixture();
  f.fact("rollback procedure for deploys");
  for (const similarity of [async () => null, async () => { throw new Error("timeout"); }] as Array<(t: string, x: string[]) => Promise<number[] | null>>) {
    const out = await f.compile("rollback", 400, similarity);
    assert.equal(out.report.ranking, "bm25");
    assert.equal(out.report.embeddingsDown, true);
    assert.match(out.text, /bm25 \(embeddings configured but did not answer\)/);
    assert.ok(out.text.includes("rollback procedure"), "the answer is still the word ranking");
  }
  const none = await f.compile("rollback", 400);
  assert.equal(none.report.embeddingsDown, undefined);
  assert.ok(!none.text.includes("did not answer"));
  f.cleanup();
});

test("coverage (b23): a document holding every task word outranks one that repeats a single word; weight 0 is plain BM25", async () => {
  const { coverage } = await import("./context-task.ts");
  const docs = ["stripe stripe stripe stripe charge refund", "stripe webhook signature check", "unrelated gardening notes"].map(tokenize);
  const q = tokenize("stripe webhook");
  const c = coverage(docs, q);
  assert.ok(c[1]! === 1 && c[0]! < 1 && c[2]! === 0, JSON.stringify(c));
  // a task word no document holds leaves the denominator: it must not shrink everyone's coverage
  assert.deepEqual(coverage(docs, tokenize("stripe webhook zzzunknown")), c);
  const f = fixture();
  f.fact("stripe stripe stripe stripe charge refund stripe stripe stripe");
  f.fact("stripe webhook signature check");
  const on = await f.compile("stripe webhook");
  const order = (t: string) => t.split("\n").filter((l) => l.startsWith("- [")).map((l) => (/(?:webhook signature|charge refund)/.exec(l) ?? [""])[0]);
  assert.equal(order(on.text)[0], "webhook signature");
  f.cleanup();
});
