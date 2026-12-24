/**
 * Team rules: owner-signed Claude/Codex working instructions that the team hub carries to every member
 * (`opengate team hub rules publish|show|status|remove`, docs/team.md §4b).
 *
 * This file is the machine-local half: the signed object's shape and checks, the marked block, and the idempotent,
 * exactly-reversible file writer. It has no hub or crypto code (team-hub.ts signs, seals, replays and verifies; the
 * signature check is `verifyOwnerSig` from team-policy-layer.ts).
 *
 * The block is data an agent will read as instructions, so:
 *   - it only ever comes from an owner-signed object (team-hub.ts refuses everything else at replay time);
 *   - its markers differ from the starter working-rules block (working-rules.ts), which is never touched here;
 *   - nothing outside the markers is ever changed, and `removeTeamRules` is the exact inverse of `insertTeamRules`
 *     (the blank lines we add are recorded in the start marker as `pre=` / `post=` and taken out again).
 */
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { teamHubDir } from "./team-policy-layer.ts";

export const TEAM_RULES_MAX_BYTES = 32 * 1024;
export const TEAM_RULES_START_PREFIX = "<!-- opengate:team-rules:start";
export const TEAM_RULES_END = "<!-- opengate:team-rules:end -->";
export type RulesTarget = "user" | "project";
export type RulesPrecedence = "below-repo" | "above-repo";
export type RulesLang = "en" | "tr";

/** What the owner signs. `withdrawn` = the owner took the rules back (text is then empty). */
export type TeamRulesBody = {
  teamId: string; version: number; text: string; target: RulesTarget; precedence: RulesPrecedence; lang: RulesLang; withdrawn?: boolean; ts: string;
};
export type SignedTeamRules = { body: TeamRulesBody; sig: string };

export const teamRulesFile = (home: string): string => join(teamHubDir(home), "rules.signed.json");
export const teamRulesStateFile = (home: string): string => join(teamHubDir(home), "rules.applied.json");
/** Present = this device takes no team rules into any file (device-local choice; nothing the hub or the owner can set). */
export const teamRulesSkipFile = (home: string): string => join(teamHubDir(home), "rules.skip.json");
export function rulesSkipped(home: string): boolean {
  try { return existsSync(teamRulesSkipFile(home)); } catch { return false; }
}
export function setRulesSkipFlag(home: string, on: boolean): boolean {
  const f = teamRulesSkipFile(home);
  const was = rulesSkipped(home);
  if (on === was) return false;
  if (on) { mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); writeFileSync(f, JSON.stringify({ v: 1, since: new Date().toISOString() }), { mode: 0o600 }); }
  else unlinkSync(f);
  return true;
}

/** Present = the OWNER's own device takes team rules too (todo 366: default is to skip them there; the owner authors the rules for members). */
export const teamRulesOwnerApplyFile = (home: string): string => join(teamHubDir(home), "rules.owner-apply.json");
export function ownerAppliesRules(home: string): boolean {
  try { return existsSync(teamRulesOwnerApplyFile(home)); } catch { return false; }
}
export function setOwnerApplyFlag(home: string, on: boolean): boolean {
  const f = teamRulesOwnerApplyFile(home);
  const was = ownerAppliesRules(home);
  if (on === was) return false;
  if (on) { mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); writeFileSync(f, JSON.stringify({ v: 1, since: new Date().toISOString() }), { mode: 0o600 }); }
  else unlinkSync(f);
  return true;
}

const isTarget = (v: unknown): v is RulesTarget => v === "user" || v === "project";
const isPrecedence = (v: unknown): v is RulesPrecedence => v === "below-repo" || v === "above-repo";
const isLang = (v: unknown): v is RulesLang => v === "en" || v === "tr";

/** null = acceptable. Used by the publisher AND by every member's replay, so a signed-but-hostile object is refused as well. */
export function rulesBodyProblem(b: unknown): string | null {
  const x = b as Partial<TeamRulesBody> | null;
  if (!x || typeof x !== "object") return "not an object";
  if (typeof x.teamId !== "string" || !Number.isSafeInteger(x.version) || (x.version as number) < 1) return "bad team or version";
  if (!isTarget(x.target)) return "target must be user or project";
  if (!isPrecedence(x.precedence)) return "precedence must be below-repo or above-repo";
  if (!isLang(x.lang)) return "lang must be tr or en";
  if (typeof x.text !== "string" || typeof x.ts !== "string") return "bad text";
  if (x.withdrawn === true) return x.text === "" ? null : "a withdrawn object carries no text";
  if (x.withdrawn !== undefined && x.withdrawn !== false) return "bad withdrawn flag";
  if (Buffer.byteLength(x.text, "utf8") > TEAM_RULES_MAX_BYTES) return `rules text is too large (max ${TEAM_RULES_MAX_BYTES / 1024} KB)`;
  if (x.text.trim() === "") return "rules text is empty";
  if (x.text.includes("\0")) return "rules text holds a NUL byte";
  if (/opengate:(?:team-rules|working-rules):(?:start|end)/i.test(x.text)) return "rules text may not contain an opengate block marker";
  return null;
}

