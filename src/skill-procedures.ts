/**
 * Skill procedures: the level above Skill Forge's step n-grams.
 *
 * A PROCEDURE is a stretch of work that ENDS in a verified success signal — tests pass, a deploy is checksum-verified
 * on the remote, an HTTP check answers 200, a push goes through, a release battery is green. We find every successful
 * signal call, walk back over the steps that led to it (same run, no long pause, not past the previous signal of the same
 * kind), keep the procedure-level domain steps, and group windows that did the same distinct things. A group needs
 *   - >= 3 occurrences in >= 2 sessions (the Forge thresholds),
 *   - >= 2 DISTINCT domain steps (`npm test` alone is a command, not a procedure),
 * and every member ends in the signal, so a candidate is something that has actually worked, not a habit.
 *
 * Arguments are parameters, not constants: issue/PR numbers -> {issue}/{pr}, branch names -> {branch}, hashes -> {sha},
 * file paths -> {path}, timestamps -> {date}. Two deploys of two different tickets are one procedure.
 */
import { failed } from "./friction.ts";
import type { LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { buildRuns, callText, commandTokens, mineCandidates, MIN_OCCURRENCES, MIN_SESSIONS, parse, type ForgeOptions, type Step, type SkillCandidate } from "./skill-forge.ts";
import { isDomainToken, rankScore, similarSteps } from "./skill-forge-quality.ts";
import { createHash } from "node:crypto";

export type Signal = "tests" | "deploy-verify" | "http-check" | "push" | "release" | "battery";

const SIGNAL_TEXT: Record<Signal, string> = {
  tests: "the tests pass",
  "deploy-verify": "the deployed files verify by checksum on the remote",
  "http-check": "an HTTP check answers 200",
  push: "the push goes through",
  release: "the release is published",
  battery: "the release battery is green",
};

/** A pause longer than this between two steps ends the walk back. */
const WINDOW_GAP_MS = 15 * 60_000;
const MAX_WINDOW = 8;
/** Operations vocabulary that is generic as a command but names the procedure when it recurs (a deploy IS ssh + scp + md5sum). */
const OPS = new Set(["ssh", "scp", "rsync", "curl", "md5sum", "sha256sum", "shasum", "git push", "git tag", "git merge", "git rebase", "git cherry-pick"]);

const commandOf = (e: LedgerEvent): string => {
  const c = parse(e)?.tool_input?.command;
  return typeof c === "string" ? c : "";
};
const responseOf = (e: LedgerEvent): string => {
  const r = parse(e)?.tool_response;
  return typeof r === "string" ? r : JSON.stringify(r ?? "");
};

/** Scripts compare by file name (`bash ~/work/deploy/gb-ship.sh` and `bash /home/x/work/deploy/gb-ship.sh` are one step). */
const canon = (tok: string): string => tok.replace(/^(\S+) (?:\S*\/)?([^/\s]+\.(?:sh|bash|py|mjs|cjs|js|ts|php|rb|pl))$/, "$1 $2");

/** Agent built-ins and shell leftovers that look like programs but are not (`memory`, `$E`, `root@host`). */
const KNOWN_SINGLE = new Set(["docker", "systemctl", "kubectl", "make", "cargo", "go", "terraform", "ansible", "helm", "gh", "npm", "pnpm", "yarn", "pip", "brew", "opengate", "rsync", "ssh", "scp", "curl", "md5sum", "sha256sum", "shasum", "php", "composer", "mysql", "mysqldump", "psql", "pg_dump", "crontab", "certbot", "nginx", "git"]);
/**
 * A step that names the work, not just its plumbing: a script, `python -m pkg`, an MCP tool, a tool family (`gh`, `docker`,
 * `systemctl`, `opengate`), a remote hop (`ssh`/`scp`/`rsync`). `npm run`, `npm test`, `curl`, `git …`, `md5sum` are the
 * vocabulary a signal is made of; two of them in a row are still a command with a preamble.
 */
export const isSpecificStep = (tok: string): boolean => {
  if (!isProcStep(tok)) return false;
  if (tok.startsWith("mcp__") || /\.(?:sh|bash|py|mjs|cjs|js|ts|php|rb|pl)$/.test(tok) || /^\S+ -m \S+/.test(tok)) return true;
  return /^(?:gh|docker|systemctl|kubectl|make|cargo|terraform|ansible|helm|opengate|ssh|scp|rsync|mysql|mysqldump|psql|crontab|certbot)\b/.test(tok);
};

const isProcStep = (tok: string): boolean => {
  if (/^[$@]|@|^root|\$/.test(tok)) return false;
  if (tok.startsWith("mcp__")) return true;
  if (OPS.has(tok) || OPS.has(tok.split(" ")[0] ?? "")) return true;
  if (tok === "git" || tok.startsWith("git ")) return false;
  if (!tok.includes(" ")) return KNOWN_SINGLE.has(tok) && isDomainToken(tok);
  return isDomainToken(tok);
};

/** Which success signal does this OK call carry, if any? `remoteSeen`: the window already held ssh/scp/rsync. */
export function signalOf(cmd: string, response: string, remoteSeen: boolean): Signal | null {
  if (!cmd) return null;
  if (/release[-:_ ]?(?:battery|check)|parity[-_]battery|bypass-corpus/.test(cmd)) return "battery";
  if (/\b(?:md5sum|sha256sum|shasum|md5)\b/.test(cmd) && (remoteSeen || /\b(?:ssh|scp|rsync)\b/.test(cmd))) return "deploy-verify";
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\bpytest\b|\bvitest\b|\bjest\b|\bgo\s+test\b|\bcargo\s+test\b|\bphpunit\b|\bmake\s+test\b/.test(cmd)) return "tests";
  if (/\bcurl\b/.test(cmd) && /http_code|-I\b|--head|-o\s+\/dev\/null/.test(cmd) && /\b200\b/.test(response)) return "http-check";
  if (/\bgh\s+release\s+create\b|\bnpm\s+publish\b/.test(cmd)) return "release";
  if (/\bgit\s+(?:-C\s+\S+\s+)?push\b/.test(cmd) && !/--dry-run/.test(cmd)) return "push";
  return null;
}

