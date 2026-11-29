/**
 * When did the home policy change, and what did the change do (S-017)?
 *
 * The gate reads `policy.json` on every call, but nothing said when the file it read became
 * what it is. `observePolicy` runs beside the gate: one `stat` per call, and only when the
 * file's size or mtime moved does it hash the bytes. A new hash leaves one `PolicyChanged`
 * receipt with both hashes, the file's own mtime (when the edit happened, not when the gate
 * noticed) and the change named in the gate's terms — `policyChanges` from sync-policy.ts,
 * the same reading synced policies get, so there is one definition of "loosened".
 *
 * What was last seen lives in `$OPENGATE_HOME/policy-seen.json` (a cache, not a receipt: lose
 * it and the next call records a fresh `first` baseline). Observing is fail-open — a receipt
 * that cannot be written never reaches the decision.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Ledger } from "./ledger.ts";
import { policyPath } from "./policy.ts";
import { redact } from "./redact.ts";
import {
  EMPTY_PROJECTION, changeSummary, loadSnapshot, policyChanges, projectionHash, projectionOfText, saveSnapshot, writeFileAtomic,
  type PolicyChanges, type PolicyProjection,
} from "./sync-policy.ts";

const SEEN_FILE = "policy-seen.json";

type Seen = { mtimeMs: number | null; size: number | null; hash: string; projection: PolicyProjection | null; hosts?: string[] };
type SeenFile = { v: 2; files: Record<string, Seen> };

/** Who/what wrote the file, when the writer is known. A write nobody announced is found by hash and called out-of-band. */
export type ObserveOpts = { via?: string; actor?: string; projectDir?: string };

export type PolicyChange = {
  id: number;
  ts: string;
  from: string | null;
  to: string;
  changedAt: string;
  first: boolean;
  absent: boolean;
  unreadable: boolean;
  loosened: string[];
  tightened: string[];
  other: string[];
  path?: string;
  via?: string;
  actor?: string;
  scope?: string;
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function readSeenFile(path: string): SeenFile {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (v.v === 2 && v.files && typeof v.files === "object") return { v: 2, files: v.files as Record<string, Seen> };
    // The first format (S-017): one entry, for the user policy, with a 12-character hash.
    if (typeof v.hash === "string") return { v: 2, files: { "": { mtimeMs: (v.mtimeMs as number) ?? null, size: (v.size as number) ?? null, hash: v.hash, projection: (v.projection as PolicyProjection) ?? null } } };
  } catch { /* none yet */ }
  return { v: 2, files: {} };
}

const hostsOf = (text: string): string[] => {
  try {
    const raw = JSON.parse(text) as { allowHosts?: unknown };
    return Array.isArray(raw.allowHosts) ? raw.allowHosts.filter((h): h is string => typeof h === "string") : [];
  } catch { return []; }
};

/** allowHosts is not synced (it names this machine's egress), so policyChanges does not see it: diff it here. */
function hostChanges(before: string[], after: string[]): Pick<PolicyChanges, "loosened" | "tightened"> {
  const b = new Set(before);
  const a = new Set(after);
  const added = after.filter((h) => !b.has(h));
  const removed = before.filter((h) => !a.has(h));
  const names = (l: string[]): string => redact(l.slice(0, 3).join(", ")) + (l.length > 3 ? ", …" : "");
  return {
    loosened: added.length ? [`allowHosts +${added.length} (${names(added)})`] : [],
    tightened: removed.length ? [`allowHosts -${removed.length} (${names(removed)})`] : [],
  };
}

function summaryOf(p: { first?: boolean; absent?: boolean; unreadable?: boolean; loosened: string[]; tightened: string[]; other: string[] }): string {
  const parts: string[] = [];
  if (p.first) parts.push("first seen");
  if (p.absent) parts.push("file removed (built-in defaults)");
  if (p.unreadable) parts.push("file unreadable (built-in defaults)");
  if (p.loosened.length) parts.push(`loosened: ${changeSummary(p.loosened, 300)}`);
  if (p.tightened.length) parts.push(`tightened: ${changeSummary(p.tightened, 300)}`);
  if (p.other.length) parts.push(`other: ${changeSummary(p.other, 300)}`);
  return parts.length ? parts.join("; ") : "no rule-level change (local-only keys or formatting)";
}

type Target = { path: string; scope: "user" | "project"; key: string };

/** What the ledger last said about a file — the reference when the seen-cache is gone. */
function lastReceipt(ledger: Pick<Ledger, "ofTypeAfter">, t: Target): { hash: string | null; absent: boolean; proj: string | null } | null {
  const all = ledger.ofTypeAfter("PolicyChanged", 0);
  for (let i = all.length - 1; i >= 0; i--) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(all[i]!.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    const path = typeof p.path === "string" ? p.path : null;
    if (path === null ? t.scope !== "user" : path !== t.path) continue;
    const absent = p.absent === true;
    const hash = typeof p.after_sha256 === "string" ? p.after_sha256 : typeof p.to === "string" && p.to !== "absent" ? p.to : null;
    return { hash, absent, proj: typeof p.after_proj === "string" ? p.after_proj : null };
  }
  return null;
}

