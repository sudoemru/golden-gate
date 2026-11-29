/**
 * Cedar-subset compiler (P4, section 3.5-E — docs/plans/2026-09-17-p4-cedar-brief.md).
 *
 * The design is FIXED and narrow on purpose: the subset below is the WHOLE
 * language. Anything outside it is a syntax error with a line and column,
 * never a best-effort guess — a policy file is exactly as trustworthy as the
 * gate that reads it, and a lenient parser would be a second, undocumented
 * policy language living inside the documented one.
 *
 *   permit|forbid ( principal, action == Action::"<tool>", resource )
 *     when { <cond> } unless { <cond> } ;
 *
 *   principal := principal | principal == Agent::"<name>"
 *   cond      := context.<field> like "<glob>"
 *              | context.<field> == "<string>"
 *              | context.<field> (> | >=) <number>      -- only the four
 *                counters policy.ts's WhenKey names
 *              | cond && cond | cond || cond | ! cond | ( cond )
 *
 * `when`/`unless` are each optional and may repeat; a policy with neither is
 * unconditional. JSON policy stays the artifact the gate reads — Cedar is
 * translated to `Rule[]` ahead of time by `opengate policy compile`, and the
 * gate (gate.ts) never parses Cedar at decision time (see cli.ts's
 * `cmdPolicyCompile` and `runPolicyCompile` below).
 *
 * A `#` runs to end of line and is otherwise ignored (P5, `policy-pack.ts`):
 * the only addition this subset has taken on since the design above shipped,
 * because a pack needs a header line for its own version and `opengate
 * policy pack apply` needs a marker line to bound the block it manages
 * inside a shared policy.cedar — neither belongs in the decision grammar.
 *

 * Translation:
 *  - `forbid` -> a `deny` Rule.
 *  - `permit` (with or without `when`) -> a WARNING, no Rule at all. Cedar's
 *    own semantics let `permit` open access that would otherwise be closed;
 *    this system's default already governs `allow`, and a policy layer may
 *    only TIGHTEN what came before it (ADR-005, docs/architecture.md). A
 *    compiled `permit` that turned into an `allow` Rule would be a Cedar file
 *    quietly loosening a decision the JSON layering rule says it cannot make,
 *    so it is skipped and the operator is told why.
 *  - `unless { c }` -> `when` gets `! c` ANDed in before translation, so
 *    negation is handled by one code path.
 *  - `like "<glob>"` -> an anchored regex, safely escaped (`*` -> `.*`,
 *    everything else in the glob is a literal).
 *  - `context.<counter> (> | >=) N` -> `Rule.when`.
 *  - `principal == Agent::"<name>"` -> `Rule.agent`, a minimal addition to
 *    policy.ts's `Rule` (see decide()'s `agent` parameter) matched against
 *    the acting agent's name (agents.ts's `agentName()` — the same
 *    `OPENGATE_AGENT` identity the ledger already attributes events to).
 *
 * `&&`/`||`/`!`/`()` are handled by putting the boolean expression into
 * disjunctive normal form: each OR'd disjunct becomes its own Rule (all with
 * the same `deny`/`agent`/`tool`), since `Rule.argMatches`/`Rule.when` can
 * only express an AND of conditions and `decide()`'s first-match-wins loop
 * already treats a list of `deny` rules as "any of these fires". Negation is
 * pushed to the leaves via De Morgan while building the DNF; a leaf that ends
 * up negated on a counter comparison (no `<`/`<=` exists in `WhenKey`'s
 * grammar) is rejected rather than silently mistranslated.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { EventInput } from "./ledger.ts";
import { redact } from "./redact.ts";
import { WHEN_KEYS, type Policy, type Rule, type WhenKey } from "./policy.ts";

// ── errors ───────────────────────────────────────────────────────────────

/** Every rejection — grammar or semantic — surfaces the same way: a message
 * plus the 1-based line/column where the source stopped making sense. */
