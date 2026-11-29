/**
 * Skill Forge: repeated multi-step workflows in the ledger -> candidate skills.
 *
 * Detection is mechanical and local. Each tool result becomes a step token
 * (`git push`, `npm test`, `mcp__x__y`); runs of tokens that recur >= 3 times
 * across >= 2 sessions become a candidate. A candidate carries
 *   - RECEIPTS: the ledger event ids it was learned from,
 *   - a MEASURED benefit estimate (retries, detours and failures seen in the
 *     observed occurrences — never a projection),
 *   - pitfalls taken from the failed calls inside the occurrences, with the
 *     call that fixed each one,
 *   - the exact commands that worked, secrets redacted.
 * Nothing is promoted automatically: `promote` writes a file only on an
 * explicit human command, and rejection is remembered as a ledger event.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { failed, programOf } from "./friction.ts";
import { isToolResult, type LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { generalisePaths, interpreterToken, isDomainToken, rankScore, renderStep, similarSteps, unwrap, unwrapGroup } from "./skill-forge-quality.ts";

export const MIN_OCCURRENCES = 3;
export const MIN_SESSIONS = 2;
export const MIN_STEPS = 2;
export const MAX_STEPS = 6;
/** A pause longer than this ends a workflow run. */
export const RUN_GAP_MS = 30 * 60_000;
const MAX_RECEIPTS = 60;

/** File and planning tools carry the work of every workflow; they would make every pattern look alike. */
const FRAME_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookRead", "Skill", "Grep", "Glob", "TodoWrite", "read_file", "write_file", "patch", "search_files"]);
const SUBCOMMAND_PROGRAMS = new Set(["git", "npm", "pnpm", "yarn", "docker", "systemctl", "gh", "cargo", "go", "opengate", "kubectl", "pip", "brew", "apt", "make", "npx", "node"]);
const SCAFFOLD = new Set(["echo", "printf", "set", "export", "true", ":", "source", ".", "unset", "local", "readonly", "sleep", "cd"]);
const SHELL_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "time"]);
const NO_PROGRAM = new Set(["for", "case", "select", "function", "done", "fi", "esac", "}", ")", "in", "[", "[[", "]]", "test", "((" ]);

export type Step = { token: string; first: LedgerEvent; last: LedgerEvent; attempts: number; failedAttempts: number; ok: boolean; events: LedgerEvent[] };

export type SkillCandidate = {
  id: string;
  name: string;
  description: string;
  steps: string[];
  /** The exact calls that worked, one per step, secrets redacted. */
  commands: string[];
  pitfalls: Array<{ step: string; error: string; fix?: string }>;
  occurrences: number;
  sessions: number;
  /** Fully successful occurrences. */
  cleanOccurrences: number;
  benefit: {
    failedCalls: number;
    retryCalls: number;
    detourCalls: number;
    callsSavedPerUse: number;
    callsSavedObserved: number;
    basis: string;
  };
  /** Ledger event ids this candidate was learned from (capped; `receiptsTotal` is the full count). */
  receipts: number[];
  receiptsTotal: number;
  /** Steps that name a tool family or project script beyond the generic Unix/git vocabulary; a candidate with none is a raw sequence. */
  domainSteps: number;
  generic: boolean;
  /** Measured benefit as one number (failures x3, repeats x2, between-step calls x0.5 capped per occurrence); the ranking key. */
  score: number;
  /** Near-duplicate candidates folded into this one (their ids), see `--all` for the unfolded list. */
  variants: string[];
  firstSeen: string;
  lastSeen: string;
  status: "candidate" | "rejected" | "promoted";
  /** `procedure`: a stretch of work that ends in a verified success signal (skill-procedures.ts); absent for a step n-gram. */
  kind?: "procedure";
  signal?: string;
  /** Names of the placeholders the commands use ({issue}, {branch}, {sha}, {path}, {date}, {worktree}, {repo}). */
  params?: string[];
};

type Parsed = { tool_input?: Record<string, unknown>; tool_response?: unknown };
const RESPONSE_KEEP = 4_000;
const KEPT_RESPONSE_FIELDS = ["stderr", "error", "output", "stdout", "is_error", "interrupted"];

/** The response, cut to what a miner reads (the first lines of an error, a status code): a whole tool output is megabytes. */
function leanResponse(r: unknown): unknown {
  if (typeof r === "string") return r.length > RESPONSE_KEEP ? r.slice(0, RESPONSE_KEEP) : r;
  if (r && typeof r === "object" && !Array.isArray(r)) {
    const o = r as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of KEPT_RESPONSE_FIELDS) if (k in o) out[k] = typeof o[k] === "string" && (o[k] as string).length > RESPONSE_KEEP ? (o[k] as string).slice(0, RESPONSE_KEEP) : o[k];
    return out;
  }
  return r;
}