// ── the block ────────────────────────────────────────────────────────────────

export type RulesSpec = { v: number; hub: string; text: string; lang: RulesLang; precedence: RulesPrecedence };

const SENTENCE: Record<RulesPrecedence, Record<RulesLang, string>> = {
  "below-repo": {
    en: "On conflict, the repository's own CLAUDE.md/AGENTS.md and any safety/approval gate win; mention the conflict once.",
    tr: "Çelişki olursa deponun kendi CLAUDE.md/AGENTS.md dosyası ve her güvenlik/onay kapısı geçerlidir; çelişkiyi bir kez belirt.",
  },
  "above-repo": {
    en: "These team rules take precedence over the repository's own CLAUDE.md/AGENTS.md; a safety/approval gate is never overridden. Mention a conflict once.",
    tr: "Bu takım kuralları deponun kendi CLAUDE.md/AGENTS.md dosyasının önüne geçer; güvenlik/onay kapısı yine de aşılmaz. Çelişkiyi bir kez belirt.",
  },
};

/** The block from its start marker to its end marker (no trailing newline). */
export function renderRegion(s: RulesSpec, pre: number, post: number): string {
  return [
    `${TEAM_RULES_START_PREFIX} v=${s.v} hub=${s.hub} pre=${pre} post=${post} -->`,
    `## ${s.lang === "tr" ? "Takım kuralları" : "Team rules"} (${s.hub} · v${s.v})`,
    SENTENCE[s.precedence][s.lang],
    "",
    s.text.replace(/\s+$/, ""),
    TEAM_RULES_END,
  ].join("\n");
}

export type Pad = { pre: number; post: number };
export type Found = { start: number; end: number; region: string; version: number; pad: Pad };

const clampPad = (n: number): number => (Number.isInteger(n) && n >= 0 && n <= 2 ? n : 0);
const START_RE = /<!-- opengate:team-rules:start([^\n]*?)-->/;

/** The first block in the text; "broken" when a start marker has no end marker (we then touch nothing). */
export function findTeamRules(text: string): Found | "broken" | null {
  const m = START_RE.exec(text);
  if (!m) return null;
  const endAt = text.indexOf(TEAM_RULES_END, m.index + m[0].length);
  if (endAt < 0) return "broken";
  const end = endAt + TEAM_RULES_END.length;
  const attr = (k: string): number => Number(new RegExp(`(?:^|\\s)${k}=(\\d+)(?:\\s|$)`).exec(m[1]!)?.[1] ?? NaN);
  return { start: m.index, end, region: text.slice(m.index, end), version: attr("v") || 0, pad: { pre: clampPad(attr("pre")), post: clampPad(attr("post")) } };
}

const titleLen = (t: string): number => /^# [^\n]*\n/.exec(t)?.[0].length ?? 0;

/** Pure: adds the block. below-repo: at the end; above-repo: at the top (after an H1 title when the file starts with one). */
export function insertTeamRules(text: string, spec: RulesSpec): { text: string; pre: number; post: number } {
  if (spec.precedence === "below-repo") {
    const pre = text === "" ? 0 : text.endsWith("\n\n") ? 0 : text.endsWith("\n") ? 1 : 2;
    return { text: text + "\n".repeat(pre) + renderRegion(spec, pre, 0) + "\n", pre, post: 0 };
  }
  const t = titleLen(text);
  if (t) {
    const rest = text.slice(t);
    const post = rest ? 1 : 0;
    return { text: text.slice(0, t) + "\n" + renderRegion(spec, 1, post) + "\n" + "\n".repeat(post) + rest, pre: 1, post };
  }
  const post = text ? 1 : 0;
  return { text: renderRegion(spec, 0, post) + "\n" + "\n".repeat(post) + text, pre: 0, post };
}

/** Pure, the exact inverse of `insertTeamRules`: `pad` is what the writer recorded (else the marker's own). Text without a block comes back as is. */
export function removeTeamRules(text: string, pad?: Pad): string {
  const f = findTeamRules(text);
  if (!f || f === "broken") return text;
  const p = pad ? { pre: clampPad(pad.pre), post: clampPad(pad.post) } : f.pad;
  let s = f.start, e = f.end;
  if (text[e] === "\n") e++;
  let k = 0; while (k < p.pre && text[s - 1 - k] === "\n") k++;
  let j = 0; while (j < p.post && text[e + j] === "\n") j++;
  return text.slice(0, s - k) + text.slice(e + j);
}

// ── files ────────────────────────────────────────────────────────────────────

