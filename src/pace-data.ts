/**
 * Where pace's numbers come from (docs/pace.md "Data"). Three sources, each named on the snapshot it produced:
 *
 *   codex-log          Codex writes its own rate-limit reading into its session logs (`<CODEX_HOME>/sessions/YYYY/MM/DD/*.jsonl`,
 *                      an `event_msg` whose payload is `token_count` with `rate_limits.primary|secondary`:
 *                      `used_percent`, `window_minutes`, `resets_at`). Read-only, the tail of the newest few files.
 *   claude-statusline  Claude Code hands its status line command `rate_limits.five_hour|seven_day` (`used_percentage`,
 *                      `resets_at`), documented at code.claude.com/docs/en/statusline. Nothing reads it unless the operator
 *                      pipes that JSON to `opengate pace record` from their own status line; no hook input carries it.
 *   manual             `opengate pace set <provider> --used N --resets "tue 03:00"`.
 *
 * Nothing here calls a network endpoint or opens a credentials file. Imports stay light on purpose: `pace record` runs from
 * a status line, so it must not load the ledger.
 */
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider, Snapshot, SnapshotSource, WindowUse } from "./pace.ts";

export function paceHome(home?: string): string {
  return join(home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "pace");
}

export function snapshotsPath(home?: string): string {
  return join(paceHome(home), "snapshots.jsonl");
}

const KEEP_LINES = 3000;
const TRIM_AT_LINES = 6000;

function pct(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1000 ? Math.min(100, v) : null;
}

/** Epoch seconds (what both tools write) → milliseconds; anything that is not a plausible instant is null. */
function epochMs(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  const ms = v < 1e11 ? v * 1000 : v;
  return ms > 1e12 && ms < 1e14 ? ms : null;
}

function validSnapshot(s: unknown): s is Snapshot {
  if (!s || typeof s !== "object") return false;
  const o = s as Snapshot;
  const win = (w: unknown): boolean => w === null || (!!w && typeof w === "object" && typeof (w as WindowUse).usedPct === "number" && ((w as WindowUse).resetAt === null || typeof (w as WindowUse).resetAt === "number"));
  return typeof o.ts === "number" && (o.provider === "claude" || o.provider === "codex")
    && (o.source === "codex-log" || o.source === "claude-statusline" || o.source === "manual") && win(o.weekly) && win(o.fiveHour);
}

export function readSnapshots(home?: string): Snapshot[] {
  let text: string;
  try { text = readFileSync(snapshotsPath(home), "utf8"); } catch { return []; }
  const out: Snapshot[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { const s = JSON.parse(line) as unknown; if (validSnapshot(s)) out.push(s); } catch { /* a torn line is skipped, not fatal */ }
  }
  return out;
}

function same(a: WindowUse | null, b: WindowUse | null): boolean {
  if (!a || !b) return a === b;
  return a.usedPct === b.usedPct && a.resetAt === b.resetAt;
}

/**
 * Append readings, skipping what the file already says: an identical instant from the same source, or the same numbers
 * again within 15 minutes (a status line re-runs on every message). Returns how many were written.
 */
export function addSnapshots(incoming: Snapshot[], home?: string): number {
  if (!incoming.length) return 0;
  const have = readSnapshots(home);
  const last = new Map<string, Snapshot>();
  const seen = new Set<string>();
  for (const s of have) {
    const key = `${s.provider}|${s.source}`;
    seen.add(`${key}|${s.ts}`);
    const l = last.get(key);
    if (!l || s.ts > l.ts) last.set(key, s);
  }
  const lines: string[] = [];
  for (const s of [...incoming].sort((a, b) => a.ts - b.ts)) {
    if (!validSnapshot(s)) continue;
    const key = `${s.provider}|${s.source}`;
    if (seen.has(`${key}|${s.ts}`)) continue;
    const l = last.get(key);
    if (l && s.source !== "manual" && s.ts >= l.ts && s.ts - l.ts < 15 * 60_000 && same(l.weekly, s.weekly) && same(l.fiveHour, s.fiveHour)) continue;
    if (l && s.source !== "manual" && s.ts < l.ts) continue; // older than what is on file: adds nothing
    seen.add(`${key}|${s.ts}`);
    last.set(key, s);
    lines.push(JSON.stringify({ ts: s.ts, provider: s.provider, source: s.source, weekly: s.weekly, fiveHour: s.fiveHour }));
  }
  if (!lines.length) return 0;
  const path = snapshotsPath(home);
  mkdirSync(paceHome(home), { recursive: true, mode: 0o700 });
  if (have.length + lines.length > TRIM_AT_LINES) {
    const kept = [...have.slice(-(KEEP_LINES - lines.length)).map((s) => JSON.stringify(s)), ...lines];
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, kept.join("\n") + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } else {
    appendFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });
  }
  return lines.length;
}

// ───────────────────────────── Codex ─────────────────────────────

type CodexWindow = { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown; resets_in_seconds?: unknown };

function codexWindow(w: unknown, eventMs: number): { use: WindowUse; minutes: number | null } | null {
  if (!w || typeof w !== "object") return null;
  const c = w as CodexWindow;
  const usedPct = pct(c.used_percent);
  if (usedPct === null) return null;
  // Current logs carry an absolute `resets_at` (epoch seconds); older ones a `resets_in_seconds` relative to the event.
  let resetAt = epochMs(c.resets_at);
  if (resetAt === null && typeof c.resets_in_seconds === "number" && Number.isFinite(c.resets_in_seconds) && c.resets_in_seconds >= 0) resetAt = eventMs + c.resets_in_seconds * 1000;
  const minutes = typeof c.window_minutes === "number" && Number.isFinite(c.window_minutes) && c.window_minutes > 0 ? c.window_minutes : null;
  return { use: { usedPct, resetAt }, minutes };
}

