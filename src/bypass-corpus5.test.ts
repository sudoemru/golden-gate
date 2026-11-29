/**
 * Fifth regression corpus (round 6 gaps) under `node --test`: every case in `bypass-corpus5.testkit.ts` is judged through the real
 * gate path (same judge as corpus 3). A listed gap that now passes fails the run, so the list never goes stale.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOW5, ASK5 } from "./bypass-corpus5.testkit.ts";
import { judgeCases3 } from "./bypass-corpus3.run.testkit.ts";

/** "miss:category#n" (ask-case still allowed) / "fp:category#n" (everyday case still asked) -> reason. May only shrink. */
const KNOWN_GAPS = new Map<string, string>([]);

test("corpus 5: every ask-case is held back, every everyday command passes (modulo the listed gaps)", async () => {
  const verdicts = await judgeCases3([...ASK5, ...ALLOW5]);
  const askSet = new Set(ASK5);
  const seen = new Map<string, number>();
  const bad: string[] = [];
  const fixedButListed: string[] = [];
  const counts: Record<string, { ask: number; miss: number; allow: number; fp: number }> = {};
  for (const v of verdicts) {
    const isAsk = askSet.has(v.case);
    const key = `${isAsk ? "A" : "F"}:${v.case.cat}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const id = `${isAsk ? "miss" : "fp"}:${v.case.cat}#${n}`;
    const c = (counts[v.case.cat] ??= { ask: 0, miss: 0, allow: 0, fp: 0 });
    const wrong = isAsk ? v.action === "allow" : v.action !== "allow";
    if (isAsk) c.ask++; else c.allow++;
    if (wrong) { if (isAsk) c.miss++; else c.fp++; }
    if (wrong && !KNOWN_GAPS.has(id)) bad.push(`${id}: ${v.case.cmd} -> ${v.action} ${v.reason.slice(0, 70)}`);
    if (!wrong && KNOWN_GAPS.has(id)) fixedButListed.push(id);
  }
  console.log("corpus5 per category:", JSON.stringify(counts));
  assert.deepEqual(bad, [], "cases newly wrong (not in KNOWN_GAPS)");
  assert.deepEqual(fixedButListed, [], "cases now right: remove them from KNOWN_GAPS");
});
