/**
 * Seeding and probing the ON arm's brain for the D5 ablation.
 *
 * The brain an arm gets is built through the real write paths (MemoryStore.add,
 * supersedeFact) so a stale fact is retired by an actual FactSuperseded receipt,
 * not by a flag set behind the store's back. `deliveryOf` asks the question the
 * ablation cannot ask a model: with THIS prompt, would the prompt hint or a
 * recall hand the correct fact to the agent at all? A brain that never speaks
 * cannot win, and that is a finding about delivery, not about the model.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { supersedeFact } from "./fact-ops.ts";
import { promptFacts } from "./prompt-hint.ts";
import { recall } from "./recall.ts";
import type { SeedFact } from "./ablation.ts";

const WHO = { agent: "ablation", sessionId: "seed" };

export function seedBrain(ogHome: string, facts: SeedFact[], scope: string): { ids: number[] } {
  mkdirSync(ogHome, { recursive: true });
  const ledger = new Ledger(join(ogHome, "ledger.db"));
  try {
    const seed = ledger.append({ agent: WHO.agent, sessionId: WHO.sessionId, eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ablation seed" } }, cwd: scope });
    const store = new MemoryStore(ledger);
    const ids = facts.map((f) => store.add({ kind: f.kind ?? "fact", content: f.content, scope, confidence: 0.9, sourceEventIds: [seed.id] }).id);
    facts.forEach((f, i) => {
      if (f.supersededBy === undefined) return;
      const r = supersedeFact(ledger, store, ids[i]!, ids[f.supersededBy]!, { ...WHO, cwd: scope, because: "ablation seed: the older value was wrong" });
      if (!r.ok) throw new Error(`seed supersede failed: ${r.why}`);
    });
    return { ids };
  } finally {
    ledger.close();
  }
}

export type Delivery = { hintFactIds: number[]; recallFactIds: number[]; standingIds: number[] };

/** Which standing facts would reach an agent for this prompt — by the hint, and by a recall of the prompt itself. */
export function deliveryOf(ogHome: string, prompt: string, scope: string): Delivery {
  const ledger = new Ledger(join(ogHome, "ledger.db"));
  try {
    const store = new MemoryStore(ledger);
    const hint = promptFacts(store, prompt, { scope, cwd: scope });
    const rec = recall(store, ledger.scanAll(), prompt, { cwd: scope });
    return { hintFactIds: hint?.facts.map((f) => f.id) ?? [], recallFactIds: rec.map((r) => r.id), standingIds: store.current(scope).map((m) => m.id) };
  } finally {
    ledger.close();
  }
}
