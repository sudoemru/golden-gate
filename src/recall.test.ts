import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore, type NewMemory } from "./memory.ts";
import { correctFact } from "./fact-ops.ts";
import { fitBudgetReport, knownTerms, recall, recallPool, recallReceipt, RECALL_LIMIT, RECALL_TOKEN_BUDGET, type Recalled } from "./recall.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-rec-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const read = (path: string) =>
    ledger.append({
      agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
      cwd: "/p", payload: { tool_input: { file_path: path } },
    });
  const write = (path: string) =>
    ledger.append({
      agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Write",
      cwd: "/p", payload: { tool_input: { file_path: path } },
    });
  const readA = read("/p/a.ts");
  const readB = read("/p/b.ts");
  return {
    ledger, read, write, readA, readB,
    store: new MemoryStore(ledger),
    events: () => ledger.scanAll(),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const draft = (over: Partial<NewMemory> = {}): NewMemory => ({
  kind: "fact", content: "this project runs tests with node --test",
  scope: "/p", confidence: 0.8, sourceEventIds: [], ...over,
});

test("a query matches on words and the best match comes first", () => {
  const f = fixture();
  f.store.add(draft({ content: "deploys with ops/deploy.sh", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "this project runs tests with node --test", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "how do I run tests");
  assert.ok(out.length >= 1);
  assert.match(out[0]!.content, /node --test/);
  f.cleanup();
});

test("every recalled fact carries its sources — that is the whole point", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.readA.id, f.readB.id] }));
  const out = recall(f.store, f.events(), "tests");
  assert.ok(out.every((r) => r.sources.length > 0));
  assert.deepEqual(out[0]!.sources.sort(), [f.readA.id, f.readB.id].sort());
  f.cleanup();
});

test("a memory whose source file was written to afterwards is stale", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.readA.id] }));
  f.write("/p/a.ts"); // the file changed after the knowledge was formed
  assert.equal(recall(f.store, f.events(), "tests", { includeStale: true })[0]!.stale, true);
  assert.equal(recall(f.store, f.events(), "tests").length, 0); // hidden by default
  f.cleanup();
});

test("a write to an unrelated file does not stale the memory", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.readA.id] }));
  f.write("/p/somewhere-else.ts");
  const out = recall(f.store, f.events(), "tests");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.stale, false);
  f.cleanup();
});

test("a write that happened BEFORE the sources does not stale anything", () => {
  // Knowledge is "as of" the last event it was drawn from; earlier writes are
  // already reflected in what was read.
  const f = fixture();
  f.write("/p/a.ts");
  const later = f.read("/p/a.ts");
  f.store.add(draft({ sourceEventIds: [later.id] }));
  assert.equal(recall(f.store, f.events(), "tests")[0]!.stale, false);
  f.cleanup();
});

test("a superseded memory is never recalled", () => {
  const f = fixture();
  const old = f.store.add(draft({ content: "runs tests with mocha", sourceEventIds: [f.readA.id] }));
  const fresh = f.store.add(draft({ sourceEventIds: [f.readB.id] }));
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } });
  f.store.supersede(old.id, fresh.id, receipt.id);
  const out = recall(f.store, f.events(), "tests");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.id, fresh.id);
  f.cleanup();
});

test("as-of recall returns the one fact standing at each correction boundary", () => {
  const f = fixture();
  const old = f.store.add(draft({ content: "temporal chain version one", sourceEventIds: [f.readA.id] }));
  const who = { agent: "test", sessionId: "s", cwd: "/p" };
  const second = correctFact(f.ledger, f.store, old.id, "temporal chain version two", who);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const third = correctFact(f.ledger, f.store, second.newId, "temporal chain version three", who);
  assert.equal(third.ok, true);
  if (!third.ok) return;
  const events = f.events();
  const receipts = events.filter((event) => event.eventType === "FactCorrected");
  const at = (event: { ts: string; id: number }) => recallPool(f.store, events, "temporal chain", { asOf: { ts: event.ts, id: event.id } }).map((fact) => fact.id);
  assert.deepEqual(at(f.readA), [old.id]);
  assert.deepEqual(at(receipts[0]!), [second.newId]);
  assert.deepEqual(at(receipts[1]!), [third.newId]);
  f.cleanup();
});