const HASH = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g;
const BRANCH_WORDS = new Set(["origin", "upstream", "main", "master", "HEAD", "develop"]);

/** Arguments -> parameters. Returns the text and the parameter names it used. */
export function parametrize(text: string): { text: string; params: string[] } {
  const params = new Set<string>();
  const sub = (re: RegExp, to: string, name: string): void => { const before = text; text = text.replace(re, to); if (text !== before) params.add(name); };
  text = text.replace(/\b(\d{4}-\d{2}-\d{2}[T_ ]\d{2}[:.]?\d{2}[:.]?\d{0,2}Z?|\d{8}_\d{6})\b/g, () => { params.add("date"); return "{date}"; });
  sub(/\b(gh\s+(?:issue|pr)\s+(?:view|comment|close|edit|merge|checkout|diff|reopen)\s+)\d+/g, "$1{issue}", "issue");
  sub(/#\d{1,6}\b/g, "#{issue}", "issue");
  // `feat/123-x`, `emru/b22`. At least two letters before the slash: `s/0.9/1.0/` is a sed expression, not a branch.
  sub(/(?<![\w/.{-])[A-Za-z][\w.-]+\/\d+[\w.-]*/g, "{branch}", "branch");
  text = text.replace(/\b(git\s+(?:-C\s+\S+\s+)?(?:checkout|switch|push|merge|rebase|branch|fetch|pull|cherry-pick)(?:\s+-[-\w]+)*(?:\s+origin)?\s+)([\w][\w./-]*)/g, (m, pre: string, name: string) => {
    if (BRANCH_WORDS.has(name) || /^[0-9a-f]{7,40}$/.test(name)) return m;
    params.add("branch");
    return `${pre}{branch}`;
  });
  sub(HASH, "{sha}", "sha");
  sub(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "{host}", "host");
  // Path-like arguments (not the program itself): anything with a directory part and a file extension, or an absolute path.
  text = text.split(/(\s+)/).map((w, i) => {
    if (i === 0 || /^\s+$/.test(w)) return w;
    if (/^["']?(?:\{(?:worktree|repo|home)\}|~|\.{1,2})?\/[^\s"']*\.[A-Za-z0-9]{1,6}["']?$/.test(w) || /^["']?\/[\w.-]+\/[^\s"']+["']?$/.test(w)) { params.add("path"); return "{path}"; }
    return w;
  }).join("");
  return { text, params: [...params] };
}

const IGNORED_DIRS = new Set(["deploy", "scratch", "tmp", "bin", "reports", "cache", "node_modules", "dist", "src", "ops", "scripts"]);
const projectOf = (cmds: string[], cwd: string | null): string => {
  const count = new Map<string, number>();
  for (const c of cmds) for (const m of c.matchAll(/\/(?:work|projects?|src|code|repos|dev)\/([A-Za-z][\w.-]*)/g)) {
    const p = m[1]!.replace(/-[a-z]?\d+\w*$/, "").replace(/^wt-/, "");
    if (IGNORED_DIRS.has(p)) continue;
    count.set(p, (count.get(p) ?? 0) + 1);
  }
  const top = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (top) return top;
  const base = (cwd ?? "").split("/").filter(Boolean).pop() ?? "";
  return /^\.?hermes$|^\.?claude$/.test(base) ? "" : base.replace(/-\d+$/, "");
};

type Win = { session: string; signal: Signal; steps: Step[]; skeleton: string[]; project: string; anchorCwd: string | null; between: number };

function windows(events: LedgerEvent[]): Win[] {
  const out: Win[] = [];
  for (const run of buildRuns(events)) {
    run.steps.forEach((step, idx) => {
      if (!step.ok) return;
      const ev = step.last;
      let remote = false;
      for (let k = Math.max(0, idx - MAX_WINDOW); k < idx; k++) if (/\b(?:ssh|scp|rsync)\b/.test(commandOf(run.steps[k]!.last))) remote = true;
      const signal = signalOf(commandOf(ev), responseOf(ev), remote);
      if (!signal) return;
      let lo = idx;
      while (lo > 0 && idx - lo < MAX_WINDOW) {
        const prev = run.steps[lo - 1]!;
        if (Date.parse(run.steps[lo]!.first.ts) - Date.parse(prev.last.ts) > WINDOW_GAP_MS) break;
        if (prev.ok && signalOf(commandOf(prev.last), responseOf(prev.last), remote) === signal) break;
        lo--;
      }
      const steps = run.steps.slice(lo, idx + 1);
      const toks = (s: Step): string[] => {
        const c = commandOf(s.last);
        return (c ? commandTokens(c, s.last.cwd) : [s.token]).map(canon);
      };
      while (steps.length > 1 && !toks(steps[0]!).some(isProcStep)) steps.shift();
      const skeleton: string[] = [];
      for (const s of steps) for (const t of toks(s)) if (isProcStep(t) && !skeleton.includes(t)) skeleton.push(t);
      // Two distinct steps that name the work (not counting plumbing like `npm run`, `curl`, `git push`).
      if (skeleton.filter(isSpecificStep).length < 2) return;
      const loIdx = run.calls.indexOf(steps[0]!.first), hiIdx = run.calls.indexOf(steps[steps.length - 1]!.last);
      const between = loIdx >= 0 && hiIdx >= loIdx ? Math.max(0, hiIdx - loIdx + 1 - steps.reduce((n, s) => n + s.attempts, 0)) : 0;
      out.push({ session: run.session, signal, steps, skeleton, project: projectOf(steps.map((s) => commandOf(s.last)), ev.cwd), anchorCwd: ev.cwd, between });
    });
  }
  return out;
}

const modal = <T>(xs: T[], key: (x: T) => string): T | undefined => {
  const c = new Map<string, { x: T; n: number }>();
  for (const x of xs) { const k = key(x); const cur = c.get(k); if (cur) cur.n++; else c.set(k, { x, n: 1 }); }
  return [...c.entries()].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))[0]?.[1].x;
};

