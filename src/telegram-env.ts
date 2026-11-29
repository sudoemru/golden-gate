/**
 * The OPENGATE_TG_TOKEN / OPENGATE_TG_CHAT lines in the env file the Telegram listener reads (systemd EnvironmentFile=, the
 * Hermes gateway's ~/.hermes/.env). Measured 03.11: the operator pasted the values from an iPhone; Smart Punctuation turned
 * the quotes into “ ” and the listener logged "Ignoring invalid environment assignment" while still printing "Listening" -
 * the token was never loaded. This module finds those lines and, on request, repairs them. It reports NAMES and LINE
 * NUMBERS only: a finding never contains a value, so nothing here can leak a token into a log, a doctor line or a screenshot.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type TelegramEnvIssue = "smart-quotes" | "invisible-character" | "placeholder" | "empty" | "export-prefix" | "duplicate";
export type TelegramEnvFinding = { key: string; line: number; issue: TelegramEnvIssue; lines?: number[] };

const LINE = /^(\s*)(export\s+)?(OPENGATE_TG_[A-Z0-9_]*)\s*=(.*)$/;
// “ ” „ ‟ ‘ ’ ‚ ‛ ‹ › « » and the full-width/prime look-alikes iOS and Word produce.
const SMART = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u2039\u203A\u00AB\u00BB\u2032\u2033\uFF02\uFF07]/;
const INVISIBLE = /[\u00A0\u200B\u200C\u200D\u2060\uFEFF]/;
// A value somebody (or a redaction pass) replaced: ***, •••, <token>, your-token-here, changeme …
const PLACEHOLDER = /\*{3,}|[•●]{3,}|^<.*>$|^(?:your[-_ ]?.*|xxx+|changeme|change[-_ ]me|todo|placeholder|\.\.\.|redacted|secret|token)$/i;

/** A value as the shell/systemd would read it: one pair of plain quotes around it is removed. */
function plain(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) return t.slice(1, -1);
  return t;
}

/** What is wrong with one value, by name only. `null`: nothing. */
export function telegramValueIssue(value: string): TelegramEnvIssue | null {
  if (SMART.test(value)) return "smart-quotes";
  if (INVISIBLE.test(value)) return "invisible-character";
  const v = plain(value);
  if (!v) return "empty";
  if (PLACEHOLDER.test(v)) return "placeholder";
  return null;
}

export function scanTelegramEnvText(text: string): TelegramEnvFinding[] {
  const out: TelegramEnvFinding[] = [];
  const seen = new Map<string, number[]>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = LINE.exec(raw);
    if (!m) return;
    const key = m[3]!;
    const line = i + 1;
    (seen.get(key) ?? seen.set(key, []).get(key)!).push(line);
    if (m[2]) out.push({ key, line, issue: "export-prefix" });
    const issue = telegramValueIssue(m[4]!);
    if (issue) out.push({ key, line, issue });
  });
  for (const [key, lines] of seen) if (lines.length > 1) out.push({ key, line: lines[lines.length - 1]!, issue: "duplicate", lines });
  return out.sort((a, b) => a.line - b.line || a.key.localeCompare(b.key));
}

/** The same findings for a value already in the process environment (no file, no line). */
export function scanTelegramEnvVars(env: Record<string, string | undefined>): TelegramEnvFinding[] {
  const out: TelegramEnvFinding[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("OPENGATE_TG_") || value === undefined) continue;
    const issue = telegramValueIssue(value);
    if (issue && issue !== "empty") out.push({ key, line: 0, issue });
  }
  return out;
}

export function describeTelegramFinding(f: TelegramEnvFinding): string {
  const at = f.line ? `line ${f.line}` : "environment";
  switch (f.issue) {
    case "smart-quotes": return `${f.key} (${at}) is wrapped in or contains smart quotes (“ ” ‘ ’) from a phone keyboard`;
    case "invisible-character": return `${f.key} (${at}) contains an invisible character (non-breaking space / zero-width) from a paste`;
    case "placeholder": return `${f.key} (${at}) still holds a placeholder or masked value (***)`;
    case "empty": return `${f.key} (${at}) is empty`;
    case "export-prefix": return `${f.key} (${at}) starts with \`export\`, which a systemd EnvironmentFile rejects`;
    case "duplicate": return `${f.key} is set ${f.lines?.length ?? 2} times (lines ${(f.lines ?? []).join(", ")}); systemd keeps the LAST one`;
  }
}

/**
 * Repair what can be repaired without knowing the secret: smart quotes and invisible characters removed, `export ` dropped,
 * a value left plain, earlier duplicates deleted (the last assignment wins, as it does in systemd). Placeholders and empty
 * values cannot be repaired - they are returned in `unresolved` and the line is left as it is.
 */
