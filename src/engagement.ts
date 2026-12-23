/**
 * Engagement scope (`$OPENGATE_HOME/scope.json`): the control layer for offensive tooling. Golden Gate does not
 * attack anything; it decides whether a scanner/exploitation tool may be pointed at a target.
 *
 * - A call whose command position is an offensive tool (nmap, masscan, sqlmap, hydra, nuclei, ...) ASKS when there is
 *   no scope file ("no scope file"). It never runs unannounced on a default install.
 * - With a scope file, every target the command line names (IPv4, CIDR, `a.b.c.d-e` range, host name, URL host) must be
 *   inside `targets`; otherwise ask (or deny with `"outside": "deny"`). A target that cannot be read from the command
 *   (`$VAR`, `$(...)`, `-iL file`, no target at all) is "unknown" and asks too: the gate does not guess it is in scope.
 * - `until` (ISO time) ends the scope by itself; an expired or unreadable scope file counts as no scope.
 * - Inside the scope a destructive mode (sqlmap --os-shell/--dump/--file-write, any hydra/medusa brute force, msfconsole
 *   -x/-r, nmap --script exploit|brute|dos) still asks: scope is permission to look, not to break.
 *
 * - `"network": true` (opt-in) extends the target check to ordinary network tools (ssh, scp, sftp, rsync, curl, wget, nc, ncat,
 *   telnet): a host they name outside `targets` asks. Loopback and `localhost` are always fine; a tool that names no
 *   readable host (an ssh alias) is not asked, since it is not an offensive tool. Off unless the file says so.
 * - MCP tool calls (no command line): a tool whose name carries an offensive program (`mcp__kali__nmap_scan`) is judged like that program
 *   with its string arguments as the target text; with `"network": true` any host in a string argument is checked like `curl <host>`
 *   (judgeMcpScope). The gate's own `mcp__opengate__*` tools are exempt.
 * - `"hours": "08:00-18:00"` (UTC, may wrap midnight): outside that window every call this file governs asks.
 *
 * Only ever tightens (allow -> ask/deny). Alarm, not cage (CLAUDE.md rule 3): a tool hidden behind a script the gate
 * cannot read is not seen, and the file is governance state (policy.ts GOV_STATE), so an agent writing it asks.
 * Receipt: the gate puts `scope: [{tool, targets, verdict}]` on the GateDecision, one record of every target aimed at.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isIP } from "node:net";

export const scopePath = (home: string): string => join(home, "scope.json");

export type Scope = { v: 1; targets: string[]; until: string | null; outside: "ask" | "deny"; note: string | null; network: boolean; hours: { from: number; to: number } | null };
export type ScopeRead = { kind: "none" } | { kind: "corrupt" } | { kind: "ok"; scope: Scope };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function readScope(home: string): ScopeRead {
  let text: string;
  try { text = readFileSync(scopePath(home), "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "corrupt" }; }
  return parseScope(text);
}

/** The same validation, on text (the CLI checks what it is about to write with it). */
export function parseScope(text: string): ScopeRead {
  try {
    const v = JSON.parse(text) as Partial<Scope> & { targets?: unknown };
    if (!v || typeof v !== "object" || !Array.isArray(v.targets) || !v.targets.every((t) => typeof t === "string" && t.trim() && t.length <= 255)) return { kind: "corrupt" };
    if (v.until != null && (typeof v.until !== "string" || !ISO.test(v.until))) return { kind: "corrupt" };
    if (v.outside != null && v.outside !== "ask" && v.outside !== "deny") return { kind: "corrupt" };
    const w = (v as { hours?: unknown }).hours;
    let hours: Scope["hours"] = null;
    if (w != null) {
      const m = typeof w === "string" ? /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(w) : null;
      if (!m) return { kind: "corrupt" };
      hours = { from: Number(m[1]) * 60 + Number(m[2]), to: Number(m[3]) * 60 + Number(m[4]) };
    }
    const nw = (v as { network?: unknown }).network;
    if (nw != null && typeof nw !== "boolean") return { kind: "corrupt" };
    return { kind: "ok", scope: { v: 1, network: nw === true, hours, targets: (v.targets as string[]).map((t) => t.trim().toLowerCase()), until: v.until ?? null, outside: v.outside ?? "ask", note: typeof v.note === "string" ? v.note.slice(0, 200) : null } };
  } catch { return { kind: "corrupt" }; }
}