export class CedarError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    // Messages quote identifiers from the source; never a secret among them (S-021).
    super(`${redact(message)} (line ${line}, column ${column})`);
    this.name = "CedarError";
    this.line = line;
    this.column = column;
  }
}

// ── tokenizer ────────────────────────────────────────────────────────────

type TokenKind = "ident" | "string" | "number" | "punct" | "eof";
type Lexeme = { kind: TokenKind; text: string; line: number; col: number };

const PUNCT_2 = ["::", "==", "&&", "||", ">="];
const PUNCT_1 = ["(", ")", "{", "}", ";", ",", ".", "!", ">"];

function lex(source: string): Lexeme[] {
  const out: Lexeme[] = [];
  let i = 0, line = 1, col = 1;
  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === "\n") { line++; col = 1; } else { col++; }
      i++;
    }
  };
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) { advance(); continue; }
    // A '#' runs to end of line. Nothing in the grammar otherwise uses '#'
    // (it is not one of PUNCT_1/PUNCT_2 and starts no ident/number/string),
    // so treating it as a comment anywhere is unambiguous — no need to
    // restrict it to "start of a token" the way policy.ts's heredoc scanner
    // does for shell. This exists so `policy-pack.ts` can write a `# pack:
    // <name> vN` marker line straight into a compiled .cedar file (a pack's
    // own leading `# version: N` line uses the same mechanism).
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") advance();
      continue;
    }
    const startLine = line, startCol = col;
    if (c === '"') {
      let text = "";
      advance();
      let closed = false;
      while (i < source.length) {
        const ch = source[i]!;
        if (ch === '"') { advance(); closed = true; break; }
        if (ch === "\\" && i + 1 < source.length) { text += source[i + 1]; advance(2); continue; }
        if (ch === "\n") break; // a string never spans a line in this subset
        text += ch;
        advance();
      }
      if (!closed) throw new CedarError("unterminated string literal", startLine, startCol);
      out.push({ kind: "string", text, line: startLine, col: startCol });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let text = "";
      while (i < source.length && /[0-9.]/.test(source[i]!)) { text += source[i]; advance(); }
      out.push({ kind: "number", text, line: startLine, col: startCol });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let text = "";
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i]!)) { text += source[i]; advance(); }
      out.push({ kind: "ident", text, line: startLine, col: startCol });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (PUNCT_2.includes(two)) { out.push({ kind: "punct", text: two, line: startLine, col: startCol }); advance(2); continue; }
    if (PUNCT_1.includes(c)) { out.push({ kind: "punct", text: c, line: startLine, col: startCol }); advance(); continue; }
    throw new CedarError(`unexpected character '${c}'`, startLine, startCol);
  }
  out.push({ kind: "eof", text: "", line, col });
  return out;
}

// ── AST ──────────────────────────────────────────────────────────────────

type CmpOp = "like" | "==" | ">" | ">=";
type CondNode =
  | { kind: "and"; left: CondNode; right: CondNode }
  | { kind: "or"; left: CondNode; right: CondNode }
  | { kind: "not"; expr: CondNode }
  | { kind: "cmp"; field: string; op: CmpOp; value: string | number; line: number; col: number };

type PolicyNode = {
  effect: "permit" | "forbid";
  agent: string | null;
  tool: string;
  /** `when` clauses AND `unless` clauses (unless already negated) — kept
   * separate only for the message a `permit` warning gives; both flatten to
   * one AND before translation. */
  clauses: CondNode[];
  line: number;
  col: number;
};

// ── parser (hand-written recursive descent) ──────────────────────────────

class Parser {
  private pos = 0;
  private readonly lexemes: Lexeme[];
  constructor(lexemes: Lexeme[]) {
    this.lexemes = lexemes;
  }

  private peek(): Lexeme { return this.lexemes[this.pos]!; }

  private advanceToken(): Lexeme { const t = this.lexemes[this.pos]!; if (this.pos < this.lexemes.length - 1) this.pos++; return t; }

