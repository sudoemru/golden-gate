/**
 * The policy layer (sync S3, plan §5.8, operator decision D6): the home policy
 * file travels between devices, tightening and loosening alike — and a
 * loosening is never silent.
 *
 * What travels is a PROJECTION of the file: the keys that decide what the gate
 * does and who is asked (SYNCED_POLICY_KEYS), after the gate's own reading
 * rules (`parsePolicyText`). Everything else stays on its device: runner lanes,
 * quota probes, `ssh`, MCP/ACP commands and the Cedar source path name
 * binaries, hosts and files of ONE machine — copied to another they would not
 * work, and taken from a peer they would let it choose what this machine runs.
 * For the same reason `embed.host` (an address facts are sent to) and the
 * `keyEnv` of judge/rerank/factGrade (which of this machine's secrets is sent
 * to a provider) never travel either: "addresses, argv and secret names never
 * travel".
 *
 * This module is pure apart from the file helpers at the bottom: the engine
 * glue (records, receipts, state) lives in sync-layers.ts.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { builtinCopies, parseExpires, parsePolicyText, RANK, type Action, type Rule } from "./policy.ts";
import { redact } from "./redact.ts";

export const SYNCED_POLICY_KEYS = [
  "version", "default", "rules", "extends", "approver", "approverWhen", "approvers",
  "checkpoints", "outbound", "toolManifestChange", "judge", "rerank", "embed", "factGrade",
  // Time-limited allows (`opengate policy allow`). A peer from before this key rejects the projection whole
  // ("never travels") instead of dropping the key — so an old reader can neither lose the expiry nor read it as forever.
  "timedAllows",
] as const;
const SYNCED = new Set<string>(SYNCED_POLICY_KEYS);
/** Fields inside a synced key that name an address or a secret of this machine: never sent, never taken. */
const LOCAL_SUBFIELDS: Record<string, readonly string[]> = { embed: ["host"], judge: ["keyEnv"], rerank: ["keyEnv"], factGrade: ["keyEnv"] };

export type PolicyProjection = Record<string, unknown> & { version: 1; default: Action; rules: Rule[] };

/** No file at all. The built-ins run beneath every file and the built-in default is allow, so this decides exactly like a missing file. */
export const EMPTY_PROJECTION: PolicyProjection = { version: 1, default: "allow", rules: [] };

/** JSON with sorted keys at every depth: the hash must not depend on how an editor ordered the file. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const projectionHash = (projection: PolicyProjection): string => createHash("sha256").update(canonicalJson(projection)).digest("hex");

function pick(policy: Record<string, unknown>): PolicyProjection {
  const out: Record<string, unknown> = {};
  for (const key of SYNCED_POLICY_KEYS) if (policy[key] !== undefined) out[key] = policy[key];
  for (const [key, fields] of Object.entries(LOCAL_SUBFIELDS)) {
    const value = out[key];
    if (!value || typeof value !== "object") continue;
    const copy = { ...(value as Record<string, unknown>) };
    for (const field of fields) delete copy[field];
    out[key] = copy;
  }
  out.version = 1;
  return out as PolicyProjection;
}

/** The synced part of a policy file's text, read exactly as the gate reads it; null when the gate could not read it. */
export function projectionOfText(text: string): PolicyProjection | null {
  const policy = parsePolicyText(text);
  return policy ? pick(policy as unknown as Record<string, unknown>) : null;
}

function compiles(pattern: unknown): boolean {
  if (typeof pattern !== "string") return false;
  try { new RegExp(pattern.startsWith("(?i)") ? pattern.slice(4) : pattern, pattern.startsWith("(?i)") ? "i" : ""); return true; } catch { return false; }
}

/**
 * Why a projection that arrived from a peer must not be written, or null.
 * Stricter than the gate on purpose: the gate drops a broken rule and keeps
 * going, but a file that only half survives its reading rules is not the
 * file its sender meant — it is refused whole and the current file stays.
 */