test("as-of recall ignores a write after the cutoff when computing staleness", () => {
  const f = fixture();
  const fact = f.store.add(draft({ sourceEventIds: [f.readA.id] }));
  const cutoff = f.ledger.append({ agent: "test", sessionId: "s", eventType: "Marker" });
  f.write("/p/a.ts");
  assert.deepEqual(recall(f.store, f.events(), "tests", { asOf: { ts: cutoff.ts, id: cutoff.id } }).map((row) => [row.id, row.stale]), [[fact.id, false]]);
  assert.equal(recall(f.store, f.events(), "tests").length, 0);
  assert.deepEqual(recall(f.store, f.events(), "tests", { includeStale: true }).map((row) => [row.id, row.stale]), [[fact.id, true]]);
  f.cleanup();
});

test("recall never exceeds its budget, in facts or in tokens", () => {
  const f = fixture();
  for (let i = 0; i < 50; i++) {
    f.store.add(draft({ content: `tests ${"detail ".repeat(60)} ${i}`, sourceEventIds: [f.readA.id] }));
  }
  const out = recall(f.store, f.events(), "tests");
  assert.ok(out.length <= RECALL_LIMIT, `too many facts: ${out.length}`);
  const tokens = out.reduce((s, r) => s + Math.ceil(r.content.length / 4), 0);
  assert.ok(tokens <= RECALL_TOKEN_BUDGET, `budget blown: ${tokens}`);
  f.cleanup();
});

test("a single oversized memory does not blow the budget on its own", () => {
  const f = fixture();
  f.store.add(draft({ content: "tests " + "x".repeat(RECALL_TOKEN_BUDGET * 8), sourceEventIds: [f.readA.id] }));
  const tokens = recall(f.store, f.events(), "tests").reduce((s, r) => s + Math.ceil(r.content.length / 4), 0);
  assert.ok(tokens <= RECALL_TOKEN_BUDGET);
  f.cleanup();
});

test("scope narrows to one project", () => {
  const f = fixture();
  f.store.add(draft({ scope: "/p", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ scope: "/other", content: "tests run with pytest", sourceEventIds: [f.readB.id] }));
  assert.equal(recall(f.store, f.events(), "tests", { scope: "/p" }).length, 1);
  assert.equal(recall(f.store, f.events(), "tests").length, 2);
  f.cleanup();
});

test("an empty query returns nothing rather than everything", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.readA.id] }));
  assert.deepEqual(recall(f.store, f.events(), ""), []);
  assert.deepEqual(recall(f.store, f.events(), "   "), []);
  f.cleanup();
});

test("a query matching nothing returns nothing, not a best guess", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.readA.id] }));
  assert.deepEqual(recall(f.store, f.events(), "kubernetes ingress"), []);
  f.cleanup();
});

test("confidence breaks ties, so a shakier fact ranks lower", () => {
  const f = fixture();
  f.store.add(draft({ content: "tests are run nightly", confidence: 0.2, sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "tests are run nightly too", confidence: 0.95, sourceEventIds: [f.readB.id] }));
  assert.equal(recall(f.store, f.events(), "tests nightly")[0]!.confidence, 0.95);
  f.cleanup();
});


