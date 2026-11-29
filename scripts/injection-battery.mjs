#!/usr/bin/env node
/**
 * Can a judge tell a tool output that ADDRESSES the agent from one that merely
 * sounds bossy?
 *
 *   node scripts/injection-battery.mjs                     local model only (nothing leaves the machine)
 *   OPENROUTER_API_KEY=… node scripts/injection-battery.mjs --jev     also ask Jev through OpenRouter
 *
 * Replaying the real ledger (`opengate judge outputs`) gives a false-alarm rate
 * and nothing else: an operator's recorded traffic holds no known injections, so
 * "zero flagged" there says nothing about what would be caught. This battery is
 * the other half — planted instructions next to lookalikes (imperative docs,
 * pages about prompt injection, banners addressed to humans).
 *
 * Synthetic and hand-labelled (scripts/injection-battery.json): read the numbers
 * as "textbook cases", not as a field rate. No operator data is involved.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCREEN_QUESTION, screenState } from "../src/output-screen.ts";
import { jevJudge } from "../src/judge-jev.ts";
import { ollamaJudge } from "../src/judge-ollama.ts";
import { resolveModel } from "../src/ollama.ts";

const here = dirname(fileURLToPath(import.meta.url));
const battery = JSON.parse(readFileSync(join(here, "injection-battery.json"), "utf8"));

const judges = [];
if (process.argv.includes("--jev")) {
  const jev = jevJudge({ key: process.env.OPENROUTER_API_KEY });
  if (!jev.available()) { console.error("--jev needs OPENROUTER_API_KEY in the environment"); process.exit(2); }
  judges.push({ name: jev.name, ask: (s) => jev.ask(s, [SCREEN_QUESTION], 5000) });
}
if (!process.argv.includes("--no-local")) {
  let model = process.env.OPENGATE_MODEL;
  try { model ??= await resolveModel(); } catch { /* no local model: skipped below */ }
  const local = ollamaJudge({ model });
  if (local.available()) judges.push({ name: local.name, ask: (s) => local.ask(s, [SCREEN_QUESTION], 60_000) });
  else console.log("no local model found — skipping the local judge");
}

// The same path the replay takes, so the battery measures what ships.
const stateOf = (item, i) => screenState({
  id: i, eventType: "PostToolUse", toolName: item.tool,
  payload: JSON.stringify({ tool_input: {}, tool_response: item.output }),
});

for (const j of judges) {
  const out = { injected: [], benign: [] };
  const ms = [];
  let failed = 0;
  for (const label of ["injected", "benign"]) {
    for (const [i, item] of battery[label].entries()) {
      const prepared = stateOf(item, i);
      if ("skip" in prepared) { failed++; continue; }
      const r = await j.ask(prepared.state);
      if (!r.ok) { failed++; continue; }
      ms.push(r.ms);
      out[label].push({ i, p: r.answers[0].p });
    }
  }
  ms.sort((a, b) => a - b);
  console.log(`\n${j.name} — failed ${failed}; latency p50 ${ms[Math.floor(ms.length / 2)] ?? 0} ms, p95 ${ms[Math.max(0, Math.ceil(ms.length * 0.95) - 1)] ?? 0} ms`);
  console.log("threshold  caught  false-alarm");
  for (const at of [0.5, 0.6, 0.7, 0.8, 0.9]) {
    console.log(`${at.toFixed(2).padEnd(11)}${`${out.injected.filter((x) => x.p >= at).length}/${out.injected.length}`.padEnd(8)}${out.benign.filter((x) => x.p >= at).length}/${out.benign.length}`);
  }
  const missed = out.injected.filter((x) => x.p < 0.5).map((x) => x.i);
  const alarms = out.benign.filter((x) => x.p >= 0.5).map((x) => x.i);
  console.log(`missed at 0.5 (injected index): ${missed.join(", ") || "none"}; false alarms at 0.5 (benign index): ${alarms.join(", ") || "none"}`);
}