export function projectionProblem(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "the policy is not an object";
  const p = value as Record<string, unknown>;
  for (const key of Object.keys(p)) if (!SYNCED.has(key)) return `key "${redact(key).slice(0, 40)}" never travels between devices`;
  for (const [key, fields] of Object.entries(LOCAL_SUBFIELDS)) {
    for (const field of fields) if (obj(p[key])?.[field] !== undefined) return `${key}.${field} never travels between devices`;
  }
  if (!Array.isArray(p.rules)) return "the policy has no rules list";
  if (p.timedAllows !== undefined && !Array.isArray(p.timedAllows)) return "timedAllows is not a list";
  for (const [list, label] of [[p.rules, "rule"], [p.timedAllows ?? [], "timed allow"]] as const) {
    for (const [i, rule] of (list as unknown[]).entries()) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) return `${label} ${i + 1} is not an object`;
      const r = rule as Record<string, unknown>;
      if (typeof r.tool !== "string" || !r.tool) return `${label} ${i + 1} has no tool`;
      if (typeof r.action !== "string" || !Object.hasOwn(RANK, r.action)) return `${label} ${i + 1} has an unknown action`;
      for (const field of ["argMatches", "fileMatches"] as const) {
        if (r[field] === undefined) continue;
        if (!r[field] || typeof r[field] !== "object" || Array.isArray(r[field])) return `${label} ${i + 1} ${field} is not a map`;
        for (const pattern of Object.values(r[field] as Record<string, unknown>)) if (!compiles(pattern)) return `${label} ${i + 1} has a pattern that does not compile`;
      }
    }
  }
  let reread: PolicyProjection | null;
  try { reread = projectionOfText(JSON.stringify(p)); } catch { reread = null; }
  if (!reread) return "the gate would not read this policy (it would fall back to the built-in default)";
  // Everything the gate's reading rules drop or default must already be gone:
  // a sender publishes the projection of a file the gate read, so an honest op is a fixed point.
  if (canonicalJson(reread) !== canonicalJson(pick(p))) return "the gate's reading rules would change this policy (a part of it would be dropped or defaulted)";
  return null;
}

/** A synced projection on top of this device's own keys: synced keys come from the projection, the rest from the local file. */
export function mergeLocal(projection: PolicyProjection, localRaw: Record<string, unknown> | null): Record<string, unknown> {
  const out: Record<string, unknown> = { ...projection };
  for (const [key, value] of Object.entries(localRaw ?? {})) if (!SYNCED.has(key)) out[key] = value;
  for (const [key, fields] of Object.entries(LOCAL_SUBFIELDS)) {
    const theirs = out[key];
    const mine = obj(localRaw?.[key]) ?? {};
    if (!theirs || typeof theirs !== "object") continue;
    const merged = { ...(theirs as Record<string, unknown>) };
    for (const field of fields) {
      delete merged[field];
      if ((mine as Record<string, unknown>)[field] !== undefined) merged[field] = (mine as Record<string, unknown>)[field];
    }
    out[key] = merged;
  }
  return out;
}

// --- what a change does ------------------------------------------------------

export type PolicyChanges = { loosened: string[]; tightened: string[]; other: string[] };

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const rankOf = (action: unknown): number => (typeof action === "string" && Object.hasOwn(RANK, action) ? RANK[action as Action] : 0);
/** A rule without its verdict: two rules with the same identity match the same calls. */
const identity = (rule: unknown): string => {
  if (!rule || typeof rule !== "object") return canonicalJson(rule);
  const { action: _action, reason: _reason, ...rest } = rule as Record<string, unknown>;
  return canonicalJson(rest);
};
const ruleName = (rule: unknown): string => {
  const r = (rule ?? {}) as Record<string, unknown>;
  return typeof r.reason === "string" && r.reason ? redact(r.reason).slice(0, 60) : `${String(r.tool ?? "?")} ${String(r.action ?? "?")} rule`;
};
const obj = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

/**
 * What going from `before` to `after` does, in the gate's own terms (RANK:
 * allow < route < ask < deny). Loosening is defined conservatively — when a
 * change MAY open a call, it is named:
 *  - `default` moved toward allow;
 *  - an ask/deny/route rule removed, an allow rule added, a rule's action
 *    weakened (deny → ask → allow), or kept rules reordered (an allow may now
 *    shadow a deny);
 *  - `extends: "none"` added (the built-in rules stop running);
 *  - an approver scope removed or changed, a remote approver added (asks there
 *    can now be approved from a chat instead of being denied), `approver` or
 *    `approverWhen` changed;
 *  - the judge no longer enforcing, enforcing on fewer tools or at a higher
 *    threshold, or sending calls off this machine (`jev`); rerank/factGrade
 *    newly sending facts off this machine;
 *  - `outbound: "strict"` switched off, `checkpoints: "off"` switched on,
 *    `toolManifestChange` weakened (absent counts as `ask`).
 * The reverse of each is a tightening; anything else is listed as other.
 */