/**
 * Leave a `PolicyChanged` receipt for every policy file (home, and the project's when `projectDir` is given)
 * whose bytes are not the ones last seen. One `stat` per file per call; the bytes are hashed only when size or
 * mtime moved. `via`/`actor` name a writer that announced itself (a CLI verb); without them the change was
 * found by hash — an out-of-band edit. Never throws.
 */
export function observePolicy(ledger: Pick<Ledger, "append"> & Partial<Pick<Ledger, "ofTypeAfter">>, home: string, now: number = Date.now(), opts: ObserveOpts = {}): void {
  try {
    const userPath = policyPath(home);
    const targets: Target[] = [{ path: userPath, scope: "user", key: userPath }];
    if (opts.projectDir) {
      const projectPath = join(opts.projectDir, ".opengate", "policy.json");
      if (resolve(projectPath) !== resolve(userPath)) targets.push({ path: projectPath, scope: "project", key: projectPath });
    }
    const seenPath = join(home, SEEN_FILE);
    const file = readSeenFile(seenPath);
    // A first-format cache belongs to the user policy.
    if (file.files[""] && !file.files[userPath]) { file.files[userPath] = file.files[""]!; }
    delete file.files[""];
    let dirty = false;
    for (const t of targets) {
      try { dirty = observeOne(ledger, home, now, opts, t, file) || dirty; } catch { /* one file's failure never hides the next */ }
    }
    if (dirty) writeFileAtomic(seenPath, JSON.stringify(file));
  } catch {
    /* fail-open: the gate decides whether or not this receipt was written */
  }
}

