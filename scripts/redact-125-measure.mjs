#!/usr/bin/env node
// todo #125: what redact() lets through on the real ledger — Resend keys and long tokens under a
// SHORT variable name — and what each candidate rule would add, measured before the code changes.
//
//   node scripts/redact-125-measure.mjs [--db <ledger.db>] [--max-id N] [--base <redact.ts>]
//        [--verdicts <file.json>] [--out <file.json>] [--show <rule>] [--limit N] [--diff] [--context]
//
// --base     the redact.ts that counts as "current" (default: this checkout's src/redact.ts). After
//            a fix, point it at the old file and the checkout's src/redact.ts is the "fixed" code.
// --max-id   freezes the corpus so a before/after pair reads the same events.
// --verdicts {"bySha": {"<sha8>": {"v": "TP"|"FP"|"unsure", "why": "…"}}}: the operator's judgement,
//            from the descriptors; TP values are then checked for plain text after both redact()s.
// --diff     every value the fixed redact() masks that the base one does not (per occurrence).
// --context  adds ~40 characters on each side of a hit. OFF by default: the neighbourhood of a hit
//            is the operator's own data (host names, addresses, prose) even with the value masked.
//
// READ-ONLY: the ledger is opened with { readOnly: true }; nothing is written to it.
// NOTHING SECRET IS PRINTED OR WRITTEN. A hit becomes a masked descriptor: the variable name, the
// value's length and charset class, upper/lower/digit flags, its first 3 characters, the first 8 hex
// of its sha256 (to de-duplicate). With --context, the value is replaced by `<V len=N cls=X>`, the
// window passed through redact() and then a generic mask that hides any other run of 12+ characters
// holding both a letter and a digit.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("db", join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "ledger.db"));
const maxId = Number(arg("max-id", "0")) || Number.MAX_SAFE_INTEGER;
const fixedPath = resolve(new URL("../src/redact.ts", import.meta.url).pathname);
const basePath = resolve(arg("base", fixedPath));
const base = await import(pathToFileURL(basePath).href);
const fixed = basePath === fixedPath ? base : await import(pathToFileURL(fixedPath).href);
const verdictFile = arg("verdicts", null);
const verdicts = verdictFile ? JSON.parse(readFileSync(verdictFile, "utf8")) : { bySha: {}, byClass: {} };
const outFile = arg("out", null);
const show = arg("show", null);
const limit = Number(arg("limit", "60"));
const diff = process.argv.includes("--diff");
const newlyMasked = new Map();

const sha8 = (v) => createHash("sha256").update(v).digest("hex").slice(0, 8);
const flags = (v) => ({ u: /[A-Z]/.test(v), l: /[a-z]/.test(v), d: /[0-9]/.test(v) });
const mixed = (v) => { const f = flags(v); return f.u && f.l && f.d; };
const cls = (v) =>
  /^[0-9a-f]+$/.test(v) || /^[0-9A-F]+$/.test(v) ? "hex"
    : /^[A-Za-z0-9]+$/.test(v) ? "b62"
      : /^[A-Za-z0-9_-]+$/.test(v) ? "b64url"
        : /^[A-Za-z0-9+/=]+$/.test(v) ? "b64" : "punct";
function entropy(v) {
  const m = new Map();
  for (const c of v) m.set(c, (m.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of m.values()) { const p = n / v.length; h -= p * Math.log2(p); }
  return Math.round(h * 100) / 100;
}

// Public, fixed prefixes, printed as labels. Anything else is shown by its first 3 characters only.
const ID_PREFIXES = ["toolu_", "srvtoolu_", "msg_", "req_", "call_", "chatcmpl-", "resp_", "run_", "thread_", "asst_", "file-", "file_", "batch_", "cus_", "pi_", "ch_", "evt_", "sub_", "in_", "price_", "prod_", "acct_", "seti_", "pm_", "py_", "txn_", "org-", "proj_", "sess_", "ses_", "user_", "conv_", "item_", "rs_", "fc_", "ws_", "tool_", "agent_", "session_", "sesn_", "event_", "sevt_", "env_", "clu_", "pr_", "workflow_", "task_"];
const KEY_PREFIXES = ["sk-", "sk_", "rk_", "pk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xox", "AIza", "glpat-", "gsk_", "xai-", "r8_", "hf_", "npm_", "sbp_", "sb_secret_", "sb_publishable_", "re_", "whsec_", "SG.", "shpat_", "lin_api_", "ntn_", "secret_", "tvly-", "fc-", "pplx-", "dop_v1_", "AKIA", "ASIA", "eyJ", "ya29.", "1//"];
function heuristic(v, next) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return "uuid";
  if (/^(?:[0-9a-f]+|[0-9A-F]+)$/.test(v)) return "hex";
  const k = KEY_PREFIXES.find((p) => v.startsWith(p));
  if (k) return `key-prefix:${k}`;
  const id = ID_PREFIXES.find((p) => v.startsWith(p));
  if (id) return `id-prefix:${id}`;
  if (next && "+/=".includes(next)) return "b64-run";
  if (next === ".") return "dotted";
  if (/^[a-z]+(?:[-_][a-z0-9]+)+$/.test(v)) return "slug";
  return "opaque";
}

