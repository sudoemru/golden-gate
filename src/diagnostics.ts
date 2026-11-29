/**
 * `opengate diagnostics` — one local support file to attach to an issue report
 * instead of pasting doctor output by hand.
 *
 * Counts and names only: no event payloads, prompts or tool inputs, no secret
 * values (a `vault:NAME` reference may be named, never resolved). Every string
 * has the home directory folded to `~` and goes through `redact()`. Nothing is
 * sent anywhere — the file is written locally and its path printed. A failing
 * doctor check is the point of the bundle, never a reason for it to fail.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Check } from "./doctor.ts";
import { fmtBytes } from "./format.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import type { Policy } from "./policy.ts";
import { redact } from "./redact.ts";

export const ERROR_LOG_LINES = 50;

export type DiagnosticsInput = {
  version: string;
  install: string;
  checks: Check[];
  policy: Policy;
  /** The command tails `init` wires (cli.ts WIRED_TAILS). */
  tails: readonly string[];
  /** The opengate home (ledger, error.log). */
  home: string;
  /** The user's home, for harness config files and for folding to `~`. Defaults to os.homedir(). */
  userHome?: string;
  now?: Date;
  node?: string;
  platform?: string;
  arch?: string;
};

export type Diagnostics = {
  generatedAt: string;
  product: { version: string; node: string; platform: string; arch: string; install: string };
  checks: Array<{ name: string; ok: boolean; detail: string; fix?: string }>;
  policy: {
    rules: number; builtinRules: number | null; default: string;
    switches: {
      judge: { provider: string; mode: string } | null;
      rerank: { provider: string } | null;
      embed: { provider: string } | null;
      routingHint: boolean; routingApply: boolean; triageJudge: string | null;
    };
  };
  hooks: Record<string, string[]>;
  ledger: { present: boolean; events: number | null; size: string | null; sizeBytes: number | null; schema: number | null; expectedSchema: number; error?: string };
  errorLog: { lines: string[]; total: number };
};

/** Fold every spelling of the home directory to `~`, then redact. */
const escapeRe = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Fold the user's home to `~`, then (fail-closed) strip the name from any other user directory, then redact.
 * S-022, measured 15.10: the home was folded only in its exact spelling, so `c:\users\alice\…`,
 * `c:/users/alice/…` and `C:\USERS\ALICE\…` kept the account name in a file meant to be attached to a support
 * request. A Windows home now matches in any case and with either separator; a POSIX home matches exactly, and
 * only as a whole path segment (`/Users/user` no longer turns `/Users/user2` into `~2`).
 */
export function scrubber(userHome: string): (s: string) => string {
  const home = userHome.replace(/[/\\]+$/, "");
  const boundary = "(?![A-Za-z0-9._-])";
  const homeRe = home.length <= 1 ? null
    : /^[A-Za-z]:[\\/]/.test(home)
      ? new RegExp(home.split(/[\\/]+/).map(escapeRe).join("[\\\\/]+") + boundary, "gi")
      : new RegExp(escapeRe(home) + boundary, "g");
  return (s) => {
    let out = homeRe ? s.replace(homeRe, "~") : s;
    out = out
      .replace(/([A-Za-z]:[\\/]+users[\\/]+)[^\\/\s"'`]+/gi, "$1<user>")
      .replace(/(\/(?:Users|home)\/)[^/\s"'`]+/g, "$1<user>");
    return redact(out);
  };
}

function scrubDeep<T>(v: T, scrub: (s: string) => string): T {
  if (typeof v === "string") return scrub(v) as T;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, scrub)) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrubDeep(x, scrub)])) as T;
  }
  return v;
}

