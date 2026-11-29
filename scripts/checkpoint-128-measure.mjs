#!/usr/bin/env node
/**
 * Todo #128 — how often would a restore point be taken, before and after `destructiveKind()` also reads the
 * resolver's hidden command lines (the view the gate judges)?
 *
 *   node scripts/checkpoint-128-measure.mjs [--days 30] [--baseline origin/master] [--db <ledger.db>]
 *
 * Corpus: every Bash command the ledger saw RUN in the window (PostToolUse / PostToolUseFailure
 * `tool_input.command`). "before" is `destructiveKind()` at the baseline revision; "after" is the working tree's.
 * The resolver probe asks the baseline function about each hidden line (normaliseInput().hidden_commands), so it
 * gives the candidate's numbers even when the working tree is still the baseline.
 *
 * PRIVACY: the ledger is opened read-only and no command text is ever printed, logged or written — counts and
 * kind names only. A sealed payload is opened only with OPENGATE_KEY from the environment, else it is counted as
 * unreadable. Nothing leaves this process.
 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const days = Number(arg("--days", "30"));
const baseline = arg("--baseline", "origin/master");
const dbPath = arg("--db", join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "ledger.db"));

// The baseline destructiveKind(), materialised from git (checkpoint.ts imports only scope.ts).
const tmp = mkdtempSync(join(tmpdir(), "og-cp128-"));
for (const f of ["checkpoint.ts", "scope.ts"]) {
  writeFileSync(join(tmp, f), execFileSync("git", ["show", `${baseline}:src/${f}`], { cwd: repo, encoding: "utf8" }));
}
const before = (await import(join(tmp, "checkpoint.ts"))).destructiveKind;
const after = (await import("../src/checkpoint.ts")).destructiveKind;
const { normaliseInput } = await import("../src/policy.ts");
const { DYNAMIC_MARKER, BROAD_RM_MARKER } = await import("../src/shell-resolve.ts");
const { keyFromEnv, isSealed, unseal } = await import("../src/crypto.ts");
rmSync(tmp, { recursive: true, force: true });

const db = new DatabaseSync(dbPath, { readOnly: true });
const since = new Date(Date.now() - days * 864e5).toISOString();
const key = keyFromEnv();

/** Why the resolver could see a command the text does not spell — a heuristic over the raw text, never printed. */
function mechanism(cmd) {
  if (/(?:^|[\s;&|(])env\s+(?:-[a-zA-Z]*S|--split-string)/.test(cmd)) return "env -S";
  if (/[<>]\(/.test(cmd)) return "process substitution";
  if (/(?:^|[\s;&|(])alias\s+[\w.-]+=/.test(cmd)) return "alias";
  if (/(?:^|[\s;&|({])(?:function\s+[\w.-]+|[\w.-]+\s*\(\s*\))\s*[{(]/.test(cmd)) return "function";
  if (/(?:^|[\s;&|(])(?:bash|sh|zsh)\s+-c\b|\|\s*(?:bash|sh|zsh)\b|(?:bash|sh|zsh)\s+<</.test(cmd)) return "shell payload";
  if (/\$\(|`/.test(cmd)) return "command substitution";
  if (/(?:^|[\s;&|(])[A-Za-z_]\w*=\S*.*\$\{?[A-Za-z_]/.test(cmd)) return "variable";
  if (/\$'|\\[a-z]|[a-z](?:''|"")[a-z]|'[a-z]+'|"[a-z]+"/.test(cmd)) return "resolved spelling";
  return "other";
}

const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const table = (m) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));

let corpus = 0, unreadable = 0, truncated = 0, errors = 0, first = null, last = null;
const beforeKinds = new Map(), afterKinds = new Map(), newWhy = new Map(), lostKinds = new Map();
const probeKinds = new Map(), probeWhy = new Map(), dynamicShapes = new Map();
let dynamicOnly = 0, dynamicAny = 0, broad = 0;
const ms = [];

const rows = db.prepare(
  "SELECT ts, session_id, payload FROM events WHERE ts >= ? AND tool_name = 'Bash' AND event_type IN ('PostToolUse','PostToolUseFailure')",
).iterate(since);
for (const row of rows) {
  let text = row.payload;
  if (isSealed(text)) {
    if (!key) { unreadable++; continue; }
    try { text = unseal(key, text, row.session_id); } catch { unreadable++; continue; }
  }
  let cmd;
  try { cmd = JSON.parse(text ?? "null")?.tool_input?.command; } catch { unreadable++; continue; }
  if (typeof cmd !== "string") { if ((text ?? "").includes("__opengate_truncated")) truncated++; else unreadable++; continue; }
  corpus++;
  first ??= row.ts;
  last = row.ts;
  try {
    const b = before(cmd);
    const t0 = performance.now();
    const a = after(cmd);
    ms.push(performance.now() - t0);
    if (b) bump(beforeKinds, b);
    if (a) bump(afterKinds, a);
    if (b && !a) bump(lostKinds, b);
    const hidden = normaliseInput({ command: cmd }).hidden_commands ?? [];
    const marks = hidden.filter((l) => l.startsWith(DYNAMIC_MARKER)).map((l) => l.slice(DYNAMIC_MARKER.length));
    const dyn = marks.length > 0;
    if (dyn) dynamicAny++;
    // What hid the command word — its shape only, never its text.
    for (const m of marks) bump(dynamicShapes, /^\$\(|^`/.test(m) ? "command substitution" : /^"?\$\{?[A-Za-z_]/.test(m) ? "variable" : /budget|unparsable/.test(m) ? "parse budget / unparsable" : "other");
    if (hidden.some((l) => l.startsWith(BROAD_RM_MARKER))) broad++;
    // The candidate: the baseline function asked about each resolved line.
    const probe = b ? null : hidden.filter((l) => !l.startsWith("#og-")).map((l) => before(l)).find(Boolean) ?? null;
    if (probe) { bump(probeKinds, probe); bump(probeWhy, mechanism(cmd)); }
    if (!b && !probe && dyn) dynamicOnly++;
    const why = probe ? mechanism(cmd) : a === "long command" ? "over RESOLVE_MAX" : dyn ? "dynamic marker" : a === ">" ? "redirect target parse (joined quotes)" : "other";
    if (a && !b) bump(newWhy, `${a} ← ${why}`);
  } catch {
    errors++;
  }
}

// What the live gate actually recorded: restore points on its receipts.
let live = 0, liveSkipped = 0;
const liveKinds = new Map();
for (const row of db.prepare("SELECT session_id, payload FROM events WHERE ts >= ? AND event_type = 'GateDecision' AND tool_name = 'Bash' AND payload LIKE '%\"checkpoint\"%'").iterate(since)) {
  let text = row.payload;
  if (isSealed(text)) { if (!key) continue; try { text = unseal(key, text, row.session_id); } catch { continue; } }
  try {
    const cp = JSON.parse(text).checkpoint;
    if (cp?.id) { live++; bump(liveKinds, cp.kind); } else if (cp?.skipped) liveSkipped++;
  } catch { /* not a receipt we can read */ }
}

const span = first && last ? Math.max(1, (Date.parse(last) - Date.parse(first)) / 864e5) : days;
const sum = (m) => [...m.values()].reduce((x, y) => x + y, 0);
const perDay = (n) => Math.round((n / span) * 10) / 10;
ms.sort((x, y) => x - y);
const pct = (p) => (ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] * 1000) / 1000 : 0);
const out = {
  window_days: days,
  span_days: Math.round(span * 10) / 10,
  baseline,
  corpus,
  unreadable,
  truncated,
  errors,
  before: { flagged: sum(beforeKinds), per_day: perDay(sum(beforeKinds)), kinds: table(beforeKinds) },
  after: { flagged: sum(afterKinds), per_day: perDay(sum(afterKinds)), kinds: table(afterKinds), new: table(newWhy), lost: table(lostKinds) },
  resolver_probe: {
    candidate_new: sum(probeKinds), candidate_new_per_day: perDay(sum(probeKinds)), kinds: table(probeKinds), why: table(probeWhy),
    dynamic_marker_any: dynamicAny, dynamic_marker_only: dynamicOnly, dynamic_only_per_day: perDay(dynamicOnly), dynamic_shapes: table(dynamicShapes), broad_rm_marker: broad,
  },
  live_receipts: { checkpoints: live, per_day: perDay(live), skipped: liveSkipped, kinds: table(liveKinds) },
  after_ms: { p50: pct(0.5), p99: pct(0.99), max: pct(1), total: Math.round(ms.reduce((x, y) => x + y, 0)) },
};
console.log(JSON.stringify(out, null, 2));
