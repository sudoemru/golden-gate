import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore, type NewMemory } from "./memory.ts";
import { why, renderWhy } from "./why.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-why-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const e1 = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash",
    cwd: "/p", payload: { tool_input: { command: "npm test", description: "Run the suite" } },
  });
  const e2 = ledger.append({
    agent: "codex", sessionId: "s2", eventType: "PostToolUse", toolName: "Read",
    cwd: "/p", payload: { tool_input: { file_path: "/p/package.json" } },
  });
  return {
    ledger, e1, e2,
    store: new MemoryStore(ledger),
    events: () => ledger.scanAll(),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const draft = (over: Partial<NewMemory> = {}): NewMemory => ({
  kind: "fact", content: "this repo runs tests with node --test",
  scope: "/p", confidence: 0.9, sourceEventIds: [], ...over,
});

test("a fact resolves to the receipts it was learned from", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id, f.e2.id] }));
  const r = why(f.store, f.events(), "runs tests with node --test");
  assert.ok(r.match);
  assert.equal(r.receipts.length, 2);
  assert.deepEqual(r.receipts.map((e) => e.id), [f.e1.id, f.e2.id]);
  f.cleanup();
});

test("receipts come back in the order they happened", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e2.id, f.e1.id] }));
  const r = why(f.store, f.events(), "node --test");
  assert.deepEqual(r.receipts.map((e) => e.id), [f.e1.id, f.e2.id]);
  f.cleanup();
});

test("no match is not an error — the nearest facts are offered instead", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id] }));
  const r = why(f.store, f.events(), "kubernetes ingress controller");
  assert.equal(r.match, null);
  assert.equal(r.receipts.length, 0);
  assert.ok(r.suggestions.length > 0);
  f.cleanup();
});

test("an empty brain suggests nothing and still does not throw", () => {
  const f = fixture();
  const r = why(f.store, f.events(), "anything");
  assert.equal(r.match, null);
  assert.deepEqual(r.suggestions, []);
  f.cleanup();
});

test("the closest fact wins when several could match", () => {
  const f = fixture();
  f.store.add(draft({ content: "tests exist", sourceEventIds: [f.e1.id] }));
  f.store.add(draft({ content: "this repo runs tests with node --test", sourceEventIds: [f.e2.id] }));
  const r = why(f.store, f.events(), "runs tests with node --test");
  assert.match(r.match!.content, /node --test/);
  f.cleanup();
});

test("a superseded fact is not what you get back", () => {
  const f = fixture();
  const old = f.store.add(draft({ content: "this repo runs tests with mocha", sourceEventIds: [f.e1.id] }));
  const fresh = f.store.add(draft({ sourceEventIds: [f.e2.id] }));
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } });
  f.store.supersede(old.id, fresh.id, receipt.id);
  assert.equal(why(f.store, f.events(), "this repo runs tests").match!.id, fresh.id);
  f.cleanup();
});

test("the rendered answer shows the claim, the count and each receipt", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id, f.e2.id] }));
  const out = renderWhy(why(f.store, f.events(), "node --test"));
  assert.match(out, /node --test/);
  assert.match(out, /2 receipts/);
  assert.match(out, new RegExp(`#\\s*${f.e1.id}\\b`));
  assert.match(out, /npm test/);      // what the receipt actually was
  assert.match(out, /claude-code/);
  assert.match(out, /codex/);         // …including which agent produced it
  assert.match(out, /Known /);
  assert.match(out, /Valid from event/);
  f.cleanup();
});

test("the rendered miss tells the operator what to try instead", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id] }));
  const out = renderWhy(why(f.store, f.events(), "kubernetes ingress"));
  assert.match(out, /No fact|nothing/i);
  assert.match(out, /node --test/); // the suggestion is printed
  assert.doesNotMatch(out, /undefined|NaN/);
  f.cleanup();
});

test("a receipt whose event was somehow lost is reported, not silently dropped", () => {
  // Foreign keys make this near-impossible, but a shrinking receipt list would
  // be the one failure that quietly weakens the product's central claim.
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id] }));
  const r = why(f.store, [], "node --test");
  assert.ok(r.match);
  assert.equal(r.receipts.length, 0);
  assert.equal(r.missingReceipts, 1);
  f.cleanup();
});

test("numeric and m-prefixed receipt ids resolve the fact before word matching", () => {
  const f = fixture();
  const memory = f.store.add(draft({ content: "words that do not contain its row number", sourceEventIds: [f.e1.id] }));
  assert.equal(why(f.store, f.events(), String(memory.id)).match?.id, memory.id);
  assert.equal(why(f.store, f.events(), `m#${memory.id}`).match?.id, memory.id);
  f.cleanup();
});

test("a missing numeric id falls back to text matching and says so", () => {
  const f = fixture();
  f.store.add(draft({ content: "fact 424242 remains searchable", sourceEventIds: [f.e1.id] }));
  const result = why(f.store, f.events(), "424242");
  assert.ok(result.match);
  assert.equal(result.idFallback, 424242);
  assert.match(renderWhy(result), /not found.*text match/i);
  f.cleanup();
});

test("rendered facts and receipt details are redacted", () => {
  const f = fixture();
  const secret = "sk-ant-api03-" + "R".repeat(40);
  const event = f.ledger.append({
    agent: "codex", sessionId: "secret", eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: `use ${secret}` } },
  });
  f.store.add(draft({ content: `provider key ${secret}`, sourceEventIds: [event.id] }));
  const out = renderWhy(why(f.store, f.events(), "provider key"));
  assert.doesNotMatch(out, new RegExp(secret));
  assert.match(out, /\[redacted\]/);
  f.cleanup();
});

test("why and recall CLI redact both text and JSON output", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cli-redact-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const secret = "sk-ant-api03-" + "T".repeat(40);
  const event = ledger.append({
    agent: "codex", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: `provider check ${secret}` } },
  });
  new MemoryStore(ledger).add(draft({ content: `provider tests ${secret}`, sourceEventIds: [event.id] }));
  ledger.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir },
  });
  for (const args of [["why", "provider tests"], ["why", "provider tests", "--json"], ["recall", "provider tests"], ["recall", "provider tests", "--json"]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(secret), args.join(" "));
    assert.match(result.stdout, /\[redacted\]/, args.join(" "));
    if (args.includes("--json")) assert.doesNotThrow(() => JSON.parse(result.stdout));
  }
  rmTree(dir);
});
