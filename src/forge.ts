/**
 * Skill Forge — skills born from evidence, promoted by a human.
 *
 * The ledger already knows which procedures this operator repeats: the same
 * call failing across separate sessions, the same chain of commands run again
 * and again, the same area collecting decisions. Forge turns those into DRAFT
 * skills — a SKILL.md with the sessions and events it came from — and stops
 * there. Three rules, all borrowed from golden rules (rules.ts):
 *
 *   1. A proposal needs INDEPENDENT recurrence: at least three distinct
 *      sessions. One session doing a thing three times is repetition.
 *   2. Promotion is human-only. Nothing here writes a skill except `accept`,
 *      which only the operator's own command (or panel click) reaches. A wrong
 *      skill loads into every future session; a wrong proposal sits in a list.
 *   3. One owner. The forge writes only files it wrote before, and only if they
 *      still hold exactly what it wrote. A skill the operator installed, or
 *      edited by hand after acceptance, is theirs and is never overwritten.
 *
 * And the loop closes: after acceptance, skill-value measures what happened
 * after each load, and a skill nobody loads is flagged "retire?" — a flag, not
 * an action.
 *
 * Model-free by default. `--draft-with claude` may polish the prose; it cannot
 * rename the skill or drop the evidence, and the receipt says it was used.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isToolResult, type Ledger, type LedgerEvent } from "./ledger.ts";
import type { Note } from "./notes.ts";
import { exampleOf, failed, friction, frictionKeyOf, programOf } from "./friction.ts";
import { isGenericProgram, GENERIC_PROGRAMS } from "./coach.ts";
import { redact } from "./redact.ts";
import { commandSegments } from "./scope.ts";
import { SKILL_TOOL, skillValue, windowsFor } from "./skill-value.ts";

/** Distinct sessions a pattern must span before it is proposed. */
export const FORGE_MIN_SESSIONS = 3;
/** Failures a friction key needs, on top of the sessions. */
export const FORGE_MIN_FAILURES = 3;
/** Accepted and not loaded for this many days: flag "retire?". */
export const RETIRE_AFTER_DAYS = 14;
/** How many receipts a proposal carries. Enough to check, not a dump. */
const MAX_EVENT_IDS = 12;
const MAX_SESSIONS = 20;

export type ForgeKind = "friction" | "sequence" | "decision";
export type ProposalStatus = "proposed" | "accepted" | "rejected" | "retired";

export type Draft = {
  /** Dedupe key: a rejected key is never proposed again. */
  key: string;
  kind: ForgeKind;
  name: string;
  description: string;
  /** The full SKILL.md, frontmatter included. Redacted. */
  markdown: string;
  sessionIds: string[];
  eventIds: number[];
  /** One line of what the evidence is, for lists. */
  evidence: string;
};

export type Proposal = Draft & {
  id: number;
  status: ProposalStatus;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  reason: string | null;
  skillPath: string | null;
  agentsPath: string | null;
  writtenSha: string | null;
};

// ── mining ────────────────────────────────────────────────────────────────────

/** Programs whose second word names what they do (`git commit`, `npm test`). */
const SUBCOMMAND_PROGRAMS = new Set([
  "git", "npm", "npx", "pnpm", "yarn", "bun", "docker", "gh", "cargo", "go", "kubectl", "brew", "pip", "pip3",
  "uv", "opengate", "codex", "omp", "vercel", "pm2", "systemctl", "launchctl", "make", "deno", "tsc", "claude",
]);

/**
 * Steps that only look. A procedure is what you DO; `git status` between two
 * steps is the operator orienting, and letting it into a sequence makes every
 * sequence look alike.
 */
const LOOK_ONLY = new Set([
  "git status", "git diff", "git log", "git show", "git branch", "git rev-parse", "git remote", "git stash",
  "ls", "cat", "head", "tail", "grep", "rg", "find", "fd", "wc", "pwd", "which", "stat", "file", "tree", "du",
  "sed", "awk", "sort", "uniq", "jq", "date", "sleep", "cd", "echo", "printf", "tr", "cut", "xargs", "basename",
  "dirname", "realpath", "readlink", "diff", "open", "kill", "pkill", "ps", "lsof", "mkdir", "cp", "mv", "rm", "touch",
  "chmod", "npm view", "npm ls", "gh api", "curl", "sqlite3", "tee", "less", "column", "base64", "shasum", "md5",
  "md5sum", "exit", "return", "break", "continue", "wait", "trap", "read", "shift", "exec", "command", "type",
  // Python leaking out of an unquoted `$(…)` — measured: `print → len → json.load` in 5 sessions.
  "print", "len", "import", "from", "def", "json.load", "json.loads", "str", "int", "open(",
]);

/**
 * Programs whose "failure" is usually an answer, not a pitfall: `grep` exits 1
 * when nothing matches and the harness reports that as an error. Measured on
 * the real ledger: `grep` 14x, `head` 3x, `sed` 4x in 3 sessions each, all
 * searches that simply found nothing.
 */
/**
 * Tools every coding agent already knows. A chain made only of these teaches the
 * agent nothing it lacks: measured 26.09 on the real ledger, 6 of the 10 first
 * proposals were git add → commit → push and its cousins. A skill earns its place
 * by carrying knowledge local to this machine — its own CLIs, its own procedures —
 * so a sequence is proposed only when at least one step falls outside this set.
 */
