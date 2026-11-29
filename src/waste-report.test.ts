import { test } from "node:test";
import assert from "node:assert/strict";
import { renderWaste } from "./waste-report.ts";
import type { WasteReport } from "./waste.ts";

const base: WasteReport = {
  events: 1284,
  windowDays: 7,
  agents: ["claude-code", "codex"],
  items: [
    {
      key: "read:/src/lib/pseo.ts", target: "/src/lib/pseo.ts", kind: "read",
      total: 9, redundant: 8, sessions: ["s1", "s2", "s3", "s4"], agents: ["claude-code"], estTokens: 31000,
    },
  ],
  crossAgent: [
    {
      key: "read:/package.json", target: "/package.json", kind: "read",
      total: 7, redundant: 6, sessions: ["s1", "s2"], agents: ["claude-code", "codex"], estTokens: 4000,
    },
  ],
  estWastedTokens: 35000,
  measuredOutputTokens: 580000,
  analysable: 400,
  redundantCalls: 100,
  redundancyRate: 0.25,
};

test("the report names the file, the repeat count and the estimate", () => {
  const out = renderWaste(base);
  assert.match(out, /pseo\.ts/);
  assert.match(out, /9×/);
  assert.match(out, /4 sessions/);
  assert.match(out, /~31/);
});

test("every token figure is marked as an estimate, and nothing claims to be measured", () => {
  const out = renderWaste(base);
  for (const line of out.split("\n").filter((l) => /tokens/i.test(l))) {
    assert.match(line, /~/, `unmarked estimate: ${line}`);
  }
  assert.doesNotMatch(out, /measured .*tokens/i);
});

test("cross-agent duplication gets its own section", () => {
  const out = renderWaste(base);
  assert.match(out, /Cross-agent/i);
  assert.match(out, /claude-code \+ codex/);
});

test("the repeat rate is shown — the primary metric, not just a total", () => {
  assert.match(renderWaste(base), /25%/);
});

test("the dollar figure is labelled as list price, and never as money paid", () => {
  const out = renderWaste(base);
  assert.match(out, /API list price/);
  assert.doesNotMatch(out, /you paid|cost you|spent/i);
});

test("an empty report tells the operator what to do next, and is not an error", () => {
  const out = renderWaste({ ...base, items: [], crossAgent: [], estWastedTokens: 0, events: 0, analysable: 0, redundantCalls: 0, redundancyRate: 0 });
  assert.match(out, /No repeated work|no events/i);
  assert.doesNotMatch(out, /NaN|undefined/);
});

test("a populated window with nothing repeated says so, rather than looking broken", () => {
  const out = renderWaste({ ...base, items: [], crossAgent: [], estWastedTokens: 0, redundantCalls: 0, redundancyRate: 0 });
  assert.match(out, /No repeated work/i);
  assert.doesNotMatch(out, /NaN/);
});

test("the share of output is reported without dividing by zero", () => {
  const out = renderWaste({
    ...base, measuredOutputTokens: 0, estWastedTokens: 0, items: [], crossAgent: [],
    analysable: 0, redundantCalls: 0, redundancyRate: 0,
  });
  assert.doesNotMatch(out, /NaN|Infinity/);
});