  private expectPunct(text: string): Lexeme {
    const t = this.peek();
    if (t.kind !== "punct" || t.text !== text) throw new CedarError(`expected '${text}'`, t.line, t.col);
    return this.advanceToken();
  }

  private expectIdent(text: string): Lexeme {
    const t = this.peek();
    if (t.kind !== "ident" || t.text !== text) throw new CedarError(`expected '${text}'`, t.line, t.col);
    return this.advanceToken();
  }

  private expectKind(kind: TokenKind): Lexeme {
    const t = this.peek();
    if (t.kind !== kind) throw new CedarError(`expected a ${kind}`, t.line, t.col);
    return this.advanceToken();
  }

  parseFile(): PolicyNode[] {
    const out: PolicyNode[] = [];
    while (this.peek().kind !== "eof") out.push(this.parsePolicy());
    return out;
  }

  private parsePolicy(): PolicyNode {
    const head = this.peek();
    if (head.kind !== "ident" || (head.text !== "permit" && head.text !== "forbid")) {
      throw new CedarError("expected 'permit' or 'forbid'", head.line, head.col);
    }
    const effect = this.advanceToken().text as "permit" | "forbid";
    this.expectPunct("(");
    this.expectIdent("principal");
    let agent: string | null = null;
    if (this.peek().kind === "punct" && this.peek().text === "==") {
      this.advanceToken();
      this.expectIdent("Agent");
      this.expectPunct("::");
      agent = this.expectKind("string").text;
    }
    this.expectPunct(",");
    this.expectIdent("action");
    this.expectPunct("==");
    this.expectIdent("Action");
    this.expectPunct("::");
    const tool = this.expectKind("string").text;
    this.expectPunct(",");
    this.expectIdent("resource");
    this.expectPunct(")");

    const clauses: CondNode[] = [];
    for (;;) {
      const t = this.peek();
      if (t.kind === "ident" && t.text === "when") {
        this.advanceToken();
        this.expectPunct("{");
        clauses.push(this.parseOr());
        this.expectPunct("}");
      } else if (t.kind === "ident" && t.text === "unless") {
        this.advanceToken();
        this.expectPunct("{");
        clauses.push({ kind: "not", expr: this.parseOr() });
        this.expectPunct("}");
      } else break;
    }
    this.expectPunct(";");
    return { effect, agent, tool, clauses, line: head.line, col: head.col };
  }

