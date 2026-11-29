#!/usr/bin/env node
/**
 * Seed one device's brain for the real sync e2e (scripts/sync-real-e2e.mjs).
 *   OPENGATE_HOME=<dir> node scripts/sync-e2e-seed.mjs fact "<text>"
 *   OPENGATE_HOME=<dir> node scripts/sync-e2e-seed.mjs big <MiB>
 * Facts need cited events, which only distill makes in real life, so the seed
 * appends a PostToolUse event and cites it — the same shape the engine tests use.
 */
import { Ledger } from "../src/ledger.ts";
import { MemoryStore } from "../src/memory.ts";
import { NoteStore } from "../src/notes.ts";

const [mode, arg] = process.argv.slice(2);
const ledger = new Ledger();
try {
  const store = new MemoryStore(ledger);
  const addFact = (content, scope = "global") => {
    const evidence = ledger.append({ agent: "e2e", sessionId: "e2e", eventType: "PostToolUse", payload: { content } });
    return store.add({ kind: "fact", content, scope, confidence: 1, sourceEventIds: [evidence.id] });
  };
  if (mode === "fact") {
    const f = addFact(arg);
    console.log(`fact ${f.id}`);
  } else if (mode === "big") {
    const target = Number(arg) * 1024 * 1024;
    const notes = new NoteStore(ledger);
    let total = 0, n = 0;
    while (total < target) {
      const text = `bulk-${n}-${"x".repeat(200_000)}`;
      notes.add({ kind: "idea", content: text, sessionId: "e2e" });
      total += text.length; n++;
    }
    addFact("small fact after the big brain: pelican-gateway");
    console.log(`${n} notes, ${(total / 1048576).toFixed(1)} MiB`);
  } else {
    console.error("usage: fact <text> | big <MiB>");
    process.exitCode = 1;
  }
} finally {
  ledger.close();
}
