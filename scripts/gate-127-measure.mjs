#!/usr/bin/env node
// todo #127: what the gate would ask if a long random token under a SHORT shell variable
// (redact.ts OPAQUE_ASSIGNMENT, `K="…"`) made a Bash command ask — replayed on the real calls the
// gate saw, before the rule exists.
//
//   node scripts/gate-127-measure.mjs [--db <ledger.db>] [--max-id N] [--days N]
//        [--base <policy.ts>] [--field command_nobody|command_raw] [--context] [--verdicts <file.json>]
//
// Inputs are rebuilt exactly as `opengate gate replay` rebuilds them (policy-replay.ts
// `replayInputs`), but this script never appends a receipt: the ledger is opened read-only.
//
// current   = the home policy in force, decided by --base's policy.ts (default: this checkout).
// candidate = this checkout's loadPolicy(). If this checkout has no `SECRET_SOURCES.opaqueAssignment`
//             yet, the candidate is the current policy with ONE rule emulated next to the other
//             shell credential rules: { tool: "Bash", argMatches: { <field>: OPAQUE_ASSIGNMENT }, ask }.
//
// NOTHING SECRET IS PRINTED. A flip is shown as masked descriptors of the values that matched:
// the variable name, length, charset class, upper/lower/digit flags, first 3 characters, sha256
// prefix. --context adds ~40 characters each side, passed through redact() and a generic mask, with
// the value itself replaced by `<V len=N cls=X>`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("db", join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "ledger.db"));
const maxId = Number(arg("max-id", "0")) || Number.MAX_SAFE_INTEGER;
const days = Number(arg("days", "0")) || 0;
const field = arg("field", "command_nobody");
const withContext = process.argv.includes("--context");
const verdictFile = arg("verdicts", null);
const verdicts = verdictFile ? JSON.parse(readFileSync(verdictFile, "utf8")) : { bySha: {} };

const here = resolve(new URL("../src/policy.ts", import.meta.url).pathname);
const basePath = resolve(arg("base", here));
const cand = await import(pathToFileURL(here).href);
const base = basePath === here ? cand : await import(pathToFileURL(basePath).href);
const { replayInputs } = await import(pathToFileURL(resolve(here, "../policy-replay.ts")).href);
const red = await import(pathToFileURL(resolve(here, "../redact.ts")).href);

// The rule's pattern: exported once the rule exists, read from redact.ts before that.
let opaqueSrc = red.SECRET_SOURCES.opaqueAssignment;
const emulate = !opaqueSrc || basePath === here;
if (!opaqueSrc) {
  const text = readFileSync(resolve(here, "../redact.ts"), "utf8");
  const m = /^const OPAQUE_ASSIGNMENT = \/(.+)\/g;$/m.exec(text);
  if (!m) throw new Error("OPAQUE_ASSIGNMENT not found in redact.ts");
  opaqueSrc = m[1];
}
const OPAQUE = new RegExp(opaqueSrc, "g");

const current = base.loadPolicy();
let candidate;
if (emulate) {
  const rules = [...current.rules];
  // Next to the LAST shell-credential rule (the built-ins come after the operator's own rules).
  let at = -1;
  rules.forEach((r, i) => { if (r.tool === "Bash" && /^A raw credential (?:in a shell command|printed into a secret variable)$/.test(r.reason ?? "")) at = i; });
  if (at < 0) throw new Error("no shell credential rule to sit beside");
  rules.splice(at + 1, 0, { tool: "Bash", argMatches: { [field]: opaqueSrc }, action: "ask", reason: "A raw credential in a shell command" });
  candidate = { ...current, rules };
} else {
  candidate = cand.loadPolicy();
}