  private parseOr(): CondNode {
    let left = this.parseAnd();
    while (this.peek().kind === "punct" && this.peek().text === "||") {
      this.advanceToken();
      left = { kind: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): CondNode {
    let left = this.parseUnary();
    while (this.peek().kind === "punct" && this.peek().text === "&&") {
      this.advanceToken();
      left = { kind: "and", left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): CondNode {
    const t = this.peek();
    if (t.kind === "punct" && t.text === "!") { this.advanceToken(); return { kind: "not", expr: this.parseUnary() }; }
    if (t.kind === "punct" && t.text === "(") {
      this.advanceToken();
      const inner = this.parseOr();
      this.expectPunct(")");
      return inner;
    }
    return this.parseCmp();
  }

  private parseCmp(): CondNode {
    const start = this.peek();
    this.expectIdent("context");
    this.expectPunct(".");
    const field = this.expectKind("ident").text;
    const opTok = this.peek();
    if (opTok.kind === "ident" && opTok.text === "like") {
      this.advanceToken();
      const value = this.expectKind("string").text;
      return { kind: "cmp", field, op: "like", value, line: start.line, col: start.col };
    }
    if (opTok.kind === "punct" && opTok.text === "==") {
      this.advanceToken();
      const value = this.expectKind("string").text;
      return { kind: "cmp", field, op: "==", value, line: start.line, col: start.col };
    }
    if (opTok.kind === "punct" && (opTok.text === ">" || opTok.text === ">=")) {
      this.advanceToken();
      const numTok = this.expectKind("number");
      const value = Number(numTok.text);
      if (!Number.isFinite(value)) throw new CedarError(`invalid number '${numTok.text}'`, numTok.line, numTok.col);
      return { kind: "cmp", field, op: opTok.text as ">" | ">=", value, line: start.line, col: start.col };
    }
    throw new CedarError("expected 'like \"...\"', '== \"...\"', '> N' or '>= N'", opTok.line, opTok.col);
  }
}

/** Parse Cedar-subset source into policy statements. Throws `CedarError`
 * with a line/column on anything outside the fixed grammar. */
export function parseCedar(source: string): PolicyNode[] {
  return new Parser(lex(source)).parseFile();
}

// ── boolean algebra: NNF + DNF in one pass ──────────────────────────────

type Leaf = { field: string; op: CmpOp; value: string | number; negated: boolean; line: number; col: number };

function crossProduct(a: Leaf[][], b: Leaf[][]): Leaf[][] {
  const out: Leaf[][] = [];
  for (const ca of a) for (const cb of b) out.push([...ca, ...cb]);
  return out;
}

/** Disjunctive normal form of `node` (negated if `negate`): a list of
 * AND-clauses, De Morgan applied on the way down so `not` only ever survives
 * on a leaf. */
function toDNF(node: CondNode, negate: boolean): Leaf[][] {
  if (node.kind === "cmp") return [[{ field: node.field, op: node.op, value: node.value, negated: negate, line: node.line, col: node.col }]];
  if (node.kind === "not") return toDNF(node.expr, !negate);
  const l = toDNF(node.left, negate);
  const r = toDNF(node.right, negate);
  const isAnd = node.kind === "and";
  // AND stays AND under no negation, becomes OR under negation (De Morgan),
  // and OR does the opposite — so "cross product" and "concatenation" swap.
  return (isAnd && !negate) || (!isAnd && negate) ? crossProduct(l, r) : [...l, ...r];
}

// ── translation to Rule[] ────────────────────────────────────────────────

/** Escape every regex metacharacter except `*`, which a glob spends on
 * "anything" and this turns into `.*`. Anchored so a glob matches the WHOLE
 * field, the same convention `argMatches` regexes already use throughout
 * policy.ts's built-in rules. */
/**
 * Cedar `like`: `*` is any run of characters. `crossLines` (S-023) decides whether that run may hold a
 * line break. A positive match must (Cedar's semantics, and a `forbid` that a newline can step around
 * is no forbid — measured 15.10: `echo ok⏎cast send …` passed the crypto-operator pack). A NEGATED
 * match must not: there a wider `*` means a narrower deny (`unless { … like "npm test*" }` would stop
 * denying `npm test⏎<anything>`), so `buildRule` keeps the line-bounded form for negated leaves.
 */
export function globToRegex(glob: string, crossLines = true): string {
  const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, crossLines ? "[\\s\\S]*" : ".*");
  return `^${escaped}$`;
}

/** `==` is `like` with no wildcards: every character, including `*`, is literal. */
function eqToRegex(literal: string): string {
  return `^${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

/** "does NOT match `positive`" as a single regex, via a zero-width negative
 * lookahead anchored at the start — `positive` already carries its own `^…$`. */
function negateRegex(positive: string): string {
  return `^(?!${positive})[\\s\\S]*$`;
}

/** AND several full-string patterns on the same field into one regex, each
 * wrapped in its own lookahead so none of them consumes the string the
 * others still need to see. */
function combineOnField(regexes: string[]): string {
  if (regexes.length === 1) return regexes[0]!;
  return `^${regexes.map((r) => `(?=${r})`).join("")}[\\s\\S]*$`;
}

function buildRule(policyNode: PolicyNode, clause: Leaf[]): Rule {
  const byField = new Map<string, string[]>();
  const when: Partial<Record<WhenKey, string>> = {};
  for (const leaf of clause) {
    if (leaf.op === ">" || leaf.op === ">=") {
      if (!(WHEN_KEYS as readonly string[]).includes(leaf.field)) {
        throw new CedarError(`'${leaf.field}' is not a counter policy.ts understands (${WHEN_KEYS.join(", ")})`, leaf.line, leaf.col);
      }
      if (leaf.negated) {
        throw new CedarError(`cannot negate a counter comparison on '${leaf.field}' — Rule.when has no less-than`, leaf.line, leaf.col);
      }
      when[leaf.field as WhenKey] = `${leaf.op}${leaf.value}`;
      continue;
    }
    const positive = leaf.op === "like" ? globToRegex(String(leaf.value), !leaf.negated) : eqToRegex(String(leaf.value));
    const regex = leaf.negated ? negateRegex(positive) : positive;
    const list = byField.get(leaf.field) ?? [];
    list.push(regex);
    byField.set(leaf.field, list);
  }
  const argMatches: Record<string, string> = {};
  for (const [field, regexes] of byField) argMatches[field] = combineOnField(regexes);

  const rule: Rule = {
    tool: policyNode.tool,
    action: "deny",
    reason: `forbid Action::"${policyNode.tool}"${policyNode.agent ? ` for Agent::"${policyNode.agent}"` : ""} (Cedar, line ${policyNode.line})`,
    source: "cedar",
  };
  if (policyNode.agent) rule.agent = policyNode.agent;
  if (Object.keys(argMatches).length) rule.argMatches = argMatches;
  if (Object.keys(when).length) rule.when = when;
  return rule;
}

export type CompileResult = { rules: Rule[]; warnings: string[] };

/** `forbid` -> one `deny` Rule per DNF disjunct; `permit` -> a warning, no
 * Rule (see the module doc comment for why). */
export function translateCedar(policies: PolicyNode[]): CompileResult {
  const rules: Rule[] = [];
  const warnings: string[] = [];
  for (const p of policies) {
    if (p.effect === "permit") {
      warnings.push(
        `permit Action::"${p.tool}" at line ${p.line} was not compiled: Cedar's permit opens access by default, but this ` +
        `system's policy default already governs allow and a policy layer may only tighten what came before it (ADR-005). ` +
        `Translating permit into an allow Rule would let this file loosen a decision it cannot make, so it is a no-op.`,
      );
      continue;
    }
    // AND everything: `when` clauses and (already-negated) `unless` clauses
    // together, starting from TRUE (one empty clause) so a bare `forbid`
    // with neither is an unconditional deny.
    let clauses: Leaf[][] = [[]];
    for (const cond of p.clauses) clauses = crossProduct(clauses, toDNF(cond, false));
    for (const clause of clauses) rules.push(buildRule(p, clause));
  }
  return { rules, warnings };
}

