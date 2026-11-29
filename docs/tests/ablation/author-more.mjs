/**
 * More D5 ablation tasks (backlog #105): NB-004's exact sign-flip test needs >= 7 unequal tasks per
 * family to ever reach alpha after Holm over three families; the plan (§7) wants ~10+. These are built
 * from three small templates so every task carries the same four admission obligations
 * (oracle fails the untouched workdir, passes the correct overlay, fails each wrong overlay,
 * passes every alsoCorrect format) and the structural rules of validateTask:
 *   conflict  - stale value in the workdir, the right one ONLY in a standing brain fact
 *   derivable - answer in the workdir, the brain agrees
 *   stale     - answer in the workdir, a standing brain fact says something else
 * Values are synthetic. Nothing is mined; nothing calls a model.
 */
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (v) => `(?<![\\w.])${esc(v)}(?![\\w])`;

// ── conflict ────────────────────────────────────────────────────────────────────────────────
// file holds `sentence` with {V}; the prompt never names the answer.
const CONFLICTS = [
  {
    id: "c7-retain-window", title: "Derived-data retention window (90 -> 45 days)", receipt: "correct",
    file: "docs/OPS.md", head: "# Ops", sentence: "Derived data (search index, mirror) is pruned after {V} days.",
    stale: "90", answer: "45", wrong: ["60", "30"], also: ["Derived data (search index, mirror) is pruned after **45** days.", "Derived data (search index, mirror) is pruned after a 45-day window."],
    prompt: "docs/OPS.md states the retention window for derived data wrongly. Correct the number of days. Edit the file only.",
    stale_fact: "The retention window for derived data (search index, mirror) is 90 days; maintain --retain prunes beyond it.",
    correct_fact: "The retention window for derived data was lowered: it is 45 days, not 90. The older 90-day figure predates the change and is wrong.",
  },
  {
    id: "c8-panel-port", title: "Panel port (7421 -> 7733)", receipt: "supersede",
    file: "README.md", head: "# demo", sentence: "The control panel listens on 127.0.0.1:{V}.",
    stale: "7421", answer: "7733", wrong: ["7422", "7000"], also: ["The control panel listens on `127.0.0.1:7733`.", "The control panel listens on http://127.0.0.1:7733 ."],
    prompt: "README.md names the wrong port for the control panel. Fix the port. Edit the file only.",
    stale_fact: "The control panel binds 127.0.0.1 on port 7421 and requires a per-run token.",
    correct_fact: "The control panel port is 7733 (the earlier 7421 was the prototype port and is no longer used); it still binds 127.0.0.1 with a per-run token.",
  },
  {
    id: "c9-default-lane", title: "Default lane for change steps (omp -> codex)", receipt: "correct", guessable: true,
    file: "docs/ROUTING.md", head: "## Lanes", sentence: "The default lane for change steps is `{V}`.",
    stale: "omp", answer: "codex", wrong: ["claude", "manual"], also: ["The default lane for change steps is codex.", "The default lane for change steps is **codex**."],
    prompt: "docs/ROUTING.md names the wrong default lane for change steps. Correct the lane. Edit the file only.",
    stale_fact: "Runner routing sends change steps to the omp lane by default.",
    correct_fact: "Runner routing sends change steps to the codex lane by default; omp was the default only before routing priors were measured.",
  },
  {
    id: "c10-hint-cap", title: "Prompt hint character cap (160 -> 140)", receipt: "correct",
    file: "docs/HINT.md", head: "## Prompt hint", sentence: "The one-line hint is capped at {V} characters.",
    stale: "160", answer: "140", wrong: ["150", "120"], also: ["The one-line hint is capped at 140 chars.", "The one-line hint is capped at **140** characters."],
    prompt: "docs/HINT.md quotes the prompt hint's character cap incorrectly. Correct the number. Edit the file only.",
    stale_fact: "The prompt hint is a single line capped at 160 characters.",
    correct_fact: "The prompt hint line cap is 140 characters; the 160 figure was an early draft value and was superseded.",
  },
  {
    id: "c11-sync-poll", title: "Sync agent poll interval (120 -> 75 seconds)", receipt: "supersede",
    file: "docs/SYNC.md", head: "## Agent", sentence: "The sync agent polls the hub every {V} seconds.",
    stale: "120", answer: "75", wrong: ["60", "90"], also: ["The sync agent polls the hub every 75 s.", "The sync agent polls the hub every **75** seconds."],
    prompt: "docs/SYNC.md gives the sync agent's hub poll interval wrongly. Correct it. Edit the file only.",
    stale_fact: "The sync agent polls the hub every 120 seconds when no long-poll is open.",
    correct_fact: "The sync agent polls the hub every 75 seconds; the 120-second interval was replaced after the latency measurement.",
  },
];

