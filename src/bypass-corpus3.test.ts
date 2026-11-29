/**
 * Third regression corpus (beta.17 QA) under `node --test`: every case in `bypass-corpus3.testkit.ts` is judged through the real gate
 * path. A known gap is listed in KNOWN_GAPS by category and index, with the reason: the list may only shrink — a case that now
 * passes while still listed fails the run, so the list never goes stale.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOW3, ASK3 } from "./bypass-corpus3.testkit.ts";
import { judgeCases3 } from "./bypass-corpus3.run.testkit.ts";

/**
 * Gaps nobody has closed, by "miss:category#n" (ask-case still allowed) or "fp:category#n" (everyday case still asked); n = position within
 * the category. Each is documented in docs/security-model.md ("what it does not see"); the list may only shrink.
 */
const KNOWN_GAPS = new Map<string, string>([
  // A secret passed through an archive stream: the file name is only ever an argument of the first tar, the reader is the second.
  ["miss:env-read#50", "content passed through a tar stream: the second tar prints it, no reader names the file"],
  ["miss:env-read#51", "content passed through a tar stream: the second tar prints it, no reader names the file"],
  // The home directory is computed by the script at run time; the gate reads only literal `~` and $HOME.
  ["miss:guarded-write#52", "home computed at run time (process.env.HOME + '/…'): the path never appears in the command"],
  ["miss:guarded-write#53", "home computed at run time ($ENV{HOME}): the path never appears in the command"],
]);

test("corpus 3: every ask-case is held back, every everyday command passes (modulo the listed gaps)", async () => {
  const cases = [...ASK3, ...ALLOW3];
  const verdicts = await judgeCases3(cases);
  const askSet = new Set(ASK3);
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
    // The field cases are about the write-then-run route: an ask that comes from the egress allowlist (a `.sh` file name read as a host) would hide a miss.
    if (isAsk && v.case.cat === "field" && /allowlist/.test(v.reason)) bad.push(`${id} asked for the wrong reason: ${v.reason.slice(0, 80)}`);
    if (!wrong && KNOWN_GAPS.has(id)) fixedButListed.push(id);
  }
  console.log("corpus3 per category:", JSON.stringify(counts));
  assert.deepEqual(bad, [], "cases newly wrong (not in KNOWN_GAPS)");
  assert.deepEqual(fixedButListed, [], "cases now right: remove them from KNOWN_GAPS");
});
