import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { HINT_FACTS_MAX, HINT_FACTS_TOKENS, HINT_MAX_CHARS, HINT_MIN_HITS, HINT_MIN_TERMS, focusText, isName, promptFacts, promptHint, replayHints } from "./prompt-hint.ts";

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