export type ProcedureOptions = { minOccurrences?: number; minSessions?: number; status?: Map<string, "rejected" | "promoted"> };

const SIGNAL_RANK: Record<Signal, number> = { release: 5, "deploy-verify": 4, battery: 3, "http-check": 2, tests: 1, push: 0 };
/** Signals that may describe the same procedure: release/battery, deploy-verify/http-check; a plain push joins either. */
const compatible = (a: Signal, b: Signal): boolean => {
  if (a === b || a === "push" || b === "push") return true;
  const rel = (s: Signal): boolean => s === "release" || s === "battery";
  const ship = (s: Signal): boolean => s === "deploy-verify" || s === "http-check";
  return (rel(a) && rel(b)) || (ship(a) && ship(b));
};

/**
 * Windows that did mostly the same distinct things are one procedure: Jaccard >= 0.5 on the step sets, or a window
 * wholly inside a cluster's seed (>= 3 steps). The signals need not agree (a release battery that ends in a push is the
 * same procedure as one that ends in `gh release`); the cluster keeps the strongest signal.
 */
function cluster(ws: Win[]): Array<{ key: string; ws: Win[] }> {
  const out: Array<{ key: string; set: Set<string>; signal: Signal; ws: Win[] }> = [];
  const sets = new Map<Win, Set<string>>(ws.map((w) => [w, new Set(w.skeleton)]));
  const order = [...ws].sort((a, b) => sets.get(b)!.size - sets.get(a)!.size || SIGNAL_RANK[b.signal] - SIGNAL_RANK[a.signal] || a.skeleton.join(">").localeCompare(b.skeleton.join(">")));
  for (const w of order) {
    const s = sets.get(w)!;
    const home = out.find((c) => {
      if (!compatible(c.signal, w.signal)) return false;
      let i = 0;
      for (const x of s) if (c.set.has(x)) i++;
      const j = i / (s.size + c.set.size - i);
      return j >= 0.5 || (i === s.size && s.size >= 3 && j >= 0.3);
    });
    if (home) { home.ws.push(w); if (SIGNAL_RANK[w.signal] > SIGNAL_RANK[home.signal]) home.signal = w.signal; }
    else out.push({ key: "", set: s, signal: w.signal, ws: [w] });
  }
  return out.map((c) => ({ key: `${c.signal}|${[...c.set].sort().join("+")}`, ws: c.ws }));
}

