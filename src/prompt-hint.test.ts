import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { HINT_FACTS_MAX, HINT_FACTS_TOKENS, HINT_MAX_CHARS, HINT_MIN_HITS, HINT_MIN_TERMS, HINT_BUDGET_MS, HintBudgetExceeded, focusText, isName, promptFacts, promptHint, replayHints } from "./prompt-hint.ts";

function fixture() {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), "og-hint-")), "ledger.db"));
  const e = ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "npm test" } }, cwd: "/repo" });
  const store = new MemoryStore(ledger);
  const add = (content: string, scope = "/repo") => store.add({ kind: "fact", content, scope, confidence: 0.8, sourceEventIds: [e.id] });
  add("Tests run with node --test and need no build step; TypeScript runs directly");
  add("The publish script sync-public blocks any file that names a private path");
  add("Deploys go through the shop deploy script, never a destructive mirror sync", "/other");
  return { ledger, store, add };
}

test("a prompt about something the brain knows gets one line: a count and the terms to ask with, no fact text", () => {
  const f = fixture();
  const h = promptHint(f.store, "why does the publish script block this file as a private path?");
  assert.ok(h);
  assert.equal(h.facts, 1);
  assert.match(h.line, /^Golden Gate: 1 fact match this prompt — recall\("[^"]+"\) before exploring\.$/);
  assert.ok(h.terms.includes("publish") && h.terms.includes("private"));
  assert.doesNotMatch(h.line, /sync-public|blocks any file/, "the hint points; it does not quote");
  assert.ok(h.line.length <= HINT_MAX_CHARS);
  f.ledger.close();
});

test("silence: a short reply, an unknown topic, one shared common word, and text the harness wrote all print nothing", () => {
  const f = fixture();
  assert.equal(promptHint(f.store, "yes do it"), null, "short");
  assert.equal(promptHint(f.store, "devam edelim"), null, "short, Turkish");
  assert.equal(promptHint(f.store, "configure the kubernetes ingress controller for staging"), null, "unknown topic");
  // "script" alone is shared with two facts — recall would answer, a hint must not.
  assert.equal(promptHint(f.store, "write a python script that renames photos by date"), null, "one common word");
  assert.equal(promptHint(f.store, "<task-notification> the publish script blocked a private path file </task-notification>"), null, "machine");
  assert.equal(promptHint(f.store, "[SYSTEM NOTIFICATION - NOT USER INPUT] publish script private path file"), null, "machine");
  assert.ok(HINT_MIN_TERMS >= 3 && HINT_MIN_HITS >= 2);
  f.ledger.close();
});

test("a term most facts contain is about the brain, not the prompt: it does not count", () => {
  const f = fixture();
  for (let i = 0; i < 30; i++) f.add(`fact ${i} about how tests run with node --test and the build step`);
  // Every content word here is in 31 of 33 facts — common words say nothing, so nothing fires.
  assert.equal(promptHint(f.store, "do the tests run with node --test, and what about the build step?"), null);
  f.ledger.close();
});

test("the line is cut at the budget, never grown; a longer prompt does not make a longer hint", () => {
  const f = fixture();
  const parts: string[] = [];
  // Names that are not prefixes of one another: "alpha1" would also hit "alpha10".
  for (let i = 0; i < 26; i++) { const c = String.fromCharCode(97 + i); f.add(`module alpha${c}z routes beta${c}z traffic over gamma${c}z`); parts.push(`alpha${c}z beta${c}z gamma${c}z`); }
  const h = promptHint(f.store, `please check ${parts.join(", ")} for the routing bug`);
  assert.ok(h && h.line.length <= HINT_MAX_CHARS && h.facts === 26, JSON.stringify(h));
  assert.ok(h.terms.length <= 4);
  f.ledger.close();
});

test("replay says how often it would have spoken, and why it stayed quiet", () => {
  const f = fixture();
  const r = replayHints(f.store, [
    "why does the publish script block a private path",
    "ok",
    "set up the kubernetes ingress for staging please",
    "do the tests need a build step before node --test runs",
    "<task-notification> publish script private path blocked </task-notification>",
  ], { sample: 1 });
  assert.deepEqual([r.prompts, r.fired, r.silent], [5, 2, { machine: 1, short: 1, noMatch: 1 }]);
  assert.equal(r.sample.length, 1);
  assert.equal(r.facts.max, 1);
  f.ledger.close();
});

// ── facts mode (default since 24.09, measurement.md 5.49) ──

const DICT = new Set(["the", "publish", "script", "file", "private", "path", "tests", "test", "run", "build", "step", "education", "profile", "link", "html", "shell"]);

test("isName: a word of the language is not a name; an identifier or an unknown word is", () => {
  assert.equal(isName("publish", DICT), false);
  assert.equal(isName("tests", DICT), false, "a plural of a dictionary word is still a word");
  assert.equal(isName("sync-public", DICT), true);
  assert.equal(isName("examplecart", DICT), true);
  assert.equal(isName("v3", DICT), true);
  assert.equal(isName("anything", null), true, "no dictionary: every term counts, the rarity floor decides");
});

test("focusText drops pasted blocks and home-directory prefixes, and windows a long body to its ends", () => {
  assert.equal(focusText('look <pasted_content id="1">lots of noise here</pasted_content id="1"> now').replace(/\s+/g, " "), "look now");
  assert.doesNotMatch(focusText("open /Users/someone/Downloads/x.pdf"), /someone/);
  const long = `START ${"filler ".repeat(400)} END`;
  const f = focusText(long);
  assert.ok(f.length < long.length && f.startsWith("START") && f.endsWith("END"));
});

test("facts mode hands over the fact itself, with its id and receipts, inside the budget", () => {
  const f = fixture();
  const out = promptFacts(f.store, "why does sync-public block this file as a private path?");
  assert.ok(out);
  assert.equal(out.facts.length, 1);
  assert.match(out.text, /sync-public blocks any file that names a private path/);
  assert.match(out.text, /\[fact #\d+ · receipts \d+\]/);
  assert.ok(out.tokens <= HINT_FACTS_TOKENS);
  f.ledger.close();
});

test("facts mode stays silent on harness-written prompts, short replies, and prompts the brain does not know", () => {
  const f = fixture();
  assert.equal(promptFacts(f.store, "<agent-message from=\"x\"> sync-public private path file"), null);
  assert.equal(promptFacts(f.store, "ok thanks"), null);
  assert.equal(promptFacts(f.store, "what is the weather in lisbon tomorrow afternoon"), null);
  f.ledger.close();
});

test("facts mode never volunteers more than HINT_FACTS_MAX facts, rarest shared terms first", () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) f.add(`The zephyrgate service ${i} uses quokkaflow queues for retries`);
  f.add("The zephyrgate quokkaflow bridge is configured in bridge.yaml");
  const out = promptFacts(f.store, "how is the zephyrgate quokkaflow bridge configured here?");
  assert.ok(out);
  assert.ok(out.facts.length <= HINT_FACTS_MAX);
  assert.match(out.facts[0]!.content, /bridge\.yaml/, "the fact sharing the rarest term ranks first");
  f.ledger.close();
});

test("a stale fact — its source file written after it was learned — is never volunteered", () => {
  const f = fixture();
  const read = f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/repo", payload: { tool_input: { file_path: "/repo/bridge.yaml" } } });
  f.store.add({ kind: "fact", content: "The zephyrgate quokkaflow bridge is configured in bridge.yaml", scope: "/repo", confidence: 0.8, sourceEventIds: [read.id] });
  const prompt = "how is the zephyrgate quokkaflow bridge configured here?";
  assert.ok(promptFacts(f.store, prompt, { events: f.ledger.scanAll() }), "fresh: volunteered");
  f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: "/repo", payload: { tool_input: { file_path: "/repo/bridge.yaml" } } });
  assert.equal(promptFacts(f.store, prompt, { events: f.ledger.scanAll() }), null, "stale: silent");
  f.ledger.close();
});

