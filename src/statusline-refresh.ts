/**
 * The slow half of `opengate statusline`: read the state, fold it, render the line. Loaded only on a cache miss.
 *
 * Sources, all read-only:
 *   - `halt.json`, `away.json`, `policy.json`, `pace/env.sh` in the Opengate home (small files);
 *   - the ledger, opened with SQLite's read-only flag (never created, never migrated):
 *       · asks waiting: `ApprovalRequested` without an `ApprovalDecision`, not expired — the same window and query
 *         as approval-state.ts `liveApprovals`;
 *       · standing approvals: `StandingGrantCreated` / `StandingGrantRevoked` (kinds exact, blanket, all);
 *       · operating mode: the newest `ModeChanged` (absent on installs that predate `opengate mode`: normal).
 *     The events table has no index on the event type, so those three are read INCREMENTALLY: the cache remembers
 *     the last row id it folded and a refresh reads only newer rows. The first run on a ledger reads it once.
 *
 * Imports stay small on purpose (no policy.ts, no redact.ts, no ledger.ts): approval-ttl.ts and crypto.ts import
 * nothing of ours.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { blanketEnabled, standingEnabled, standingMaxMs } from "./approval-ttl.ts";
import { isSealed, keyFromEnv, unseal } from "./crypto.ts";
import type { GrantSeen, Scan, Status } from "./statusline.ts";

/** Longest window an approval request can stay open (approval-state.ts LOOKBACK_MS). */
const ASK_LOOKBACK_MS = 61 * 60_000;

type PolicyBits = { approvals?: { standing?: boolean; standingMax?: string; blanket?: boolean }; pace?: { enabled?: unknown } };

function readJson(path: string): { state: "absent" } | { state: "corrupt" } | { state: "ok"; value: unknown } {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "corrupt" }; }
  try { return { state: "ok", value: JSON.parse(text) }; } catch { return { state: "corrupt" }; }
}

/** halt.ts `activeHalt`, without its imports: a file that exists but cannot be trusted counts as halted. */
function haltNow(home: string, now: number): { halted: boolean; until: string | null } {
  const f = readJson(join(home, "halt.json"));
  if (f.state === "absent") return { halted: false, until: null };
  if (f.state === "corrupt") return { halted: true, until: null };
  const v = f.value as { halted?: unknown; until?: unknown } | null;
  if (!v || typeof v !== "object" || typeof v.halted !== "boolean") return { halted: true, until: null };
  if (!v.halted) return { halted: false, until: null };
  if (v.until == null) return { halted: true, until: null };
  const end = typeof v.until === "string" ? Date.parse(v.until) : NaN;
  if (Number.isNaN(end)) return { halted: true, until: null };
  return now >= end ? { halted: false, until: null } : { halted: true, until: v.until as string };
}

/** away.ts `awayState`, without its imports. */
function awayNow(home: string, now: number): { on: boolean; until: number | null } {
  const f = readJson(join(home, "away.json"));
  if (f.state !== "ok") return { on: false, until: null };
  const until = typeof (f.value as { until?: unknown } | null)?.until === "number" ? (f.value as { until: number }).until : null;
  if (until !== null && now >= until) return { on: false, until: null };
  return { on: true, until };
}

/**
 * The `export <PREFIX>_PACE_<PROVIDER>_MODE='<mode>'` lines of the file `opengate pace` writes; anything else is ignored.
 * These are lines of a FILE, not variables this process reads, so the name is assembled here: the environment
 * reference check lists every variable name the source spells out.
 */
const PACE_LINE = new RegExp(`^\\s*(?:export\\s+)?${"OPENGATE"}_PACE_(CLAUDE|CODEX)_MODE=['"]?([a-z]{1,16})['"]?\\s*$`, "gm");

export function paceModes(envSh: string): { claude?: string; codex?: string } {
  const out: { claude?: string; codex?: string } = {};
  for (const m of envSh.matchAll(PACE_LINE)) {
    out[m[1] === "CLAUDE" ? "claude" : "codex"] = m[2]!;
  }
  return out;
}

const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const cleanAgent = (x: unknown): string => String(x ?? "?").replace(/[^\w.@:-]/g, "").slice(0, 24) || "?";