/** Every grouped window before the thresholds apply, for diagnosis and tests. */
export function procedureGroups(events: LedgerEvent[]): Array<{ key: string; occurrences: number; sessions: number }> {
  return cluster(windows(events)).map((c) => ({ key: c.key, occurrences: c.ws.length, sessions: new Set(c.ws.map((w) => w.session)).size })).sort((a, b) => b.occurrences - a.occurrences);
}

/** Procedures ending in a verified success signal, best first. Same shape as a Forge candidate (+ `signal`, `params`). */
export function mineProcedures(events: LedgerEvent[], opts: ProcedureOptions = {}): SkillCandidate[] {
  const minOcc = opts.minOccurrences ?? MIN_OCCURRENCES;
  const minSes = opts.minSessions ?? MIN_SESSIONS;
  const groups = new Map<string, Win[]>(cluster(windows(events)).map((c) => [c.key, c.ws]));
  const out: SkillCandidate[] = [];
  for (const [key, ws] of groups) {
    if (ws.length < minOcc || new Set(ws.map((w) => w.session)).size < minSes) continue;
    out.push(build(key, ws, opts.status));
  }
  return out.sort((a, b) => b.score - a.score || b.sessions - a.sessions || a.id.localeCompare(b.id));
}

function build(key: string, ws: Win[], status?: Map<string, "rejected" | "promoted">): SkillCandidate {
  const signal = key.split("|")[0] as Signal;
  const skeleton = modal(ws, (w) => w.skeleton.join(">"))!.skeleton;
  const sessions = new Set(ws.map((w) => w.session));
  const params = new Set<string>();
  const receipts = new Set<number>();
  let failedCalls = 0, retryCalls = 0, detourCalls = 0, first = "", last = "";
  const best = skeleton.map(() => new Map<string, number>());
  const pitfalls = new Map<string, { step: string; error: string; fix?: string }>();
  for (const w of ws) {
    retryCalls += w.steps.reduce((n, s) => n + s.attempts - 1, 0);
    failedCalls += w.steps.reduce((n, s) => n + s.failedAttempts, 0);
    detourCalls += w.between;
    for (const s of w.steps) {
      s.events.forEach((e) => receipts.add(e.id));
      if (!first || s.first.ts < first) first = s.first.ts;
      if (s.last.ts > last) last = s.last.ts;
      const stepToks = (commandOf(s.last) ? commandTokens(commandOf(s.last), s.last.cwd) : [s.token]).map(canon);
      const pos = skeleton.findIndex((t) => stepToks.includes(t));
      if (pos >= 0 && s.ok) {
        const p = parametrize(callText(s.last));
        p.params.forEach((x) => params.add(x));
        best[pos]!.set(p.text, (best[pos]!.get(p.text) ?? 0) + 1);
      }
      if (s.failedAttempts > 0 && s.ok) {
        const bad = s.events.find((e) => failed(e))!;
        const err = (responseOf(bad).split("\n").map((x) => x.trim()).find(Boolean) ?? "failed").slice(0, 160);
        const fixText = parametrize(callText(s.last)).text;
        const k = `${s.token}|${err}`;
        if (!pitfalls.has(k)) pitfalls.set(k, { step: s.token, error: redact(err), fix: fixText });
      }
    }
  }
  const commands = best.map((m, k) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? skeleton[k]!);
  const project = modal(ws.filter((w) => w.project), (w) => w.project)?.project ?? "";
  const scripts = skeleton.filter((t) => /\.(?:sh|bash|py|mjs|cjs|js|ts|php|rb|pl)$/.test(t)).map((t) => t.split(" ").pop()!.replace(/\.[^.]+$/, ""));
  const words = [project, signal, scripts[0] ?? ""].join(" ").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const name = [...new Set(words)].slice(0, 6).join("-").slice(0, 48).replace(/-+$/, "") || "procedure";
  const id = `sk-${createHash("sha256").update(`procedure\u0000${key}`).digest("hex").slice(0, 8)}`;
  const domainSteps = new Set(skeleton).size;
  const benefit = { failedCalls, retryCalls, detourCalls };
  const per = (retryCalls + detourCalls) / ws.length;
  const all = [...receipts].sort((a, b) => a - b);
  return {
    id, name,
    description: `Use when you need to ${skeleton.join(" -> ")}${project ? ` in ${project}` : ""} until ${SIGNAL_TEXT[signal]} (seen ${ws.length} times in ${sessions.size} sessions, every one ending in that signal).`,
    steps: skeleton, commands,
    pitfalls: [...pitfalls.values()].slice(0, 5),
    occurrences: ws.length, sessions: sessions.size, cleanOccurrences: ws.length,
    benefit: { failedCalls, retryCalls, detourCalls, callsSavedPerUse: Math.round(per * 100) / 100, callsSavedObserved: retryCalls + detourCalls,
      basis: `measured over ${ws.length} observed procedures: ${retryCalls} repeated attempts + ${detourCalls} calls between steps; ${failedCalls} failed calls the pitfalls below would avoid` },
    receipts: all.slice(0, 60), receiptsTotal: all.length,
    domainSteps, generic: false,
    score: Math.round(rankScore(benefit, ws.length, sessions.size, domainSteps, skeleton.length) * 1.5 * 100) / 100,
    variants: [], firstSeen: first, lastSeen: last,
    status: status?.get(id) ?? "candidate",
    kind: "procedure", signal: SIGNAL_TEXT[signal], params: [...params].sort(),
  };
}

/**
 * The list `opengate skills candidates` shows: procedures first (they ended in a verified signal), then the n-gram
 * candidates that are not just a procedure seen from another angle (those are folded into it as variants).
 */
export function mineAll(events: LedgerEvent[], opts: ForgeOptions = {}): SkillCandidate[] {
  const procs = mineProcedures(events, { ...(opts.minOccurrences ? { minOccurrences: opts.minOccurrences } : {}), ...(opts.minSessions ? { minSessions: opts.minSessions } : {}), ...(opts.status ? { status: opts.status } : {}) });
  const grams = mineCandidates(events, opts);
  if (opts.all) return [...procs, ...grams];
  const rest: SkillCandidate[] = [];
  for (const g of grams) {
    const home = procs.find((p) => similarSteps(p.steps, g.steps));
    if (home) home.variants.push(g.id); else rest.push(g);
  }
  return [...procs, ...rest];
}