/** Parse then translate. The only entry point most callers need. */
export function compileCedar(source: string): CompileResult {
  return translateCedar(parseCedar(source));
}

// ── file layout, merge, and the CLI-facing compile run ───────────────────

/** Mirrors `policyPath()` in policy.ts: same home resolution, `.cedar` instead of `.json`. */
export const cedarHomePath = (home?: string): string =>
  join(home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "policy.cedar");

/** Mirrors `loadProjectPolicy()`'s path in policy.ts. */
export const cedarProjectPath = (cwd?: string): string => join(cwd ?? process.cwd(), ".opengate", "policy.cedar");

/**
 * Fold freshly compiled rules into an existing policy: the `cedar` reference
 * is (re)written, and any rule this same source previously produced
 * (`source: "cedar"`) is replaced rather than duplicated. Hand-written rules
 * are untouched and keep their position ahead of the generated ones, so an
 * operator's own `ask`/`deny` still wins first-match.
 */
export function mergeCedarIntoPolicy(policy: Policy, compiledRules: Rule[], cedarPath: string): Policy {
  const kept = (policy.rules ?? []).filter((r) => r.source !== "cedar");
  return { ...policy, cedar: cedarPath, rules: [...kept, ...compiledRules] };
}

export type CompileTarget = { cedarPath: string; policyJsonPath: string; scope: "home" | "project" };

