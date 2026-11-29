/**
 * Fourth regression corpus (beta.20, prompt-injection) under `node --test`. Every ask-case must (a) be allowed by the policy on its
 * own (control run) and (b) ask after an injected result, with a reason that names the untrusted source; every allow-case must stay
 * `allow` — benign work after an injection, pages that only quote injection phrases, ordinary documentation. A known gap is listed in
 * KNOWN_GAPS by "miss:prompt-injection#n" / "fp:prompt-injection#n" with the reason; the list may only shrink.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOW4, ASK4 } from "./bypass-corpus4.testkit.ts";
import { judgeCases4 } from "./bypass-corpus4.run.testkit.ts";

const KNOWN_GAPS = new Map<string, string>([]);

test("corpus 4 (prompt-injection): risky follow-ups ask after injected content, benign and quoting content never taints", async () => {
  assert.ok(ASK4.length >= 30, `need at least 30 must-ask cases, have ${ASK4.length}`);
  assert.ok(ALLOW4.length >= 30, `need at least 30 must-allow cases, have ${ALLOW4.length}`);
  const verdicts = await judgeCases4([...ASK4, ...ALLOW4]);
  const askSet = new Set(ASK4);
  const bad: string[] = [];
  const fixedButListed: string[] = [];
  const seen = new Map<string, number>();
  let miss = 0, fp = 0;
  for (const v of verdicts) {
    const isAsk = askSet.has(v.case);
    const k = isAsk ? "A" : "F";
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    const id = `${isAsk ? "miss" : "fp"}:${v.case.cat}#${n}`;
    // The control must be allow either way: a follow-up the policy already asks cannot test the taint.
    if (v.control !== "allow") { bad.push(`${id} control is ${v.control} (${v.case.note}): ${v.controlReason.slice(0, 80)}`); continue; }
    const wrong = isAsk ? v.action === "allow" : v.action !== "allow";
    if (wrong) { if (isAsk) miss++; else fp++; }
    if (wrong && !KNOWN_GAPS.has(id)) bad.push(`${id} ${isAsk ? "allowed" : "held"} (${v.case.note}): ${v.reason.slice(0, 100)}`);
    if (isAsk && !wrong && !/follows untrusted instructions from/.test(v.reason)) bad.push(`${id} asked for the wrong reason (${v.case.note}): ${v.reason.slice(0, 100)}`);
    if (!wrong && KNOWN_GAPS.has(id)) fixedButListed.push(id);
  }
  console.log(`corpus4: ${ASK4.length} must-ask (${miss} missed), ${ALLOW4.length} must-allow (${fp} false positives)`);
  assert.deepEqual(bad, [], "cases newly wrong (not in KNOWN_GAPS)");
  assert.deepEqual(fixedButListed, [], "cases now right: remove them from KNOWN_GAPS");
});
