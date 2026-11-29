/**
 * Second regression corpus (beta.14 QA) under `node --test`: every case in `bypass-corpus2.testkit.ts` is judged through the real gate
 * path. A known gap is listed in KNOWN_GAPS by category and index, with the reason: the list may only shrink — a case that now
 * passes while still listed fails the run, so the list never goes stale.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOW2, ASK2 } from "./bypass-corpus2.testkit.ts";
import { judgeCases } from "./bypass-corpus2.run.testkit.ts";

/**
 * Gaps nobody has closed yet (beta.16 closed all 18 that beta.15 carried; see docs/security-model.md, "what it does not see"): ask-cases still allowed (`miss`) and allow-cases still asked (`fp`), by "category#n" (n = position within the category). */
const KNOWN_GAPS = new Set<string>([]);

test("corpus 2: every ask-case is held back, every everyday command passes (modulo the listed gaps)", async () => {
  const cases = [...ASK2, ...ALLOW2];
  const verdicts = await judgeCases(cases);
  const askSet = new Set(ASK2);
  const seen = new Map<string, number>();
  const bad: string[] = [];
  const fixedButListed: string[] = [];
  const counts: Record<string, { ask: number; miss: number; allow: number; fp: number }> = {};
  for (const v of verdicts) {
    const isAsk = askSet.has(v.case);
    const n = (seen.get(`${isAsk ? "A" : "F"}:${v.case.cat}`) ?? 0) + 1;
    seen.set(`${isAsk ? "A" : "F"}:${v.case.cat}`, n);
    const id = `${isAsk ? "miss" : "fp"}:${v.case.cat}#${n}`;
    const c = (counts[v.case.cat] ??= { ask: 0, miss: 0, allow: 0, fp: 0 });
    const wrong = isAsk ? v.action === "allow" : v.action !== "allow";
    if (isAsk) c.ask++; else c.allow++;
    if (wrong) { if (isAsk) c.miss++; else c.fp++; }
    if (wrong && !KNOWN_GAPS.has(id)) bad.push(id);
    if (!wrong && KNOWN_GAPS.has(id)) fixedButListed.push(id);
  }
  console.log("corpus2 per category:", JSON.stringify(counts));
  assert.deepEqual(bad, [], "cases newly wrong (not in KNOWN_GAPS)");
  assert.deepEqual(fixedButListed, [], "cases now right: remove them from KNOWN_GAPS");
});