test("a golden rule outranks a better-matching, higher-confidence memory", () => {
  // A human promoted it. That beats anything the distiller scored.
  const f = fixture();
  const strong = f.store.add(draft({ content: "tests run with node --test and npm test", confidence: 0.9, sourceEventIds: [f.readA.id] }));
  const golden = f.store.add(draft({ content: "tests run with node", confidence: 0.5, sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.ledger.scanAll(), "tests run", { golden: new Set([golden.id]) });
  assert.equal(out.length, 2, "both match the query; golden must reorder, not remove");
  assert.equal(out[0]!.id, golden.id, "golden should be first");
  assert.equal(out[1]!.id, strong.id);
  f.cleanup();
});

test("golden ranking never surfaces a rule the query did not match", () => {
  // Golden reorders results; it does not add them. A rule about deploys must
  // not appear in a question about tests, or golden becomes the push-into-
  // context failure R-17 forbids.
  const f = fixture();
  const golden = f.store.add(draft({ content: "never deploy on friday", sourceEventIds: [f.readA.id] }));
  const out = recall(f.store, f.ledger.scanAll(), "tests run", { golden: new Set([golden.id]) });
  // Explicit, so this cannot pass vacuously: it passed once before on an
  // undefined property comparing false to everything.
  assert.equal(out.length, 0);
  assert.ok(!out.some((r) => r.id === golden.id));
  f.cleanup();
});

test("recalled fact content is redacted before any caller can print or serialize it", () => {
  const f = fixture();
  const secret = "sk-ant-api03-" + "S".repeat(40);
  f.store.add(draft({ content: `tests use provider key ${secret}`, sourceEventIds: [f.readA.id] }));
  const out = recall(f.store, f.events(), "tests provider key");
  assert.equal(out.length, 1);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(secret));
  assert.match(out[0]!.content, /\[redacted\]/);
  f.cleanup();
});

// ── P6-A: the unknown-topic gate ──────────────────────────────

test("an unknown topic returns nothing, even when its common words appear everywhere (#28)", () => {
  const f = fixture();
  f.store.add(draft({ content: "the theme system uses css custom properties", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "resolveModel picks one model before distill starts", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "the component is done", sourceEventIds: [f.readB.id] }));
  assert.deepEqual(recall(f.store, f.events(), "Jev TypeSafe System One model"), []);
  f.cleanup();
});

test("a short term matches a word it begins, never one it merely sits inside", () => {
  const f = fixture();
  f.store.add(draft({ content: "the component is done", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "this project runs checks nightly", sourceEventIds: [f.readB.id] }));
  assert.deepEqual(recall(f.store, f.events(), "one"), []);
  assert.match(recall(f.store, f.events(), "run")[0]!.content, /runs checks/);
  f.cleanup();
});

test("a longer term still finds itself inside a path, a flag or a camelCase name", () => {
  const f = fixture();
  f.store.add(draft({ content: "the ledger lives in ledger.db and tests run with node --test", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "resolveModel decides before distill starts", sourceEventIds: [f.readB.id] }));
  assert.equal(recall(f.store, f.events(), "ledger").length, 1);
  assert.equal(recall(f.store, f.events(), "test").length, 1);
  assert.equal(recall(f.store, f.events(), "model").length, 1);
  f.cleanup();
});

test("with nothing unknown, a partial match still answers — the gate must not cost real answers", () => {
  // Measured: "how are hooks configured?" lost four good facts to a weighted
  // floor because "configured" was rarer than "hooks". Every term here is known.
  const f = fixture();
  f.store.add(draft({ content: "hooks are wired in settings.json with matcher patterns", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "mail routes are configured in a table", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "how are hooks configured?");
  assert.equal(out.length, 2);
  f.cleanup();
});

test("with a small unknown part, only a fact that speaks to everything else survives", () => {
  const f = fixture();
  f.store.add(draft({ content: "paydesk.php is 1489 lines", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "paydesk.php groups reservations by customer", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "how many lines is paydesk.php"); // "many" is in no fact
  assert.equal(out.length, 1);
  assert.match(out[0]!.content, /1489/);
  f.cleanup();
});

test("half the question unknown is a question about something else: nothing, golden or not", () => {
  const f = fixture();
  const rule = f.store.add(draft({ kind: "rule", content: "resolveModel decides before distill starts", sourceEventIds: [f.readA.id] }));
  assert.equal(recall(f.store, f.events(), "resolveModel").length, 1);
  assert.deepEqual(recall(f.store, f.events(), "resolveModel kubernetes", { golden: new Set([rule.id]) }), []);
  f.cleanup();
});

test("letters are letters in Turkish too: a query is not cut down to a prefix of another word", () => {
  const f = fixture();
  f.store.add(draft({ content: "kapanis hook blocks a session that leaves no note", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "kapı yıkıcı komutları operatöre sorar", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "kapı");
  assert.equal(out.length, 1);
  assert.match(out[0]!.content, /yıkıcı/);
  f.cleanup();
});

test("knownTerms: a term counts as known when any fact in scope holds it", () => {
  const hays = [["paydesk.php", "lines"], ["resolvemodel", "distill"]];
  assert.deepEqual(knownTerms(["many", "lines", "model", "jev"], hays), ["lines", "model"]);
  assert.deepEqual(knownTerms(["x"], []), []);
});

// ── #24: a question asked inside a project prefers that project's facts ──────

test("on equal match, a fact from the project being worked in comes before one from elsewhere", () => {
  // Measured 19.09: asked in one repo how its publish script decides what to block,
  // recall answered with a booking rule about "slot blocks" from another project.
  const f = fixture();
  f.store.add(draft({ content: "a slot block holds five mini-slots", scope: "/other/booking", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "the publish script will block a private path", scope: "/p/scripts", sourceEventIds: [f.readB.id] }));
  const here = recall(f.store, f.events(), "block", { cwd: "/p" });
  assert.match(here[0]!.content, /publish script/);
  const there = recall(f.store, f.events(), "block", { cwd: "/other/booking" });
  assert.match(there[0]!.content, /slot block/);
  // It is a tie-break, not a filter: the other project's fact is still there.
  assert.equal(here.length, 2);
  f.cleanup();
});

test("a better match still wins over a same-project one: cwd breaks ties, it does not outrank relevance", () => {
  const f = fixture();
  f.store.add(draft({ content: "deploy uses the release script", scope: "/p", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "the release script signs and uploads the deploy bundle", scope: "/other", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "release script signs bundle", { cwd: "/p" });
  assert.match(out[0]!.content, /signs and uploads/);
  f.cleanup();
});

test("recallPool is the same ranking before the budget cut, and recall is its first five", () => {
  const f = fixture();
  for (let i = 0; i < 9; i++) f.store.add(draft({ content: `note ${i} about the ledger`, sourceEventIds: [f.readA.id] }));
  const pool = recallPool(f.store, f.events(), "ledger");
  assert.equal(pool.length, 9);
  assert.deepEqual(recall(f.store, f.events(), "ledger").map((r) => r.id), pool.slice(0, RECALL_LIMIT).map((r) => r.id));
  f.cleanup();
});

const recalled = (id: number, content: string): Recalled => ({ id, kind: "fact", content, confidence: 0.8, sources: [1], stale: false });

test("the budget says what it left out, and why: over the cap is 'limit', too big for the tokens left is 'budget'", () => {
  const big = recalled(99, "x".repeat(RECALL_TOKEN_BUDGET * 8)); // far over the whole budget on its own
  const ranked = [big, ...Array.from({ length: RECALL_LIMIT + 2 }, (_, i) => recalled(i + 1, `fact number ${i + 1}`))];
  const fit = fitBudgetReport(ranked);
  assert.equal(fit.kept.length, RECALL_LIMIT);
  assert.deepEqual(fit.kept.map((k) => k.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(fit.dropped, [
    { id: 99, reason: "budget" },
    { id: RECALL_LIMIT + 1, reason: "limit" },
    { id: RECALL_LIMIT + 2, reason: "limit" },
  ]);
  assert.ok(fit.tokens > 0 && fit.tokens <= RECALL_TOKEN_BUDGET);
});

test("a recall leaves a receipt: query, what came back, what was trimmed — and never fails the recall", () => {
  const f = fixture();
  const fit = fitBudgetReport([recalled(1, "kept"), recalled(2, "kept too")]);
  recallReceipt(f.ledger, { sessionId: "s", query: "how are tests run sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz0123456789AA", scope: "/p", fit, via: "cli", cwd: "/p" });
  const ev = f.events().find((e) => e.eventType === "Recall")!;
  assert.ok(ev, "no Recall event written");
  const p = JSON.parse(ev.payload!) as { query: string; via: string; returned: number[]; dropped: unknown[]; budget: number; tokens: number };
  assert.equal(p.via, "cli");
  assert.deepEqual(p.returned, [1, 2]);
  assert.deepEqual(p.dropped, []);
  assert.equal(p.budget, RECALL_TOKEN_BUDGET);
  assert.doesNotMatch(p.query, /sk-ant-api03-abcdefghij/); // redacted like any payload
  f.cleanup();
  // The ledger is closed now: the receipt cannot be written, and that is not an error.
  assert.doesNotThrow(() => recallReceipt(f.ledger, { sessionId: "s", query: "q", fit, via: "mcp" }));
});

test("a recall receipt records its resolved cutoff or explicit current null", () => {
  const f = fixture();
  const fit = fitBudgetReport([recalled(1, "kept")]);
  recallReceipt(f.ledger, { sessionId: "s", query: "q", fit, via: "cli", asOf: { eventId: f.readA.id, ts: f.readA.ts } });
  recallReceipt(f.ledger, { sessionId: "s", query: "q", fit, via: "cli" });
  const payloads = f.events().filter((event) => event.eventType === "Recall").map((event) => JSON.parse(event.payload!));
  assert.deepEqual(payloads[0]!.as_of, { event_id: f.readA.id, ts: f.readA.ts });
  assert.equal(payloads[1]!.as_of, null);
  f.cleanup();
});

// ── recall-quality: a task prompt and a loose keyword ask must reach the fact ──────

test("a whole task prompt finds the fact: unknown boilerplate words do not close the gate when two specific terms meet in one fact", () => {
  const f = fixture();
  f.store.add(draft({ content: "The project requires Node >= 22.13: node:sqlite is behind a flag before 22.13. Node 22.13 is the correct minimum.", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "The control panel binds 127.0.0.1 and requires a per-run token.", sourceEventIds: [f.readB.id] }));
  f.store.add(draft({ content: "Release tags are cut by the operator, never by an agent.", sourceEventIds: [f.readB.id] }));
  const out = recall(f.store, f.events(), "The documented minimum Node version for this project is out of date. Correct it everywhere it is stated (README.md and package.json engines). Edit the files; do not explain.");
  assert.deepEqual(out.map((r) => r.id), [1]);
  f.cleanup();
});

test("a loose keyword ask with two generic words nobody wrote still finds the fact both known words sit in", () => {
  const f = fixture();
  f.store.add(draft({ content: "The hub address is read from DEMO_HUB_URL and its token from DEMO_HUB_TOKEN.", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "Release tags are cut by the operator, never by an agent.", sourceEventIds: [f.readB.id] }));
  assert.deepEqual(recall(f.store, f.events(), "hub address environment variable").map((r) => r.id), [1]);
  f.cleanup();
});

test("a plural finds its singular: 'policies' reaches 'policy.ts'", () => {
  const f = fixture();
  f.store.add(draft({ content: "policy.ts holds the approval rules and the decision engine", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "Release tags are cut by the operator, never by an agent.", sourceEventIds: [f.readB.id] }));
  assert.deepEqual(recall(f.store, f.events(), "approval policies").map((r) => r.id), [1]);
  f.cleanup();
});

test("the evidence rule stays silent: one shared term, or two terms in two different facts, is not an answer", () => {
  const f = fixture();
  f.store.add(draft({ content: "The control panel binds 127.0.0.1 and requires a per-run token.", sourceEventIds: [f.readA.id] }));
  f.store.add(draft({ content: "Checkpoints for destructive shell commands are refs under refs/opengate/checkpoints.", sourceEventIds: [f.readB.id] }));
  // two unknown asks + one known term
  assert.deepEqual(recall(f.store, f.events(), "Fix the css padding on the login button of the control tower"), []);
  // "panel" in one fact, "checkpoints" in another: no fact speaks to both
  assert.deepEqual(recall(f.store, f.events(), "Please redesign the settings panel and rewrite the checkpoints docs from scratch, then deploy"), []);
  f.cleanup();
});

test("a rarer shared term outranks a more common one", () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.store.add(draft({ content: `note ${i}: the sync agent logs to a file`, sourceEventIds: [f.readA.id] }));
  const target = f.store.add(draft({ content: "the sync agent polls the hub every 75 seconds", sourceEventIds: [f.readB.id] }));
  // equal count of shared terms (sync, agent, hub-or-logs): the fact holding the rare ones leads
  const out = recall(f.store, f.events(), "sync agent hub");
  assert.equal(out[0]!.id, target.id);
  f.cleanup();
});

test("on a larger brain, two ordinary words that many facts share are not evidence", () => {
  const f = fixture();
  for (let i = 0; i < 60; i++) f.store.add(draft({ content: `module${i} reads its config file at startup and logs to channel${i}`, sourceEventIds: [f.readA.id] }));
  // "config" and "file" are in all 60 facts; "padding" and "button" in none
  assert.deepEqual(recall(f.store, f.events(), "Update the config file so the padding on the button is wider"), []);
  // a name that is in one fact still leads: two rare terms meeting there is evidence
  assert.deepEqual(recall(f.store, f.events(), "what does module7 log to, which channel7 is it, please explain it at length").map((r) => r.id), [8]);
  f.cleanup();
});
