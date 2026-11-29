#!/usr/bin/env node
// todo #126: Cloudflare Turnstile keys on the real ledger. Every `0x4AAAA…` value: its length, its
// charset, the words around it (site key or secret key), and whether redact() masks it — measured
// before and after a rule, so a rule is chosen from data.
//
//   node scripts/redact-126-measure.mjs [--db <ledger.db>] [--max-id N] [--base <redact.ts>] [--context]
//
// --base     the redact.ts that counts as "current" (default: this checkout's src/redact.ts); the
//            checkout's own redact.ts is then the "fixed" one.
// --context  ~40 characters on each side, through redact() and a generic mask, the value replaced by
//            `<V len=N cls=X>`. OFF by default: the neighbourhood is the operator's own data.
//
// READ-ONLY: the ledger is opened with { readOnly: true }. NOTHING SECRET IS PRINTED: a value is its
// length, charset class, upper/lower/digit flags, the public 7-character prefix every Turnstile key
// shares, and the first 8 hex of its sha256.
import { createHash } from "node:crypto";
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
const withContext = process.argv.includes("--context");

const sha8 = (v) => createHash("sha256").update(v).digest("hex").slice(0, 8);
const flags = (v) => `${/[A-Z]/.test(v) ? "U" : "-"}${/[a-z]/.test(v) ? "L" : "-"}${/[0-9]/.test(v) ? "D" : "-"}`;
const cls = (v) => (/^[A-Za-z0-9]+$/.test(v) ? "b62" : /^[A-Za-z0-9_-]+$/.test(v) ? "b64url" : "punct");
const GENERIC = /[A-Za-z0-9_+/=-]{12,}/g;
const genericMask = (s) => s.replace(GENERIC, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? `<T len=${m.length}>` : m));

// The words around a value, as a class (never the words themselves).
function contextClass(window) {
  const w = window.toLowerCase();
  const out = [];
  if (/secret/.test(w)) out.push("secret");
  if (/site[\s_-]?key|data-sitekey|sitekey/.test(w)) out.push("sitekey");
  if (/turnstile/.test(w)) out.push("turnstile");
  if (/<[a-z]+[^>]*$|data-[a-z-]+=/.test(w.slice(0, 120))) out.push("html");
  return out.length ? out.join("+") : "none";
}

// Broad on purpose: the public prefix, then the whole run that follows it.
const BROAD = /(?<![A-Za-z0-9_-])0x4AAAA[A-Za-z0-9_-]*/g;

const db = new DatabaseSync(source, { readOnly: true });
const span = db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi, MAX(id) AS top, SUM(payload LIKE 'enc:v1:%') AS sealed FROM events WHERE id <= ?").get(maxId);
const rows = db.prepare("SELECT id, ts, event_type, tool_name, payload FROM events WHERE id <= ? AND payload IS NOT NULL AND payload LIKE '%0x4AAAA%' ORDER BY id").iterate(maxId);
const values = new Map();
let events = 0;
for (const row of rows) {
  const p = row.payload;
  events++;
  let baseOut = null;
  let fixedOut = null;
  for (const m of p.matchAll(BROAD)) {
    const v = m[0];
    const id = sha8(v);
    const end = m.index + v.length;
    baseOut ??= base.redact(p);
    fixedOut ??= fixed === base ? baseOut : fixed.redact(p);
    const d = values.get(id) ?? { sha: id, len: v.length, cls: cls(v), flags: flags(v.slice(7)), prefix: v.slice(0, 7), next: JSON.stringify(p[end] ?? ""), occ: 0, events: new Set(), types: {}, ctx: new Map(), maskedBase: 0, maskedFixed: 0, sample: "" };
    d.occ++;
    d.events.add(row.id);
    const t = `${row.event_type}${row.tool_name ? `/${row.tool_name}` : ""}`;
    d.types[t] = (d.types[t] ?? 0) + 1;
    const c = contextClass(p.slice(Math.max(0, m.index - 160), Math.min(p.length, end + 160)));
    d.ctx.set(c, (d.ctx.get(c) ?? 0) + 1);
    if (!baseOut.includes(v)) d.maskedBase++;
    if (!fixedOut.includes(v)) d.maskedFixed++;
    if (withContext && !d.sample) {
      const left = p.slice(Math.max(0, m.index - 40), m.index);
      const right = p.slice(end, end + 40);
      d.sample = genericMask(base.redact(`${left}\u0000${right}`)).replace("\u0000", `<V len=${v.length} cls=${cls(v)}>`).replace(/[\r\n]+/g, "⏎");
    }
    values.set(id, d);
  }
}
db.close();

console.log(`corpus: ${span.n} events (ids ≤ ${span.top}), ${span.lo} … ${span.hi}, sealed ${span.sealed}; ${events} payload(s) hold the prefix`);
console.log(`base redact: ${basePath === fixedPath ? "this checkout" : basePath}`);
const byLen = new Map();
for (const d of values.values()) {
  const k = d.len;
  const e = byLen.get(k) ?? { distinct: 0, events: new Set(), ctx: {} };
  e.distinct++;
  for (const x of d.events) e.events.add(x);
  for (const [c, n] of d.ctx) e.ctx[c] = (e.ctx[c] ?? 0) + n;
  byLen.set(k, e);
}
console.log("\nby length: distinct values, events, context classes (occurrences)");
for (const [len, e] of [...byLen].sort((a, b) => a[0] - b[0])) console.log(`  len=${String(len).padStart(3)}  distinct=${e.distinct}  events=${e.events.size}  ${JSON.stringify(e.ctx)}`);
console.log("\nper value:");
for (const d of [...values.values()].sort((a, b) => a.len - b.len || b.occ - a.occ)) {
  console.log(`  ${d.sha} len=${d.len} cls=${d.cls} body=${d.flags} prefix=${d.prefix} next=${d.next} occ=${d.occ} events=${d.events.size} masked base/fixed=${d.maskedBase}/${d.maskedFixed} types=${JSON.stringify(d.types)} ctx=${JSON.stringify(Object.fromEntries(d.ctx))}`);
  if (d.sample) console.log(`      ${d.sample}`);
}