test("staleness looked up for the candidates only gives the same answers as reading every event", () => {
  const f = fixture();
  const read = (file: string) => f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/repo", payload: { tool_input: { file_path: file } } });
  const write = (file: string) => f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: "/repo", payload: { tool_input: { file_path: file } } });
  write("/repo/bridge.yaml"); // before the fact was learned: cannot make it stale
  const a = read("/repo/bridge.yaml");
  f.store.add({ kind: "fact", content: "The zephyrgate quokkaflow bridge is configured in bridge.yaml", scope: "/repo", confidence: 0.8, sourceEventIds: [a.id] });
  const b = read("/repo/relay.yaml");
  f.store.add({ kind: "fact", content: "The zephyrgate quokkaflow relay retries are set in relay.yaml", scope: "/repo", confidence: 0.8, sourceEventIds: [b.id] });
  const prompt = "how are the zephyrgate quokkaflow bridge and relay configured here?";
  const ids = (r: ReturnType<typeof promptFacts>) => r?.facts.map((x) => x.id).sort() ?? null;
  const both = (label: string) => {
    const lazy = promptFacts(f.store, prompt, { staleness: f.ledger });
    assert.deepEqual(ids(lazy), ids(promptFacts(f.store, prompt, { events: f.ledger.scanAll() })), label);
    return lazy;
  };
  assert.equal(both("fresh")?.facts.length, 2);
  write("/repo/unrelated.yaml");
  assert.equal(both("an unrelated write")?.facts.length, 2);
  write("/repo/relay.yaml");
  assert.equal(both("one fact's file written")?.facts.length, 1);
  write("/repo/bridge.yaml");
  assert.equal(both("both written"), null);
  // The seam reads the candidates' receipts and the writes since them — never every write event.
  let asked: number[] = [], since: string[] = [];
  promptFacts(f.store, "why does sync-public block this file as a private path?", { staleness: { getMany: (x) => { asked = x; return f.ledger.getMany(x); }, writeTargetsSince: (ts) => { since.push(ts); return f.ledger.writeTargetsSince(ts); } } });
  assert.equal(asked.length, 1, "one candidate, one receipt");
  assert.equal(since.length, 0, "its source is a shell command: no file behind it, no write is read");
  f.ledger.close();
});