/**
 * One parse per event for every miner (n-grams and procedures both walk all calls several times; on a 120k-event ledger the
 * repeated JSON.parse of every payload was most of the time). The result is lean, not the whole payload.
 */
const parsed = new WeakMap<LedgerEvent, Parsed | null>();
export const parse = (e: LedgerEvent): Parsed | null => {
  if (!e.payload) return null;
  if (parsed.has(e)) return parsed.get(e)!;
  let out: Parsed | null = null;
  try {
    const p = JSON.parse(e.payload) as Parsed;
    out = { ...(p.tool_input !== undefined ? { tool_input: p.tool_input } : {}), ...(p.tool_response !== undefined ? { tool_response: leanResponse(p.tool_response) } : {}) };
  } catch { out = null; }
  parsed.set(e, out);
  return out;
};

/** `friction.failed` over the cached parse (same rule: Claude Code's failure event, an `Error…` string, `is_error` / `interrupted`). */
const callFailed = (e: LedgerEvent): boolean => {
  if (e.eventType === "PostToolUseFailure") return true;
  const r = parse(e)?.tool_response;
  if (typeof r === "string") return /^error\b/i.test(r.trim());
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    return o.is_error === true || o.interrupted === true;
  }
  return false;
};

function shellTokens(command: string, cwd?: string | null, firstOnly = false): string[] {
  const out: string[] = [];
  for (const seg of command.trim().split(/&&|\|\||;|\n/)) {
    const all = seg.trim().split(/\s+/).filter(Boolean).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    // `do grep …` / `then npm test`: the loop or branch keyword is not the program; `for x in …`, `done`, `fi` name none.
    while (all.length && SHELL_KEYWORDS.has(all[0]!)) all.shift();
    if (!all.length || NO_PROGRAM.has(all[0]!)) continue;
    const words = unwrapGroup(unwrap(all));
    const prog = (words[0] ?? "").split("/").pop() ?? "";
    if (!prog || SCAFFOLD.has(prog) || !/^[A-Za-z0-9_.$]/.test(prog) || prog.endsWith(")")) continue; // `-d)` / `(x`: a fragment of a subshell or flag, not a program
    if (programOf(seg) === "") continue;
    const script = interpreterToken(prog, words.slice(1), cwd);
    const sub = words[1];
    const tok = script ?? (SUBCOMMAND_PROGRAMS.has(prog) && sub && /^[a-z][a-z0-9:_-]*$/.test(sub) ? `${prog} ${sub}` : prog);
    out.push(tok);
    if (firstOnly) break;
  }
  return out;
}

function shellToken(command: string, cwd?: string | null): string | null {
  return shellTokens(command, cwd, true)[0] ?? null;
}

/** Every program a (possibly chained) command runs, in order: `bash ship.sh && ssh host 'md5sum …'` -> [bash ship.sh, ssh]. */
export const commandTokens = (command: string, cwd?: string | null): string[] => shellTokens(command, cwd);

/** The workflow token of one tool result, or null when it is framing (file tools). */
export function stepToken(e: LedgerEvent): string | null {
  const tool = e.toolName ?? "";
  if (FRAME_TOOLS.has(tool)) return null;
  const p = parse(e);
  const input = p?.tool_input ?? {};
  if (typeof input.command === "string") return shellToken(input.command, e.cwd);
  if (typeof input.action === "string") return `${tool}:${input.action}`;
  return tool || null;
}

/** The call as it was made, redacted, path-generalised and bounded: what a skill can tell the reader to run. */
export function callText(e: LedgerEvent): string {
  const p = parse(e);
  const input = p?.tool_input ?? {};
  let text: string;
  if (typeof input.command === "string") text = input.command.trim();
  else if (typeof input.action === "string") text = `${e.toolName ?? "tool"} action=${input.action}`;
  else text = e.toolName ?? "tool";
  const safe = generalisePaths(redact(text), e.cwd);
  return safe.length > 400 ? `${safe.slice(0, 397)}...` : safe;
}

