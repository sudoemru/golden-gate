/**
 * `opengate scope set|show|clear` — the engagement scope file (`$OPENGATE_HOME/scope.json`, engagement.ts) without hand-editing JSON.
 *
 *   opengate scope set --target 10.0.0.0/24 --target "*.lab.example.com" [--for 8h | --until 2026-12-31T00:00:00Z]
 *                      [--outside ask|deny] [--network] [--hours 08:00-18:00] [--note "pentest of the lab"]
 *   opengate scope show [--json]
 *   opengate scope clear
 *
 * `set` and `clear` are the operator's: refused for an agent identity (actor.ts) and asked by the gate (policy.ts governance
 * verbs). The file is written through the same validator the gate reads it with (`parseScope`), so what `set` writes is what
 * the gate will enforce. `show` is read-only and free.
 */
import { rmSync } from "node:fs";
import { agentRefusal } from "./actor.ts";
import { parseScope, readScope, scopePath, type Scope, type ScopeRead } from "./engagement.ts";
import { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { writeFileAtomic } from "./sync-policy.ts";

export type ScopeCtx = { home: string; now?: number; actor?: string; session?: string | null; cwd?: string | null; env?: Record<string, string | undefined>; tty?: boolean };

const USAGE = "Usage: opengate scope set --target <host|ip|cidr|*.domain>… [--for 8h|2d | --until <ISO Z>] [--outside ask|deny] [--network] [--hours HH:MM-HH:MM] [--note \"…\"] | show [--json] | clear";
const VALUED = new Set(["target", "for", "until", "outside", "hours", "note"]);

/** `8h`, `90m`, `2d`, `45s` → ms (the scope is a work window: days are allowed here, unlike `halt --for`). */
export function scopeDuration(s: string | undefined): number | null {
  const m = s?.trim().match(/^(\d+)\s*([smhd])$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n * ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "s" | "m" | "h" | "d"]) : null;
}

type Parsed = { targets: string[]; opts: Map<string, string>; bool: Set<string>; bad: string | null };

function parse(args: string[]): Parsed {
  const out: Parsed = { targets: [], opts: new Map(), bool: new Set(), bad: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) { out.targets.push(...a.split(",").filter(Boolean)); continue; }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq === -1 ? undefined : eq);
    if (VALUED.has(name)) {
      const v = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (v === undefined || (eq === -1 && v.startsWith("--"))) { out.bad = `--${name} needs a value`; return out; }
      if (name === "target") out.targets.push(...v.split(",").filter(Boolean));
      else out.opts.set(name, v);
    } else if (name === "network" || name === "json") out.bool.add(name);
    else { out.bad = `unknown flag --${name}`; return out; }
  }
  return out;
}

const TARGET_SHAPE = /^[a-z0-9*][a-z0-9.*:/\[\]-]{0,253}$/i;

/** Why one target entry is refused, or null. A scope that names "everything" is not a scope. */
export function badTarget(t: string): string | null {
  if (!TARGET_SHAPE.test(t)) return `"${t.slice(0, 40)}" is not a host, IP, CIDR or *.domain`;
  if (/^\*+(\.\*+)*$/.test(t)) return `"${t}" would put everything in scope`;
  const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(t);
  if (cidr && Number(cidr[2]) < 8) return `"${t}" is a /${cidr[2]}: too wide to be an engagement (narrower than /8, or list the hosts)`;
  if (/^\*\.[a-z]+$/i.test(t)) return `"${t}" is a whole top-level domain`;
  return null;
}

/** One human line per fact; also what doctor prints. */
export function scopeLines(read: ScopeRead, now: number = Date.now()): string[] {
  if (read.kind === "none") return ["No scope file: offensive tools (nmap, sqlmap, hydra, …) ask on every call."];
  if (read.kind === "corrupt") return ["scope.json is unreadable: it counts as no scope, so offensive tools ask. Fix it with `opengate scope set …` or `opengate scope clear`."];
  const s = read.scope;
  const expired = s.until !== null && now >= Date.parse(s.until);
  return [
    `Scope ${expired ? "EXPIRED (counts as no scope)" : "in force"}: ${s.targets.length} target(s): ${s.targets.slice(0, 12).join(", ")}${s.targets.length > 12 ? ` (+${s.targets.length - 12} more)` : ""}`,
    `  until: ${s.until ?? "no end"} · outside the scope: ${s.outside} · network tools checked: ${s.network ? "yes" : "no"} · hours (UTC): ${s.hours ? `${hhmm(s.hours.from)}-${hhmm(s.hours.to)}` : "any"}${s.note ? ` · note: ${redact(s.note)}` : ""}`,
  ];
}
const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** One doctor/status line for an existing scope file; null for none (a default install says nothing). */
export function scopeCheckLine(read: ScopeRead, now: number = Date.now()): { ok: boolean; detail: string; fix?: string } | null {
  if (read.kind === "none") return null;
  if (read.kind === "corrupt") return { ok: false, detail: scopeLines(read, now)[0]!, fix: "opengate scope show; then opengate scope set … or opengate scope clear (your own terminal)" };
  const s = read.scope;
  const expired = s.until !== null && now >= Date.parse(s.until);
  return { ok: !expired, detail: scopeLines(read, now).join(" "), ...(expired ? { fix: "opengate scope set …   (a new window) or opengate scope clear" } : {}) };
}