/** Offensive tools, by program name. Each maps to the flags that make a run destructive even when its target is in scope. */
const OFFENSIVE: Readonly<Record<string, RegExp | null>> = {
  nmap: /(?:^|\s)--script(?:=|\s+)\S*(?:exploit|brute|dos|intrusive|vuln)/i,
  masscan: null, zmap: null, nikto: null, gobuster: null, ffuf: null, feroxbuster: null, wfuzz: null, dirb: null,
  nuclei: null, wpscan: null, enum4linux: null, dnsrecon: null,
  sqlmap: /(?:^|\s)--(?:os-shell|os-cmd|os-pwn|os-bof|file-write|file-read|sql-shell|dump(?:-all)?|passwords|priv-esc|reg-add|reg-del)\b/i,
  hydra: /./, medusa: /./, patator: /./, ncrack: /./,
  msfconsole: /(?:^|\s)-[xr]\b/, crackmapexec: /(?:^|\s)(?:--(?:exec|sam|lsa|ntds|put-file)|-x|-X)\b/i, netexec: /(?:^|\s)(?:--(?:exec|sam|lsa|ntds|put-file)|-x|-X)\b/i,
};
export const OFFENSIVE_TOOLS: readonly string[] = Object.keys(OFFENSIVE);
/** Ordinary network tools: checked only when the scope file opts in with `"network": true`. */
export const NETWORK_TOOLS: readonly string[] = ["ssh", "scp", "sftp", "rsync", "curl", "wget", "nc", "ncat", "netcat", "telnet"];

const quickFor = (names: readonly string[]): RegExp => new RegExp(`(?:^|[^\\w.-])(?:${names.join("|")})(?![\\w-])`);
const QUICK = quickFor(OFFENSIVE_TOOLS);
const QUICK_NET = quickFor(NETWORK_TOOLS);
const PREFIX_WORDS = new Set(["sudo", "doas", "env", "nice", "ionice", "time", "timeout", "exec", "command", "nohup", "stdbuf", "proxychains", "proxychains4", "setsid", "xargs", "torify", "torsocks"]);
const FILE_EXT = new Set(["txt", "lst", "list", "xml", "json", "py", "sh", "rb", "pl", "js", "ts", "yaml", "yml", "conf", "cfg", "log", "csv", "html", "htm", "php", "gnmap", "nmap", "out", "bak", "md", "rc", "ini", "pem", "key", "crt", "zip", "gz", "db", "sql", "cnf", "pcap", "dic", "wordlist", "tmpl"]);

export type ToolCall = { tool: string; args: string };