function errorText(e: LedgerEvent): string {
  const p = parse(e);
  const r = p?.tool_response;
  let t = "";
  if (typeof r === "string") t = r;
  else if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    t = String(o.stderr ?? o.error ?? o.output ?? o.stdout ?? "");
  }
  const line = t.split("\n").map((x) => x.trim()).find((x) => x.length > 0) ?? "failed";
  const safe = redact(line);
  return safe.length > 160 ? `${safe.slice(0, 157)}...` : safe;
}

type Run = { session: string; calls: LedgerEvent[]; steps: Step[] };

/** Per-session runs of steps; consecutive identical tokens collapse into one step (a retry is not a new step). */
export function buildRuns(events: LedgerEvent[]): Run[] {
  const ordered = events.filter(isToolResult).sort((a, b) => (a.ts === b.ts ? a.id - b.id : a.ts < b.ts ? -1 : 1));
  const bySession = new Map<string, LedgerEvent[]>();
  for (const e of ordered) (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);
  const runs: Run[] = [];
  for (const [session, calls] of bySession) {
    let cur: Run | null = null;
    let prevTs = NaN;
    for (const e of calls) {
      const ts = Date.parse(e.ts);
      if (cur && Number.isFinite(prevTs) && ts - prevTs > RUN_GAP_MS) cur = null;
      prevTs = ts;
      const tok = stepToken(e);
      if (tok === null) { if (cur) cur.calls.push(e); continue; }
      if (!cur) { cur = { session, calls: [], steps: [] }; runs.push(cur); }
      cur.calls.push(e);
      const last = cur.steps[cur.steps.length - 1];
      const bad = callFailed(e);
      if (last && last.token === tok) {
        last.last = e; last.attempts++; last.events.push(e);
        if (bad) last.failedAttempts++;
        last.ok = !bad;
      } else {
        cur.steps.push({ token: tok, first: e, last: e, attempts: 1, failedAttempts: bad ? 1 : 0, ok: !bad, events: [e] });
      }
    }
  }
  return runs;
}

type Occ = { run: Run; start: number; len: number };

const idOf = (tokens: string[]): string => `sk-${createHash("sha256").update(tokens.join("\u0000")).digest("hex").slice(0, 8)}`;

function slug(tokens: string[]): string {
  const parts: string[] = [];
  for (const t of tokens) for (const w of t.replace(/^mcp__/, "").split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    const x = w.toLowerCase();
    if (!parts.includes(x)) parts.push(x);
  }
  const s = parts.slice(0, 6).join("-").slice(0, 48).replace(/-+$/, "");
  return s || "workflow";
}

const isSub = (small: string[], big: string[]): boolean => {
  if (small.length >= big.length) return false;
  outer: for (let i = 0; i + small.length <= big.length; i++) {
    for (let j = 0; j < small.length; j++) if (big[i + j] !== small[j]) continue outer;
    return true;
  }
  return false;
};

export type ForgeOptions = { minOccurrences?: number; minSessions?: number; status?: Map<string, "rejected" | "promoted">; /** every raw sequence, uncollapsed (generic ones too) */ all?: boolean };

export function mineCandidates(events: LedgerEvent[], opts: ForgeOptions = {}): SkillCandidate[] {
  const minOcc = opts.minOccurrences ?? MIN_OCCURRENCES;
  const minSes = opts.minSessions ?? MIN_SESSIONS;
  const runs = buildRuns(events);
  const grams = new Map<string, { tokens: string[]; occs: Occ[] }>();
  for (const run of runs) {
    const ends = new Map<string, number>();
    for (let n = MIN_STEPS; n <= MAX_STEPS; n++) {
      for (let i = 0; i + n <= run.steps.length; i++) {
        const tokens = run.steps.slice(i, i + n).map((s) => s.token);
        if (new Set(tokens).size < 2) continue;
        const key = tokens.join("\u0000");
        if ((ends.get(key) ?? -1) > i) continue; // overlapping repeat of itself
        ends.set(key, i + n);
        const g = grams.get(key) ?? grams.set(key, { tokens, occs: [] }).get(key)!;
        g.occs.push({ run, start: i, len: n });
      }
    }
  }
  const eligible = [...grams.values()].filter((g) =>
    g.occs.length >= minOcc && new Set(g.occs.map((o) => o.run.session)).size >= minSes &&
    g.occs.some((o) => o.run.steps.slice(o.start, o.start + o.len).every((s) => s.ok)));
  eligible.sort((a, b) => b.tokens.length - a.tokens.length || b.occs.length - a.occs.length || a.tokens.join().localeCompare(b.tokens.join()));
  const accepted: typeof eligible = [];
  for (const g of eligible) {
    if (accepted.some((big) => isSub(g.tokens, big.tokens) && g.occs.length <= big.occs.length)) continue;
    accepted.push(g);
  }
  const out = accepted.map((g) => buildCandidate(g.tokens, g.occs, opts.status));
  const byScore = (a: SkillCandidate, b: SkillCandidate): number =>
    b.score - a.score || b.benefit.callsSavedObserved - a.benefit.callsSavedObserved || b.sessions - a.sessions || a.id.localeCompare(b.id);
  out.sort(byScore);
  if (opts.all) return out;
  // Default view: only sequences with a domain-specific step, near-duplicates folded into the best-scored member of the family.
  const kept: SkillCandidate[] = [];
  for (const c of out) {
    if (c.generic) continue;
    const fam = kept.find((k) => similarSteps(k.steps, c.steps));
    if (fam) { fam.variants.push(c.id); continue; }
    kept.push(c);
  }
  return kept;
}