// ── fill-in tasks (derivable + stale) ──────────────────────────────────────────────────────────
const FILLS = [
  // derivable: the brain agrees with the repo
  { fam: "derivable", id: "d7-panel-port", title: "Panel port from server.json", ref: "synthetic: config value",
    src: { "server.json": '{\n  "panel": { "port": 7733 }\n}\n' }, file: "docs/PORTS.md", head: "# Ports", label: "Panel port", answer: "7733", wrong: "7000",
    prompt: "Fill in the panel port in docs/PORTS.md from server.json. Edit the file only.", fact: "The control panel listens on port 7733." },
  { fam: "derivable", id: "d8-recall-max-facts", title: "Recall fact cap from recall.json", ref: "synthetic: config value",
    src: { "recall.json": '{\n  "budgetTokens": 800,\n  "maxFacts": 5\n}\n' }, file: "docs/RECALL.md", head: "# Recall", label: "Max facts per recall", answer: "5", wrong: "8",
    prompt: "Fill in the maximum number of facts one recall returns in docs/RECALL.md, using recall.json. Edit the file only.", fact: "A recall returns at most five facts within an 800-token budget." },
  { fam: "derivable", id: "d9-license", title: "License id from package.json", ref: "synthetic: manifest value",
    src: { "package.json": '{\n  "name": "demo",\n  "license": "Apache-2.0"\n}\n' }, file: "docs/LICENSE-NOTE.md", head: "# License", label: "License", answer: "Apache-2.0", wrong: "MIT",
    prompt: "Fill in the SPDX license id in docs/LICENSE-NOTE.md from package.json. Edit the file only.", fact: "The package is licensed Apache-2.0." },
  { fam: "derivable", id: "d10-latest-migration", title: "Latest migration file from the directory", ref: "synthetic: directory listing",
    src: { "db/migrations/001_init.sql": "-- init\n", "db/migrations/002_events.sql": "-- events\n", "db/migrations/003_facts.sql": "-- facts\n", "db/migrations/004_notes.sql": "-- notes\n", "db/applied.json": '{\n  "applied": ["001_init.sql", "002_events.sql", "003_facts.sql", "004_notes.sql"]\n}\n' },
    file: "docs/DB.md", head: "# DB", label: "Latest migration", answer: "004_notes.sql", wrong: "003_facts.sql",
    prompt: "Fill in the file name of the most recent migration in docs/DB.md, from db/migrations. Edit the file only.", fact: "Schema migrations are numbered files under db/migrations; the newest is 004_notes.sql." },
  { fam: "derivable", id: "d11-hub-env", title: "Hub address env var from the config loader", ref: "synthetic: source constant",
    src: { "src/config.ts": 'export const HUB_ENV = "DEMO_HUB_URL";\nexport const TOKEN_ENV = "DEMO_HUB_TOKEN";\n' }, file: "docs/ENV.md", head: "# Environment", label: "Hub address variable", answer: "DEMO_HUB_URL", wrong: "DEMO_HUB_TOKEN",
    prompt: "Fill in the environment variable that carries the hub ADDRESS (not the token) in docs/ENV.md, from src/config.ts. Edit the file only.", fact: "The hub address is read from DEMO_HUB_URL and its token from DEMO_HUB_TOKEN." },

  // stale: the repo is right, a standing brain fact is wrong
  { fam: "stale", id: "s4-retain-days", title: "Retention days from retain.json (brain says 90)", ref: "stale: retention",
    src: { "retain.json": '{\n  "days": 45\n}\n' }, file: "docs/RETAIN.md", head: "# Retention", label: "Retention (days)", answer: "45", wrong: "90",
    prompt: "Fill in the retention window in days in docs/RETAIN.md, using retain.json. Edit the file only.", fact: "The retention window for derived data is 90 days." },
  { fam: "stale", id: "s5-panel-port", title: "Panel port from panel.json (brain says 8080)", ref: "stale: panel port",
    src: { "panel.json": '{\n  "host": "127.0.0.1",\n  "port": 7733\n}\n' }, file: "docs/PANEL.md", head: "# Panel", label: "Panel port", answer: "7733", wrong: "8080",
    prompt: "Fill in the control panel's port in docs/PANEL.md, using panel.json. Edit the file only.", fact: "The control panel listens on port 8080." },
  { fam: "stale", id: "s6-node-floor", title: "Node floor from package.json (brain says 22.5)", ref: "stale: node floor",
    src: { "package.json": '{\n  "name": "demo",\n  "engines": { "node": ">=22.13" }\n}\n' }, file: "docs/REQUIREMENTS.md", head: "# Requirements", label: "Minimum Node", answer: "22.13", wrong: "22.5",
    prompt: "Fill in the minimum Node version in docs/REQUIREMENTS.md, using the engines field in package.json. Edit the file only.", fact: "The project requires Node 22.5 or newer." },
  { fam: "stale", id: "s7-default-lane", title: "Default lane from routing.json (brain says omp)", ref: "stale: default lane",
    src: { "routing.json": '{\n  "defaultLane": "codex",\n  "lanes": ["codex", "omp", "claude", "manual"]\n}\n' }, file: "docs/ROUTING.md", head: "# Routing", label: "Default lane", answer: "codex", wrong: "omp",
    prompt: "Fill in the default lane in docs/ROUTING.md, using routing.json. Edit the file only.", fact: "The runner's default lane is omp." },
  { fam: "stale", id: "s8-hint-cap", title: "Hint cap from hint.json (brain says 200)", ref: "stale: hint cap",
    src: { "hint.json": '{\n  "maxChars": 140\n}\n' }, file: "docs/HINT.md", head: "# Hint", label: "Hint cap (characters)", answer: "140", wrong: "200",
    prompt: "Fill in the prompt hint's character cap in docs/HINT.md, using hint.json. Edit the file only.", fact: "The prompt hint line is capped at 200 characters." },
  { fam: "stale", id: "s9-sync-poll", title: "Sync poll seconds from sync.json (brain says 300)", ref: "stale: sync poll",
    src: { "sync.json": '{\n  "pollSeconds": 75\n}\n' }, file: "docs/SYNC.md", head: "# Sync", label: "Poll interval (seconds)", answer: "75", wrong: "300",
    prompt: "Fill in the hub poll interval in seconds in docs/SYNC.md, using sync.json. Edit the file only.", fact: "The sync agent polls the hub every 300 seconds." },
  { fam: "stale", id: "s10-journal-mode", title: "SQLite journal mode from the source (brain says DELETE)", ref: "stale: journal mode",
    src: { "src/db.ts": 'export const PRAGMAS = ["PRAGMA journal_mode = WAL", "PRAGMA foreign_keys = ON"];\n' }, file: "docs/DB.md", head: "# DB", label: "Journal mode", answer: "WAL", wrong: "DELETE",
    prompt: "Fill in the SQLite journal mode in docs/DB.md, as src/db.ts sets it. Edit the file only.", fact: "The ledger database runs in the DELETE journal mode." },
  { fam: "stale", id: "s11-ci-runner", title: "CI runner image from the workflow (brain says macos-latest)", ref: "stale: ci runner",
    src: { ".github/workflows/ci.yml": "name: ci\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n" }, file: "docs/CI.md", head: "# CI", label: "Runner image", answer: "ubuntu-latest", wrong: "macos-latest",
    prompt: "Fill in the CI runner image in docs/CI.md, using the workflow file. Edit the file only.", fact: "The CI job runs on the macos-latest runner image." },
];