export const UNIVERSAL_TOOLS = new Set([
  "git", "gh", "glab", "npm", "npx", "pnpm", "yarn", "bun", "deno", "node", "tsc", "python", "python3", "pip", "pip3", "uv",
  "curl", "wget", "ssh", "scp", "rsync", "ls", "cat", "cd", "pwd", "grep", "rg", "sed", "awk", "find", "head", "tail",
  "wc", "sort", "uniq", "cut", "tr", "xargs", "echo", "printf", "mkdir", "cp", "mv", "rm", "ln", "touch", "chmod", "tar",
  "zip", "unzip", "make", "docker", "brew", "sqlite3", "jq", "open", "sleep", "timeout", "pgrep", "pkill", "kill", "lsof",
  "date", "seq", "php", "composer", "diff", "cmp", "stat", "du", "df", "which", "env", "export", "test", "true", "for",
  "while", "if", "set", "time", "bash", "sh", "zsh", "sips", "ffmpeg", "defaults", "launchctl", "plutil", "security", "null",
  "nohup", "disown", "perl", "osascript", "caffeinate", "pmset", "ps", "top", "tee", "base64", "shasum", "md5", "nc",
]);
const programOfStep = (step: string): string => step.split(" ")[0] ?? step;
export const isUniversalStep = (step: string): boolean => UNIVERSAL_TOOLS.has(programOfStep(step));

/**
 * Why a call failed, as one of a few classes. A pitfall that mixes causes is not a
 * procedure: measured 26.09, "ssh-pitfall" merged network time-outs, auto-mode
 * classifier blocks and shell parse errors into one draft whose "fix" was the
 * same command. One proposal per (tool, cause) says one thing.
 */
export type ErrorClass = "timeout" | "blocked" | "auth" | "not-found" | "syntax" | "network" | "other";
export function errorClass(line: string): ErrorClass {
  if (/classifier|denied by the claude|permission for this action/i.test(line)) return "blocked";
  if (/timed out|timeout|time out/i.test(line)) return "timeout";
  if (/permission denied|unauthori[sz]ed|forbidden|401|403|auth/i.test(line)) return "auth";
  if (/not found|no such|could not resolve|unknown (command|option)|404/i.test(line)) return "not-found";
  if (/parse error|syntax error|unexpected (token|end)|unterminated|invalid (json|syntax)/i.test(line)) return "syntax";
  if (/connection (refused|reset|closed)|network|unreachable|kex_exchange|broken pipe/i.test(line)) return "network";
  return "other";
}
const CLASS_ADVICE: Record<ErrorClass, string> = {
  timeout: "It timed out. Raise the tool's own timeout or shrink the call; do not retry the identical call in a loop.",
  blocked: "The harness blocked it (auto-mode classifier or permission). Retrying does not help: tell the operator what you need to run and why, or take a path that does not need it.",
  auth: "Credentials or permissions were refused. Check which identity/key the call uses before retrying.",
  "not-found": "A command, file, host or option did not exist. Verify the name/path first.",
  syntax: "The shell or the payload could not be parsed. Write complex scripts to a file and run the file instead of quoting them inline.",
  network: "The network path failed (DNS, connect, handshake). Check reachability once; a sleeping Mac or a VPN drop looks the same.",
  other: "Read the message below before retrying.",
};

const NOT_A_PITFALL = new Set(["grep", "rg", "head", "tail", "sed", "awk", "cat", "ls", "find", "wc", "diff", "test", "[", "cmp", "pgrep"]);

/**
 * The steps one shell call performs, in order: `git commit`, `npm test`, `ssh`.
 *
 * Segments come from scope.ts, which already treats quoted text and heredoc
 * bodies as data. Measured on the real ledger (24.09): a plain line split
 * turned `python3 -c "import …"` bodies and numbered commit-message lines into
 * "steps" (`import → try: → except`, `1. → 2. → 3.`) — a grouping artefact.
 */
export function stepsOf(command: string): string[] {
  const steps: string[] = [];
  for (const seg of commandSegments(command)) {
    const prog = programOf(seg);
    if (!prog) continue;
    const words = seg.split(/\s+/).filter(Boolean);
    const at = words.findIndex((w) => (w.split("/").pop() ?? w) === prog);
    const sub = at >= 0 ? words[at + 1] : undefined;
    const word = (w: string | undefined) => !!w && /^[a-z][a-z0-9_:.-]*$/.test(w);
    let step = SUBCOMMAND_PROGRAMS.has(prog) && word(sub) ? `${prog} ${sub}` : prog;
    // `npm run` says nothing; `npm run build` is the step.
    if (sub === "run" && word(words[at + 2])) step += ` ${words[at + 2]}`;
    // Interpreters and shell grammar name no procedure (coach.ts measured this).
    if (GENERIC_PROGRAMS.has(prog) && step === prog) continue;
    if (LOOK_ONLY.has(step) || LOOK_ONLY.has(prog)) continue;
    // A program name is a word: not a quote, a variable, or a numbered line.
    if (!/^[a-z][a-z0-9_.+-]*( [a-z][a-z0-9_:.-]*){0,2}$/.test(step)) continue;
    steps.push(step);
  }
  return steps;
}

const commandOf = (e: LedgerEvent): string | null => {
  if (e.toolName !== "Bash" || !e.payload) return null;
  try {
    const p = JSON.parse(e.payload) as { tool_input?: { command?: unknown } };
    return typeof p.tool_input?.command === "string" ? p.tool_input.command : null;
  } catch {
    return null;
  }
};

/**
 * The part of a call worth showing. For a shell call keyed by its program, the
 * segment that runs that program — measured: friction's own example (the first
 * working step) showed an `echo "═══ heading"` for an ssh pitfall, which says
 * nothing about ssh. Redacted before it is clipped (see friction.ts exampleOf).
 */
function focusOf(e: LedgerEvent, key: string): string {
  const prog = key.startsWith("Bash:") ? key.slice(5) : null;
  const cmd = prog ? commandOf(e) : null;
  const seg = cmd ? commandSegments(cmd).find((s) => programOf(s) === prog) : undefined;
  if (!seg) return exampleOf(e);
  return clip(redact(seg.replace(/\s+/g, " ").trim()), 110);
}

