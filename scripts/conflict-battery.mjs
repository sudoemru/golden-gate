#!/usr/bin/env node
/**
 * Can a local judge tell "these two facts disagree" from "these two facts say
 * the same thing"?
 *
 *   node scripts/conflict-battery.mjs [--model <ollama model>]...
 *
 * `opengate judge conflicts` on the real brain (20.09.2026, llama3.1:8b) flagged
 * 364 of 377 pairs — 348 of them at exactly p = 0.5 — and of the 16 it was
 * confident about, none was a contradiction: they were duplicates. This battery
 * is the ground truth that run lacked: pairs taken from that brain and labelled
 * by hand, in two phrasings, so a model and a wording can be chosen by number.
 *
 * Local models only: these are the brain's own facts, and nothing here sends
 * them anywhere.
 */
import { conflictQuestion } from "../src/fact-conflict.ts";
import { ollamaJudge } from "../src/judge-ollama.ts";
import { resolveModel } from "../src/ollama.ts";

const PAIRS = [
  // contradictions — a number, a name or a yes/no differs
  { label: true, a: "Three harnesses are live-verified on the development machine: Claude Code, Codex, and Cursor.", b: "Only Claude Code and Codex harnesses are verified live; Hermes, Gemini, Copilot, and OpenClaw are written but not yet verified in actual use." },
  { label: true, a: "The project supports eight harnesses: Claude Code, Codex, Cursor, Hermes, Gemini CLI, Copilot CLI, OpenClaw, and Google Antigravity.", b: "The project implements seven harness adapters: Claude Code, Codex, Hermes, OpenClaw, Cursor, Gemini CLI, and Copilot CLI." },
  { label: true, a: "The test suite currently contains 1083 passing tests.", b: "The test command is npm test, currently passing 995 tests with 0 failures." },
  { label: true, a: "The npm package open-gate is published and installable.", b: "npm view open-gate returns a 404; the package has never been published." },
  { label: true, a: "The gate is fail-open: when it cannot reach an approver it allows the call.", b: "The gate mechanism is fail-closed: it denies tool calls when it cannot establish they are approved." },
  { label: true, a: "The project has zero runtime dependencies.", b: "The project depends on better-sqlite3 at runtime for ledger storage." },
  // duplicates and compatible neighbours — the 8B model's false alarms, verbatim from the run
  { label: false, a: "Tests are run with node --test on src/*.test.ts.", b: "Tests run via `npm test` using Node's built-in test runner." },
  { label: false, a: "The test command is `npm test`, which runs `node --test src/*.test.ts`.", b: "The test command is node --test src/*.test.ts." },
  { label: false, a: "The gate component is fail-CLOSED, denying unsafe operations rather than allowing them on error.", b: "The gate mechanism is fail-closed: it denies tool calls when it cannot establish they are approved; all other components are fail-open." },
  { label: false, a: "Policy packs are bundled in packs/ directory with templates: solo-operator, crypto-operator, and agency.", b: "The project includes three policy packs in `packs/<name>/` directories: solo-operator, crypto-operator, and agency, each with `policy.cedar` and `README.md`." },
  { label: false, a: "The redact module masks secrets in payloads using pattern matching on both content shape and secret-sounding key names.", b: "Test files use node:test framework and are colocated with source code using the *.test.ts naming pattern." },
  { label: false, a: "The gate component is fail-CLOSED, denying unsafe operations rather than allowing them on error.", b: "The project implements a fail-closed approval gate for agent tool calls." },
  { label: false, a: "Policy packs are bundled in packs/ directory with templates: solo-operator, crypto-operator, and agency.", b: "The policy system supports configuration with a home directory concept (such as ~/.opengate) for storing policy.json files." },
  { label: false, a: "Tests are run with node --test on src/*.test.ts.", b: "Test files use node:test with filenames ending in .test.ts and are excluded from the npm package." },
];

const PHRASINGS = {
  "cannot-both": (b) => `This statement and statement A cannot both be true. Statement: ${b}`,
  // What ships: the battery measures the module's own wording.
  "disagree-on": conflictQuestion,
};

const models = [];
for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === "--model" && process.argv[i + 1]) models.push(process.argv[++i]);
if (!models.length) { try { models.push(await resolveModel()); } catch { console.error("no local model"); process.exit(2); } }

for (const model of models) {
  const judge = ollamaJudge({ model });
  for (const [name, text] of Object.entries(PHRASINGS)) {
    const rows = [];
    const ms = [];
    let failed = 0;
    for (const pair of PAIRS) {
      const r = await judge.ask(`Statement A: ${pair.a}`, [{ id: "q", type: "bool", text: text(pair.b) }], 120_000);
      if (!r.ok) { failed++; continue; }
      ms.push(r.ms);
      rows.push({ label: pair.label, p: r.answers[0].p });
    }
    ms.sort((x, y) => x - y);
    const pos = rows.filter((r) => r.label), neg = rows.filter((r) => !r.label);
    console.log(`\n${model} · ${name} — failed ${failed}; p50 ${ms[Math.floor(ms.length / 2)] ?? 0} ms`);
    console.log(`  p on contradictions: ${pos.map((r) => r.p.toFixed(2)).join(" ")}`);
    console.log(`  p on non-conflicts:  ${neg.map((r) => r.p.toFixed(2)).join(" ")}`);
    for (const at of [0.6, 0.8, 0.9]) console.log(`  >= ${at}: caught ${pos.filter((r) => r.p >= at).length}/${pos.length}, false alarm ${neg.filter((r) => r.p >= at).length}/${neg.length}`);
  }
}
