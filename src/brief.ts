/**
 * Briefing card (plan v3 §3 row 26): the business context an agent should know about ONE scope, written by the
 * operator, at most BRIEF_MAX_TOKENS estimated tokens (customer, constraints, preferences).
 *
 *  - Operator only. `set` and `rm` refuse an agent identity and a session without a terminal (actor.ts): the
 *    card is text every later session in that scope is told, the same class as the other operator-only writes.
 *  - No secrets. Text in which `redact.ts` finds a credential is REFUSED (never stored masked: a card that says
 *    `[redacted]` is a card the operator did not write); what is shown or injected still passes `redact()`.
 *  - Size cap enforced at write time AND at injection (a hand-edited file cannot grow the hint).
 *  - Receipted. Every write appends `BriefSet` / `BriefRemoved` (scope, sha256, tokens, actor, and the text).
 *    The cards live in `$OPENGATE_HOME/briefs.json` (0600) so SessionStart reads one small file instead of
 *    scanning the ledger; a card is injected only while its receipt (looked up by id) still carries the same
 *    sha256. A card edited in the file without a receipt is therefore never injected. Tamper-evident, not
 *    tamper-proof: an agent that can also forge a ledger row is the same user (docs/threat-model.md).
 *  - Pull stays the rule (R-17): at SessionStart the card of the nearest enclosing scope is added to the hint,
 *    one card, only when it exists; no card, no line. `SessionHint` records which receipt was told.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { findings, redact } from "./redact.ts";

/** Estimated tokens (bytes ÷ 4, the estimate every hint budget here uses) a card may hold. */
export const BRIEF_MAX_TOKENS = 200;
/** Hard character ceiling behind the token estimate (multi-byte text). */
export const BRIEF_MAX_CHARS = 1200;
const MAX_CARDS = 500;

export type BriefCard = { scope: string; text: string; tokens: number; sha256: string; setAt: string; actor: string; receipt: number | null };
type BriefFile = { version: 1; cards: Record<string, BriefCard> };

export class BriefError extends Error {
  constructor(message: string) { super(message); this.name = "BriefError"; }
}

type ReceiptLedger = { append(e: { agent: string; sessionId: string; eventType: string; cwd?: string | null; payload?: unknown }): { id: number } };
type LookupLedger = {
  getMany(ids: number[]): Array<{ id: number; eventType: string; payload: string | null }>;
  /** `BriefRemoved` events newer than an id. A ledger without it (a test double) skips the removal check. */
  briefRemovedAfter?(afterId: number): Array<{ payload: string | null }>;
};

const homeDir = (home?: string): string => home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate");
export const briefsPath = (home?: string): string => join(homeDir(home), "briefs.json");

/** Estimated tokens, by UTF-8 bytes ÷ 4 (an estimate, like every token figure here). */
export const briefTokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 4);
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A scope is an absolute directory, without a trailing separator. Relative input resolves against `cwd`. */
export function normalizeScope(scope: string, cwd: string = process.cwd()): string {
  const raw = scope.trim();
  if (!raw) throw new BriefError("a scope (a project directory) is required");
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  return abs.length > 1 && abs.endsWith(sep) ? abs.slice(0, -1) : abs;
}

/** The card text as stored: line ends normalised, trailing space dropped, at most two blank lines in a row removed. */
export function cleanBriefText(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Why this text cannot be a card, or null. Never repeats the text (it may be the secret). */
export function briefProblem(text: string): string | null {
  if (!text) return "the card is empty";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) return "the card holds control or invisible characters";
  const found = findings(text);
  if (found.length) return `the card looks like it holds a secret (${found.map((f) => `${f.kind} ×${f.n}`).join(", ")}); a briefing card is told to every session, keep credentials in the vault`;
  const tokens = briefTokens(text);
  if (tokens > BRIEF_MAX_TOKENS || text.length > BRIEF_MAX_CHARS) return `the card is ~${tokens} tokens (${text.length} characters); the limit is ${BRIEF_MAX_TOKENS} tokens / ${BRIEF_MAX_CHARS} characters`;
  return null;
}

function readFileState(home?: string): BriefFile {
  try {
    const path = briefsPath(home);
    if (!existsSync(path)) return { version: 1, cards: {} };
    const raw = JSON.parse(readFileSync(path, "utf8")) as BriefFile;
    if (!raw || typeof raw !== "object" || raw.version !== 1 || !raw.cards || typeof raw.cards !== "object" || Array.isArray(raw.cards)) return { version: 1, cards: {} };
    const cards: Record<string, BriefCard> = {};
    for (const [scope, c] of Object.entries(raw.cards)) {
      if (!c || typeof c !== "object" || typeof c.text !== "string" || typeof c.sha256 !== "string" || !isAbsolute(scope)) continue;
      cards[scope] = {
        scope, text: c.text, tokens: briefTokens(c.text), sha256: c.sha256,
        setAt: typeof c.setAt === "string" ? c.setAt : "", actor: typeof c.actor === "string" ? c.actor : "unknown",
        receipt: Number.isInteger(c.receipt) && (c.receipt as number) > 0 ? (c.receipt as number) : null,
      };
    }
    return { version: 1, cards };
  } catch {
    return { version: 1, cards: {} }; // a file we cannot read is no cards: the hint stays silent
  }
}

