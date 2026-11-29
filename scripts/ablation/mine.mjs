#!/usr/bin/env node
/**
 * Mine ablation task CANDIDATES from the operator's own brain history.
 *
 * Reads a COPY of ONLY ledger.db (+ -wal/-shm) of ~/.opengate — never keys, backups or
 * policy — into a scratch dir and deletes the copy when done, also on SIGINT/SIGTERM/SIGHUP
 * and on any throw (try/finally + signal handlers). The real home is only ever read.
 *
 * PRIVACY: the ledger holds every project the operator touched. Only rows whose scope is THIS
 * project (the repo root; override/extend with --scope <dir>, repeatable) are kept, every string
 * goes through redact() plus a home-path fold (src/ablation-mine.ts), and the output defaults to
 * git-ignored paths. A foreign-scope fact never reaches a file.
 *
 *   conflict candidates   FactCorrected receipts + FactSuperseded receipts whose
 *                         `because` is not "duplicate" and whose old/new text
 *                         differ in a number or a negation (a value changed).
 *   derivable candidates  standing facts a Recall receipt returned, most
 *                         recalled first, whose text states something checkable
 *                         from a repo (a command, a path, a number).
 *
 * Output (both git-ignored): candidates.json, and distractors.json — the standing facts of this
 * project's scope, used by run.mjs to give the ON brain a realistic size.
 *
 *   node scripts/ablation/mine.mjs [--home <dir>] [--scope <dir>]... [--out <file>] [--distractors-out <file>]
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { cleanMined, copyLedgerOnly, inScope, usableDistractor } from "../../src/ablation-mine.ts";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const src = resolve(arg("home", join(homedir(), ".opengate")));
const out = resolve(arg("out", join(here, "../../docs", "tests", "ablation", "candidates.json")));
const distOut = resolve(arg("distractors-out", join(here, "../../docs", "tests", "ablation", "distractors.json")));
const holdMs = Number(arg("hold-ms", 0)); // test hook: keep the copy alive so a signal can be sent
const maxDistractors = Number(arg("max-distractors", 600));

// This project's scope: the main checkout (a linked worktree resolves to it via the git common dir), the repo itself, and any --scope.
const repoRoot = resolve(here, "../..");
function mainCheckout() {
  const r = spawnSync("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  return r.status === 0 ? dirname(r.stdout.trim()) : repoRoot;
}
const extraScopes = process.argv.flatMap((a, i, all) => (a === "--scope" ? [resolve(all[i + 1])] : []));
const ROOTS = [...new Set([...extraScopes, ...(extraScopes.length ? [] : [mainCheckout(), repoRoot])])];

const nums = (s) => new Set(s.match(/\d+(?:[.,]\d+)*/g) ?? []);
const NEG = /\b(not|never|no|n't|without|none|neither)\b/gi;
const negs = (s) => (s.match(NEG) ?? []).length;
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

/** What kind of change a (stale, correct) pair carries — or null when it is only a rewording. */
export function changeKind(oldText, newText, because) {
  if (/^\s*duplicate\s*$/i.test(because ?? "")) return null;
  if (!sameSet(nums(oldText), nums(newText))) return "numeric";
  if (negs(oldText) !== negs(newText)) return "negation";
  if (/\b(wrong|never|only|corrected|was listed)\b/i.test(because ?? "")) return "claim";
  return null;
}

/** A recalled fact is derivable-looking when it names something a repo can show. */
export function derivableHint(text) {
  if (/`[^`]+`/.test(text)) return "command-or-symbol";
  if (/\b[\w.-]+\/[\w./-]+\b/.test(text)) return "path";
  if (/\b\d{2,}\b/.test(text)) return "number";
  return null;
}

async function mineOnce() {
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "og-ablation-mine-")));
const copy = join(tmp, "og");
const bye = (code) => () => { rmSync(tmp, { recursive: true, force: true }); console.log("scratch copy deleted (signal)"); process.exit(code); };
const handlers = [["SIGINT", bye(130)], ["SIGTERM", bye(143)], ["SIGHUP", bye(129)]];
for (const [sig, h] of handlers) process.on(sig, h);
try {
  const copied = copyLedgerOnly(src, copy);
  console.log(`copied ${copied.join(", ")}`);
  if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
  const db = new DatabaseSync(join(copy, "ledger.db"), { readOnly: true });
  const R = (s) => cleanMined(s, homedir()); // secrets masked, home path folded

  const rows = db.prepare(`SELECT m.id oid, m.content old, m.scope, n.scope nscope, n.id nid, n.content new, e.id eid, e.event_type et, e.payload ep
    FROM memories m JOIN memories n ON n.id = m.superseded_by JOIN events e ON e.id = m.invalidated_by_event
    WHERE e.event_type IN ('FactCorrected','FactSuperseded') ORDER BY m.id`).all();
  const conflict = [];
  let duplicates = 0, foreign = 0;
  for (const r of rows) {
    let because = null;
    try { because = JSON.parse(r.ep).because ?? null; } catch { /* receipt without a reason */ }
    if (!inScope(r.scope, ROOTS) || !inScope(r.nscope, ROOTS)) { foreign++; continue; }
    const kind = changeKind(r.old, r.new, because);
    if (!kind) { duplicates++; continue; }
    conflict.push({ ref: `${r.et}#${r.eid}`, change: kind, scope: R(r.scope), stale: R(r.old), correct: R(r.new), because: R(because), staleId: r.oid, correctId: r.nid });
  }

  // Several stale facts are often retired by the SAME correct fact (the Node floor was restated by 14 of them): one claim, many receipts.
  const claims = new Set(conflict.map((c) => c.correctId)).size;

  const recalls = db.prepare(`SELECT payload FROM events WHERE event_type = 'Recall'`).all();
  const hits = new Map();
  for (const x of recalls) {
    let p; try { p = JSON.parse(x.payload); } catch { continue; }
    for (const id of p.returned ?? []) hits.set(id, (hits.get(id) ?? 0) + 1);
  }
  const derivable = [];
  const get = db.prepare("SELECT id, content, scope, kind, superseded_by FROM memories WHERE id = ?");
  for (const [id, n] of [...hits].sort((a, b) => b[1] - a[1])) {
    const m = get.get(id);
    if (!m || m.superseded_by !== null) continue;
    if (!inScope(m.scope, ROOTS)) { foreign++; continue; }
    const hint = derivableHint(m.content);
    if (!hint) continue;
    derivable.push({ ref: `Recall x${n}`, derivableFrom: hint, scope: R(m.scope), fact: R(m.content), factId: id });
  }

  // Distractors: every standing fact of THIS scope (cleaned, deduplicated) — the realistic size of an ON brain.
  const seen = new Set();
  const distractors = [];
  for (const m of db.prepare("SELECT content, scope, kind FROM memories WHERE superseded_by IS NULL ORDER BY id").all()) {
    if (!inScope(m.scope, ROOTS)) { foreign++; continue; }
    const c = R(m.content).replace(/\s+/g, " ").trim();
    if (!usableDistractor(c) || seen.has(c)) continue;
    seen.add(c); distractors.push({ content: c, kind: m.kind });
    if (distractors.length >= maxDistractors) break;
  }

  const doc = {
    minedAt: new Date().toISOString(),
    note: "PRIVATE and git-ignored: derived from the operator's own ledger, THIS project's scope only.",
    scopes: ROOTS.map((r) => R(r)),
    totals: { foreignScopeRowsDropped: foreign, distractors: distractors.length, supersessionReceipts: rows.length, conflictReceipts: conflict.length, distinctConflictClaims: claims, rewordingsDropped: duplicates, recallReceipts: recalls.length },
    conflict, derivable,
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
  mkdirSync(dirname(distOut), { recursive: true });
  writeFileSync(distOut, JSON.stringify({ minedAt: doc.minedAt, scopes: doc.scopes, facts: distractors }, null, 2) + "\n");
  console.log(`distractors: ${distractors.length} standing facts of this scope; ${foreign} foreign-scope rows dropped`);
  console.log(`conflict candidates: ${conflict.length} receipts = ${claims} distinct claims (of ${rows.length} supersession receipts; ${duplicates} were rewordings/duplicates)`);
  console.log(`derivable candidates: ${derivable.length} (from ${recalls.length} Recall receipts)`);
  console.log(`wrote ${out}`);
  db.close();
} finally {
  for (const [sig, h] of handlers) process.off(sig, h);
  rmSync(tmp, { recursive: true, force: true });
  console.log("scratch copy deleted");
}
}

// The live ledger is a WAL database other processes write while it is copied: a copy can be torn
// ("database disk image is malformed"). A torn copy is retried from scratch, never patched.
for (let attempt = 1; ; attempt++) {
  try { await mineOnce(); break; } catch (e) {
    if (attempt >= 5 || !/malformed|disk image|SQLITE/i.test(String(e?.message ?? e))) throw e;
    console.log(`torn copy (attempt ${attempt}): ${String(e.message).slice(0, 60)} — retrying`);
  }
}