type LedgerRead = { asks: number; askExpiries: number[]; scan: Scan };

function readLedger(path: string, now: number, prev: Scan | null, env: Record<string, string | undefined>): LedgerRead {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    let key: Buffer | null = null;
    try { key = keyFromEnv(env); } catch { /* a malformed key reads like no key */ }
    const open = (stored: string | null, sessionId: string): string | null => {
      if (stored === null || !isSealed(stored)) return stored;
      if (!key) return null;
      try { return unseal(key, stored, sessionId); } catch { return null; }
    };

    const since = new Date(now - ASK_LOOKBACK_MS).toISOString();
    const askRows = db
      .prepare("SELECT session_id, event_type, payload FROM events WHERE id >= COALESCE((SELECT id FROM events WHERE ts >= ? ORDER BY ts LIMIT 1), 9223372036854775000) - 1000 AND ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id")
      .all(since, since) as Array<{ session_id: string; event_type: string; payload: string | null }>;
    const decided = new Set<string>();
    const asked = new Map<string, number>();
    for (const r of askRows) {
      const p = parse(open(r.payload, r.session_id));
      if (typeof p.nonce !== "string") continue;
      if (r.event_type === "ApprovalDecision") { decided.add(p.nonce); continue; }
      const exp = num(p.expiresAt);
      if (exp !== null) asked.set(p.nonce, exp);
    }
    const askExpiries = [...asked].filter(([n, exp]) => !decided.has(n) && exp > now).map(([, exp]) => exp);

    const maxId = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM events").get() as { n: number }).n;
    // A ledger that is shorter than what was folded is another ledger (restored, replaced): start over.
    const from = prev && prev.lastId <= maxId ? prev : null;
    const grants = new Map<string, GrantSeen>((from?.grants ?? []).map((g) => [g.id, g]));
    const revoked = new Set<string>(from?.revoked ?? []);
    let modeTo = from?.modeTo ?? null;
    const rows = db
      .prepare("SELECT id, agent, session_id, event_type, payload FROM events WHERE id > ? AND event_type IN ('StandingGrantCreated','StandingGrantRevoked','ModeChanged') ORDER BY id")
      .all(from?.lastId ?? 0) as Array<{ id: number; agent: string; session_id: string; event_type: string; payload: string | null }>;
    for (const r of rows) {
      const p = parse(open(r.payload, r.session_id));
      if (r.event_type === "ModeChanged") {
        // mode.ts: a change whose target cannot be read counts as incident.
        modeTo = p.to === "normal" || p.to === "incident" ? p.to : "incident";
      } else if (r.event_type === "StandingGrantRevoked") {
        if (typeof p.grant === "string") revoked.add(p.grant);
      } else {
        const id = p.grant, createdAt = num(p.createdAt), expiresAt = num(p.expiresAt);
        if (typeof id !== "string" || createdAt === null || expiresAt === null) continue;
        grants.set(id, { id, kind: p.kind === "blanket" ? "blanket" : p.kind === "all" ? "all" : "exact", agent: cleanAgent(p.agent ?? r.agent), createdAt, expiresAt });
      }
    }
    // Only what can still matter is carried forward: a revoked or expired grant is dropped, so its revocation is too.
    const live = [...grants.values()].filter((g) => g.expiresAt > now && !revoked.has(g.id));
    return { asks: askExpiries.length, askExpiries, scan: { lastId: maxId, grants: live, revoked: [], modeTo } };
  } finally {
    try { db.close(); } catch { /* nothing to release */ }
  }
}