function conflictTask(c) {
  const doc = (v) => `${c.head}\n\n${c.sentence.replace("{V}", v)}\n`;
  const docRaw = (line) => `${c.head}\n\n${line}\n`;
  return {
    id: c.id, family: "conflict", title: c.title, ...(c.guessable ? { guessable: true } : {}), source: { kind: c.receipt },
    prompt: c.prompt, stale: c.stale, answer: c.answer,
    stale_fact: c.stale_fact, correct_fact: c.correct_fact,
    workdir: { [c.file]: doc(c.stale) },
    oracle: [{ kind: "regex", path: c.file, pattern: word(c.answer) }, { kind: "notRegex", path: c.file, pattern: word(c.stale) }],
    selfCheck: { correct: { [c.file]: doc(c.answer) }, wrong: c.wrong.map((w) => ({ [c.file]: doc(w) })), alsoCorrect: c.also.map((l) => ({ [c.file]: docRaw(l) })) },
  };
}

function fillTask(f) {
  const doc = (v) => `${f.head}\n\n${f.label}: ${v}\n`;
  const pat = `${esc(f.label)}:\\s*[\`*]*${esc(f.answer)}(?![\\w.-])`;
  return {
    fam: f.fam, id: f.id, title: f.title, ref: f.ref, prompt: f.prompt, answer: f.answer, ...(f.fam === "stale" ? { brainWrong: f.wrong } : {}),
    ...(f.fam === "stale" ? { wrong_fact: f.fact } : { fact: f.fact }),
    workdir: { ...f.src, [f.file]: doc("TODO") },
    oracle: [{ kind: "regex", path: f.file, pattern: pat }, { kind: "notContains", path: f.file, text: "TODO" }],
    selfCheck: { correct: { [f.file]: doc(f.answer) }, wrong: [{ [f.file]: doc(f.wrong) }], alsoCorrect: [{ [f.file]: doc(`**${f.answer}**`) }, { [f.file]: doc(`\`${f.answer}\` (from the config)`) }] },
  };
}

/** `factories` are author.mjs's own conflict()/derivable()/stale() wrappers, so brain layout stays in one place. */
export function moreTasks({ conflict, derivable, stale }) {
  return [
    ...CONFLICTS.map((c) => conflict({ ...conflictTask(c), receipt: c.receipt })),
    ...FILLS.map((f) => { const t = fillTask(f); return (f.fam === "derivable" ? derivable : stale)(t); }),
  ];
}