/** What the harness said went wrong: the first line of its error, redacted. */
function errorOf(e: LedgerEvent): string | null {
  try {
    const p = JSON.parse(e.payload ?? "{}") as { tool_response?: unknown; error?: unknown; tool_use_error?: { message?: unknown } };
    // A PostToolUseFailure carries the harness's error instead of a response:
    // `error` as measured live, `tool_use_error.message` as documented.
    const r = typeof p.error === "string" ? p.error : typeof p.tool_use_error?.message === "string" ? p.tool_use_error.message : p.tool_response;
    if (typeof r !== "string") return null;
    const lines = r.split("\n").map((l) => l.trim()).filter(Boolean);
    // "Error: Exit code 255" alone says little, and the lines after it are often
    // the command's own output (measured: a script heading, `══ 1. ANAHTAR ══`,
    // came out as "the error"). Prefer a line that reads like a reason.
    const informative = lines.filter((l) => !/^(?:error:?\s*)?(?:exit code|command failed with exit code) \d+$/i.test(l));
    // Nothing that reads like a reason means nothing is said — a bare exit code
    // is not a pitfall, and guessing from output lines would be invention.
    const line = informative.find((l) => /error|denied|refused|timed out|timeout|not found|no such|permission|failed|cannot|can't|could not|invalid|fatal|unable/i.test(l));
    return line ? clip(redact(line), 160) : null;
  } catch {
    return null;
  }
}

/** A skill name: lowercase, dashes, bounded. Claude Code keys skills by it. */
export function slug(text: string): string {
  // S-021: redacted in its own case first (a lowercased key no longer looks like one), and no
  // token-like segment survives — the name is a directory and the key Claude Code knows the skill by.
  const full = redact(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").split("-")
    .filter((seg) => seg && seg !== "redacted" && !tokenLike(seg)).join("-");
  // Cut at a word boundary: `...-then-openga` reads as a typo.
  const s = full.length <= 48 ? full : full.slice(0, 49).replace(/-[^-]*$/, "");
  return s || "forged-skill";
}

/** A name segment that reads as a token: 16+ characters mixing letters and digits (a key, a hex password). */
const tokenLike = (seg: string): boolean => seg.length >= 16 && /[a-z]/i.test(seg) && /\d/.test(seg);

/** The skill write gate: a usable name, and no token-like segment in it (S-021). */
export const validName = (name: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) && !name.split("-").some(tokenLike);

const short = (sessionId: string) => sessionId.slice(0, 8);
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

function skillMarkdown(name: string, description: string, body: string): string {
  // JSON string syntax is valid YAML double-quoted syntax, so a colon or quote
  // in the description cannot break the frontmatter.
  return redact(`---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`);
}

function evidenceSection(sessionIds: string[], eventIds: number[]): string {
  return [
    "## Evidence",
    "",
    `Seen in ${sessionIds.length} separate sessions: ${sessionIds.slice(0, 8).map(short).join(", ")}${sessionIds.length > 8 ? ", ..." : ""}.`,
    `Receipts (ledger events): ${eventIds.map((id) => `#${id}`).join(", ")}. Look one up with \`opengate why\` or \`opengate forge show\`.`,
  ].join("\n");
}

type WindowOpts = { days?: number; now?: Date; minSessions?: number };

const cutoffOf = (opts: WindowOpts): number | null =>
  opts.days != null ? (opts.now ?? new Date()).getTime() - opts.days * 86_400_000 : null;

/**
 * The same call failing in several separate sessions: a pitfall worth a skill.
 * Keys come from friction.ts so this and the friction report never disagree
 * about what "the same thing" is.
 */
export function mineFriction(events: LedgerEvent[], opts: WindowOpts = {}): Draft[] {
  const min = opts.minSessions ?? FORGE_MIN_SESSIONS;
  const cutoff = cutoffOf(opts);
  const inWindow = events.filter((e) => cutoff == null || Date.parse(e.ts) >= cutoff);
  const report = friction(inWindow);
  const byKey = new Map(report.items.map((i) => [i.key, i]));
  const byId = new Map(inWindow.map((e) => [e.id, e]));

  const groups = new Map<string, { sessions: Set<string>; ids: number[] }>();
  for (const e of inWindow) {
    if (!isToolResult(e) || !failed(e)) continue;
    // A read-only shell call is keyed by its whole text, so the program has to
    // be checked on the command itself, not on the key.
    const cmd = commandOf(e);
    if (cmd && NOT_A_PITFALL.has(programOf(cmd))) continue;
    const key = frictionKeyOf(e);
    // A failure with nothing that reads like a reason is not a pitfall (errorOf's rule).
    const line = errorOf(e);
    if (!line) continue;
    const gk = `${key}\u0000${errorClass(line)}`;
    const g = groups.get(gk) ?? groups.set(gk, { sessions: new Set(), ids: [] }).get(gk)!;
    g.sessions.add(e.sessionId);
    g.ids.push(e.id);
  }

  const drafts: Draft[] = [];
  for (const [gk, g] of groups) {
    const [key, cls] = gk.split("\u0000") as [string, ErrorClass];
    const item = byKey.get(key);
    if (!item || g.sessions.size < min || g.ids.length < FORGE_MIN_FAILURES) continue;
    if (isGenericProgram(key) || NOT_A_PITFALL.has(key.replace(/^Bash:/, ""))) continue;
    const sessionIds = [...g.sessions].slice(0, MAX_SESSIONS);
    const eventIds = uniq([...g.ids.slice(0, MAX_EVENT_IDS - 1), ...(item.resolvedBy ? [item.resolvedBy.eventId] : [])]);
    const label = key.replace(/^Bash:/, "").replace(/^other:/, "").replace(/^mcp__/, "");
    const name = slug(`${label.split(/[/\\]/).filter(Boolean).slice(-2).join("-")}-${cls}-pitfall`);
    const description =
      `Use before a ${clip(redact(label), 60)} call on this machine: it failed with a ${cls} error ${g.ids.length} times across ` +
      `${g.sessions.size} separate sessions. Says why and what to do instead.`;
    const failedEvents = g.ids.map((id) => byId.get(id)).filter((e): e is LedgerEvent => !!e);
    const failedForm = failedEvents[0] ? focusOf(failedEvents[0], key) : item.example;
    const fix = item.resolvedBy ? byId.get(item.resolvedBy.eventId) : undefined;
    const fixForm = fix ? focusOf(fix, key) : null;
    // The most frequent error lines, so the pitfall says WHY, not just what.
    const errorCounts = new Map<string, number>();
    for (const e of failedEvents) {
      const line = errorOf(e);
      if (line) errorCounts.set(line, (errorCounts.get(line) ?? 0) + 1);
    }
    const errors = [...errorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const steps = fixForm && fixForm === failedForm
      ? [
          `1. The same call succeeded a few calls later (event #${item.resolvedBy!.eventId}), so the form was not the problem — what came before it was.`,
          "2. Read what the harness said below and set that up first, instead of retrying the identical call.",
        ]
      : fixForm
      ? [
          `1. The form that worked after a failure: \`${fixForm}\` (event #${item.resolvedBy!.eventId}).`,
          "2. Start from that form instead of the one below.",
        ]
      : [
          "1. No successful retry is on record for this failure — read the failing form below before trying it again.",
          "2. If it fails, change the approach; do not repeat the identical call.",
        ];
    const body = [
      `# ${label} — known pitfall`,
      "",
      "## When to use",
      "",
      `Before running \`${clip(redact(label), 80)}\`. It failed ${g.ids.length} times in ${g.sessions.size} separate sessions` +
        `${item.retried ? `, and ${item.retried} of those failures were retried within a few calls` : ""}.`,
      "",
      "## Steps",
      "",
      ...steps,
      "",
      "## Pitfall",
      "",
      CLASS_ADVICE[cls],
      "",
      `The form that failed: \`${failedForm}\``,
      ...(errors.length ? ["", "What the harness said:", ...errors.map(([l, c]) => `- \`${l.replace(/`/g, "'")}\`${c > 1 ? ` (${c}x)` : ""}`)] : []),
      "",
      evidenceSection(sessionIds, eventIds),
    ].join("\n");
    drafts.push({
      key: `friction:${key}:${cls}`,
      kind: "friction",
      name,
      description,
      markdown: skillMarkdown(name, description, body),
      sessionIds,
      eventIds,
      evidence: `${cls}: failed ${g.ids.length}x in ${g.sessions.size} sessions${item.resolvedBy ? " · a retry succeeded" : ""}`,
    });
  }
  return drafts.sort((a, b) => b.sessionIds.length - a.sessionIds.length || a.key.localeCompare(b.key));
}

/**
 * The same chain of three steps, run in several separate sessions.
 *
 * Steps are taken across consecutive shell calls AND inside one compound call,
 * because agents write `a && b && c` as often as three separate calls. Look-only
 * steps are dropped first, so `git status` between two real steps does not hide
 * the chain. Overlapping chains (a b c / b c d) are collapsed to the strongest.
 */
export function mineSequences(events: LedgerEvent[], opts: WindowOpts & { length?: number } = {}): Draft[] {
  const min = opts.minSessions ?? FORGE_MIN_SESSIONS;
  const n = opts.length ?? 3;
  const cutoff = cutoffOf(opts);

  const bySession = new Map<string, Array<{ step: string; eventId: number }>>();
  for (const e of events) {
    if (e.eventType !== "PostToolUse" || (cutoff != null && Date.parse(e.ts) < cutoff)) continue;
    const cmd = commandOf(e);
    if (!cmd || failed(e)) continue;
    const list = bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!;
    for (const step of stepsOf(cmd)) {
      // Running the same step twice in a row is one step, not a procedure.
      if (list.at(-1)?.step === step) continue;
      list.push({ step, eventId: e.id });
    }
  }

  const grams = new Map<string, { steps: string[]; sessions: Map<string, number[]> }>();
  for (const [session, list] of bySession) {
    for (let i = 0; i + n <= list.length; i++) {
      const window = list.slice(i, i + n);
      const steps = window.map((w) => w.step);
      if (new Set(steps).size < n) continue;
      const key = steps.join(" → ");
      const g = grams.get(key) ?? grams.set(key, { steps, sessions: new Map() }).get(key)!;
      if (!g.sessions.has(session)) g.sessions.set(session, uniq(window.map((w) => w.eventId)));
    }
  }

  const ranked = [...grams.entries()]
    .filter(([, g]) => g.sessions.size >= min)
    // Only chains that carry something local to this machine (UNIVERSAL_TOOLS).
    .filter(([, g]) => g.steps.some((st) => !isUniversalStep(st)))
    .sort((a, b) => b[1].sessions.size - a[1].sessions.size || a[0].localeCompare(b[0]));

  const picked: Array<[string, { steps: string[]; sessions: Map<string, number[]> }]> = [];
  for (const entry of ranked) {
    const set = new Set(entry[1].steps);
    const overlaps = picked.some(([, p]) => p.steps.filter((s) => set.has(s)).length >= n - 1);
    if (!overlaps) picked.push(entry);
  }

  return picked.map(([key, g]) => {
    const sessionIds = [...g.sessions.keys()].slice(0, MAX_SESSIONS);
    const eventIds = uniq([...g.sessions.values()].flat()).slice(0, MAX_EVENT_IDS);
    const name = slug(g.steps.join(" then "));
    const description =
      `Use when about to run ${g.steps.join(", then ")}: this exact sequence recurred in ` +
      `${g.sessions.size} separate sessions on this machine.`;
    const body = [
      `# ${g.steps.join(" → ")}`,
      "",
      "## When to use",
      "",
      `When the work calls for \`${g.steps[0]}\` followed by the rest of this chain — it has been done this way in ${g.sessions.size} separate sessions.`,
      "",
      "## Steps",
      "",
      ...g.steps.map((s, i) => `${i + 1}. \`${s}\``),
      "",
      "## Pitfall",
      "",
      "Each step is only as good as the one before it: check the previous step's exit status before running the next, and do not pipe a step into `head`/`grep` when its exit code matters.",
      "",
      evidenceSection(sessionIds, eventIds),
    ].join("\n");
    return {
      key: `sequence:${key}`,
      kind: "sequence" as const,
      name,
      description,
      markdown: skillMarkdown(name, description, body),
      sessionIds,
      eventIds,
      evidence: `ran in ${g.sessions.size} sessions`,
    };
  });
}

/**
 * Decisions (and friction notes) that pile up in one named area across
 * sessions: the standing rules of that area, as one skill. Only an explicit
 * `--area` groups — guessing an area from the text would merge unrelated
 * decisions, which is the over-report this project refuses.
 */
export function mineDecisions(notes: Note[], opts: WindowOpts = {}): Draft[] {
  const min = opts.minSessions ?? FORGE_MIN_SESSIONS;
  const cutoff = cutoffOf(opts);
  const byArea = new Map<string, Note[]>();
  for (const note of notes) {
    if (!note.area || (note.kind !== "decision" && note.kind !== "friction")) continue;
    if (cutoff != null && Date.parse(note.createdAt) < cutoff) continue;
    (byArea.get(note.area) ?? byArea.set(note.area, []).get(note.area)!).push(note);
  }
  const drafts: Draft[] = [];
  for (const [area, list] of byArea) {
    const sessions = uniq(list.map((x) => x.sessionId));
    if (sessions.length < min) continue;
    const ordered = [...list].sort((a, b) => a.id - b.id);
    const eventIds = uniq(ordered.flatMap((x) => x.sourceEventIds)).slice(0, MAX_EVENT_IDS);
    const name = slug(`${area}-standing-rules`);
    const description = `Use when working on ${clip(redact(area), 60)}: ${list.length} recorded decisions and pitfalls from ${sessions.length} separate sessions.`;
    const decisions = ordered.filter((x) => x.kind === "decision");
    const frictions = ordered.filter((x) => x.kind === "friction");
    const body = [
      `# ${area} — standing rules`,
      "",
      "## When to use",
      "",
      `Before changing anything in ${area}. These were decided or learned the hard way, each with its reason.`,
      "",
      "## Steps",
      "",
      ...(decisions.length ? decisions.map((d, i) => `${i + 1}. ${clip(redact(d.content).replace(/\s+/g, " "), 240)} (note #${d.id})`) : ["1. No decision is recorded yet; the pitfalls below are what is known."]),
      "",
      "## Pitfall",
      "",
      ...(frictions.length ? frictions.map((f) => `- ${clip(redact(f.content).replace(/\s+/g, " "), 240)} (note #${f.id})`) : ["- None recorded."]),
      "",
      evidenceSection(sessions, eventIds),
    ].join("\n");
    drafts.push({
      key: `decision:${area}`,
      kind: "decision",
      name,
      description,
      markdown: skillMarkdown(name, description, body),
      sessionIds: sessions.slice(0, MAX_SESSIONS),
      eventIds,
      evidence: `${list.length} notes in ${sessions.length} sessions`,
    });
  }
  return drafts;
}

/** Every miner, strongest evidence first. */
export function mine(events: LedgerEvent[], notes: Note[], opts: WindowOpts & { limit?: number } = {}): Draft[] {
  const all = [...mineFriction(events, opts), ...mineSequences(events, opts), ...mineDecisions(notes, opts)];
  // Two miners can land on the same name; the stronger keeps it.
  const seen = new Set<string>();
  const out: Draft[] = [];
  for (const d of all.sort((a, b) => b.sessionIds.length - a.sessionIds.length)) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    out.push(d);
  }
  return out.slice(0, opts.limit ?? 10);
}