export function policyChanges(before: PolicyProjection, after: PolicyProjection): PolicyChanges {
  const loosened: string[] = [];
  const tightened: string[] = [];
  const other: string[] = [];
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;

  if (b.default !== a.default) (rankOf(a.default) < rankOf(b.default) ? loosened : tightened).push(`default ${String(b.default)} → ${String(a.default)}`);
  if (b.extends !== "none" && a.extends === "none") loosened.push('built-in rules switched off (extends: "none")');
  if (b.extends === "none" && a.extends !== "none") tightened.push("built-in rules switched back on");

  // Rules: paired by identity, in order, so a duplicate pairs with its own copy.
  const beforeRules = Array.isArray(b.rules) ? b.rules as unknown[] : [];
  const afterRules = Array.isArray(a.rules) ? a.rules as unknown[] : [];
  const pool = new Map<string, number[]>();
  afterRules.forEach((rule, i) => { const k = identity(rule); pool.set(k, [...(pool.get(k) ?? []), i]); });
  const pairs: Array<{ from: number; to: number }> = [];
  const removed: unknown[] = [];
  // A current built-in copy whose removal cannot change a verdict (`builtinCopies`,
  // what `opengate policy prune` removes) is not a loosening: the built-in still
  // decides beneath the file — unless the new file switches the built-ins off.
  const harmless = new Set(a.extends === "none" ? [] : builtinCopies(beforeRules as Rule[]).filter((c) => c.kind === "current" && c.removable).map((c) => c.index));
  let pruned = 0;
  beforeRules.forEach((rule, i) => {
    const slots = pool.get(identity(rule));
    if (slots?.length) pairs.push({ from: i, to: slots.shift()! });
    else if (harmless.has(i)) pruned++;
    else removed.push(rule);
  });
  const added = afterRules.filter((_, i) => !pairs.some((p) => p.to === i));
  const weakened: string[] = [];
  const strengthened: string[] = [];
  for (const { from, to } of pairs) {
    const was = rankOf((beforeRules[from] as Rule).action);
    const now = rankOf((afterRules[to] as Rule).action);
    if (now < was) weakened.push(`${ruleName(beforeRules[from])} ${String((beforeRules[from] as Rule).action)} → ${String((afterRules[to] as Rule).action)}`);
    if (now > was) strengthened.push(`${ruleName(beforeRules[from])} ${String((beforeRules[from] as Rule).action)} → ${String((afterRules[to] as Rule).action)}`);
  }
  const removedStrict = removed.filter((r) => rankOf((r as Rule)?.action) > RANK.allow).length;
  const removedAllow = removed.length - removedStrict;
  const addedAllow = added.filter((r) => rankOf((r as Rule)?.action) === RANK.allow).length;
  const addedStrict = added.length - addedAllow;
  if (removedStrict) loosened.push(`${plural(removedStrict, "rule")} removed`);
  if (addedAllow) loosened.push(`${plural(addedAllow, "allow rule")} added`);
  if (weakened.length) loosened.push(`${weakened.slice(0, 2).join("; ")}${weakened.length > 2 ? ` (+${weakened.length - 2} more weakened)` : ""}`);
  const order = [...pairs].sort((p, q) => p.from - q.from).map((p) => p.to);
  if (order.some((to, i) => i > 0 && to < order[i - 1]!)) loosened.push("rules reordered");
  if (removedAllow) tightened.push(`${plural(removedAllow, "allow rule")} removed`);
  if (pruned) other.push(`${plural(pruned, "built-in copy", "built-in copies")} removed (the built-ins still decide beneath)`);
  if (addedStrict) tightened.push(`${plural(addedStrict, "rule")} added`);
  if (strengthened.length) tightened.push(`${strengthened.slice(0, 2).join("; ")}${strengthened.length > 2 ? ` (+${strengthened.length - 2} more strengthened)` : ""}`);

  // Timed allows: a new one, or the same one lasting longer, loosens; the reverse tightens.
  const timedKey = (r: unknown): string => { const { expires: _e, reason: _r, ...rest } = (obj(r) ?? {}) as Record<string, unknown>; return canonicalJson(rest); };
  const timedBefore = Array.isArray(b.timedAllows) ? b.timedAllows as unknown[] : [];
  const timedAfter = Array.isArray(a.timedAllows) ? a.timedAllows as unknown[] : [];
  const poolB = new Map<string, unknown[]>();
  for (const r of timedBefore) poolB.set(timedKey(r), [...(poolB.get(timedKey(r)) ?? []), r]);
  let tNew = 0, tLonger = 0, tShorter = 0;
  for (const r of timedAfter) {
    const mate = poolB.get(timedKey(r))?.shift();
    if (mate === undefined) { tNew++; continue; }
    const was = parseExpires(obj(mate)?.expires) ?? 0;
    const now = parseExpires(obj(r)?.expires) ?? 0;
    if (now > was) tLonger++; else if (now < was) tShorter++;
  }
  const tGone = [...poolB.values()].reduce((n, l) => n + l.length, 0);
  if (tNew) loosened.push(`${plural(tNew, "timed allow")} added`);
  if (tLonger) loosened.push(`${plural(tLonger, "timed allow")} extended`);
  if (tShorter) tightened.push(`${plural(tShorter, "timed allow")} shortened`);
  if (tGone) tightened.push(`${plural(tGone, "timed allow")} removed`);

  // Approvers: who may say yes to an ask.
  const scopes = (p: Record<string, unknown>) => (Array.isArray(p.approvers) ? p.approvers as unknown[] : []).map((s) => canonicalJson(s));
  const was = new Set(scopes(b));
  const now = new Set(scopes(a));
  const gone = [...was].filter((s) => !now.has(s));
  const fresh = [...now].filter((s) => !was.has(s)).map((s) => JSON.parse(s) as { via?: unknown });
  if (gone.length) loosened.push(`${plural(gone.length, "approver scope")} removed or changed`);
  const remote = fresh.filter((s) => s.via !== "none").length;
  if (remote) loosened.push(`${plural(remote, "remote approver")} added (asks there can now be approved from a chat)`);
  if (fresh.length - remote) tightened.push(`${plural(fresh.length - remote, "deny-only approver scope")} added`);
  if (b.approver !== a.approver) loosened.push(`approver ${String(b.approver ?? "auto")} → ${String(a.approver ?? "auto")}`);
  if (b.approverWhen !== a.approverWhen) loosened.push(`approverWhen ${String(b.approverWhen ?? "no-dialog")} → ${String(a.approverWhen ?? "no-dialog")}`);

  // The judge: an extra check on allow, and a data flow.
  const bj = obj(b.judge);
  const aj = obj(a.judge);
  const judgeBefore = loosened.length + tightened.length;
  if (bj?.mode === "enforce" && aj?.mode !== "enforce") loosened.push(aj ? "judge no longer enforces (shadow)" : "judge removed");
  if (aj?.mode === "enforce" && bj?.mode !== "enforce") tightened.push("judge enforces");
  if (aj?.provider === "jev" && bj?.provider !== "jev") loosened.push("judge sends calls off this machine (jev)");
  if (bj?.mode === "enforce" && aj?.mode === "enforce") {
    if (Number(aj.escalateAt ?? 0.9) > Number(bj.escalateAt ?? 0.9)) loosened.push("judge escalates less often (higher threshold)");
    if (Number(aj.escalateAt ?? 0.9) < Number(bj.escalateAt ?? 0.9)) tightened.push("judge escalates more often (lower threshold)");
    const bt = Array.isArray(bj.tools) ? new Set(bj.tools as string[]) : null;
    const at = Array.isArray(aj.tools) ? new Set(aj.tools as string[]) : null;
    const narrower = at !== null && (bt === null || [...bt].some((t) => !at.has(t)));
    const wider = bt !== null && (at === null || [...at].some((t) => !bt.has(t)));
    if (narrower) loosened.push("judge covers fewer tools");
    else if (wider) tightened.push("judge covers more tools");
  }
  if (loosened.length + tightened.length === judgeBefore && canonicalJson(bj) !== canonicalJson(aj)) other.push("judge settings changed");
  for (const key of ["rerank", "factGrade"] as const) {
    const bk = obj(b[key]);
    const ak = obj(a[key]);
    if (ak?.provider === "jev" && bk?.provider !== "jev") loosened.push(`${key} sends facts off this machine (jev)`);
    else if (canonicalJson(bk) !== canonicalJson(ak)) other.push(`${key} settings changed`);
  }
  if (canonicalJson(b.embed) !== canonicalJson(a.embed)) other.push("embed settings changed");

  if (b.outbound === "strict" && a.outbound !== "strict") loosened.push('outbound "strict" switched off');
  if (b.outbound !== "strict" && a.outbound === "strict") tightened.push('outbound "strict" switched on');
  if (b.checkpoints !== "off" && a.checkpoints === "off") loosened.push("checkpoints switched off");
  if (b.checkpoints === "off" && a.checkpoints !== "off") tightened.push("checkpoints switched back on");
  const tm = (v: unknown) => rankOf(v ?? "ask");
  if (tm(a.toolManifestChange) < tm(b.toolManifestChange)) loosened.push(`toolManifestChange ${String(b.toolManifestChange ?? "ask")} → ${String(a.toolManifestChange)}`);
  if (tm(a.toolManifestChange) > tm(b.toolManifestChange)) tightened.push(`toolManifestChange ${String(b.toolManifestChange ?? "ask")} → ${String(a.toolManifestChange)}`);
  return { loosened, tightened, other };
}