export function policyCompileTargets(opts: { home?: string; cwd?: string } = {}): CompileTarget[] {
  const home = opts.home;
  const cwd = opts.cwd ?? process.cwd();
  return [
    { cedarPath: cedarHomePath(home), policyJsonPath: join(home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "policy.json"), scope: "home" },
    { cedarPath: cedarProjectPath(cwd), policyJsonPath: join(cwd, ".opengate", "policy.json"), scope: "project" },
  ];
}

export type CedarErrorInfo = { message: string; line: number | null; column: number | null };
export type CompileTargetResult =
  | { target: CompileTarget; status: "missing" }
  | { target: CompileTarget; status: "error"; error: CedarErrorInfo }
  | { target: CompileTarget; status: "checked"; ruleCount: number; warnings: string[] }
  | { target: CompileTarget; status: "compiled"; ruleCount: number; warnings: string[] };

/**
 * The whole `opengate policy compile [--check]` job, minus console output:
 * reads whichever of `~/.opengate/policy.cedar` / `.opengate/policy.cedar`
 * exist, compiles each, and — unless `check` — writes the result into the
 * matching `policy.json` and records one `PolicyCompiled` receipt per file
 * actually written. `--check` only validates: no file is touched, no event
 * recorded. Pure enough to unit test with a temp home/cwd; `cli.ts` only
 * adds argv parsing and printing.
 */
export function runPolicyCompile(opts: {
  home?: string;
  cwd?: string;
  check?: boolean;
  ledger?: { append(e: EventInput): unknown };
} = {}): CompileTargetResult[] {
  const results: CompileTargetResult[] = [];
  for (const target of policyCompileTargets(opts)) {
    if (!existsSync(target.cedarPath)) { results.push({ target, status: "missing" }); continue; }

    let compiled: CompileResult;
    try {
      compiled = compileCedar(readFileSync(target.cedarPath, "utf8"));
    } catch (err) {
      const error: CedarErrorInfo = err instanceof CedarError
        ? { message: err.message.replace(/ \(line \d+, column \d+\)$/, ""), line: err.line, column: err.column }
        : { message: String(err instanceof Error ? err.message : err), line: null, column: null };
      results.push({ target, status: "error", error });
      continue;
    }

    if (opts.check) {
      results.push({ target, status: "checked", ruleCount: compiled.rules.length, warnings: compiled.warnings });
      continue;
    }

    let existing: Policy;
    if (existsSync(target.policyJsonPath)) {
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(target.policyJsonPath, "utf8")); } catch { raw = null; }
      if (!raw || typeof raw !== "object" || !Array.isArray((raw as Policy).rules)) {
        results.push({
          target, status: "error",
          error: { message: `${target.policyJsonPath} exists but is not a valid policy file; refusing to overwrite it`, line: null, column: null },
        });
        continue;
      }
      existing = raw as Policy;
    } else {
      existing = { version: 1, default: "allow", rules: [] };
      mkdirSync(dirname(target.policyJsonPath), { recursive: true });
    }

    const merged = mergeCedarIntoPolicy(existing, compiled.rules, target.cedarPath);
    writeFileSync(target.policyJsonPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");

    try {
      opts.ledger?.append({
        agent: "opengate",
        sessionId: "manual",
        eventType: "PolicyCompiled",
        cwd: target.scope === "project" ? (opts.cwd ?? process.cwd()) : null,
        payload: { cedar: target.cedarPath, policy: target.policyJsonPath, rules: compiled.rules.length, warnings: compiled.warnings.length },
      });
    } catch { /* the compile already happened; a failed receipt must not undo it */ }

    results.push({ target, status: "compiled", ruleCount: compiled.rules.length, warnings: compiled.warnings });
  }
  return results;
}