function buildCandidate(tokens: string[], occs: Occ[], status?: Map<string, "rejected" | "promoted">): SkillCandidate {
  const id = idOf(tokens);
  const sessions = new Set(occs.map((o) => o.run.session));
  let failedCalls = 0, retryCalls = 0, detourCalls = 0, clean = 0;
  const receipts = new Set<number>();
  const pitfalls = new Map<string, { step: string; error: string; fix?: string }>();
  const best = tokens.map(() => new Map<string, number>());
  let first = "", last = "";
  for (const o of occs) {
    const steps = o.run.steps.slice(o.start, o.start + o.len);
    if (steps.every((s) => s.ok)) clean++;
    const lo = o.run.calls.indexOf(steps[0]!.first);
    const hi = o.run.calls.indexOf(steps[steps.length - 1]!.last);
    const inStep = steps.reduce((n, s) => n + s.attempts, 0);
    if (lo >= 0 && hi >= lo) detourCalls += Math.max(0, hi - lo + 1 - inStep);
    steps.forEach((s, k) => {
      failedCalls += s.failedAttempts;
      retryCalls += s.attempts - 1;
      s.events.forEach((e) => receipts.add(e.id));
      if (s.first.ts < first || !first) first = s.first.ts;
      if (s.last.ts > last) last = s.last.ts;
      if (s.ok) { const c = callText(s.last); best[k]!.set(c, (best[k]!.get(c) ?? 0) + 1); }
      if (s.failedAttempts > 0) {
        const bad = s.events.find((e) => failed(e))!;
        const fixEv = s.ok ? s.last : undefined;
        const error = errorText(bad);
        const key = `${s.token}|${error}`;
        if (!pitfalls.has(key)) pitfalls.set(key, { step: s.token, error, ...(fixEv ? { fix: callText(fixEv) } : {}) });
      }
    });
  }
  const commands = best.map((m, k) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? tokens[k]!);
  const per = occs.length ? (retryCalls + detourCalls) / occs.length : 0;
  const all = [...receipts].sort((a, b) => a - b);
  const name = slug(tokens);
  const benefit = { failedCalls, retryCalls, detourCalls };
  const domainSteps = tokens.filter(isDomainToken).length;
  return {
    id, name,
    description: `Use when you need to run ${tokens.join(" -> ")} in order (seen ${occs.length} times in ${sessions.size} sessions).`,
    steps: tokens, commands,
    pitfalls: [...pitfalls.values()].slice(0, 5),
    occurrences: occs.length, sessions: sessions.size, cleanOccurrences: clean,
    benefit: {
      failedCalls, retryCalls, detourCalls,
      callsSavedPerUse: Math.round(per * 100) / 100,
      callsSavedObserved: retryCalls + detourCalls,
      basis: `measured over ${occs.length} observed occurrences: ${retryCalls} repeated attempts + ${detourCalls} calls between steps; ${failedCalls} failed calls the pitfalls below would avoid`,
    },
    receipts: all.slice(0, MAX_RECEIPTS), receiptsTotal: all.length,
    domainSteps, generic: domainSteps === 0, score: rankScore(benefit, occs.length, sessions.size, domainSteps, tokens.length), variants: [],
    firstSeen: first, lastSeen: last,
    status: status?.get(id) ?? "candidate",
  };
}