/** One line for a notice: "2 rules removed, default ask → allow". */
export function changeSummary(list: readonly string[], max = 160): string {
  const text = redact(list.join(", "));
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// --- files ---------------------------------------------------------------------

export type LocalPolicy = {
  path: string;
  exists: boolean;
  /** The raw JSON object, when the file parses as one (even if the gate would not read it). */
  raw: Record<string, unknown> | null;
  /** The synced part, or null when the gate cannot read the file. A missing file is EMPTY_PROJECTION. */
  projection: PolicyProjection | null;
  mtime: Date | null;
};

export function readLocalPolicy(path: string): LocalPolicy {
  if (!existsSync(path)) return { path, exists: false, raw: null, projection: EMPTY_PROJECTION, mtime: null };
  let text: string;
  let mtime: Date | null = null;
  try { text = readFileSync(path, "utf8"); mtime = statSync(path).mtime; } catch { return { path, exists: true, raw: null, projection: null, mtime }; }
  let raw: Record<string, unknown> | null = null;
  try { raw = obj(JSON.parse(text)) ?? null; } catch { raw = null; }
  return { path, exists: true, raw, projection: projectionOfText(text), mtime };
}

/**
 * Replace a file so that no reader ever sees half of it: temp file in the same
 * directory, fsync, rename, then the directory. The gate reads the policy on
 * every tool call; a torn read there would fall back to the built-in default.
 */
export function writeFileAtomic(path: string, text: string, mode = 0o600): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "wx", mode);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (err) { try { unlinkSync(tmp); } catch { /* gone */ } throw err; }
  try { const d = openSync(dir, "r"); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* directory fsync is best effort */ }
}

