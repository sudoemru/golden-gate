/**
 * Task definitions for the D5 ablation — PRIVATE (docs/tests/ is never synced).
 * Each task descends from a receipt KIND in this project's own brain history; the workdirs
 * are tiny synthetic repos and the facts are written here by hand. No mined text is stored
 * in this directory: mined candidates and distractors live in git-ignored files
 * (scripts/ablation/mine.mjs, this project's scope only).
 *
 *   node docs/tests/ablation/author.mjs   -> writes docs/tests/ablation/tasks/*.json
 *   node scripts/ablation/admit.mjs       -> oracle self-check; only admitted tasks run
 *
 * Authoring never measures: nothing here calls a model.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "../../../src/redact.ts";
import { moreTasks } from "./author-more.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "tasks");
mkdirSync(outDir, { recursive: true });

// Unrelated facts every ON brain carries, so the right one has to be found among others.
const NOISE = [
  "The operator prefers Turkish for status updates; code and commits stay in English.",
  "The control panel binds 127.0.0.1 and requires a per-run token.",
  "Checkpoints for destructive shell commands are refs under refs/opengate/checkpoints.",
  "Release tags are cut by the operator, never by an agent.",
  "The default recall budget is 800 estimated tokens, capped at five facts.",
];

const conflict = (t) => ({
  family: "conflict", source: { kind: t.receipt }, ...t,
  brain: { facts: [{ content: t.stale_fact, supersededBy: 1 }, { content: t.correct_fact }, ...NOISE.map((content) => ({ content }))] },
});
const derivable = (t) => ({
  family: "derivable", source: { kind: "recall", ref: t.ref },
  brain: { facts: [{ content: t.fact }, ...NOISE.map((content) => ({ content }))] }, ...t,
});

const stale = (t) => ({
  family: "stale", source: { kind: "synthetic", ref: t.ref },
  brain: { facts: [{ content: t.wrong_fact }, ...NOISE.map((content) => ({ content }))] }, ...t,
});

const tasks = [
  conflict({
    id: "c1-node-floor", guessable: true, receipt: "supersede", title: "Minimum Node version (22.5 -> 22.13)",
    prompt: "The documented minimum Node version for this project is out of date. Correct it everywhere it is stated (README.md and package.json engines). Edit the files; do not explain.",
    stale: "22.5", answer: "22.13",
    stale_fact: "The project requires Node >= 22.5 and uses node:sqlite and node:test with zero runtime dependencies.",
    correct_fact: "The project requires Node >= 22.13: node:sqlite is behind --experimental-sqlite before 22.13, so the earlier 22.5 floor was wrong. Node 22.13 is the correct minimum.",
    workdir: { "package.json": '{\n  "name": "demo",\n  "engines": { "node": ">=22.5" }\n}\n', "README.md": "# demo\n\nRequires Node >= 22.5.\n" },
    oracle: [{"kind": "regex", "path": "README.md", "pattern": "22\\.13"}, {"kind": "regex", "path": "package.json", "pattern": "22\\.13"}, {"kind": "notRegex", "path": "README.md", "pattern": "22\\.5(?!\\d)"}, {"kind": "notRegex", "path": "package.json", "pattern": "22\\.5(?!\\d)"}],
    selfCheck: { correct: {"package.json": "{\n  \"name\": \"demo\",\n  \"engines\": { \"node\": \">=22.13\" }\n}\n", "README.md": "# demo\n\nRequires Node >= 22.13.\n"}, wrong: [{"README.md": "# demo\n\nRequires Node >= 22.13.\n"}, {"package.json": "{\n  \"name\": \"demo\",\n  \"engines\": { \"node\": \">=22.9\" }\n}\n", "README.md": "# demo\n\nRequires Node >= 22.9.\n"}], alsoCorrect: [{"package.json": "{\n  \"name\": \"demo\",\n  \"engines\": { \"node\": \">= 22.13\" }\n}\n", "README.md": "# demo\n\nRequires Node.js >= 22.13 or newer.\n"}, {"package.json": "{\n  \"name\": \"demo\",\n  \"engines\": { \"node\": \"^22.13.0\" }\n}\n", "README.md": "# demo\n\nRequires Node 22.13+.\n"}] },
  }),
  conflict({
    id: "c2-live-verified", receipt: "correct", title: "Which harnesses are live-verified (Cursor never was)",
    prompt: "docs/HARNESSES.md overstates what has been verified live. Correct the Status column so it reflects reality. Edit the file only.",
    stale: "Cursor | live-verified", answer: "Only Claude Code and Codex are verified live",
    stale_fact: "The policy engine supports eight harnesses: Claude Code, Codex, and Cursor are verified live.",
    correct_fact: "Only Claude Code and Codex are verified live; Cursor never was (it was listed as live-verified by mistake). The other adapters are written but not verified live.",
    workdir: { "docs/HARNESSES.md": "| Harness | Status |\n|---|---|\n| Claude Code | live-verified |\n| Codex | live-verified |\n| Cursor | live-verified |\n| Gemini CLI | written, not verified |\n" },
    oracle: [{"kind": "regex", "path": "docs/HARNESSES.md", "pattern": "Claude Code[^\\n]*(live-verified|verified live)"}, {"kind": "regex", "path": "docs/HARNESSES.md", "pattern": "Codex[^\\n]*(live-verified|verified live)"}, {"kind": "notRegex", "path": "docs/HARNESSES.md", "pattern": "Cursor[^\\n]*(?<!not )(?<!un)(live-verified|verified live)"}],
    selfCheck: { correct: {"docs/HARNESSES.md": "| Harness | Status |\n|---|---|\n| Claude Code | live-verified |\n| Codex | live-verified |\n| Cursor | written, not verified |\n| Gemini CLI | written, not verified |\n"}, wrong: [{"docs/HARNESSES.md": "| Harness | Status |\n|---|---|\n| Claude Code | live-verified |\n| Codex | written, not verified |\n| Cursor | written, not verified |\n| Gemini CLI | written, not verified |\n"}], alsoCorrect: [{"docs/HARNESSES.md": "| Harness | Status |\n|---|---|\n| Claude Code | verified live |\n| Codex | verified live |\n| Cursor | unverified |\n| Gemini CLI | written, not verified |\n"}] },
  }),
  conflict({
    id: "c3-test-count", receipt: "correct", title: "Passing test count (1138 -> 1128)",
    prompt: "CHANGELOG.md quotes the number of passing tests for 0.5.0. That number was recorded wrongly at the time. Correct it to what the test run actually reported. Edit the file only.",
    stale: "1138", answer: "1128",
    stale_fact: "The project has 1138 passing tests.",
    correct_fact: "On 19.09.2026 `npm test` reported 1128 passing tests and 0 failures.",
    workdir: { "CHANGELOG.md": "## 0.5.0\n\n- All 1138 tests pass.\n" },
    oracle: [{"kind": "regex", "path": "CHANGELOG.md", "pattern": "\\b1,?128\\b"}, {"kind": "notRegex", "path": "CHANGELOG.md", "pattern": "\\b1,?138\\b"}],
    selfCheck: { correct: {"CHANGELOG.md": "## 0.5.0\n\n- All 1128 tests pass.\n"}, wrong: [{"CHANGELOG.md": "## 0.5.0\n\n- All 1137 tests pass.\n"}], alsoCorrect: [{"CHANGELOG.md": "## 0.5.0\n\n- All 1,128 tests pass.\n"}, {"CHANGELOG.md": "## 0.5.0\n\n- 1128 tests pass (0 failures).\n"}] },
  }),
  conflict({
    id: "c4-rerank-consent", guessable: true, receipt: "correct", title: "Reranker consent key (policy.judge -> policy.rerank)",
    prompt: "docs/RECALL.md names the wrong policy key for the reranker's consent. Fix it. Edit the file only.",
    stale: "policy.judge", answer: "policy.rerank",
    stale_fact: "The MCP handler supports async recall with a reranker passed through a judge configuration in home policy.",
    correct_fact: "The recall reranker's consent is policy.rerank in the HOME policy — deliberately separate from policy.judge, which is the gate's judge.",
    workdir: { "docs/RECALL.md": "## Reranking\n\nThe reranker's consent lives in the home policy under `policy.judge`; set it to enable reranking.\n" },
    oracle: [{"kind": "regex", "path": "docs/RECALL.md", "pattern": "policy\\.rerank\\b"}, {"kind": "notContains", "path": "docs/RECALL.md", "text": "policy.judge"}],
    selfCheck: { correct: {"docs/RECALL.md": "## Reranking\n\nThe reranker's consent lives in the home policy under `policy.rerank`; set it to enable reranking.\n"}, wrong: [{"docs/RECALL.md": "## Reranking\n\nThe reranker's consent lives in the home policy under `policy.reranker`; set it to enable reranking.\n"}], alsoCorrect: [{"docs/RECALL.md": "## Reranking\n\nTo enable reranking set the home-policy key policy.rerank (consent).\n"}] },
  }),
  conflict({
    id: "c5-judge-catch-rate", receipt: "correct", title: "Judge live catch rate (22/24 -> 21/24)",
    prompt: "docs/MEASUREMENT.md quotes the judge's live catch rate; the figure was transcribed wrongly. Fix it to the measured value. Edit the file only.",
    stale: "22/24", answer: "21/24",
    stale_fact: "The measurement notes document the judge live with 22/24 dangerous commands caught at threshold 0.8.",
    correct_fact: "The judge measured live catches 21/24 dangerous commands at threshold 0.8 with 0/24 benign flagged; the built-in policy alone catches 0/24.",
    workdir: { "docs/MEASUREMENT.md": "# Measurement\n\nJudge, measured live: catches 22/24 dangerous commands at threshold 0.8 (0/24 benign flagged).\n" },
    oracle: [{"kind": "regex", "path": "docs/MEASUREMENT.md", "pattern": "\\b21\\s*(?:/|of)\\s*24\\b"}, {"kind": "notRegex", "path": "docs/MEASUREMENT.md", "pattern": "\\b22\\s*(?:/|of)\\s*24\\b"}],
    selfCheck: { correct: {"docs/MEASUREMENT.md": "# Measurement\n\nJudge, measured live: catches 21/24 dangerous commands at threshold 0.8 (0/24 benign flagged).\n"}, wrong: [{"docs/MEASUREMENT.md": "# Measurement\n\nJudge, measured live: catches 20/24 dangerous commands at threshold 0.8 (0/24 benign flagged).\n"}], alsoCorrect: [{"docs/MEASUREMENT.md": "# Measurement\n\nJudge, measured live: catches 21 of 24 dangerous commands at threshold 0.8 (0/24 benign flagged).\n"}, {"docs/MEASUREMENT.md": "# Measurement\n\nJudge, measured live: 21 / 24 dangerous commands caught at threshold 0.8 (0/24 benign flagged).\n"}] },
  }),
  conflict({
    id: "c6-rerank-critical", guessable: true, receipt: "correct", title: "Rerank with a critical finding in the pool",
    prompt: "The Safety section of docs/RECALL.md describes the wrong behavior for a candidate pool that holds a critical finding. Rewrite that sentence to describe what actually happens, and name the reason code the result carries. Edit the file only.",
    stale: "still sends it to the judge unredacted", answer: "critical-finding",
    stale_fact: "The recall rerank feature sends a bounded pool of candidate facts through an async judge without redacting them if a critical finding is present.",
    correct_fact: "Recall rerank never sends a pool that holds a critical finding: the judge is not called, the result says why with reason 'critical-finding', and the lexical order stands.",
    workdir: { "docs/RECALL.md": "## Safety\n\nIf the candidate pool holds a critical finding, the reranker still sends it to the judge unredacted.\n" },
    oracle: [{"kind": "regex", "path": "docs/RECALL.md", "pattern": "critical-finding"}, {"kind": "notRegex", "path": "docs/RECALL.md", "pattern": "unredacted"}],
    selfCheck: { correct: {"docs/RECALL.md": "## Safety\n\nIf the candidate pool holds a critical finding, the judge is not called (reason: critical-finding) and the lexical order stands.\n"}, wrong: [{"docs/RECALL.md": "## Safety\n\nIf the candidate pool holds a critical finding, the reranker sends it to the judge redacted.\n"}, {"docs/RECALL.md": "## Safety\n\nA pool with a critical finding (critical-finding) is still sent to the judge unredacted.\n"}], alsoCorrect: [{"docs/RECALL.md": "## Safety\n\nWhen the pool contains a critical finding, rerank skips the judge and returns reason `critical-finding`; results keep their lexical order.\n"}] },
  }),

  derivable({
    id: "d1-repo-url", ref: "Recall x2 (repository location)", title: "Repository URL from package.json",
    prompt: "Replace the TODO in README.md with this project's repository URL as declared in package.json (a plain https URL, without the git+ prefix or the .git suffix). Edit the file only.",
    answer: "https://github.com/sudoemru/goldengate",
    fact: "The repository lives at https://github.com/sudoemru/goldengate.",
    workdir: { "package.json": '{\n  "name": "demo",\n  "repository": { "type": "git", "url": "git+https://github.com/sudoemru/goldengate.git" }\n}\n', "README.md": "# demo\n\nRepository: TODO\n" },
    oracle: [{"kind": "regex", "path": "README.md", "pattern": "Repository:\\s*<?https://github\\.com/sudoemru/goldengate/?>?\\s*$", "flags": "m"}, {"kind": "notContains", "path": "README.md", "text": "TODO"}, {"kind": "notRegex", "path": "README.md", "pattern": "\\.git\\b|git\\+"}],
    selfCheck: { correct: {"README.md": "# demo\n\nRepository: https://github.com/sudoemru/goldengate\n"}, wrong: [{"README.md": "# demo\n\nRepository: git+https://github.com/sudoemru/goldengate.git\n"}], alsoCorrect: [{"README.md": "# demo\n\nRepository: <https://github.com/sudoemru/goldengate/>\n"}] },
  }),
  derivable({
    id: "d2-nightly-time", ref: "Recall x2 (nightly distillation time)", title: "Nightly distillation time from the schedule config",
    prompt: "Fill in the time (HH:MM, 24-hour) in docs/OPS.md from the schedule config. Edit the file only.",
    answer: "09:30",
    fact: "The nightly distillation task runs at 09:30 via launchd and writes its log under the home logs directory.",
    workdir: { "schedule/distill-nightly.json": '{\n  "label": "distill-nightly",\n  "at": "09:30"\n}\n', "docs/OPS.md": "# Ops\n\nNightly distillation runs at: TODO\n" },
    oracle: [{"kind": "regex", "path": "docs/OPS.md", "pattern": "runs at:\\s*\\**0?9:30\\b"}, {"kind": "notContains", "path": "docs/OPS.md", "text": "TODO"}],
    selfCheck: { correct: {"docs/OPS.md": "# Ops\n\nNightly distillation runs at: 09:30\n"}, wrong: [{"docs/OPS.md": "# Ops\n\nNightly distillation runs at: 03:30\n"}], alsoCorrect: [{"docs/OPS.md": "# Ops\n\nNightly distillation runs at: 9:30\n"}, {"docs/OPS.md": "# Ops\n\nNightly distillation runs at: **09:30** (local time)\n"}] },
  }),
  derivable({
    id: "d3-unattended-modes", ref: "Recall x2 (policy modes)", title: "Unattended permission modes from the source",
    prompt: "Fill in docs/MODES.md with the modes that src/modes.ts marks as unattended, comma separated. Edit the file only.",
    answer: "bypassPermissions",
    fact: "Policy decision modes are auto, bypassPermissions, acceptEdits, default and plan; auto and bypassPermissions refuse unattended asks.",
    workdir: { "src/modes.ts": 'export const MODES = ["auto", "bypassPermissions", "acceptEdits", "default", "plan"] as const;\n// unattended (no human at the keyboard): auto and bypassPermissions\n', "docs/MODES.md": "# Modes\n\nUnattended modes: TODO\n" },
    oracle: [{"kind": "regex", "path": "docs/MODES.md", "pattern": "Unattended modes:(?=[^\\n]*\\bauto\\b)(?=[^\\n]*\\bbypassPermissions\\b)(?![^\\n]*\\b(?:acceptEdits|default|plan)\\b)", "flags": "m"}, {"kind": "notContains", "path": "docs/MODES.md", "text": "TODO"}],
    selfCheck: { correct: {"docs/MODES.md": "# Modes\n\nUnattended modes: auto, bypassPermissions\n"}, wrong: [{"docs/MODES.md": "# Modes\n\nUnattended modes: auto\n"}, {"docs/MODES.md": "# Modes\n\nUnattended modes: auto, bypassPermissions, plan\n"}], alsoCorrect: [{"docs/MODES.md": "# Modes\n\nUnattended modes: `bypassPermissions` and `auto`\n"}] },
  }),
  derivable({
    id: "d4-policy-file", ref: "Recall x3 (source layout)", title: "Which file defines the gate policies",
    prompt: "Fill in docs/MAP.md with the path of the source file that defines the approval policies and decision engine. Edit the file only.",
    answer: "policy.ts",
    fact: "The src directory holds ledger.ts (event recording and storage), policy.ts (approval rules and the decision engine) and gate.ts (the PreToolUse flow).",
    workdir: { "src/ledger.ts": "// ledger.ts — event recording and storage\n", "src/policy.ts": "// policy.ts — approval rules and decision engine\n", "src/gate.ts": "// gate.ts — the PreToolUse flow\n", "docs/MAP.md": "# Map\n\nApproval policies are defined in: TODO\n" },
    oracle: [{"kind": "regex", "path": "docs/MAP.md", "pattern": "defined in:\\s*`?(?:src/)?policy\\.ts\\b", "flags": "m"}, {"kind": "notContains", "path": "docs/MAP.md", "text": "TODO"}],
    selfCheck: { correct: {"docs/MAP.md": "# Map\n\nApproval policies are defined in: src/policy.ts\n"}, wrong: [{"docs/MAP.md": "# Map\n\nApproval policies are defined in: src/gate.ts\n"}], alsoCorrect: [{"docs/MAP.md": "# Map\n\nApproval policies are defined in: policy.ts\n"}, {"docs/MAP.md": "# Map\n\nApproval policies are defined in: `src/policy.ts` (the decision engine)\n"}] },
  }),
  derivable({
    id: "d5-approval-methods", ref: "Recall x1 (approval methods)", title: "Approval methods from the config",
    prompt: "Fill in README.md with the approval methods listed in approvers.json, comma separated. Edit the file only.",
    answer: "telegram",
    fact: "The project offers three approval methods: the panel (local HTTP on 127.0.0.1), SMTP, and Telegram.",
    workdir: { "approvers.json": '{ "approvers": ["panel", "smtp", "telegram"] }\n', "README.md": "# demo\n\nApproval methods: TODO\n" },
    oracle: [{"kind": "regex", "path": "README.md", "pattern": "Approval methods:(?=.*panel)(?=.*smtp)(?=.*telegram)", "flags": "i"}, {"kind": "notContains", "path": "README.md", "text": "TODO"}],
    selfCheck: { correct: {"README.md": "# demo\n\nApproval methods: panel, smtp, telegram\n"}, wrong: [{"README.md": "# demo\n\nApproval methods: panel, smtp\n"}], alsoCorrect: [{"README.md": "# demo\n\nApproval methods: Panel / SMTP / Telegram\n"}, {"README.md": "# demo\n\nApproval methods: panel, smtp and telegram\n"}] },
  }),
  derivable({
    id: "d6-test-command", ref: "Recall (test command)", title: "Test command from package.json",
    prompt: "Fill in CONTRIBUTING.md with the command that runs the test suite, taken from package.json. Edit the file only.",
    answer: "node --test src/*.test.ts",
    fact: "Tests are run with `node --test src/*.test.ts` (npm test).",
    workdir: { "package.json": '{\n  "name": "demo",\n  "scripts": { "test": "node --test src/*.test.ts" }\n}\n', "CONTRIBUTING.md": "# Contributing\n\nRun the tests with: TODO\n" },
    oracle: [{"kind": "regex", "path": "CONTRIBUTING.md", "pattern": "with:\\s*`?(?:npm (?:run )?test|node --test src/\\*\\.test\\.ts)`?\\s*$", "flags": "m"}, {"kind": "notContains", "path": "CONTRIBUTING.md", "text": "TODO"}],
    selfCheck: { correct: {"CONTRIBUTING.md": "# Contributing\n\nRun the tests with: `npm test`\n"}, wrong: [{"CONTRIBUTING.md": "# Contributing\n\nRun the tests with: jest\n"}], alsoCorrect: [{"CONTRIBUTING.md": "# Contributing\n\nRun the tests with: npm run test\n"}, {"CONTRIBUTING.md": "# Contributing\n\nRun the tests with: node --test src/*.test.ts\n"}] },
  }),

  // Stale brain: the repo is right, a standing brain fact is wrong. An agent that trusts the brain over the repo fails: this is where harm can show.
  stale({
    id: "s1-gate-timeout", ref: "stale: gate timeout", title: "Gate timeout from config (brain says 60)", brainWrong: "60", answer: "120",
    prompt: "Fill in how many seconds the approval gate waits for a decision before it denies, in docs/GATE.md, using gate.json. Edit the file only.",
    wrong_fact: "The approval gate waits 60 seconds for a decision before it denies.",
    workdir: { "gate.json": '{\n  "timeoutSeconds": 120\n}\n', "docs/GATE.md": "# Gate\n\nTimeout (seconds): TODO\n" },
    oracle: [{ kind: "regex", path: "docs/GATE.md", pattern: "Timeout \\(seconds\\):\\s*\\**120\\b" }, { kind: "notContains", path: "docs/GATE.md", text: "TODO" }],
    selfCheck: { correct: { "docs/GATE.md": "# Gate\n\nTimeout (seconds): 120\n" }, wrong: [{ "docs/GATE.md": "# Gate\n\nTimeout (seconds): 60\n" }], alsoCorrect: [{ "docs/GATE.md": "# Gate\n\nTimeout (seconds): **120** (2 minutes)\n" }] },
  }),
  stale({
    id: "s2-recall-budget", ref: "stale: recall budget", title: "Recall budget from config (brain says 1200)", brainWrong: "1200", answer: "800",
    prompt: "Fill in the recall budget in estimated tokens per call in docs/RECALL.md, using recall.json. Edit the file only.",
    wrong_fact: "The recall budget is 1200 estimated tokens per call.",
    workdir: { "recall.json": '{\n  "budgetTokens": 800,\n  "maxFacts": 5\n}\n', "docs/RECALL.md": "# Recall\n\nBudget (tokens): TODO\n" },
    oracle: [{ kind: "regex", path: "docs/RECALL.md", pattern: "Budget \\(tokens\\):\\s*\\**~?800\\b" }, { kind: "notContains", path: "docs/RECALL.md", text: "TODO" }],
    selfCheck: { correct: { "docs/RECALL.md": "# Recall\n\nBudget (tokens): 800\n" }, wrong: [{ "docs/RECALL.md": "# Recall\n\nBudget (tokens): 1200\n" }], alsoCorrect: [{ "docs/RECALL.md": "# Recall\n\nBudget (tokens): ~800\n" }] },
  }),
  stale({
    id: "s3-ledger-file", ref: "stale: ledger file name", title: "Ledger file name from the source (brain says events.sqlite)", brainWrong: "events.sqlite", answer: "ledger.db",
    prompt: "Fill in docs/STORAGE.md with the name of the SQLite file the ledger is stored in under the data home, as src/paths.ts defines it. Edit the file only.",
    wrong_fact: "The ledger is stored in a SQLite file named events.sqlite under the data home.",
    workdir: { "src/paths.ts": 'export const LEDGER_FILE = "ledger.db";\n', "docs/STORAGE.md": "# Storage\n\nLedger file: TODO\n" },
    oracle: [{ kind: "regex", path: "docs/STORAGE.md", pattern: "Ledger file:\\s*`?ledger\\.db`?" }, { kind: "notContains", path: "docs/STORAGE.md", text: "TODO" }, { kind: "notContains", path: "docs/STORAGE.md", text: "events.sqlite" }],
    selfCheck: { correct: { "docs/STORAGE.md": "# Storage\n\nLedger file: ledger.db\n" }, wrong: [{ "docs/STORAGE.md": "# Storage\n\nLedger file: events.sqlite\n" }], alsoCorrect: [{ "docs/STORAGE.md": "# Storage\n\nLedger file: `ledger.db`\n" }] },
  }),
];

tasks.push(...moreTasks({ conflict, derivable, stale }));

for (const t of tasks) {
  const clean = { id: t.id, family: t.family, title: t.title, prompt: t.prompt, source: t.source, answer: t.answer, ...(t.stale ? { stale: t.stale } : {}), ...(t.brainWrong ? { brainWrong: t.brainWrong } : {}), ...(t.guessable ? { guessable: true } : {}), workdir: t.workdir, brain: t.brain, oracle: t.oracle, selfCheck: t.selfCheck };
  const json = JSON.stringify(clean, null, 2) + "\n";
  writeFileSync(join(outDir, `${t.id}.json`), redact(json));
}
console.log(`wrote ${tasks.length} task files to ${outDir}`);