/** The SKILL.md a human would be promoting. Every string was redacted on the way in; one more pass at render. */
export function renderSkill(c: SkillCandidate): string {
  const lines = [
    "---",
    `name: ${c.name}`,
    `description: ${c.description.replace(/\n/g, " ")}`,
    "---",
    "",
    `# ${c.name}`,
    "",
    "## Steps",
    ...c.commands.map((cmd, i) => renderStep(i + 1, cmd)),
    "",
  ];
  const placeholders = [...new Set([...(c.params ?? []), ...(c.commands.join(" ").match(/\{(?:worktree|repo|home)\}/g) ?? []).map((x) => x.slice(1, -1))])];
  if (c.kind === "procedure") {
    lines.push(`Done when: ${c.signal ?? "the last step succeeds"} — every observed run ended there.`, "");
  }
  if (placeholders.length) {
    lines.push("## Parameters", ...placeholders.map((p) => `- \`{${p}}\` — fill in for this run`), "");
  }
  if (c.pitfalls.length) {
    lines.push("## Pitfalls (seen failing before)");
    for (const p of c.pitfalls) lines.push(`- \`${p.step}\` failed with: ${p.error}${p.fix ? ` — worked after: \`${p.fix.split("\n")[0]}\`` : ""}`);
    lines.push("");
  }
  lines.push(
    "## Evidence",
    `- Candidate ${c.id}; ${c.occurrences} occurrences (${c.cleanOccurrences} clean) in ${c.sessions} sessions, ${c.firstSeen.slice(0, 10)} to ${c.lastSeen.slice(0, 10)}.`,
    `- Benefit (${c.benefit.basis}).`,
    `- Learned from ledger events: ${c.receipts.join(", ")}${c.receiptsTotal > c.receipts.length ? ` (+${c.receiptsTotal - c.receipts.length} more)` : ""}. Check with \`opengate why\` / \`opengate log\`.`,
    "",
  );
  return redact(lines.join("\n"));
}

export function renderCandidateLine(c: SkillCandidate): string {
  const fam = c.variants.length ? `  (+${c.variants.length} similar)` : "";
  const raw = c.generic ? "  [generic sequence]" : c.kind === "procedure" ? `  [procedure → ${c.signal ?? "verified"}${c.params?.length ? `; params ${c.params.map((p) => `{${p}}`).join(" ")}` : ""}]` : "";
  return redact(`${c.id}  ${c.status === "candidate" ? "" : `[${c.status}] `}${c.name}  ${c.occurrences}x/${c.sessions} sessions  score ${c.score}  saves ~${c.benefit.callsSavedPerUse} calls/use (${c.benefit.callsSavedObserved} observed), ${c.benefit.failedCalls} failures  steps: ${c.steps.join(" -> ")}${fam}${raw}`);
}

export function renderCandidate(c: SkillCandidate): string {
  return `${renderCandidateLine(c)}\n\nreceipts: ${c.receipts.join(", ")}${c.receiptsTotal > c.receipts.length ? ` (+${c.receiptsTotal - c.receipts.length})` : ""}\nbenefit: ${redact(c.benefit.basis)}\n\n${renderSkill(c)}`;
}

/** Statuses written by reject/promote, newest event wins. */
export function statusFromEvents(events: LedgerEvent[]): Map<string, "rejected" | "promoted"> {
  const m = new Map<string, "rejected" | "promoted">();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.eventType !== "SkillCandidateRejected" && e.eventType !== "SkillPromoted") continue;
    try {
      const id = (JSON.parse(e.payload ?? "{}") as { id?: unknown }).id;
      if (typeof id === "string") m.set(id, e.eventType === "SkillPromoted" ? "promoted" : "rejected");
    } catch { /* unreadable status event: ignore */ }
  }
  return m;
}

export function findCandidate(cands: SkillCandidate[], ref: string): SkillCandidate | { error: string } {
  const hits = cands.filter((c) => c.id === ref || c.id.startsWith(ref.startsWith("sk-") ? ref : `sk-${ref}`));
  if (hits.length === 1) return hits[0]!;
  return { error: hits.length ? `ambiguous candidate '${redact(ref)}'` : `no candidate '${redact(ref)}' — run: opengate skills candidates --all` };
}

/** Write <dir>/<name>/SKILL.md. Refuses to overwrite. Returns the path. */
export function writeSkill(c: SkillCandidate, dir: string, force = false): { path: string; sha256: string } {
  const root = resolve(dir);
  const folder = join(root, c.name);
  const path = join(folder, "SKILL.md");
  if (existsSync(path) && !force) throw new Error(`${path} already exists (use --force to overwrite)`);
  mkdirSync(folder, { recursive: true });
  const text = renderSkill(c);
  writeFileSync(path, text, { mode: 0o644 });
  return { path, sha256: createHash("sha256").update(text).digest("hex") };
}
