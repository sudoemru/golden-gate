import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { supersedeFact } from "./fact-ops.ts";
import { recall, termForms, historyIntent } from "./recall.ts";
import { rmTree } from "./fs.testkit.ts";

/** A small brain written through the real paths; returns recall helpers over it. */
function brain(contents: string[], retire: Array<[number, number]> = []) {
  const dir = mkdtempSync(join(tmpdir(), "og-lang-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const seed = ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "x" } }, cwd: "/p" });
  const store = new MemoryStore(ledger);
  const ids = contents.map((content) => store.add({ kind: "fact", content, scope: "/p", confidence: 0.9, sourceEventIds: [seed.id] }).id);
  for (const [o, n] of retire) assert.ok(supersedeFact(ledger, store, ids[o]!, ids[n]!, { agent: "t", sessionId: "s", cwd: "/p" }).ok);
  return {
    ask: (q: string): string[] => recall(store, ledger.scanAll(), q, { cwd: "/p" }).map((r) => r.content),
    done: () => { ledger.close(); rmTree(dir); },
  };
}

const NOISE = ["Tests run with node --test", "Release notes live in CHANGELOG.md", "Hata kayıtları otuz gün saklanır", "Secrets never reach the ledger payload", "CI covers two Node versions"];

test("a query typed without Turkish diacritics finds the fact written with them", () => {
  const b = brain(["Karar: medya önbelleği için yeniden deneme sınırı 9 olarak belirlendi", "Karar: medya kuyruğu için yeniden deneme sınırı 5 olarak belirlendi", ...NOISE]);
  assert.match(b.ask("medya kuyrugu yeniden deneme siniri")[0] ?? "", /medya kuyruğu/);
  b.done();
});

test("a Turkish case suffix on the query does not hide the bare noun in the fact (kuyruğun → kuyruk)", () => {
  const b = brain(["Karar: medya önbellek yeniden deneme sınırı 9 olarak belirlendi", "Karar: medya kuyruk yeniden deneme sınırı 5 olarak belirlendi", ...NOISE]);
  assert.match(b.ask("medya kuyruğun yeniden deneme sınırı kaç")[0] ?? "", /medya kuyruk/);
  assert.match(b.ask("medya kuyrugun yeniden deneme siniri")[0] ?? "", /medya kuyruk/);
  b.done();
});

test("Turkish stemming does not merge unrelated words (kapı stays away from kapanış)", () => {
  const b = brain(["kapanis saati 18:00", ...NOISE]);
  assert.deepEqual(b.ask("kapı"), []);
  assert.deepEqual(termForms("kapı").filter((x) => x.startsWith("kapa")), []);
  b.done();
});

test("an English derivation reaches its base: failure finds failed", () => {
  const b = brain(["The nightly rebuild passed with a warning", "The nightly rebuild failed with a lock timeout", ...NOISE]);
  assert.match(b.ask("cause of the nightly rebuild failure")[0] ?? "", /failed/);
  b.done();
});

test("a calendar date in the query reaches an ISO date in the fact", () => {
  const b = brain(["2026-10-04: billing-reporter lost its staging copy", "2026-09-11: billing-reporter got a second replica", ...NOISE]);
  assert.match(b.ask("what happened to the billing reporter on October 4")[0] ?? "", /2026-10-04/);
  assert.match(b.ask("billing reporter on 4 October")[0] ?? "", /2026-10-04/);
  assert.match(b.ask("billing reporter changes in September")[0] ?? "", /2026-09-11/);
  assert.match(b.ask("billing reporter 11 Eylül")[0] ?? "", /2026-09-11/);
  b.done();
});

test("a question about the past reaches the retired fact; a plain question still does not", () => {
  const b = brain(["Decision: queue retry limit set to 3", "Decision: queue retry limit set to 5", ...NOISE], [[0, 1]]);
  assert.match(b.ask("what was the queue retry limit before")[0] ?? "", /set to 3/);
  assert.ok(b.ask("queue retry limit").every((c) => !/set to 3/.test(c)));
  assert.ok(historyIntent("previous retry limit") && historyIntent("eskiden ne vardı") && !historyIntent("retry limit"));
  b.done();
});

test("a one-letter slip in a word the brain does not know is read as the word it does", () => {
  const b = brain(["Decision: media-queue retry budget set to 9", "Decision: media-queue retry limit set to 5 via --max-retries", ...NOISE]);
  assert.match(b.ask("media-queue retyr limitt flag")[0] ?? "", /retry limit/);
  b.done();
});

test("developer abbreviations reach the long form", () => {
  const b = brain(["The indexer configuration lives in indexer.yml", "The gateway authentication token expires in 1h", ...NOISE]);
  assert.match(b.ask("idx cfg")[0] ?? "", /indexer configuration/);
  assert.match(b.ask("gw auth tkn expiry")[0] ?? "", /gateway authentication token/);
  b.done();
});

test("none of this opens the gate for a question the brain cannot answer", () => {
  const b = brain(["Decision: media-queue retry limit set to 5 via --max-retries", "2026-10-04: billing-reporter lost its staging copy", ...NOISE]);
  for (const q of ["how do I bake sourdough bread", "who won the world cup in 1998", "ankara'da hava durumu nasıl", "what happened on October 4 in Tokyo"]) assert.deepEqual(b.ask(q), [], q);
  b.done();
});