const sha8 = (v) => createHash("sha256").update(v).digest("hex").slice(0, 8);
const flags = (v) => `${/[A-Z]/.test(v) ? "U" : "-"}${/[a-z]/.test(v) ? "L" : "-"}${/[0-9]/.test(v) ? "D" : "-"}`;
const cls = (v) =>
  /^[0-9a-f]+$/.test(v) || /^[0-9A-F]+$/.test(v) ? "hex"
    : /^[A-Za-z0-9]+$/.test(v) ? "b62"
      : /^[A-Za-z0-9_-]+$/.test(v) ? "b64url" : "punct";
const KEY_PREFIXES = ["sk-", "sk_", "rk_", "pk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xox", "AIza", "glpat-", "gsk_", "xai-", "r8_", "hf_", "npm_", "sbp_", "sb_secret_", "sb_publishable_", "re_", "whsec_", "SG.", "shpat_", "lin_api_", "ntn_", "secret_", "tvly-", "fc-", "pplx-", "dop_v1_", "AKIA", "ASIA", "eyJ", "ya29.", "1//", "0x4AAAA"];
const ID_PREFIXES = ["toolu_", "srvtoolu_", "msg_", "req_", "call_", "chatcmpl-", "resp_", "run_", "thread_", "asst_", "file-", "file_", "batch_", "cus_", "pi_", "ch_", "evt_", "sub_", "in_", "price_", "prod_", "acct_", "org-", "proj_", "sess_", "ses_", "user_", "conv_", "item_", "session_", "sesn_", "event_", "env_", "task_"];
const heuristic = (v) => {
  const k = KEY_PREFIXES.find((p) => v.startsWith(p));
  if (k) return `key-prefix:${k}`;
  const id = ID_PREFIXES.find((p) => v.startsWith(p));
  if (id) return `id-prefix:${id}`;
  if (/^[a-z]+(?:[-_][a-z0-9]+)+$/.test(v)) return "slug";
  if (/[-_]/.test(v)) return "opaque-sep";
  return "opaque";
};
const GENERIC = /[A-Za-z0-9_+/=-]{12,}/g;
const genericMask = (s) => s.replace(GENERIC, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? `<T len=${m.length}>` : m));
function context(text, start, end, value) {
  if (!withContext) return "";
  const left = text.slice(Math.max(0, start - 40), start);
  const right = text.slice(end, end + 40);
  return genericMask(red.redact(`${left}\u0000${right}`)).replace("\u0000", `<V len=${value.length} cls=${cls(value)}>`).replace(/[\r\n]+/g, "⏎");
}

// ── the corpus: the same events `gate replay` reads ──────────────────────────────────────────
const db = new DatabaseSync(source, { readOnly: true });
const since = days ? new Date(Date.now() - days * 86_400_000).toISOString() : "";
const rows = db.prepare(
  "SELECT id, ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd FROM events WHERE id <= ? AND ts >= ? AND event_type IN ('GateDecision', 'PostToolUse', 'PostToolUseFailure') ORDER BY id",
).all(maxId, since);
const top = db.prepare("SELECT MAX(id) AS top, MIN(ts) AS lo, MAX(ts) AS hi FROM events WHERE id <= ? AND ts >= ?").get(maxId, since);
db.close();
let sealed = 0;
const events = rows.map((r) => {
  const enc = typeof r.payload === "string" && r.payload.startsWith("enc:v1:");
  if (enc) sealed++;
  return { id: r.id, ts: r.ts, agent: r.agent, sessionId: r.session_id, eventType: r.event_type, toolName: r.tool_name, payload: enc ? null : r.payload, payloadBytes: r.payload_bytes, cwd: r.cwd, prevHash: "", hash: "", ...(enc ? { encrypted: true } : {}) };
});
const t0 = performance.now();
const { inputs, skipped } = replayInputs(events);