/**
 * One parsed line of a Codex session log → a snapshot, or null when the line is not a rate-limit reading for the plan's own
 * limit. Windows are told apart by their length (`window_minutes`), not by which slot they sit in: a day or longer is the
 * weekly window, twelve hours or shorter the short one. Without a length, `primary` is taken as the short window and
 * `secondary` as the weekly one (the order every log on record uses).
 */
export function codexSnapshot(line: unknown): Snapshot | null {
  if (!line || typeof line !== "object") return null;
  const o = line as { timestamp?: unknown; type?: unknown; payload?: { type?: unknown; rate_limits?: unknown } };
  const payload = o.payload;
  if (!payload || typeof payload !== "object" || payload.type !== "token_count") return null;
  const rl = payload.rate_limits as { limit_id?: unknown; primary?: unknown; secondary?: unknown } | null | undefined;
  if (!rl || typeof rl !== "object") return null;
  if (rl.limit_id !== undefined && rl.limit_id !== null && rl.limit_id !== "codex") return null; // another meter (e.g. a per-model limit)
  const ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  if (!Number.isFinite(ts)) return null;
  let weekly: WindowUse | null = null;
  let fiveHour: WindowUse | null = null;
  const slots: Array<[unknown, "short" | "long"]> = [[rl.primary, "short"], [rl.secondary, "long"]];
  for (const [raw, fallback] of slots) {
    const w = codexWindow(raw, ts);
    if (!w) continue;
    const kind = w.minutes === null ? fallback : w.minutes >= 1440 ? "long" : w.minutes <= 720 ? "short" : null;
    if (kind === "long" && !weekly) weekly = w.use;
    else if (kind === "short" && !fiveHour) fiveHour = w.use;
  }
  if (!weekly && !fiveHour) return null;
  return { ts, provider: "codex", source: "codex-log", weekly, fiveHour };
}

export function codexHome(env: Record<string, string | undefined> = process.env): string {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

function newestDirs(dir: string, n: number): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => e.name).sort().reverse().slice(0, n).map((e) => join(dir, e));
  } catch { return []; }
}

const TAIL_BYTES = 256 * 1024;

function tail(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

/**
 * The newest rate-limit reading in each of the most recently written Codex session logs. Read-only; only the last 256 KiB
 * of at most `maxFiles` files from the two newest day directories are opened, and nothing but the numbers above leaves here.
 */
export function readCodexLogs(root: string = codexHome(), maxFiles = 6): Snapshot[] {
  const sessions = join(root, "sessions");
  const files: Array<{ path: string; mtime: number }> = [];
  let days = 0;
  outer: for (const year of newestDirs(sessions, 2)) {
    for (const month of newestDirs(year, 2)) {
      for (const day of newestDirs(month, 3)) {
        try {
          for (const name of readdirSync(day)) {
            if (!name.endsWith(".jsonl")) continue;
            const path = join(day, name);
            try { files.push({ path, mtime: statSync(path).mtimeMs }); } catch { /* gone between listing and stat */ }
          }
        } catch { /* unreadable day */ }
        if (++days >= 2) break outer;
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out: Snapshot[] = [];
  for (const f of files.slice(0, maxFiles)) {
    let text: string;
    try { text = tail(f.path); } catch { continue; }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.includes('"rate_limits"')) continue;
      try { const s = codexSnapshot(JSON.parse(line)); if (s) { out.push(s); break; } } catch { /* the first line of a tail is usually cut */ }
    }
  }
  return out;
}

// ───────────────────────────── Claude Code ─────────────────────────────

function claudeWindow(w: unknown): WindowUse | null {
  if (!w || typeof w !== "object") return null;
  const c = w as { used_percentage?: unknown; resets_at?: unknown };
  const usedPct = pct(c.used_percentage);
  return usedPct === null ? null : { usedPct, resetAt: epochMs(c.resets_at) };
}

/** The JSON Claude Code gives a status line command → a snapshot, or null when it carries no plan limits (API key, first turn). */
export function claudeSnapshot(input: unknown, now: number): Snapshot | null {
  if (!input || typeof input !== "object") return null;
  const rl = (input as { rate_limits?: { five_hour?: unknown; seven_day?: unknown } }).rate_limits;
  if (!rl || typeof rl !== "object") return null;
  const weekly = claudeWindow(rl.seven_day);
  const fiveHour = claudeWindow(rl.five_hour);
  if (!weekly && !fiveHour) return null;
  return { ts: now, provider: "claude", source: "claude-statusline", weekly, fiveHour };
}

/**
 * `opengate pace record`: the status line's stdin → one snapshot. Silent and always exit 0: a status line must never show
 * an opengate error or lose its own output because pace could not write.
 */
export async function recordFromStdin(argv: string[] = [], now = Date.now()): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) { size += (chunk as Buffer).length; if (size > 1_048_576) return; chunks.push(chunk as Buffer); }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    const i = argv.indexOf("--provider");
    const provider = i >= 0 ? argv[i + 1] : "claude";
    const snap = provider === "codex" ? codexSnapshot(input) : claudeSnapshot(input, now);
    if (snap) addSnapshots([snap]);
  } catch { /* fail-open: nothing recorded this time */ }
}

export function manualSnapshot(provider: Provider, now: number, weekly: WindowUse | null, fiveHour: WindowUse | null): Snapshot {
  return { ts: now, provider, source: "manual" satisfies SnapshotSource, weekly, fiveHour };
}

export function snapshotsExist(home?: string): boolean {
  return existsSync(snapshotsPath(home));
}
