/**
 * Why a configured bearer token cannot work, told without repeating it (S-045).
 *
 * `serve` compares the presented token to the configured one byte for byte and answers 403 with
 * one fixed sentence (a more helpful answer to an unauthenticated caller would be an oracle).
 * The operator, who can read the configuration, needs the opposite: the specific reason. The
 * common ones are mechanical, found in the VALUE'S SHAPE alone: the scheme word pasted in front,
 * quotes kept, a space inside (the header parser needs exactly two parts), a shell variable that
 * never expanded, a `vault:`/`env:` reference that `serve` does not resolve, a blank variable.
 *
 * The value is read in memory, judged by regex tests, and dropped. Every message is a fixed
 * sentence: no character, length or prefix of the token is ever copied into the result.
 */
import { redact } from "./redact.ts";

export type TokenProblem = { code: "blank" | "scheme-prefix" | "quoted" | "whitespace" | "unexpanded" | "reference" | "non-ascii"; message: string };
export type TokenDiagnosis = {
  state: "unset" | "blank" | "ok" | "unusable";
  problems: TokenProblem[];
  /** Usable, but short or one repeated character: guessable. */
  weak: boolean;
};

const MIN_STRONG = 16;

const MESSAGES: Record<TokenProblem["code"], string> = {
  blank: "the variable is set but blank, so it is ignored and a new token is generated on every run",
  "scheme-prefix": "the value starts with the word Bearer; clients add that word themselves, so the server would expect it as part of the token",
  quoted: "the value begins or ends with a quote character that the shell or the .env file did not strip",
  whitespace: "the value contains whitespace; an Authorization header with a space inside the token can never match",
  unexpanded: "the value is an unexpanded placeholder or shell variable, not a token",
  reference: "the value is a vault:/env: reference, which serve does not resolve; put the token itself in the variable",
  "non-ascii": "the value contains non-ASCII or control characters, which an HTTP header cannot carry",
};

const problem = (code: TokenProblem["code"]): TokenProblem => ({ code, message: MESSAGES[code] });

/** Judge a configured bearer token value. `undefined` = the variable is not set at all. */
export function diagnoseToken(value: string | undefined): TokenDiagnosis {
  if (value === undefined) return { state: "unset", problems: [], weak: false };
  const v = value.trim();
  if (v === "") return { state: "blank", problems: [problem("blank")], weak: false };
  const problems: TokenProblem[] = [];
  if (/^bearer\s/i.test(v)) problems.push(problem("scheme-prefix"));
  if (/^["'`]|["'`]$/.test(v)) problems.push(problem("quoted"));
  if (/\s/.test(v)) problems.push(problem("whitespace"));
  if (/^\$|\$\{|^%[^%]+%$|^<[^>]*>$|^\{\{[^}]*\}\}$/.test(v)) problems.push(problem("unexpanded"));
  if (/^(?:vault|env):[A-Za-z_]/.test(v)) problems.push(problem("reference"));
  if (/[^\x20-\x7e\s]/.test(v)) problems.push(problem("non-ascii"));
  const weak = v.length < MIN_STRONG || /^(.)\1*$/.test(v);
  return { state: problems.length ? "unusable" : "ok", problems, weak };
}

/** One sentence for `doctor`/`diagnostics`, through redact() like every outgoing string. */
export function tokenHint(d: TokenDiagnosis): string {
  if (d.state === "unset") return "not set";
  if (d.state === "ok") return d.weak ? "set, but shorter than 16 characters or a single repeated character (guessable)" : "set";
  return redact(d.problems.map((p) => p.message).join("; "));
}