// ── frontmatter, and the optional polish ─────────────────────────────────────

export function parseSkill(markdown: string): { name: string; description: string } | null {
  const m = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) return null;
  const field = (k: string): string | null => {
    const line = m[1]!.split(/\r?\n/).find((l) => l.startsWith(`${k}:`));
    if (!line) return null;
    const raw = line.slice(k.length + 1).trim();
    if (raw.startsWith('"')) {
      try { return JSON.parse(raw) as string; } catch { return null; }
    }
    return raw.replace(/^'(.*)'$/, "$1");
  };
  const name = field("name");
  const description = field("description");
  return name && description ? { name, description } : null;
}

export type Polisher = (system: string, user: string) => Promise<string | null>;

export const POLISH_SYSTEM =
  "You edit a SKILL.md draft for a coding agent. Keep the frontmatter `name` exactly as given. " +
  "Keep every fact, command, event number and session id; do not invent steps. Make the description say " +
  "precisely when to use the skill. Reply with the complete SKILL.md only, no commentary.";

/**
 * Let a model tidy the prose. The draft survives any bad answer: a reply that
 * renames the skill, drops its evidence or is not a SKILL.md is thrown away.
 */
export async function polishDraft(draft: Draft, polish: Polisher): Promise<{ draft: Draft; polished: boolean; why?: string }> {
  let reply: string | null;
  try {
    reply = await polish(POLISH_SYSTEM, draft.markdown);
  } catch (err) {
    return { draft, polished: false, why: redact(String(err instanceof Error ? err.message : err)).slice(0, 200) };
  }
  const text = (reply ?? "").trim().replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/, "$1");
  const meta = parseSkill(text);
  if (!meta || meta.name !== draft.name) return { draft, polished: false, why: "reply was not a SKILL.md with the same name" };
  if (!/## Evidence/.test(text)) return { draft, polished: false, why: "reply dropped the evidence section" };
  return { draft: { ...draft, description: redact(meta.description), markdown: redact(`${text}\n`) }, polished: true };
}