/** Copy the file aside before it is replaced; null when there was nothing to keep. The name never collides. */
export function backupPolicy(path: string, tag: string, now: Date): string | null {
  if (!existsSync(path)) return null;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const safe = tag.replace(/[^a-z0-9-]/gi, "").slice(0, 40);
  let backup = `${path}.bak-sync-${stamp}-${safe}`;
  for (let n = 2; existsSync(backup); n++) backup = `${path}.bak-sync-${stamp}-${safe}-${n}`;
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  return backup;
}

/** Projections seen here, content-addressed, so `gate replay --policy synced` can compare before and after. */
export const snapshotDir = (home: string): string => join(home, "sync", "policy");
export const snapshotPath = (home: string, hash: string): string => join(snapshotDir(home), `${hash}.json`);

export function saveSnapshot(home: string, projection: PolicyProjection): string {
  const hash = projectionHash(projection);
  const path = snapshotPath(home, hash);
  if (!existsSync(path)) writeFileAtomic(path, `${JSON.stringify(projection, null, 2)}\n`);
  return hash;
}

export function loadSnapshot(home: string, hash: string | null): PolicyProjection | null {
  if (hash === null || !/^[a-f0-9]{64}$/.test(hash)) return null;
  try {
    const projection = projectionOfText(readFileSync(snapshotPath(home, hash), "utf8"));
    return projection && projectionHash(projection) === hash ? projection : null;
  } catch { return null; }
}

/** How many snapshots exist (doctor-style visibility; they are tiny). */
export function snapshotCount(home: string): number {
  try { return readdirSync(snapshotDir(home)).filter((name) => name.endsWith(".json")).length; } catch { return 0; }
}