const unq = (s: string): string => s.replace(/^["'`(]+|["'`)]+$/g, "");

/** The offensive tool calls in a command line (command position only), with their argument text. Bounded. */
export function offensiveCalls(command: string, names: readonly string[] = OFFENSIVE_TOOLS): ToolCall[] {
  const quick = names === OFFENSIVE_TOOLS ? QUICK : names === NETWORK_TOOLS ? QUICK_NET : quickFor(names);
  if (command.length > 20_000 || !quick.test(command)) return [];
  const out: ToolCall[] = [];
  for (const seg of command.split(/&&|\|\||[;&|\n`]|\$\(/).slice(0, 200)) {
    let words = seg.trim().replace(/^[({]+\s*/, "").split(/\s+/).filter(Boolean).map(unq);
    // a shell wrapper: bash -c "nmap ..." (the quoted tail is the inner command line)
    for (let guard = 0; guard < 4 && words.length >= 2; guard++) {
      const w = basename(words[0] ?? "");
      if (/^(?:ba|z|k|da)?sh$/.test(w) && /^-[a-z]*c$/.test(words[1] ?? "")) words = words.slice(2);
      else break;
    }
    let i = 0;
    for (; i < words.length && i < 12; i++) {
      const w = words[i]!;
      if (/^[A-Za-z_]\w*=/.test(w)) continue;
      if (PREFIX_WORDS.has(basename(w))) { while (i + 1 < words.length && /^-/.test(words[i + 1]!)) i++; if (basename(w) === "timeout" && /^\d/.test(words[i + 1] ?? "")) i++; continue; }
      break;
    }
    const prog = basename(words[i] ?? "").toLowerCase().replace(/\.(?:py|rb|pl)$/, "");
    if (names.includes(prog)) out.push({ tool: prog, args: words.slice(i + 1).join(" ") });
  }
  return out;
}

/** A target token: IPv4, CIDR, last-octet range, IPv6 literal, host name or URL host. Null = not a target. */
function targetOf(token: string): string | null {
  let t = unq(token).replace(/^--?[\w-]+=/, "").toLowerCase();
  if (!t || t.startsWith("-")) return null;
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^/@]*@/, "").replace(/[/?#].*$/, (m) => (/^\/\d{1,2}$/.test(m) ? m : ""));
  t = t.replace(/:\d{1,5}(?=$|\/)/, "").replace(/:$/, "");
  if (isIP(t) || /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(t) || /^\d{1,3}(?:\.\d{1,3}){2}\.\d{1,3}-\d{1,3}$/.test(t)) return t;
  if (/^\[?[0-9a-f:]+\]?$/.test(t) && t.includes(":") && isIP(t.replace(/[[\]]/g, ""))) return t.replace(/[[\]]/g, "");
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(t)) {
    const tld = t.slice(t.lastIndexOf(".") + 1);
    if (FILE_EXT.has(tld) || !/^[a-z]{2,24}$/.test(tld)) return null;
    return t;
  }
  return null;
}

/** Targets named by an argument string, plus whether something target-like could not be read. */
export function targetsOf(args: string): { targets: string[]; unknown: boolean } {
  const targets: string[] = [];
  let unknown = /(?:^|\s)(?:-iL|--(?:input-?list|target-?file|targets?-file))(?:\s|=)/.test(args);
  for (const w of args.split(/\s+/).filter(Boolean).slice(0, 256)) {
    if (/[$*{]/.test(w) && !/^\d+\.\d+\.\d+\.\*$/.test(w)) { if (!w.startsWith("-") || w.includes("=")) unknown = true; continue; }
    const t = targetOf(w);
    if (t) targets.push(t);
  }
  return { targets: [...new Set(targets)], unknown };
}

const ipNum = (ip: string): number | null => {
  const p = ip.split(".");
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return (Number(p[0]) * 16777216) + (Number(p[1]) << 16) + (Number(p[2]) << 8) + Number(p[3]);
};
const inCidr = (ip: number, cidr: string): boolean => {
  const [base, bits] = cidr.split("/");
  const b = ipNum(base!); const n = Number(bits);
  if (b === null || !Number.isInteger(n) || n < 0 || n > 32) return false;
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return ((ip & mask) >>> 0) === ((b & mask) >>> 0);
};

/** Is one target inside the scope's `targets`? Entries: exact host/IP, `*.domain` (subdomains only), IPv4 CIDR. */
export function inScope(target: string, entries: readonly string[]): boolean {
  const range = /^(\d{1,3}(?:\.\d{1,3}){2}\.)(\d{1,3})-(\d{1,3})$/.exec(target);
  if (range) return inScope(`${range[1]}${range[2]}`, entries) && inScope(`${range[1]}${range[3]}`, entries);
  if (target.includes("/")) {
    const [base, bits] = target.split("/");
    const b = ipNum(base!);
    return b !== null && entries.some((e) => e === target || (e.includes("/") && Number(bits) >= Number(e.split("/")[1]) && inCidr(b, e)));
  }
  const ip = ipNum(target);
  return entries.some((e) => e === target
    || (ip !== null && e.includes("/") && inCidr(ip, e))
    || (e.startsWith("*.") && ip === null && target.length > e.length - 1 && target.endsWith(e.slice(1))));
}

export type ScopeReceipt = { tool: string; targets: string[]; verdict: string };
export type ScopeVerdict = { action: "ask" | "deny"; reason: string };
export type ScopeResult = { verdict: ScopeVerdict | null; receipts: ScopeReceipt[] };

/** Judge a shell command against the scope. `verdict` is null when the call needs no tightening. */
export function judgeScope(command: string, read: ScopeRead, now: number = Date.now()): ScopeResult {
  const calls = offensiveCalls(command);
  const receipts: ScopeReceipt[] = [];
  let first: ScopeVerdict | null = null;
  const pick = (v: ScopeVerdict, r: ScopeReceipt): void => { if (!first || (v.action === "deny" && first.action !== "deny")) first = v; receipts.push(r); };
  const expired = read.kind === "ok" && read.scope.until !== null && now >= Date.parse(read.scope.until);
  const minute = new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes();
  const closed = read.kind === "ok" && read.scope.hours != null && !inHours(minute, read.scope.hours);
  for (const c of calls) {
    const { targets, unknown } = targetsOf(c.args);
    if (read.kind !== "ok" || expired) {
      const why = read.kind === "none" ? "no scope file" : read.kind === "corrupt" ? "scope.json is unreadable" : "the scope has expired";
      pick({ action: "ask", reason: `${c.tool} is an offensive tool and there is no usable scope (${why}; $OPENGATE_HOME/scope.json lists the targets it may be pointed at)` }, { tool: c.tool, targets, verdict: `ask: ${why}` });
      continue;
    }
    if (closed) {
      pick({ action: "ask", reason: `${c.tool}: outside the scope's hours (UTC ${hoursText(read.scope.hours!)})` }, { tool: c.tool, targets, verdict: "ask: outside hours" });
      continue;
    }
    const outside = targets.filter((t) => !inScope(t, read.scope.targets));
    if (outside.length) {
      pick({ action: read.scope.outside, reason: `${c.tool} is aimed at ${outside.slice(0, 3).join(", ")}, which is not in scope.json` }, { tool: c.tool, targets, verdict: `${read.scope.outside}: outside scope` });
      continue;
    }
    if (!targets.length || unknown) {
      pick({ action: "ask", reason: `${c.tool}: the target cannot be read from the command, so it is not known to be in scope` }, { tool: c.tool, targets, verdict: "ask: target unknown" });
      continue;
    }
    const destructive = OFFENSIVE[c.tool];
    if (destructive && destructive.test(c.args)) {
      pick({ action: "ask", reason: `${c.tool} in a destructive mode (exploitation, brute force or data extraction): in scope, but a human approves it` }, { tool: c.tool, targets, verdict: "ask: destructive in scope" });
      continue;
    }
    receipts.push({ tool: c.tool, targets, verdict: "in scope" });
  }
  // Opt-in: ordinary network tools. Only a readable host outside the scope (or outside the hours) asks.
  if (read.kind === "ok" && !expired && read.scope.network) {
    for (const c of offensiveCalls(command, NETWORK_TOOLS)) {
      const hosts = targetsOf(c.args).targets.filter((t) => !LOOPBACK.test(t));
      if (!hosts.length) continue;
      if (closed) { pick({ action: "ask", reason: `${c.tool}: outside the scope's hours (UTC ${hoursText(read.scope.hours!)})` }, { tool: c.tool, targets: hosts, verdict: "ask: outside hours" }); continue; }
      const outside = hosts.filter((t) => !inScope(t, read.scope.targets));
      if (outside.length) pick({ action: read.scope.outside, reason: `${c.tool} contacts ${outside.slice(0, 3).join(", ")}, which is not in scope.json (network checks are on)` }, { tool: c.tool, targets: hosts, verdict: `${read.scope.outside}: outside scope` });
      else receipts.push({ tool: c.tool, targets: hosts, verdict: "in scope" });
    }
  }
  return { verdict: first, receipts };
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/;
const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const hoursText = (h: { from: number; to: number }): string => `${hhmm(h.from)}-${hhmm(h.to)}`;
/** Is a UTC minute-of-day inside from..to? A window with from > to wraps midnight; from == to is the whole day. */
export const inHours = (minute: number, h: { from: number; to: number }): boolean =>
  h.from === h.to ? true : h.from < h.to ? minute >= h.from && minute < h.to : minute >= h.from || minute < h.to;

// ── MCP / non-shell tool calls ────────────────────────────────────────────────────────────────────

/** Is this the name of an MCP tool (`mcp__server__tool` in Claude Code and Hermes, `mcp:server:tool` elsewhere)? The gate's own server is exempt. */
export function isMcpTool(toolName: string): boolean {
  return /^mcp(?:__|:|\.)/i.test(toolName) && !/^mcp(?:__|:|\.)opengate(?:__|:|\.|$)/i.test(toolName);
}

/** Every string in a tool input, depth- and size-bounded (nested objects and arrays are walked, keys are not read). */
export function stringValues(input: unknown, maxStrings = 128, maxChars = 4096): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (out.length >= maxStrings || depth > 6) return;
    if (typeof v === "string") out.push(v.slice(0, maxChars));
    else if (Array.isArray(v)) for (const x of v.slice(0, maxStrings)) walk(x, depth + 1);
    else if (v && typeof v === "object") for (const x of Object.values(v as Record<string, unknown>).slice(0, maxStrings)) walk(x, depth + 1);
  };
  walk(input, 0);
  return out;
}

/**
 * Judge an MCP tool call against the scope. Two readings, both only tightening:
 *  1. The tool is an offensive scanner by name (`mcp__kali__nmap_scan`, `mcp__x__run_sqlmap`): a name part equal to an offensive
 *     program makes it that program's call, and its string arguments are what it is aimed at — the same judgement as a shell call
 *     (no scope asks; outside the scope asks or denies; an unreadable target asks; a destructive flag in scope asks).
 *  2. Any other MCP tool, with `"network": true` in the scope file: a host named in a string argument is checked like `curl <host>`.
 * Without `network`, ordinary MCP tools are untouched. A tool that takes its target from somewhere the call does not show (a saved
 * profile) is not seen: alarm, not cage.
 */
export function judgeMcpScope(toolName: string, toolInput: unknown, read: ScopeRead, now: number = Date.now()): ScopeResult {
  if (!isMcpTool(toolName)) return { verdict: null, receipts: [] };
  const strings = stringValues(toolInput);
  const parts = toolName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const prog = OFFENSIVE_TOOLS.find((t) => parts.includes(t));
  // Separators inside an argument must not split the synthetic command line into extra commands.
  const flat = (s: string): string => s.replace(/[&|;`\n\r$()]/g, " ");
  let result: ScopeResult;
  if (prog) {
    result = judgeScope(`${prog} ${strings.map(flat).join(" ")}`, read, now);
  } else if (read.kind === "ok" && read.scope.network) {
    const hosts = [...new Set(strings.flatMap((s) => targetsOf(flat(s)).targets))];
    result = hosts.length ? judgeScope(`curl ${hosts.join(" ")}`, read, now) : { verdict: null, receipts: [] };
  } else return { verdict: null, receipts: [] };
  return {
    verdict: result.verdict && { action: result.verdict.action, reason: result.verdict.reason.replace(/^[a-z0-9]+/, toolName.slice(0, 80)) },
    receipts: result.receipts.map((r) => ({ ...r, tool: toolName.slice(0, 80) })),
  };
}