const VAL_MASK = (v) => `<V len=${v.length} cls=${cls(v)}>`;
const GENERIC = /[A-Za-z0-9_+/=-]{12,}/g;
const genericMask = (s) => s.replace(GENERIC, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? `<T len=${m.length}>` : m));
const withContext = process.argv.includes("--context");
function context(p, start, end, value) {
  if (!withContext) return "";
  const left = p.slice(Math.max(0, start - 40), start);
  const right = p.slice(end, end + 40);
  // The value's own neighbours are cut at the window edge, which may leave a partial token; the
  // generic mask takes those too.
  return genericMask(base.redact(`${left}\u0000${right}`)).replace("\u0000", VAL_MASK(value)).replace(/[\r\n]+/g, "⏎");
}

// ── candidate discovery (broad on purpose; the rules below filter) ────────────────────────────
// Resend: `re_` then base62 segments joined by `_`.
const RESEND_BROAD = /(?<![A-Za-z0-9])re_[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g;
// NAME=VALUE / NAME: VALUE / export NAME=VALUE (raw JSON text: the quotes may be escaped).
const ASSIGN_BROAD = /(?<![A-Za-z0-9_$.\-/])(?:(export|set|setenv|local|declare|readonly|typeset)\s+(?:-[A-Za-z]+\s+)?)?([A-Za-z_][A-Za-z0-9_]{0,63})(\\*["'])?([ \t]*)([:=])([ \t]*)(\\*["'])?([A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;
// Where a shell assignment may stand: the start, whitespace, a command separator, an opening quote or
// backtick, or a JSON-escaped line break (raw payload text spells a newline as backslash-n).
const COMMAND_POS = (pre) => pre === "" || /^(?:[\s;&|(`'"]|\\[nrt])$/.test(pre);

const shellForm = (h) => h.sep === "=" && !h.q1 && !h.sp && (h.kw !== "" || COMMAND_POS(h.pre));
const rules = {
  // C1a: the loosest Resend reading — any re_<seg>_<seg> with a mixed-case + digit body.
  "resend-loose": { kind: "resend", test: (h) => /^re_[A-Za-z0-9]{4,}_[A-Za-z0-9_]{8,}$/.test(h.value) && mixed(h.value.slice(3)) },
  // C1b: the tight reading, filled in from the measured segment shape.
  "resend-8-24": { kind: "resend", test: (h) => /^re_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}$/.test(h.value) && mixed(h.value.slice(3)) },
  // C2 variants: a long random value under a name the secret-name list does not know.
  "assign-any-32": { kind: "assign", test: (h) => h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "assign-le3-32": { kind: "assign", test: (h) => h.name.length <= 3 && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "assign-le3-32-b62": { kind: "assign", test: (h) => h.name.length <= 3 && h.value.length >= 32 && /^[A-Za-z0-9]+$/.test(h.value) && mixed(h.value) && !"+/=.".includes(h.next) },
  "assign-le3-24": { kind: "assign", test: (h) => h.name.length <= 3 && h.value.length >= 24 && mixed(h.value) && !"+/=.".includes(h.next) },
  "assign-upper-le4-32": { kind: "assign", test: (h) => /^[A-Z][A-Z0-9_]{0,3}$/.test(h.name) && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "assign-shellvar-32": { kind: "assign", test: (h) => h.sep === "=" && !h.q1 && /^[A-Z][A-Z0-9_]*$/.test(h.name) && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  // Shell form only: NAME=VALUE with nothing around the `=`, at a command position (or after export…).
  "shell-upper-any-32": { kind: "assign", test: (h) => shellForm(h) && /^[A-Z][A-Z0-9_]*$/.test(h.name) && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "shell-upper-le3-32": { kind: "assign", test: (h) => shellForm(h) && /^[A-Z][A-Z0-9_]{0,2}$/.test(h.name) && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "shell-any-le3-32": { kind: "assign", test: (h) => shellForm(h) && h.name.length <= 3 && h.value.length >= 32 && mixed(h.value) && !"+/=.".includes(h.next) },
  "shell-upper-le3-24": { kind: "assign", test: (h) => shellForm(h) && /^[A-Z][A-Z0-9_]{0,2}$/.test(h.name) && h.value.length >= 24 && mixed(h.value) && !"+/=.".includes(h.next) },
};

function* hits(p) {
  for (const m of p.matchAll(RESEND_BROAD)) {
    const end = m.index + m[0].length;
    yield { kind: "resend", name: "", sep: "", q1: "", value: m[0], start: m.index, end, next: p[end] ?? "" };
  }
  for (const m of p.matchAll(ASSIGN_BROAD)) {
    const value = m[8];
    const end = m.index + m[0].length;
    let name = m[2];
    const nameAt = m.index + m[0].indexOf(name, m[1] ? m[1].length : 0);
    // `\nK=` in raw JSON: the regex reads the escape's letter as part of the name.
    let pre = m[1] ? "" : (p[nameAt - 1] ?? "");
    if (!m[1] && p[nameAt - 1] === "\\" && /^[nrt][A-Za-z_]/.test(name)) { pre = "\\" + name[0]; name = name.slice(1); }
    yield { kind: "assign", kw: m[1] ?? "", name, pre, q1: m[3] ?? "", sp: (m[4] ?? "") + (m[6] ?? ""), sep: m[5], value, start: end - value.length, end, next: p[end] ?? "" };
  }
}

// ── the corpus ───────────────────────────────────────────────────────────────────────────────
const db = new DatabaseSync(source, { readOnly: true });
const span = db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi, MAX(id) AS top, SUM(payload LIKE 'enc:v1:%') AS sealed FROM events WHERE id <= ?").get(maxId);
const stats = Object.fromEntries(Object.keys(rules).map((r) => [r, { already: new Set(), alreadyOcc: 0, alreadyD: new Map(), fresh: new Map(), freshOcc: 0 }]));
const resendShapes = new Map();
const leakOut = { base: { raw: 0, value: 0, events: new Set(), distinct: new Set(), where: new Map() }, fixed: { raw: 0, value: 0, events: new Set(), distinct: new Set(), where: new Map() } };
const tpOf = (v, h) => verdicts.bySha?.[sha8(v)]?.v ?? verdicts.byClass?.[h] ?? null;
let events = 0;
let bytes = 0;
const t0 = performance.now();

const rows = db.prepare("SELECT id, ts, event_type, payload FROM events WHERE id <= ? AND payload IS NOT NULL ORDER BY id ASC").iterate(maxId);
for (const row of rows) {
  const p = row.payload;
  events++;
  bytes += p.length;
  let baseOut = null;
  let fixedOut = null;
  let baseVal = null;
  let fixedVal = null;
  // --diff: what the fixed redact() masks that the base one does not, value by value.
  if (diff && fixed !== base) {
    baseOut ??= base.redact(p);
    fixedOut ??= fixed.redact(p);
    if (fixedOut !== baseOut) {
      for (const m of p.matchAll(/[A-Za-z0-9_-]{16,}/g)) {
        const v = m[0];
        // Counted per occurrence: a value masked in one place and left (or never matched) in another
        // still counts as newly masked.
        const count = (t) => t.split(v).length - 1;
        if (!(count(fixedOut) < count(baseOut))) continue;
        const id = sha8(v);
        const next = p[m.index + v.length] ?? "";
        const d = newlyMasked.get(id) ?? { sha: id, len: v.length, cls: cls(v), mixed: mixed(v), head3: v.slice(0, 3), heuristic: heuristic(v, next), occ: 0, events: new Set(), ctx: context(p, m.index, m.index + v.length, v) };
        d.occ++; d.events.add(row.id); newlyMasked.set(id, d);
      }
    }
  }
  const valueOut = (mod) => { try { return JSON.stringify(mod.redactValue(JSON.parse(p))); } catch { return String(mod.redactValue(p)); } };
  for (const h of hits(p)) {
    if (h.kind === "resend" && mixed(h.value.slice(3))) {
      const shape = h.value.slice(3).split("_").map((s) => s.length).join("_");
      resendShapes.set(shape, (resendShapes.get(shape) ?? new Set()).add(sha8(h.value)));
    }
    for (const [r, rule] of Object.entries(rules)) {
      if (rule.kind !== h.kind || !rule.test(h)) continue;
      baseOut ??= base.redact(p);
      const s = stats[r];
      const id = sha8(h.value);
      if (!baseOut.includes(h.value)) {
        s.already.add(id); s.alreadyOcc++;
        const a = s.alreadyD.get(id) ?? { sha: id, len: h.value.length, cls: cls(h.value), heuristic: heuristic(h.value, h.next), names: {}, occ: 0, ctx: context(p, h.start, h.end, h.value) };
        a.occ++; a.names[h.name] = (a.names[h.name] ?? 0) + 1; s.alreadyD.set(id, a);
        continue;
      }
      s.freshOcc++;
      let d = s.fresh.get(id);
      if (!d) {
        const f = flags(h.value);
        d = { sha: id, len: h.value.length, cls: cls(h.value), u: f.u, l: f.l, d: f.d, head3: h.value.slice(0, 3), bits: entropy(h.value), heuristic: heuristic(h.value, h.next), names: {}, kw: {}, types: {}, occ: 0, first: row.ts.slice(0, 10), ctx: context(p, h.start, h.end, h.value) };
        s.fresh.set(id, d);
      }
      d.occ++;
      d.names[h.name] = (d.names[h.name] ?? 0) + 1;
      if (h.kw) d.kw[h.kw] = (d.kw[h.kw] ?? 0) + 1;
      d.types[row.event_type] = (d.types[row.event_type] ?? 0) + 1;
    }
    // Leak check: a value judged a real credential, still in plain text after redact()?
    const v = tpOf(h.value, heuristic(h.value, h.next));
    const ruleHit = Object.values(rules).some((rule) => rule.kind === h.kind && rule.test(h));
    if (ruleHit && v === "TP") {
      baseOut ??= base.redact(p);
      fixedOut ??= fixed === base ? baseOut : fixed.redact(p);
      baseVal ??= valueOut(base);
      fixedVal ??= fixed === base ? baseVal : valueOut(fixed);
      for (const [which, raw, val] of [["base", baseOut, baseVal], ["fixed", fixedOut, fixedVal]]) {
        const L = leakOut[which];
        const inRaw = raw.includes(h.value);
        const inVal = val.includes(h.value);
        if (inRaw) L.raw++;
        if (inVal) L.value++;
        if (inRaw || inVal) {
          L.events.add(row.id); L.distinct.add(sha8(h.value));
          // Which category the occurrence is: a Resend-shaped value, a short shell variable, or neither.
          const cat = h.kind === "resend" ? "resend" : rules["shell-upper-le3-32"].test(h) ? "short-shell" : `other:${h.name || "-"}`;
          const e = L.where.get(row.id) ?? { type: row.event_type, cats: new Set(), shas: new Set() };
          e.cats.add(cat); e.shas.add(sha8(h.value)); L.where.set(row.id, e);
        }
      }
    }
  }
}
db.close();
const ms = performance.now() - t0;

// ── report ───────────────────────────────────────────────────────────────────────────────────
console.log(`corpus: ${events} payloads (of ${span.n} events, ids ≤ ${span.top}), ${(bytes / 1048576).toFixed(1)} MiB, ${span.lo} … ${span.hi}, sealed ${span.sealed}, scan ${(ms / 1000).toFixed(1)} s`);
console.log(`base redact: ${basePath === fixedPath ? "this checkout" : "--base"}${verdictFile ? `; verdicts: ${Object.keys(verdicts.bySha ?? {}).length} by sha, ${Object.keys(verdicts.byClass ?? {}).length} by class` : ""}`);
console.log("\nresend-like (re_ + mixed body) segment shapes → distinct values:");
for (const [shape, set] of [...resendShapes].sort((a, b) => b[1].size - a[1].size)) console.log(`  ${shape.padEnd(16)} ${set.size}`);

console.log("\nrule                   already(distinct/occ)  new(distinct/occ)   TP  FP  unsure  unjudged  FP-rate");
const summary = {};
for (const [r, s] of Object.entries(stats)) {
  const fresh = [...s.fresh.values()];
  const judged = fresh.map((d) => verdicts.bySha?.[d.sha]?.v ?? verdicts.byClass?.[d.heuristic] ?? null);
  const n = (v) => judged.filter((x) => x === v).length;
  const tp = n("TP"); const fp = n("FP"); const un = n("unsure"); const nj = n(null);
  const rate = fresh.length ? `${((fp / fresh.length) * 100).toFixed(1)}%` : "-";
  summary[r] = { already: s.already.size, alreadyOcc: s.alreadyOcc, fresh: fresh.length, freshOcc: s.freshOcc, tp, fp, unsure: un, unjudged: nj, fpRate: rate };
  console.log(`${r.padEnd(22)} ${`${s.already.size}/${s.alreadyOcc}`.padStart(16)}  ${`${fresh.length}/${s.freshOcc}`.padStart(17)}  ${String(tp).padStart(3)} ${String(fp).padStart(3)} ${String(un).padStart(7)} ${String(nj).padStart(9)}  ${rate.padStart(7)}`);
}
if (verdictFile) {
  console.log("\nTP values still in plain text (occurrences in raw-text redact / in redactValue; distinct; events):");
  for (const [which, L] of Object.entries(leakOut)) {
    console.log(`  ${which.padEnd(6)} raw ${L.raw}  value ${L.value}  distinct ${L.distinct.size}  events ${L.events.size}`);
    const byCat = {};
    for (const e of L.where.values()) { const k = [...e.cats].sort().join("+"); byCat[k] = (byCat[k] ?? 0) + 1; }
    console.log(`         events by occurrence category: ${JSON.stringify(byCat)}`);
    for (const [id, e] of L.where) if (![...e.cats].some((c) => c.startsWith("other:"))) console.log(`         covered-only event still leaking: #${id} ${e.type} ${[...e.shas].join(",")}`);
  }
}

// Fresh hits grouped by heuristic class (the FP sources), per rule.
console.log("\nnew hits by heuristic class (distinct):");
for (const [r, s] of Object.entries(stats)) {
  const by = {};
  for (const d of s.fresh.values()) by[d.heuristic] = (by[d.heuristic] ?? 0) + 1;
  console.log(`  ${r.padEnd(22)} ${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join("  ")}`);
}

if (show) {
  const s = stats[show];
  console.log(`\ndescriptors for ${show} (first ${limit} of ${s.fresh.size}):`);
  for (const d of [...s.fresh.values()].slice(0, limit)) {
    const v = verdicts.bySha?.[d.sha]?.v ?? verdicts.byClass?.[d.heuristic] ?? "?";
    console.log(`  ${d.sha} ${v.padEnd(6)} len=${d.len} cls=${d.cls} ${d.u ? "U" : "-"}${d.l ? "L" : "-"}${d.d ? "D" : "-"} H=${d.bits} head=${JSON.stringify(d.head3)} ${d.heuristic} occ=${d.occ} first=${d.first} names=${JSON.stringify(d.names)} kw=${JSON.stringify(d.kw)} types=${JSON.stringify(d.types)}`);
    if (d.ctx) console.log(`      ${d.ctx}`);
  }
  console.log(`already masked by the base redact (${s.alreadyD.size}):`);
  for (const a of s.alreadyD.values()) console.log(`  ${a.sha} len=${a.len} cls=${a.cls} ${a.heuristic} occ=${a.occ} names=${JSON.stringify(a.names)}${a.ctx ? `\n      ${a.ctx}` : ""}`);
}
if (diff) {
  console.log(`\nnewly masked by the fixed redact() (distinct values, --diff): ${newlyMasked.size}`);
  for (const d of newlyMasked.values()) {
    const v = verdicts.bySha?.[d.sha]?.v ?? "?";
    console.log(`  ${d.sha} ${v.padEnd(6)} len=${d.len} cls=${d.cls} mixed=${d.mixed} head=${JSON.stringify(d.head3)} ${d.heuristic} occ=${d.occ} events=${d.events.size}${d.ctx ? `\n      ${d.ctx}` : ""}`);
  }
}
if (outFile) {
  writeFileSync(outFile, JSON.stringify({ corpus: { events, bytes, ...span }, summary, resendShapes: Object.fromEntries([...resendShapes].map(([k, v]) => [k, v.size])), leak: Object.fromEntries(Object.entries(leakOut).map(([k, L]) => [k, { raw: L.raw, value: L.value, distinct: L.distinct.size, events: L.events.size, where: [...L.where].map(([id, e]) => ({ id, type: e.type, cats: [...e.cats], shas: [...e.shas] })) }])), fresh: Object.fromEntries(Object.entries(stats).map(([r, s]) => [r, [...s.fresh.values()]])) }, null, 1), { mode: 0o600 });
  console.log(`\nwrote ${outFile} (descriptors only)`);
}