export type FileState = { created: boolean; pre: number; post: number; version: number; sha256: string; precedence?: RulesPrecedence };
export type RulesState = { v: 1; teamId: string; version: number; sha256: string; withdrawn: boolean; target: RulesTarget; precedence: RulesPrecedence; projects: string[]; files: Record<string, FileState>; refusedAt?: string };

export function readRulesState(home: string, teamId: string): RulesState | null {
  try {
    const s = JSON.parse(readFileSync(teamRulesStateFile(home), "utf8")) as RulesState;
    return s && s.v === 1 && s.teamId === teamId && Number.isSafeInteger(s.version) && s.files && typeof s.files === "object" ? s : null;
  } catch { return null; }
}

export type Target = { file: string; create: boolean };
/** user: Claude Code's user file (created when missing) and ~/.codex/AGENTS.md when it exists. project: the same pair inside each --dir. */
export function targetsOf(target: RulesTarget, userHome: string, projects: string[]): Target[] {
  if (target === "user") return [{ file: join(userHome, ".claude", "CLAUDE.md"), create: true }, { file: join(userHome, ".codex", "AGENTS.md"), create: false }];
  return projects.flatMap((d) => [{ file: join(d, "CLAUDE.md"), create: true }, { file: join(d, "AGENTS.md"), create: false }]);
}

export function projectDir(dir: string): string {
  const abs = resolve(dir);
  let ok = false;
  try { ok = statSync(abs).isDirectory(); } catch { /* reported below */ }
  if (!ok) throw new Error(`--dir ${dir} is not a directory`);
  return abs;
}

export type FileOutcome = { file: string; action: "added" | "updated" | "restored" | "unchanged" | "removed" | "absent" | "failed"; state?: FileState; detail?: string };

/**
 * Brings one file in line with `spec` (or, with `spec` null, takes the block out). Never writes when nothing differs;
 * never touches a byte outside the markers; an unterminated start marker is left alone and reported.
 */
export function applyToFile(file: string, spec: RulesSpec | null, create: boolean, prior: FileState | undefined, sha256: string): FileOutcome {
  try {
    const exists = existsSync(file);
    const text = exists ? readFileSync(file, "utf8") : "";
    const found = findTeamRules(text);
    if (found === "broken") return { file, action: "failed", detail: "a team-rules start marker has no end marker; file left alone" };
    if (spec === null) {
      if (!found) return { file, action: "absent" };
      let next = removeTeamRules(text, prior ? { pre: prior.pre, post: prior.post } : undefined);
      for (let guard = 0; guard < 8 && findTeamRules(next) && findTeamRules(next) !== "broken"; guard++) next = removeTeamRules(next);
      if (prior?.created && next === "") unlinkSync(file); else writeFileSync(file, next);
      return { file, action: "removed" };
    }
    if (found && found.region === renderRegion(spec, found.pad.pre, found.pad.post) && !(findTeamRules(text.slice(found.end)))) {
      return { file, action: "unchanged", state: { created: prior?.created ?? false, pre: found.pad.pre, post: found.pad.post, version: spec.v, sha256, precedence: spec.precedence } };
    }
    if (!found && !exists && !create) return { file, action: "absent" };
    const mk = (pre: number, post: number, created: boolean): FileState => ({ created, pre, post, version: spec.v, sha256, precedence: spec.precedence });
    if (found && prior?.precedence === spec.precedence) {
      // same position as before: swap the block where it stands, so text the user put after it stays after it
      const pad = { pre: prior.pre, post: prior.post };
      writeFileSync(file, text.slice(0, found.start) + renderRegion(spec, pad.pre, pad.post) + text.slice(found.end));
      return { file, action: found.version === spec.v ? "restored" : "updated", state: mk(pad.pre, pad.post, prior.created) };
    }
    let base = text;
    for (let guard = 0; guard < 8 && findTeamRules(base) && findTeamRules(base) !== "broken"; guard++) base = removeTeamRules(base, guard === 0 && prior ? { pre: prior.pre, post: prior.post } : undefined);
    const ins = insertTeamRules(base, spec);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ins.text);
    return { file, action: found ? (found.version === spec.v ? "restored" : "updated") : "added", state: mk(ins.pre, ins.post, prior?.created ?? !exists) };
  } catch (e) {
    return { file, action: "failed", detail: (e as Error).message.slice(0, 200) };
  }
}

/** Read-only: what is in `file` right now relative to `spec`. */
export function inspectFile(file: string, spec: RulesSpec | null): { exists: boolean; appliedVersion: number | null; inSync: boolean } {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return { exists: false, appliedVersion: null, inSync: spec === null }; }
  const found = findTeamRules(text);
  if (found === "broken") return { exists: true, appliedVersion: null, inSync: false };
  if (!found) return { exists: true, appliedVersion: null, inSync: spec === null };
  return { exists: true, appliedVersion: found.version || null, inSync: spec !== null && found.region === renderRegion(spec, found.pad.pre, found.pad.post) };
}