function record(ctx: ScopeCtx, eventType: string, payload: Record<string, unknown>): void {
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger();
    ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType, cwd: ctx.cwd ?? process.cwd(), payload: { by: ctx.actor ?? "operator", ...payload } });
  } catch { /* the file is written; a failed receipt must not undo it */ } finally { try { ledger?.close(); } catch { /* */ } }
}

export function cmdScope(args: string[], ctx: ScopeCtx): number {
  const sub = args[0] ?? "show";
  const fail = (msg: string, code = 2): number => { console.error(`opengate: ${msg}`); return code; };
  const now = ctx.now ?? Date.now();

  if (sub === "show") {
    const p = parse(args.slice(1));
    if (p.bad) return fail(`${p.bad}\n${USAGE}`);
    const read = readScope(ctx.home);
    if (p.bool.has("json")) { console.log(JSON.stringify(read.kind === "ok" ? { state: "ok", ...read.scope } : { state: read.kind })); return 0; }
    for (const l of scopeLines(read, now)) console.log(l);
    return 0;
  }

  if (sub === "clear") {
    const refusal = agentRefusal("`opengate scope clear`", ctx.env, ctx.tty);
    if (refusal) { console.error(refusal); return 2; }
    const had = readScope(ctx.home).kind !== "none";
    try { rmSync(scopePath(ctx.home), { force: true }); } catch (e) { return fail(`cannot remove ${scopePath(ctx.home)}: ${e instanceof Error ? e.message : String(e)}`, 1); }
    if (had) record(ctx, "ScopeCleared", {});
    console.log(had ? "Scope cleared: offensive tools ask on every call again." : "There was no scope file.");
    return 0;
  }

  if (sub === "set") {
    const refusal = agentRefusal("`opengate scope set`", ctx.env, ctx.tty);
    if (refusal) { console.error(refusal); return 2; }
    const p = parse(args.slice(1));
    if (p.bad) return fail(`${p.bad}\n${USAGE}`);
    const targets = [...new Set(p.targets.map((t) => t.trim().toLowerCase()))];
    if (!targets.length) return fail(`at least one --target is required\n${USAGE}`);
    for (const t of targets) { const why = badTarget(t); if (why) return fail(why); }
    if (p.opts.has("for") && p.opts.has("until")) return fail("give --for or --until, not both");
    let until: string | null = null;
    if (p.opts.has("for")) {
      const ms = scopeDuration(p.opts.get("for"));
      if (!ms) return fail("--for takes a duration like 90m, 8h or 2d");
      until = new Date(now + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    } else if (p.opts.has("until")) {
      until = p.opts.get("until")!;
      if (!Number.isFinite(Date.parse(until)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(until)) return fail("--until takes a UTC time like 2026-12-31T18:00:00Z");
      if (Date.parse(until) <= now) return fail("--until is already in the past");
    }
    const outside = p.opts.get("outside") ?? "ask";
    if (outside !== "ask" && outside !== "deny") return fail("--outside is ask or deny");
    const doc: Record<string, unknown> = { targets, ...(until ? { until } : {}), outside, ...(p.bool.has("network") ? { network: true } : {}), ...(p.opts.has("hours") ? { hours: p.opts.get("hours") } : {}), ...(p.opts.has("note") ? { note: redact(p.opts.get("note")!).slice(0, 200) } : {}) };
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    const check = parseScope(text);
    if (check.kind !== "ok") return fail(`that scope is not valid (--hours is HH:MM-HH:MM in UTC; each target at most 255 characters)`);
    writeFileAtomic(scopePath(ctx.home), text);
    record(ctx, "ScopeSet", { targets: check.scope.targets.length, until: check.scope.until, outside: check.scope.outside, network: check.scope.network, hours: p.opts.get("hours") ?? null });
    console.log("Scope written.");
    for (const l of scopeLines(check, now)) console.log(l);
    return 0;
  }

  return fail(`unknown scope command '${sub}'\n${USAGE}`);
}

export type { Scope };