/** Names of our hook entries per harness config file: names only, never the commands. */
export function wiredHooks(userHome: string, tails: readonly string[]): Record<string, string[]> {
  const files: Array<[string, string]> = [
    ["claude-code", join(userHome, ".claude", "settings.json")],
    ["codex", join(userHome, ".codex", "hooks.json")],
    ["cursor", join(userHome, ".cursor", "hooks.json")],
  ];
  const re = new RegExp(`\\s(${tails.join("|")})(?: --harness [a-z-]+)?(?: --hint)?$`);
  const out: Record<string, string[]> = {};
  for (const [name, path] of files) {
    let cfg: unknown;
    try { cfg = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    const found = new Set<string>();
    const hooks = (cfg as { hooks?: Record<string, unknown> } | null)?.hooks;
    if (!hooks || typeof hooks !== "object") continue;
    for (const [event, entries] of Object.entries(hooks)) {
      const cmds: string[] = [];
      for (const e of Array.isArray(entries) ? entries : []) {
        const x = e as { command?: unknown; hooks?: Array<{ command?: unknown }> };
        if (typeof x.command === "string") cmds.push(x.command);
        for (const h of x.hooks ?? []) if (typeof h.command === "string") cmds.push(h.command);
      }
      for (const c of cmds) {
        if (!/opengate|open-gate/i.test(c)) continue;
        const m = re.exec(c);
        if (m) found.add(`${event}:${m[1]}`);
      }
    }
    if (found.size) out[name] = [...found].sort();
  }
  return out;
}

function tailLines(path: string, n: number): { lines: string[]; total: number } {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return { lines: [], total: 0 }; }
  const all = text.split(/\r?\n/).filter((l) => l.length > 0);
  return { lines: all.slice(-n), total: all.length };
}

function ledgerStats(home: string): Diagnostics["ledger"] {
  const path = join(home, "ledger.db");
  const base = { expectedSchema: SCHEMA_VERSION };
  if (!existsSync(path)) return { present: false, events: null, size: null, sizeBytes: null, schema: null, ...base };
  let sizeBytes: number | null = null;
  try { sizeBytes = statSync(path).size; } catch { /* size stays unknown */ }
  try {
    const ledger = new Ledger(path);
    try {
      const events = ledger.stats().total;
      const schema = (ledger.database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      return { present: true, events, size: sizeBytes === null ? null : fmtBytes(sizeBytes), sizeBytes, schema, ...base };
    } finally { ledger.close(); }
  } catch (err) {
    return { present: true, events: null, size: sizeBytes === null ? null : fmtBytes(sizeBytes), sizeBytes, schema: null, error: err instanceof Error ? err.message : String(err), ...base };
  }
}

export function collectDiagnostics(input: DiagnosticsInput): Diagnostics {
  const userHome = input.userHome ?? homedir();
  const p = input.policy as Policy & { routing?: { hint?: unknown; apply?: unknown }; triage?: { judge?: unknown } };
  const triageJudge = typeof p.triage?.judge === "string" ? p.triage.judge : null;
  const d: Diagnostics = {
    generatedAt: (input.now ?? new Date()).toISOString(),
    product: {
      version: input.version, node: input.node ?? process.versions.node,
      platform: input.platform ?? process.platform, arch: input.arch ?? process.arch, install: input.install,
    },
    checks: input.checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail, ...(c.fix ? { fix: c.fix } : {}) })),
    policy: {
      rules: input.policy.rules.length,
      builtinRules: typeof input.policy.builtinCount === "number" ? input.policy.builtinCount : null,
      default: input.policy.default,
      switches: {
        judge: input.policy.judge ? { provider: input.policy.judge.provider, mode: input.policy.judge.mode } : null,
        rerank: input.policy.rerank ? { provider: input.policy.rerank.provider } : null,
        embed: input.policy.embed ? { provider: input.policy.embed.provider } : null,
        routingHint: p.routing?.hint === true,
        routingApply: p.routing?.apply === true,
        triageJudge,
      },
    },
    hooks: wiredHooks(userHome, input.tails),
    ledger: ledgerStats(input.home),
    errorLog: tailLines(join(input.home, "error.log"), ERROR_LOG_LINES),
  };
  return scrubDeep(d, scrubber(userHome));
}