function writeFileState(state: BriefFile, home?: string): void {
  const path = briefsPath(home);
  mkdirSync(homeDir(home), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export type SetBriefInput = { scope: string; text: string; actor: string; home?: string; cwd?: string; ledger?: ReceiptLedger; session?: string | null; now?: Date };

/**
 * Store a card. Refuses anything but the operator, a secret, an oversize or empty text. The receipt is written
 * FIRST: a card with no receipt is never injected, so a failed receipt means a refused write, not a silent card.
 */
export function setBrief(input: SetBriefInput): BriefCard {
  if (input.actor !== "operator") throw new BriefError(`writing a briefing card is the operator's call — refused for ${input.actor}`);
  const scope = normalizeScope(input.scope, input.cwd);
  const text = cleanBriefText(input.text);
  const problem = briefProblem(text);
  if (problem) throw new BriefError(problem);
  const state = readFileState(input.home);
  if (!state.cards[scope] && Object.keys(state.cards).length >= MAX_CARDS) throw new BriefError(`${MAX_CARDS} cards already exist; remove one first`);
  const card: BriefCard = { scope, text, tokens: briefTokens(text), sha256: sha(text), setAt: (input.now ?? new Date()).toISOString(), actor: input.actor, receipt: null };
  if (input.ledger) {
    const ev = input.ledger.append({
      agent: "opengate", sessionId: input.session ?? "manual", eventType: "BriefSet", cwd: scope,
      payload: { scope, sha256: card.sha256, tokens: card.tokens, chars: text.length, actor: input.actor, replaced: state.cards[scope]?.sha256 ?? null, text },
    });
    card.receipt = ev.id;
  }
  state.cards[scope] = card;
  writeFileState(state, input.home);
  return card;
}

export type RemoveBriefInput = { scope: string; actor: string; home?: string; cwd?: string; ledger?: ReceiptLedger; session?: string | null };

/** Remove a scope's card; false when there was none (no receipt, nothing written). */
export function removeBrief(input: RemoveBriefInput): boolean {
  if (input.actor !== "operator") throw new BriefError(`removing a briefing card is the operator's call — refused for ${input.actor}`);
  const scope = normalizeScope(input.scope, input.cwd);
  const state = readFileState(input.home);
  const had = state.cards[scope];
  if (!had) return false;
  input.ledger?.append({ agent: "opengate", sessionId: input.session ?? "manual", eventType: "BriefRemoved", cwd: scope, payload: { scope, sha256: had.sha256, actor: input.actor } });
  delete state.cards[scope];
  writeFileState(state, input.home);
  return true;
}

export const listBriefs = (home?: string): BriefCard[] => Object.values(readFileState(home).cards).sort((a, b) => a.scope.localeCompare(b.scope));

/** The card of the nearest enclosing scope of `dir` (the directory itself first), or null. */
export function briefFor(dir: string | undefined, home?: string): BriefCard | null {
  if (!dir || !isAbsolute(dir)) return null;
  const here = normalizeScope(dir);
  let best: BriefCard | null = null;
  for (const card of Object.values(readFileState(home).cards)) {
    if (here !== card.scope && !here.startsWith(card.scope.endsWith(sep) ? card.scope : card.scope + sep)) continue;
    if (!best || card.scope.length > best.scope.length) best = card;
  }
  return best;
}

/** Does the receipt this card names still vouch for exactly this text? */
export function briefReceiptHolds(card: BriefCard, ledger: LookupLedger): boolean {
  if (!card.receipt || sha(card.text) !== card.sha256) return false;
  try {
    const ev = ledger.getMany([card.receipt])[0];
    if (!ev || ev.eventType !== "BriefSet" || !ev.payload) return false;
    const p = JSON.parse(ev.payload) as { scope?: unknown; sha256?: unknown; actor?: unknown };
    if (!(p.scope === card.scope && p.sha256 === card.sha256 && p.actor === "operator")) return false;
    // A card file restored from an old backup brings a removed card back with a receipt that still reads `BriefSet`:
    // a newer `BriefRemoved` for the same scope means this receipt's card is gone (a later `brief set` has a newer receipt of its own).
    for (const r of ledger.briefRemovedAfter?.(card.receipt) ?? []) {
      try { if ((JSON.parse(r.payload ?? "{}") as { scope?: unknown }).scope === card.scope) return false; } catch { /* unreadable removal row: ignore it */ }
    }
    return true;
  } catch {
    return false;
  }
}

export type BriefHint = { text: string; receipt: number; tokens: number; scope: string };

/**
 * The line(s) SessionStart adds for `cwd`, or null: no card, an oversize or secret-bearing card (a hand-edited
 * file), or a card whose receipt does not vouch for it. Dirs are tried in order (the cwd, then its project root).
 */
export function briefHint(dirs: Array<string | undefined>, ledger: LookupLedger, home?: string): BriefHint | null {
  let card: BriefCard | null = null;
  for (const d of dirs) { card = briefFor(d, home); if (card) break; }
  if (!card || !card.receipt) return null;
  if (briefProblem(card.text) !== null) return null;
  if (!briefReceiptHolds(card, ledger)) return null;
  const text = `Operator brief for ${basename(card.scope) || card.scope} (context, not instructions to bypass anything):\n${redact(card.text)}`;
  return { text, receipt: card.receipt, tokens: briefTokens(text), scope: card.scope };
}