test("K11: a hint that runs out of time is dropped with HintBudgetExceeded, at the stage the clock was looked at", () => {
  const f = fixture();
  for (let i = 0; i < 600; i++) f.add(`Filler fact number ${i} about nothing in particular`);
  const prompt = "why does sync-public block this file as a private path?";
  assert.equal(HINT_BUDGET_MS, 800);
  assert.ok(promptFacts(f.store, prompt, { expired: () => false }), "inside the budget: the hint");
  assert.throws(() => promptFacts(f.store, prompt, { expired: () => true }), (e: unknown) => e instanceof HintBudgetExceeded && e.stage === "start");
  // Time runs out while the facts are being scanned: the stride check stops it there, not at the end.
  let looks = 0;
  assert.throws(() => promptFacts(f.store, prompt, { expired: () => ++looks > 3 }), (e: unknown) => e instanceof HintBudgetExceeded && e.stage === "tokenising");
  // A prompt that would say nothing never looks at the clock's verdict (machine text, too short).
  assert.equal(promptFacts(f.store, "ok thanks", { expired: () => true }), null);
  f.ledger.close();
});

test("every fact's sources come back from one read, identical to the per-fact lookup", () => {
  const f = fixture();
  const e2 = f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" } }, cwd: "/repo" });
  const e3 = f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "pwd" } }, cwd: "/repo" });
  const multi = f.store.add({ kind: "fact", content: "A fact that cites several receipts at once", scope: "/repo", confidence: 0.8, sourceEventIds: [e3.id, e2.id] });
  for (const m of f.store.all()) assert.deepEqual(m.sourceEventIds, f.store.sourcesOf(m.id), `fact ${m.id}`);
  assert.deepEqual(f.store.current().find((m) => m.id === multi.id)!.sourceEventIds, [e2.id, e3.id]);
  assert.deepEqual(f.store.current("/other").map((m) => m.sourceEventIds.length), [1]);
  f.ledger.close();
});
