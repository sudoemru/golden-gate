/**
 * `opengate statusline` — one line for a shell prompt, tmux or Claude Code's status line: the gate's mode, asks
 * waiting for a person, the bulk approvals in force, and the pace mode if pace is configured.
 *
 * THE BUDGET. The line is served from a small cache file; a hit costs four `stat` calls and one read, and this
 * module imports only node:fs / node:path / node:os so that cli.ts can load it without the other ~140 modules.
 * A miss (older than `--max-age`, or one of the watched state files changed) loads statusline-refresh.ts, which
 * reads the ledger READ-ONLY and rewrites the cache. Measured numbers and what they exclude (Node's own start):
 * docs/guides/statusline.md.
 *
 * READ-ONLY, with one exception it names: the cache file `$OPENGATE_HOME/statusline-cache.json` (derived data,
 * 0600, atomic rename; `--no-cache` neither reads nor writes it). Nothing else is written: no receipt, no policy,
 * no ledger row, and the ledger is never created or migrated by this command.
 *
 * DEGRADES, never guesses: a field whose source does not exist on this install (operating mode before
 * `opengate mode`, trust-all before `opengate trust`, pace before `opengate pace`) is simply absent from the line.
 */
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CACHE_FILE = "statusline-cache.json";
export const MAX_AGE_DEFAULT_S = 5;

export type GrantSeen = { id: string; kind: "exact" | "blanket" | "all"; agent: string; createdAt: number; expiresAt: number };

export type Status = {
  /** `halted` (kill switch) outranks `incident` outranks `normal`. */
  mode: "normal" | "incident" | "halted";
  /** ISO end of a timed halt, else null. */
  haltUntil: string | null;
  away: boolean;
  /** Remote approval requests still open. null = the ledger could not be read. */
  asks: number | null;
  /** Standing approvals in force. null = the ledger could not be read. `suspended` = present but passing nothing (incident / halt / switched off). */
  trust: { exact: number; blanket: Array<{ agent: string; until: number }>; all: { until: number } | null; suspended: boolean } | null;
  /** Pace mode per provider; null when pace is not enabled in the home policy (or the install predates it). */
  pace: { claude?: string; codex?: string } | null;
  ledger: "ok" | "absent" | "unreadable";
};

/** What the incremental ledger scan remembers between refreshes, so a refresh reads only rows it has not seen. */
export type Scan = { lastId: number; grants: GrantSeen[]; revoked: string[]; modeTo: string | null };

export type Cache = { v: 1; at: number; validUntil: number; key: string; line: string; status: Status; scan: Scan };

export const opengateHomeDir = (env: Record<string, string | undefined> = process.env): string => env.OPENGATE_HOME ?? join(homedir(), ".opengate");

/** The small state files whose change must show at once, not after `--max-age`. */
const WATCHED = ["halt.json", "away.json", "policy.json", join("pace", "env.sh")];

/** mtime+size of each watched file ("-" when absent): four stats, no reads. */
export function watchKey(home: string): string {
  const parts: string[] = [];
  for (const f of WATCHED) {
    try {
      const s = statSync(join(home, f));
      parts.push(`${s.mtimeMs}:${s.size}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

export function readCache(home: string): Cache | null {
  try {
    const c = JSON.parse(readFileSync(join(home, CACHE_FILE), "utf8")) as Partial<Cache>;
    if (c?.v !== 1 || typeof c.at !== "number" || typeof c.validUntil !== "number" || typeof c.key !== "string" || typeof c.line !== "string" || !c.status || !c.scan) return null;
    return c as Cache;
  } catch {
    return null;
  }
}

/** The cached line if it is still the truth: inside its validity, written by this clock's past, same watched files. */
export function cacheHit(home: string, now: number): Cache | null {
  const c = readCache(home);
  if (!c) return null;
  if (now >= c.validUntil || now < c.at) return null;
  return c.key === watchKey(home) ? c : null;
}

/** Best effort: a home that cannot be written still gets its line. Returns whether the cache was written. */
export function writeCache(home: string, cache: Cache): boolean {
  try {
    // No mkdir: a home that does not exist is not created by a status line.
    const tmp = join(home, `${CACHE_FILE}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    renameSync(tmp, join(home, CACHE_FILE));
    return true;
  } catch {
    return false;
  }
}

export type StatuslineResult = { line: string; status: Status; cache: "hit" | "miss" | "off"; ageMs: number };

export async function statusline(opts: { home?: string; now?: number; maxAgeS?: number; noCache?: boolean; env?: Record<string, string | undefined> } = {}): Promise<StatuslineResult> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? opengateHomeDir(env);
  const now = opts.now ?? Date.now();
  if (!opts.noCache) {
    const hit = cacheHit(home, now);
    if (hit) return { line: hit.line, status: hit.status, cache: "hit", ageMs: now - hit.at };
  }
  // Everything below is the slow path, loaded only now.
  const { refresh, renderLine } = await import("./statusline-refresh.ts");
  const key = watchKey(home);
  const prev = opts.noCache ? null : readCache(home);
  const { status, scan, next } = refresh(home, now, prev?.scan ?? null, env);
  const line = renderLine(status, now);
  if (!opts.noCache) {
    const maxAge = Math.max(0, opts.maxAgeS ?? MAX_AGE_DEFAULT_S) * 1000;
    writeCache(home, { v: 1, at: now, validUntil: Math.min(now + maxAge, next), key, line, status, scan });
  }
  return { line, status, cache: opts.noCache ? "off" : "miss", ageMs: 0 };
}

const USAGE = `Usage: opengate statusline [--json] [--max-age <seconds>] [--no-cache]
  One line: gate mode · asks waiting · bulk approvals in force · pace mode (if configured).
  Served from $OPENGATE_HOME/${CACHE_FILE}; refreshed from the ledger (read-only) when older than
  --max-age (default ${MAX_AGE_DEFAULT_S}) or when halt/away/policy/pace state changes. --no-cache reads and writes no cache.`;

/** The CLI entry (cli.ts loads this module alone). Returns the exit code; a status line never fails its prompt. */
export async function cmdStatusline(args: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
  let json = false, noCache = false, maxAgeS: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--no-cache") noCache = true;
    else if (a === "--help" || a === "-h") { out(USAGE); return 0; }
    else if (a === "--max-age") {
      maxAgeS = Number(args[++i]);
      if (!Number.isFinite(maxAgeS) || maxAgeS < 0 || maxAgeS > 3600) { err(`--max-age takes seconds (0–3600)\n${USAGE}`); return 2; }
    } else { err(`Unknown option ${a}\n${USAGE}`); return 2; }
  }
  try {
    const r = await statusline({ noCache, ...(maxAgeS !== undefined ? { maxAgeS } : {}) });
    out(json ? JSON.stringify({ line: r.line, ...r.status, cache: r.cache, ageMs: r.ageMs }) : r.line);
  } catch {
    // A prompt must not break because its status line could not be computed.
    out(json ? JSON.stringify({ line: "gate ?", error: "status unavailable" }) : "gate ?");
  }
  return 0;
}