function observeOne(ledger: Pick<Ledger, "append"> & Partial<Pick<Ledger, "ofTypeAfter">>, home: string, now: number, opts: ObserveOpts, t: Target, file: SeenFile): boolean {
  let stat: { mtimeMs: number; size: number } | null = null;
  try { stat = statSync(t.path); } catch { stat = null; }
  let seen: Seen | null = file.files[t.key] ?? null;
  const mtimeMs = stat ? stat.mtimeMs : null;
  const size = stat ? stat.size : null;
  // A project that never had a policy is not news: no file, nothing seen, nothing to say.
  if (!seen && !stat && t.scope === "project") return false;
  if (seen && seen.mtimeMs === mtimeMs && seen.size === size) return false;

  const text = stat ? readFileSync(t.path, "utf8") : "";
  const full = stat ? sha256(text) : null;
  const hash = full ?? "absent";
  const projection = stat ? projectionOfText(text) : EMPTY_PROJECTION;
  const hosts = stat ? hostsOf(text) : [];

  // The seen-cache is a cache: without it the last receipt is the reference, so losing it forges no baseline.
  let before: { hash: string | null; projection: PolicyProjection | null; hosts: string[] } | null = null;
  if (seen) before = { hash: seen.hash === "absent" ? null : seen.hash, projection: seen.projection, hosts: seen.hosts ?? [] };
  else if (ledger.ofTypeAfter) {
    const last = lastReceipt(ledger as Pick<Ledger, "ofTypeAfter">, t);
    if (last) before = { hash: last.absent ? null : last.hash, projection: last.proj ? loadSnapshot(home, last.proj) : null, hosts: [] };
  }
  const same = (a: string | null): boolean => (a === null ? full === null : full !== null && full.startsWith(a));
  const next: Seen = { mtimeMs, size, hash, projection: projection ?? seen?.projection ?? before?.projection ?? null, hosts };
  if (before && same(before.hash)) { file.files[t.key] = next; return true; }

  const beforeProj = before?.projection ?? null;
  const changes: PolicyChanges = { loosened: [], tightened: [], other: [] };
  if (projection !== null && beforeProj) Object.assign(changes, policyChanges(beforeProj, projection));
  if (before && projection !== null) {
    const h = hostChanges(before.hosts, hosts);
    changes.loosened.push(...h.loosened);
    changes.tightened.push(...h.tightened);
  }
  const payload: Record<string, unknown> = {
    path: t.path,
    scope: t.scope,
    before_sha256: before ? before.hash : null,
    after_sha256: full,
    from: before?.hash ? before.hash.slice(0, 12) : null,
    to: full ? full.slice(0, 12) : "absent",
    changedAt: new Date(mtimeMs ?? now).toISOString(),
    actor: opts.actor ?? "unknown",
    via: opts.via ?? "out-of-band",
    ...changes,
  };
  if (!before) payload.first = true;
  if (!stat) payload.absent = true;
  if (projection === null) payload.unreadable = true;
  payload.diff_summary = summaryOf({ first: !before, absent: !stat, unreadable: projection === null, ...changes });
  try {
    if (beforeProj) payload.before_proj = saveSnapshot(home, beforeProj);
    const after = projection ?? next.projection;
    if (projection) payload.after_proj = saveSnapshot(home, projection);
    else if (after) payload.after_proj = projectionHash(after);
  } catch { /* snapshots only feed `policy diff`; the receipt matters more */ }
  ledger.append({ agent: "opengate", sessionId: "gate", eventType: "PolicyChanged", cwd: null, payload });
  // Only after the receipt: a failed append is retried on the next call instead of lost.
  file.files[t.key] = next;
  return true;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Every `PolicyChanged` receipt, oldest first. */
export function policyTimeline(ledger: Pick<Ledger, "ofTypeAfter">): PolicyChange[] {
  return ledger.ofTypeAfter("PolicyChanged", 0).map((e) => {
    let p: Record<string, unknown> = {};
    try { p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>; } catch { /* sealed or truncated: hashes unknown */ }
    return {
      id: e.id,
      ts: e.ts,
      from: typeof p.from === "string" ? p.from : null,
      to: typeof p.to === "string" ? p.to : "?",
      changedAt: typeof p.changedAt === "string" ? p.changedAt : e.ts,
      first: p.first === true,
      absent: p.absent === true,
      unreadable: p.unreadable === true,
      loosened: strings(p.loosened),
      tightened: strings(p.tightened),
      other: strings(p.other),
      ...(typeof p.path === "string" ? { path: p.path } : {}),
      ...(typeof p.via === "string" ? { via: p.via } : {}),
      ...(typeof p.actor === "string" ? { actor: p.actor } : {}),
      ...(typeof p.scope === "string" ? { scope: p.scope } : {}),
    };
  });
}

/** `opengate policy log`: one line per change, the change named; every string through `redact`. */
export function renderPolicyLog(changes: readonly PolicyChange[]): string {
  if (!changes.length) return "No policy changes recorded yet (the gate records one on its next call).";
  const lines = changes.map((c) => {
    const when = c.changedAt.slice(0, 16).replace("T", " ");
    const head = c.first ? `first seen ${c.to}` : `${c.from ?? "?"} → ${c.to}`;
    const what: string[] = [];
    if (c.absent) what.push("file removed (built-in defaults)");
    if (c.unreadable) what.push("file unreadable (built-in defaults)");
    if (c.loosened.length) what.push(`loosened: ${changeSummary(c.loosened)}`);
    if (c.tightened.length) what.push(`tightened: ${changeSummary(c.tightened)}`);
    if (c.other.length) what.push(`other: ${changeSummary(c.other)}`);
    if (!c.first && !what.length) what.push("no rule-level change (local-only keys or formatting)");
    return `#${c.id}  ${when}  ${c.scope === "project" ? "[project] " : ""}${head}${what.length ? `  — ${what.join("; ")}` : ""}`;
  });
  return lines.join("\n");
}

/**
 * `opengate policy diff --since <id>`: every PolicyChanged receipt after `since`, and per file the net change from
 * the first receipt's "before" to the last one's "after" (from the content-addressed projection snapshots).
 */
export function policyDiff(ledger: Pick<Ledger, "ofTypeAfter">, home: string, since: number): string {
  const rows = ledger.ofTypeAfter("PolicyChanged", since).filter((e) => e.id > since).map((e) => {
    let p: Record<string, unknown> = {};
    try { p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>; } catch { /* sealed or truncated */ }
    return { id: e.id, ts: e.ts, p };
  });
  if (!rows.length) return `No policy changes after #${since}.`;
  const str = (v: unknown, d = "?"): string => (typeof v === "string" ? v : d);
  const lines = [`${rows.length} change(s) since #${since}:`];
  for (const r of rows) {
    const when = str(r.p.changedAt, r.ts).slice(0, 16).replace("T", " ");
    const b = typeof r.p.before_sha256 === "string" ? r.p.before_sha256.slice(0, 8) : "-";
    const a = typeof r.p.after_sha256 === "string" ? r.p.after_sha256.slice(0, 8) : "absent";
    lines.push(redact(`#${r.id}  ${when}  ${str(r.p.path, "policy.json")}  ${b} → ${a}  by ${str(r.p.actor, "?")} via ${str(r.p.via, "?")}  — ${str(r.p.diff_summary, "(no summary)")}`));
  }
  const byPath = new Map<string, typeof rows>();
  for (const r of rows) byPath.set(str(r.p.path, ""), [...(byPath.get(str(r.p.path, "")) ?? []), r]);
  for (const [path, list] of byPath) {
    const beforeProj = list[0]!.p.before_proj;
    const afterProj = list.at(-1)!.p.after_proj;
    const b = typeof beforeProj === "string" ? loadSnapshot(home, beforeProj) : null;
    const a = typeof afterProj === "string" ? loadSnapshot(home, afterProj) : null;
    if (!b || !a) { lines.push(redact(`net ${path || "policy.json"}: not available (no snapshot of the starting policy)`)); continue; }
    const net = policyChanges(b, a);
    lines.push(redact(`net ${path || "policy.json"}: ${summaryOf({ ...net })}`));
  }
  return lines.join("\n");
}