// ── the marked block in AGENTS.md ─────────────────────────────────────────────

export const agentsStart = (name: string) =>
  `<!-- opengate-forge:${name}:start — written by \`opengate forge accept\`; the forge owns this block -->`;
export const agentsEnd = (name: string) => `<!-- opengate-forge:${name}:end -->`;

/** Same shape as withCodexGuidance (cli.ts): one marked block, text around it untouched. */
export function withForgeBlock(existing: string, name: string, skillMarkdown: string): string {
  const body = skillMarkdown.replace(/^---[\s\S]*?\n---\n/, "").trim();
  const start = agentsStart(name), end = agentsEnd(name);
  const block = `${start}\n${body}\n${end}`;
  const i = existing.indexOf(start);
  const j = existing.indexOf(end);
  if (i >= 0 && j > i) return `${existing.slice(0, i)}${block}${existing.slice(j + end.length)}`;
  const trimmed = existing.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export const hasForgeBlock = (existing: string, name: string): boolean => existing.includes(agentsStart(name));

// ── where accepted skills go ──────────────────────────────────────────────────

export type ForgeTargets = { skillsDir: string; agentsFile: string | null };

/** Real use: ~/.claude/skills and ~/.codex/AGENTS.md. Overridable, so tests never touch either. */
export function forgeTargets(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ForgeTargets {
  return {
    skillsDir: env.OPENGATE_FORGE_SKILLS_DIR?.trim() || join(home, ".claude", "skills"),
    agentsFile: env.OPENGATE_FORGE_AGENTS_FILE?.trim() || join(home, ".codex", "AGENTS.md"),
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// ── the store ─────────────────────────────────────────────────────────────────

type Row = {
  id: number; key: string; kind: string; name: string; description: string; draft: string; status: string;
  session_ids: string; evidence: string; created_at: string; updated_at: string; decided_at: string | null;
  reason: string | null; skill_path: string | null; agents_path: string | null; written_sha: string | null;
};

export type Who = { sessionId: string; agent?: string; cwd?: string | null };

export class ForgeError extends Error {}

export class ForgeStore {
  private db: DatabaseSync;
  private ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  private hydrate(r: Row): Proposal {
    const ids = (this.db.prepare("SELECT event_id FROM forge_sources WHERE proposal_id = ? ORDER BY event_id").all(r.id) as Array<{ event_id: number }>).map((x) => x.event_id);
    return {
      id: r.id, key: r.key, kind: r.kind as ForgeKind, name: r.name, description: r.description, markdown: r.draft,
      status: r.status as ProposalStatus, sessionIds: JSON.parse(r.session_ids) as string[], eventIds: ids,
      evidence: r.evidence, createdAt: r.created_at, updatedAt: r.updated_at, decidedAt: r.decided_at, reason: r.reason,
      skillPath: r.skill_path, agentsPath: r.agents_path, writtenSha: r.written_sha,
    };
  }

  get(id: number): Proposal | null {
    const r = this.db.prepare("SELECT * FROM forge_proposals WHERE id = ?").get(id) as Row | undefined;
    return r ? this.hydrate(r) : null;
  }

  list(status?: ProposalStatus): Proposal[] {
    const rows = (status
      ? this.db.prepare("SELECT * FROM forge_proposals WHERE status = ? ORDER BY id").all(status)
      : this.db.prepare("SELECT * FROM forge_proposals ORDER BY id").all()) as Row[];
    return rows.map((r) => this.hydrate(r));
  }

  private receipt(eventType: string, who: Who, payload: Record<string, unknown>): number | null {
    try {
      return this.ledger.append({ agent: who.agent ?? "opengate", sessionId: who.sessionId, eventType, cwd: who.cwd ?? null, payload }).id;
    } catch {
      return null; // recording is fail-open; the table row already stands
    }
  }

  /**
   * Store drafts. A key seen before is never re-proposed once decided (a
   * rejected skill stays rejected — the argument is not reopened every run);
   * a still-open proposal gets its evidence refreshed.
   */
  propose(drafts: Draft[], who: Who, extra: Record<string, unknown> = {}): { created: Proposal[]; refreshed: Proposal[]; skipped: number } {
    const created: Proposal[] = [], refreshed: Proposal[] = [];
    let skipped = 0;
    const exists = this.db.prepare("SELECT 1 FROM events WHERE id = ?");
    for (const d of drafts) {
      const prev = this.db.prepare("SELECT * FROM forge_proposals WHERE key = ?").get(d.key) as Row | undefined;
      if (prev && prev.status !== "proposed") { skipped++; continue; }
      const now = new Date().toISOString();
      const ids = d.eventIds.filter((id) => exists.get(id) !== undefined);
      this.db.exec("BEGIN IMMEDIATE");
      let id: number;
      try {
        if (prev) {
          id = prev.id;
          this.db.prepare("UPDATE forge_proposals SET name = ?, description = ?, draft = ?, session_ids = ?, evidence = ?, updated_at = ? WHERE id = ?")
            .run(d.name, d.description, d.markdown, JSON.stringify(d.sessionIds), d.evidence, now, id);
          this.db.prepare("DELETE FROM forge_sources WHERE proposal_id = ?").run(id);
        } else {
          id = Number(this.db.prepare(
            `INSERT INTO forge_proposals (key, kind, name, description, draft, status, session_ids, evidence, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?)`,
          ).run(d.key, d.kind, d.name, d.description, d.markdown, JSON.stringify(d.sessionIds), d.evidence, now, now).lastInsertRowid);
        }
        const link = this.db.prepare("INSERT OR IGNORE INTO forge_sources (proposal_id, event_id) VALUES (?, ?)");
        for (const e of ids) link.run(id, e);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      const p = this.get(id)!;
      if (prev) refreshed.push(p);
      else {
        created.push(p);
        this.receipt("ForgeProposed", who, {
          proposal: id, key: redact(d.key), name: d.name, kind: d.kind, sessions: d.sessionIds.length,
          sessionIds: d.sessionIds, eventIds: ids, ...extra,
        });
      }
    }
    return { created, refreshed, skipped };
  }

  /**
   * Open proposals whose key the current miner no longer produces (its evidence
   * aged out of the window, or a stricter rule now filters it). Retired with a
   * receipted reason rather than left to look current. Accepted and rejected
   * proposals are never touched.
   */
  withdrawStale(currentKeys: Set<string>, who: Who, reason: string): Proposal[] {
    const stale = this.list("proposed").filter((p) => !currentKeys.has(p.key));
    for (const p of stale) {
      this.db.prepare("UPDATE forge_proposals SET status = 'retired', reason = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'proposed'")
        .run(reason, new Date().toISOString(), new Date().toISOString(), p.id);
      this.receipt("ForgeWithdrawn", who, { proposal: p.id, key: redact(p.key), name: p.name, reason });
    }
    return stale;
  }

  /** The accepted proposal that wrote this path, if any. */
  private ownerOfPath(path: string): Row | undefined {
    return this.db.prepare("SELECT * FROM forge_proposals WHERE skill_path = ? AND status IN ('accepted','retired') ORDER BY id DESC LIMIT 1").get(path) as Row | undefined;
  }

  private ownsAgentsBlock(name: string, agentsFile: string): boolean {
    return this.db.prepare("SELECT 1 FROM forge_proposals WHERE name = ? AND agents_path = ? AND status IN ('accepted','retired') LIMIT 1").get(name, agentsFile) !== undefined;
  }

  /**
   * Write the skill. Only ever reached from an explicit operator command.
   *
   * Every refusal is decided BEFORE anything is written, so a refused accept
   * leaves no half-installed skill behind.
   */
  accept(id: number, opts: { targets: ForgeTargets; editedMarkdown?: string | null; who: Who }): Proposal {
    const p = this.get(id);
    if (!p) throw new ForgeError(`no proposal #${id}`);
    if (p.status !== "proposed") throw new ForgeError(`proposal #${id} is ${p.status}; only an open proposal can be accepted`);

    const markdown = opts.editedMarkdown != null ? redact(opts.editedMarkdown.trim() + "\n") : p.markdown;
    const meta = parseSkill(markdown);
    if (!meta) throw new ForgeError("the skill needs frontmatter with a name and a description");
    if (!validName(meta.name)) throw new ForgeError(`'${meta.name.slice(0, 64)}' is not a usable skill name (lowercase letters, digits, dashes)`);

    const skillPath = join(opts.targets.skillsDir, meta.name, "SKILL.md");
    if (existsSync(skillPath)) {
      const owner = this.ownerOfPath(skillPath);
      const current = sha(readFileSync(skillPath, "utf8"));
      if (!owner) throw new ForgeError(`${skillPath} exists and the forge did not write it — it is not ours to overwrite`);
      if (owner.written_sha !== current) throw new ForgeError(`${skillPath} was edited after the forge wrote it — it is yours now, and the forge will not overwrite it`);
    }
    const agentsFile = opts.targets.agentsFile;
    let agentsNext: string | null = null;
    if (agentsFile) {
      const existing = existsSync(agentsFile) ? readFileSync(agentsFile, "utf8") : "";
      if (hasForgeBlock(existing, meta.name) && !this.ownsAgentsBlock(meta.name, agentsFile)) {
        throw new ForgeError(`${agentsFile} already has a forge block for '${meta.name}' that this ledger did not write`);
      }
      agentsNext = withForgeBlock(existing, meta.name, markdown);
    }

    const stamped = markdown.replace(/^(---[\s\S]*?\n---\n)/, `$1\n<!-- forged by opengate forge (proposal #${id}); accepted by the operator ${new Date().toISOString().slice(0, 10)} -->\n`);
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, stamped);
    if (agentsFile && agentsNext != null) {
      mkdirSync(dirname(agentsFile), { recursive: true });
      writeFileSync(agentsFile, agentsNext);
    }

    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE forge_proposals SET status = 'accepted', name = ?, description = ?, draft = ?, decided_at = ?, updated_at = ?,
              skill_path = ?, agents_path = ?, written_sha = ? WHERE id = ?`,
    ).run(meta.name, redact(meta.description), markdown, now, now, skillPath, agentsFile, sha(stamped), id);
    this.receipt("ForgeAccepted", opts.who, {
      proposal: id, name: meta.name, skillPath, agentsPath: agentsFile, edited: opts.editedMarkdown != null, sha256: sha(stamped),
    });
    return this.get(id)!;
  }

  reject(id: number, because: string, who: Who): Proposal {
    const p = this.get(id);
    if (!p) throw new ForgeError(`no proposal #${id}`);
    if (p.status !== "proposed") throw new ForgeError(`proposal #${id} is ${p.status}; only an open proposal can be rejected`);
    const reason = redact(because.trim());
    if (!reason) throw new ForgeError("a rejection needs its reason — that is what stops the same proposal being argued again");
    const now = new Date().toISOString();
    this.db.prepare("UPDATE forge_proposals SET status = 'rejected', reason = ?, decided_at = ?, updated_at = ? WHERE id = ?").run(reason, now, now, id);
    this.receipt("ForgeRejected", who, { proposal: id, name: p.name, key: redact(p.key), because: reason });
    return this.get(id)!;
  }
}

// ── after acceptance: was it used, did it help ───────────────────────────────

export type AfterAcceptance = {
  proposal: number;
  name: string;
  acceptedAt: string;
  daysSince: number;
  invocations: number;
  sessions: number;
  lastUsed: string | null;
  repeatRate: number | null;
  baselineRepeatRate: number | null;
  analysable: number;
  retire: boolean;
};

const matchesSkill = (invoked: string, name: string) => invoked === name || invoked.endsWith(`:${name}`);

/** skill-value, restricted to the time since the operator accepted the skill. */
export function afterAcceptance(p: Proposal, events: LedgerEvent[], opts: { now?: Date; retireDays?: number } = {}): AfterAcceptance | null {
  if (p.status !== "accepted" || !p.decidedAt) return null;
  const now = opts.now ?? new Date();
  const retireDays = opts.retireDays ?? RETIRE_AFTER_DAYS;
  const since = Date.parse(p.decidedAt);
  const after = events.filter((e) => Date.parse(e.ts) >= since);
  const report = skillValue(after);
  const mine = report.skills.filter((s) => matchesSkill(s.skill, p.name));
  const ts = new Map(after.map((e) => [e.id, e.ts]));
  let lastUsed: string | null = null;
  for (const [skill, windows] of windowsFor(after)) {
    if (!matchesSkill(skill, p.name)) continue;
    for (const w of windows) {
      const t = ts.get(w.eventId);
      if (t && (!lastUsed || t > lastUsed)) lastUsed = t;
    }
  }
  const invocations = mine.reduce((n, s) => n + s.invocations, 0);
  const daysSince = Math.floor((now.getTime() - since) / 86_400_000);
  const idleDays = lastUsed ? Math.floor((now.getTime() - Date.parse(lastUsed)) / 86_400_000) : daysSince;
  return {
    proposal: p.id, name: p.name, acceptedAt: p.decidedAt, daysSince, invocations,
    sessions: mine.reduce((n, s) => n + s.sessions, 0), lastUsed,
    repeatRate: mine.length === 1 ? mine[0]!.repeatRate : null,
    baselineRepeatRate: report.baselineRepeatRate,
    analysable: mine.reduce((n, s) => n + s.analysable, 0),
    retire: daysSince >= retireDays && idleDays >= retireDays,
  };
}

// ── the census: how many installed skills are ever used ──────────────────────

export type Census = { dir: string; installed: number; invoked: number; never: string[]; used: Array<{ name: string; invocations: number }> };

/** Every skill directory with a SKILL.md, named by its frontmatter (or its folder). */
export function installedSkills(dir: string): Array<{ dir: string; name: string }> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ dir: string; name: string }> = [];
  for (const entry of entries.sort()) {
    const file = join(dir, entry, "SKILL.md");
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    let name = entry;
    try {
      name = parseSkill(readFileSync(file, "utf8"))?.name ?? entry;
    } catch { /* the folder name will do */ }
    out.push({ dir: entry, name });
  }
  return out;
}

export function census(dir: string, events: LedgerEvent[]): Census {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (e.toolName !== SKILL_TOOL || e.eventType !== "PostToolUse" || !e.payload) continue;
    try {
      const s = (JSON.parse(e.payload) as { tool_input?: { skill?: unknown } }).tool_input?.skill;
      if (typeof s === "string" && s) counts.set(s, (counts.get(s) ?? 0) + 1);
    } catch { /* not a skill load we can read */ }
  }
  const used: Census["used"] = [];
  const never: string[] = [];
  for (const s of installedSkills(dir)) {
    let n = 0;
    for (const [invoked, c] of counts) if (matchesSkill(invoked, s.name) || matchesSkill(invoked, s.dir)) n += c;
    if (n) used.push({ name: s.name, invocations: n });
    else never.push(s.name);
  }
  used.sort((a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name));
  return { dir, installed: used.length + never.length, invoked: used.length, never, used };
}

// ── rendering ────────────────────────────────────────────────────────────────

export function renderProposals(ps: Proposal[], measures: Map<number, AfterAcceptance>): string {
  if (!ps.length) return "No forge proposals yet.  opengate forge propose  mines the ledger for them.";
  const lines: string[] = [];
  for (const p of ps) {
    lines.push(`  #${String(p.id).padStart(3)}  ${p.status.padEnd(8)}  ${p.name.padEnd(40)} ${p.kind.padEnd(8)} ${p.evidence}`);
    const m = measures.get(p.id);
    if (m) {
      const rr = m.repeatRate == null ? "—" : `${Math.round(m.repeatRate * 100)}%`;
      const base = m.baselineRepeatRate == null ? "—" : `${Math.round(m.baselineRepeatRate * 100)}%`;
      lines.push(`         since accepted ${m.daysSince}d: loaded ${m.invocations}x in ${m.sessions} session(s)` +
        (m.invocations ? ` · repeat ${rr} vs baseline ${base} (n=${m.analysable})` : "") +
        (m.retire ? `  → retire? (unused ${RETIRE_AFTER_DAYS}+ days — a proposal, nothing is removed)` : ""));
    }
    if (p.status === "rejected" && p.reason) lines.push(`         rejected because: ${p.reason}`);
  }
  return lines.join("\n");
}

export function renderCensus(c: Census): string {
  if (!c.installed) return `Installed skills: none found in ${c.dir}.`;
  return `Installed skills: ${c.installed} in ${c.dir} · ${c.invoked} ever invoked (per this ledger) · ${c.never.length} never invoked`;
}

export function renderProposal(p: Proposal): string {
  return [
    `Proposal #${p.id} · ${p.status} · ${p.kind} · ${p.evidence}`,
    `Sessions (${p.sessionIds.length}): ${p.sessionIds.map(short).join(", ")}`,
    `Events: ${p.eventIds.map((id) => `#${id}`).join(", ") || "—"}`,
    ...(p.skillPath ? [`Written to: ${p.skillPath}${p.agentsPath ? ` and a block in ${p.agentsPath}` : ""}`] : []),
    ...(p.reason ? [`Rejected because: ${p.reason}`] : []),
    "",
    redact(p.markdown).trimEnd(),
  ].join("\n");
}