export function fixTelegramEnvText(text: string): { text: string; fixed: TelegramEnvFinding[]; unresolved: TelegramEnvFinding[] } {
  const lines = text.split(/\r?\n/);
  const before = scanTelegramEnvText(text);
  const lastOf = new Map<string, number>();
  lines.forEach((raw, i) => { const m = LINE.exec(raw); if (m) lastOf.set(m[3]!, i); });
  const out: string[] = [];
  lines.forEach((raw, i) => {
    const m = LINE.exec(raw);
    if (!m) { out.push(raw); return; }
    if (lastOf.get(m[3]!) !== i) return; // an earlier duplicate
    const value = m[4]!;
    if (!SMART.test(value) && !INVISIBLE.test(value) && !m[2]) { out.push(raw); return; }
    const cleaned = value.replace(new RegExp(SMART.source, "g"), "").replace(new RegExp(INVISIBLE.source, "g"), "").trim();
    out.push(`${m[1]}${m[3]}=${plain(cleaned)}`);
  });
  const next = out.join("\n");
  const after = scanTelegramEnvText(next);
  const unresolved = after.filter((f) => f.issue === "placeholder" || f.issue === "empty");
  const fixed = before.filter((f) => !after.some((a) => a.key === f.key && a.issue === f.issue));
  return { text: next, fixed, unresolved };
}

/** Env files the Telegram listener is started with: the unit's EnvironmentFile= lines, and Hermes's own .env. Only those that exist. */
export function telegramEnvFiles(home: string, read: (p: string) => string | null = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null)): string[] {
  const files: string[] = [];
  const unit = read(join(home, ".config", "systemd", "user", "opengate-telegram.service"));
  for (const m of (unit ?? "").matchAll(/^\s*EnvironmentFile\s*=\s*-?(.+?)\s*$/gm)) {
    const p = m[1]!.replace(/^"(.*)"$/, "$1").replace(/%h/g, home).replace(/^~(?=\/)/, home);
    if (!files.includes(p)) files.push(p);
  }
  const hermes = join(home, ".hermes", ".env");
  if (!files.includes(hermes)) files.push(hermes);
  return files.filter((p) => read(p) !== null);
}

/**
 * The OPENGATE_TG_* values the listener's env files hold, as the listener would load them (systemd: last assignment wins,
 * one pair of plain quotes removed). Lines with a finding (smart quotes, placeholder, empty, invisible character) are
 * skipped: the listener would not have a usable value there either. Values only go back to the caller, never to a log.
 */
export function readTelegramEnvValues(home: string, read: (p: string) => string | null = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null)): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of telegramEnvFiles(home, read)) {
    for (const raw of (read(f) ?? "").split(/\r?\n/)) {
      const m = LINE.exec(raw);
      if (!m || telegramValueIssue(m[4]!)) continue;
      out[m[3]!] = plain(m[4]!);
    }
  }
  return out;
}

// ── the Linux unit ──────────────────────────────────────────────────────────

const unitWord = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

export type TelegramUnitInput = { node: string; script: string; envFile: string; opengateHome?: string };

/** A ready `opengate-telegram.service` (systemd user unit). Pure: nothing is written or run. */
export function telegramUnit(i: TelegramUnitInput): string {
  return [
    "[Unit]",
    "Description=Golden Gate Telegram approvals (opengate telegram chat)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    // `-` : a missing file is not fatal, the listener then says "Telegram is not connected" instead of the unit failing to start.
    `EnvironmentFile=-${i.envFile}`,
    ...(i.opengateHome ? [`Environment=${unitWord(`OPENGATE_HOME=${i.opengateHome}`)}`] : []),
    `ExecStart=${unitWord(i.node)} ${unitWord(i.script)} telegram chat`,
    "Restart=always",
    "RestartSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The whole Linux hand-over: the unit, then the exact lines to install it and to check it loaded the token. */
export function telegramServiceInstructions(i: TelegramUnitInput & { unitPath: string }): string {
  return [
    `Save this as ${i.unitPath}  (your user unit; opengate does not write units):`,
    "",
    telegramUnit(i).trimEnd(),
    "",
    "Then:",
    "  systemctl --user daemon-reload",
    "  systemctl --user enable --now opengate-telegram.service",
    "  journalctl --user -u opengate-telegram.service -n 20 --no-pager",
    "",
    `The token and chat id come from ${i.envFile} (OPENGATE_TG_TOKEN=…, OPENGATE_TG_CHAT=…, plain ASCII, one line each).`,
    "\"Ignoring invalid environment assignment\" in that journal means a line still has phone smart quotes: `opengate telegram fix-env` finds and repairs them.",
    "Restart later with: systemctl --user restart opengate-telegram.service",
  ].join("\n");
}