// ── decide both ──────────────────────────────────────────────────────────────────────────────
const NOW = Date.now();
const byTool = new Map();
const transitions = new Map();
const flips = [];
const ruleHitsAlready = { ask: 0, deny: 0 };
const values = new Map();
for (const x of inputs) {
  const a = base.decide(current, x.toolName, x.input, undefined, x.agent, undefined, NOW).action;
  const b = cand.decide(candidate, x.toolName, x.input, undefined, x.agent, undefined, NOW).action;
  const t = byTool.get(x.toolName) ?? byTool.set(x.toolName, { n: 0, approx: 0, changed: 0 }).get(x.toolName);
  t.n++; if (x.approx) t.approx++;
  const cmd = x.toolName === "Bash" && x.input && typeof x.input.command === "string" ? x.input.command : null;
  const view = cmd === null ? "" : field === "command_raw" ? cmd : (cand.normaliseInput(x.input)[field] ?? "");
  const hits = cmd === null ? [] : [...view.matchAll(OPAQUE)];
  if (hits.length && a !== "allow" && a === b) ruleHitsAlready[a] = (ruleHitsAlready[a] ?? 0) + 1;
  if (a === b) continue;
  t.changed++;
  const key = `${x.toolName} ${a}>${b}`;
  transitions.set(key, (transitions.get(key) ?? 0) + 1);
  if (a === "allow" && b === "ask") {
    const shas = [];
    for (const m of hits) {
      const prefix = m[1];
      const value = m[0].slice(prefix.length);
      const name = prefix.replace(/=.*$/s, "");
      const id = sha8(value);
      shas.push(id);
      const start = m.index + prefix.length;
      const d = values.get(id) ?? { sha: id, name: {}, len: value.length, cls: cls(value), flags: flags(value), head3: value.slice(0, 3), heuristic: heuristic(value), quoted: /["']$/.test(prefix), calls: 0, agents: {}, first: x.ts.slice(0, 10), approx: 0, ctx: context(view, start, start + value.length, value) };
      d.name[name] = (d.name[name] ?? 0) + 1;
      d.calls++;
      d.agents[x.agent] = (d.agents[x.agent] ?? 0) + 1;
      if (x.approx) d.approx++;
      values.set(id, d);
    }
    flips.push({ eventId: x.eventId, ts: x.ts, approx: x.approx, shas: [...new Set(shas)] });
  }
}
const ms = performance.now() - t0;

// Self-test: the candidate must ask on a runtime-built token under `K="…"` (no literal in this file).
{
  let s = 1234567;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s; };
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const tok = "aZ9" + Array.from({ length: 37 }, () => abc[rnd() % abc.length]).join("");
  const st = (p, mod) => mod.decide(p, "Bash", { command: `K="${tok}"; ssh h "curl -s -H \\"x: $K\\" https://x.test"` }, undefined, "claude-code", undefined, NOW).action;
  console.log(`self-test: current ${st(current, base)}, candidate ${st(candidate, cand)} (candidate must be ask)`);
}

// Every Bash command in the corpus the pattern matches, replayed or not (a call the gate never
// saw, or whose input could not be paired, is not a flip — but it says what the rule would meet).
{
  const replayed = new Map(inputs.filter((x) => x.toolName === "Bash").map((x) => [x.eventId, x]));
  const seen = new Map();
  for (const e of events) {
    if (e.toolName !== "Bash" || !e.payload) continue;
    let cmd = null;
    try {
      const p = JSON.parse(e.payload);
      cmd = e.eventType === "GateDecision" ? null : typeof p.tool_input?.command === "string" ? p.tool_input.command : null;
    } catch { /* truncated */ }
    if (cmd === null) continue;
    const view = field === "command_raw" ? cmd : (cand.normaliseInput({ command: cmd })[field] ?? "");
    const ms = [...view.matchAll(OPAQUE)];
    if (!ms.length) continue;
    const a = base.decide(current, "Bash", { command: cmd }, undefined, e.agent, undefined, NOW).action;
    const b = cand.decide(candidate, "Bash", { command: cmd }, undefined, e.agent, undefined, NOW).action;
    for (const m of ms) {
      const value = m[0].slice(m[1].length);
      const id = sha8(value);
      const d = seen.get(id) ?? { sha: id, name: m[1].replace(/=.*$/s, ""), len: value.length, cls: cls(value), flags: flags(value), head3: value.slice(0, 3), heuristic: heuristic(value), events: 0, gated: 0, decisions: {}, ctx: context(view, m.index + m[1].length, m.index + m[0].length, value) };
      d.events++;
      if (replayed.has(e.id)) d.gated++;
      d.decisions[`${a}>${b}`] = (d.decisions[`${a}>${b}`] ?? 0) + 1;
      seen.set(id, d);
    }
  }
  console.log(`\nEvery Bash tool input in the corpus (PostToolUse/Failure, gated or not) where the pattern matches the ${field} view: ${seen.size} distinct value(s); decisions current>candidate per event:`);
  for (const d of seen.values()) {
    const v = verdicts.bySha?.[d.sha]?.v ?? "?";
    console.log(`  ${d.sha} ${v.padEnd(7)} name=${d.name} len=${d.len} cls=${d.cls} ${d.flags} head=${JSON.stringify(d.head3)} ${d.heuristic} events=${d.events} gated=${d.gated} ${JSON.stringify(d.decisions)}`);
    if (d.ctx) console.log(`      ${d.ctx}`);
  }
}

// ── report ───────────────────────────────────────────────────────────────────────────────────
console.log(`corpus: ${events.length} gate/tool events (ids ≤ ${top.top}${days ? `, last ${days} d` : ""}, ${top.lo} … ${top.hi}), sealed ${sealed}; replay inputs ${inputs.length}, skipped ${skipped}; ${(ms / 1000).toFixed(1)} s`);
console.log(`current: ${basePath === here ? "this checkout" : basePath}; candidate: ${emulate ? `emulated rule on ${field}` : "this checkout's built-ins"}`);
console.log("\nreplayed by tool (calls / rebuilt from summary / decided differently):");
for (const [tool, t] of [...byTool].sort((p, q) => q[1].n - p[1].n)) console.log(`  ${tool.padEnd(28)} ${String(t.n).padStart(6)} ${String(t.approx).padStart(6)} ${String(t.changed).padStart(6)}`);
console.log("\ntransitions:");
for (const [k, n] of transitions) console.log(`  ${k.padEnd(28)} ${n}`);
console.log(`\nBash calls the rule matches that are already ask/deny (no change): ${JSON.stringify(ruleHitsAlready)}`);
console.log(`\nallow→ask flips: ${flips.length} call(s), ${values.size} distinct matched value(s)`);
for (const d of [...values.values()].sort((p, q) => q.calls - p.calls)) {
  const v = verdicts.bySha?.[d.sha]?.v ?? "?";
  console.log(`  ${d.sha} ${v.padEnd(7)} names=${JSON.stringify(d.name)} len=${d.len} cls=${d.cls} ${d.flags} head=${JSON.stringify(d.head3)} ${d.heuristic} quoted=${d.quoted} calls=${d.calls} approx=${d.approx} first=${d.first} agents=${JSON.stringify(d.agents)}`);
  if (d.ctx) console.log(`      ${d.ctx}`);
}
if (verdictFile) {
  const tally = {};
  for (const d of values.values()) { const v = verdicts.bySha?.[d.sha]?.v ?? "unjudged"; tally[v] = (tally[v] ?? 0) + 1; }
  const callTally = {};
  for (const f of flips) {
    const vs = f.shas.map((s) => verdicts.bySha?.[s]?.v ?? "unjudged");
    const v = vs.includes("TP") ? "TP" : vs.includes("unsure") ? "unsure" : vs.includes("unjudged") ? "unjudged" : "FP";
    callTally[v] = (callTally[v] ?? 0) + 1;
  }
  console.log(`\nverdicts — distinct values: ${JSON.stringify(tally)}; calls (worst value per call): ${JSON.stringify(callTally)}`);
}