export function renderDiagnostics(d: Diagnostics): string {
  const failing = d.checks.filter((c) => !c.ok);
  const sw = d.policy.switches;
  const on = (v: unknown): string => (v ? "on" : "off");
  const L: string[] = [
    "# opengate diagnostics", "",
    `Generated ${d.generatedAt}. Counts and names only: no prompts, tool inputs or event payloads. Home folded to \`~\`, secrets redacted. Nothing was sent anywhere.`, "",
    "## Product", "",
    `- version: ${d.product.version}`,
    `- node: ${d.product.node}`,
    `- platform: ${d.product.platform} ${d.product.arch}`,
    `- install: ${d.product.install}`, "",
    `## Doctor (${d.checks.length} checks, ${failing.length} failing)`, "",
  ];
  for (const c of d.checks) {
    L.push(`- [${c.ok ? "ok" : "FAIL"}] ${c.name}: ${c.detail}${c.fix ? `  (fix: \`${c.fix}\`)` : ""}`);
  }
  L.push("", "## Policy", "",
    `- rules: ${d.policy.rules}${d.policy.builtinRules !== null ? ` (+${d.policy.builtinRules} built-in)` : ""}`,
    `- default action: ${d.policy.default}`,
    `- judge: ${sw.judge ? `${sw.judge.provider}, ${sw.judge.mode}` : "off"}`,
    `- rerank: ${sw.rerank ? sw.rerank.provider : "off"}`,
    `- embed: ${sw.embed ? sw.embed.provider : "off"}`,
    `- routing.hint: ${on(sw.routingHint)}`,
    `- routing.apply: ${on(sw.routingApply)}`,
    `- triage.judge: ${sw.triageJudge ?? "off"}`,
    "", "## Hooks wired", "");
  const harnesses = Object.entries(d.hooks);
  if (!harnesses.length) L.push("- none found");
  for (const [h, names] of harnesses) L.push(`- ${h}: ${names.join(", ")}`);
  L.push("", "## Ledger", "");
  if (!d.ledger.present) L.push("- no ledger yet");
  else {
    L.push(`- events: ${d.ledger.events ?? "unreadable"}`, `- size: ${d.ledger.size ?? "unknown"}`,
      `- schema: ${d.ledger.schema ?? "unreadable"} (this build expects ${d.ledger.expectedSchema})`);
    if (d.ledger.error) L.push(`- error: ${d.ledger.error}`);
  }
  L.push("", `## error.log (last ${d.errorLog.lines.length} of ${d.errorLog.total} lines)`, "");
  if (!d.errorLog.lines.length) L.push("(empty)");
  else L.push("```", ...d.errorLog.lines, "```");
  return L.join("\n") + "\n";
}

/** `diagnostics-YYYYMMDD-HHMMSS.md` in local time. */
export function defaultName(now: Date, json: boolean): string {
  const z = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${z(now.getMonth() + 1)}${z(now.getDate())}-${z(now.getHours())}${z(now.getMinutes())}${z(now.getSeconds())}`;
  return `diagnostics-${stamp}.${json ? "json" : "md"}`;
}

export type ExportResult = { path: string; bytes: number; checks: number; failing: number };

/** Write the bundle and leave a receipt (counts and the folded path, never the content). Throws only if the file cannot be written. */
export function exportDiagnostics(input: DiagnosticsInput, opts: { out?: string; json?: boolean } = {}): ExportResult {
  const now = input.now ?? new Date();
  const d = collectDiagnostics({ ...input, now });
  const text = opts.json ? JSON.stringify(d, null, 2) + "\n" : renderDiagnostics(d);
  const path = opts.out ?? join(input.home, defaultName(now, opts.json === true));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* platform without modes */ }
  const bytes = Buffer.byteLength(text);
  const failing = d.checks.filter((c) => !c.ok).length;
  const folded = scrubber(input.userHome ?? homedir())(path);
  try {
    const ledger = new Ledger(join(input.home, "ledger.db"));
    try {
      ledger.append({ agent: "opengate", sessionId: "cli", eventType: "DiagnosticsExported", payload: { path: folded, bytes, checks: d.checks.length, failing } });
    } finally { ledger.close(); }
  } catch { /* the file stands without its receipt */ }
  return { path, bytes, checks: d.checks.length, failing };
}