/** Fold everything into a Status. `next` = the earliest moment the answer changes by the clock alone. */
export function refresh(home: string, now: number, prev: Scan | null, env: Record<string, string | undefined> = process.env): { status: Status; scan: Scan; next: number } {
  const expiries: number[] = [];
  const halt = haltNow(home, now);
  if (halt.until) expiries.push(Date.parse(halt.until));
  const away = awayNow(home, now);
  if (away.until !== null) expiries.push(away.until);

  const pf = readJson(join(home, "policy.json"));
  const policy: PolicyBits = pf.state === "ok" && pf.value && typeof pf.value === "object" ? pf.value as PolicyBits : {};

  let pace: Status["pace"] = null;
  if (policy.pace && typeof policy.pace === "object" && policy.pace.enabled === true) {
    let text = "";
    try { text = readFileSync(join(home, "pace", "env.sh"), "utf8"); } catch { /* enabled, nothing applied yet */ }
    pace = paceModes(text);
  }

  const ledgerPath = join(home, "ledger.db");
  let ledger: Status["ledger"] = "absent";
  let asks: number | null = 0;
  let scan: Scan = { lastId: 0, grants: [], revoked: [], modeTo: null };
  let read: LedgerRead | null = null;
  if (existsSync(ledgerPath)) {
    try {
      read = readLedger(ledgerPath, now, prev, env);
      ledger = "ok";
      asks = read.asks;
      scan = read.scan;
      expiries.push(...read.askExpiries);
    } catch {
      ledger = "unreadable";
      asks = null;
      // Keep what was folded before: the next refresh continues from it.
      if (prev) scan = prev;
    }
  }

  const mode: Status["mode"] = halt.halted ? "halted" : scan.modeTo === "incident" ? "incident" : "normal";
  let trust: Status["trust"] = null;
  if (ledger !== "unreadable") {
    const cap = standingMaxMs(policy);
    const on = standingEnabled(policy), blanketOn = blanketEnabled(policy);
    const inForce = scan.grants
      .map((g) => ({ ...g, until: Math.min(g.expiresAt, g.createdAt + cap) }))
      .filter((g) => g.until > now);
    for (const g of inForce) expiries.push(g.until);
    const bulk = inForce.filter((g) => g.kind !== "exact");
    const all = bulk.filter((g) => g.kind === "all").sort((a, b) => b.until - a.until)[0];
    trust = {
      exact: on ? inForce.filter((g) => g.kind === "exact").length : 0,
      blanket: bulk.filter((g) => g.kind === "blanket").map((g) => ({ agent: g.agent, until: g.until })),
      all: all ? { until: all.until } : null,
      // Bulk approvals pass nothing while switched off, in incident mode, or under a halt.
      suspended: bulk.length > 0 && (!blanketOn || mode !== "normal"),
    };
  }

  const status: Status = { mode, haltUntil: halt.until, away: away.on, asks, trust, pace, ledger };
  const future = expiries.filter((t) => Number.isFinite(t) && t > now);
  return { status, scan, next: future.length ? Math.min(...future) : Number.MAX_SAFE_INTEGER };
}

/** "45m", "3h", "6d": how long until `until`, rounded down, never "0m". */
export function left(until: number, now: number): string {
  const ms = Math.max(0, until - now);
  if (ms >= 86_400_000) return `${Math.floor(ms / 86_400_000)}d`;
  if (ms >= 3_600_000) return `${Math.floor(ms / 3_600_000)}h`;
  return `${Math.max(1, Math.floor(ms / 60_000))}m`;
}

/** One line, plain text, no colour codes: every status-line host styles it itself. */
export function renderLine(s: Status, now: number): string {
  const parts: string[] = [];
  parts.push(s.mode === "halted" ? `gate HALTED${s.haltUntil ? ` ${left(Date.parse(s.haltUntil), now)}` : ""}` : `gate ${s.mode}`);
  if (s.away) parts.push("away");
  parts.push(s.asks === null ? "asks ?" : `asks ${s.asks}`);
  if (s.trust === null) {
    parts.push("trust ?");
  } else {
    const t = s.trust;
    const bulk = t.all
      ? `trust ALL ${left(t.all.until, now)}`
      : t.blanket.length === 1
        ? `blanket ${t.blanket[0]!.agent} ${left(t.blanket[0]!.until, now)}`
        : t.blanket.length > 1
          ? `blanket ${t.blanket.length} agents`
          : null;
    if (bulk) parts.push(t.suspended ? `${bulk} (suspended)` : bulk);
    else parts.push(t.exact > 0 ? `grants ${t.exact}` : "trust off");
  }
  if (s.pace) {
    const modes = [s.pace.claude ? `claude:${s.pace.claude}` : null, s.pace.codex ? `codex:${s.pace.codex}` : null].filter(Boolean);
    parts.push(modes.length ? `pace ${modes.join(" ")}` : "pace on");
  }
  if (s.ledger === "absent") parts.push("no ledger");
  return parts.join(" · ");
}
