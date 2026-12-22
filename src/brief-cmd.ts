/**
 * `opengate brief set <scope> (--text "…" | --file <path>)` · `brief show [<scope>] [--json]` · `brief rm <scope>`.
 * Argv parsing and printing only; the rules live in brief.ts. The actor comes from the environment (actor.ts),
 * never from a flag: `set` and `rm` are refused for an agent identity and for a session with no terminal.
 */
import { readFileSync } from "node:fs";
import { agentRefusal } from "./actor.ts";
import { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { BRIEF_MAX_TOKENS, BriefError, briefFor, briefReceiptHolds, listBriefs, normalizeScope, removeBrief, setBrief, type BriefCard } from "./brief.ts";

const USAGE = `usage:
  opengate brief set <scope> --text "…" | --file <path>   operator only; at most ${BRIEF_MAX_TOKENS} tokens; a secret is refused
  opengate brief show [<scope>] [--json]                  the card for a scope (default: this directory), or every card
  opengate brief rm <scope>                               operator only
<scope> is a project directory. The card of the nearest enclosing scope is added to the session-start hint.`;

export type BriefCtx = { actor: string; session: string | null; home?: string; cwd?: string; env?: Record<string, string | undefined>; tty?: boolean };

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const VALUE_FLAGS = new Set(["--text", "--file"]);
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

function describe(card: BriefCard, vouched: boolean): string {
  return `${card.scope}\n  ~${card.tokens} tokens · set ${card.setAt || "?"} by ${card.actor} · receipt ${card.receipt ? `#${card.receipt}` : "none"}${vouched ? "" : " · NOT told to sessions (the receipt does not vouch for this text)"}\n${redact(card.text).split("\n").map((l) => `  | ${l}`).join("\n")}`;
}

export async function cmdBrief(args: string[], ctx: BriefCtx): Promise<number> {
  const sub = args[0];
  const rest = positional(args.slice(1));
  const fail = (msg: string, code = 2): number => { console.error(`opengate: ${msg}`); return code; };
  const cwd = ctx.cwd ?? process.cwd();

  if (sub === "set" || sub === "rm") {
    const refusal = agentRefusal(sub === "set" ? "writing a briefing card" : "removing a briefing card", ctx.env, ctx.tty);
    if (refusal) { console.error(refusal); return 2; }
    const scope = rest[0];
    if (!scope) return fail(`a scope is required\n${USAGE}`);
    let ledger: Ledger | undefined;
    try {
      ledger = new Ledger();
      if (sub === "rm") {
        const removed = removeBrief({ scope, actor: ctx.actor, cwd, ledger, session: ctx.session, ...(ctx.home ? { home: ctx.home } : {}) });
        console.log(removed ? `Brief removed for ${normalizeScope(scope, cwd)}.` : `No brief for ${normalizeScope(scope, cwd)}.`);
        return 0;
      }
      const inline = opt(args, "text");
      const file = opt(args, "file");
      if ((inline === undefined) === (file === undefined)) return fail(`give the card as --text "…" or --file <path> (one of them)\n${USAGE}`);
      let text: string;
      try { text = inline ?? readFileSync(file!, "utf8"); } catch (e) { return fail(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`, 1); }
      const card = setBrief({ scope, text, actor: ctx.actor, cwd, ledger, session: ctx.session, ...(ctx.home ? { home: ctx.home } : {}) });
      console.log(`Brief set for ${card.scope}: ~${card.tokens} of ${BRIEF_MAX_TOKENS} tokens, receipt #${card.receipt}. Sessions that start in or under it are told the card.`);
      return 0;
    } catch (e) {
      if (e instanceof BriefError) return fail(e.message);
      return fail(e instanceof Error ? e.message : String(e), 1);
    } finally { try { ledger?.close(); } catch { /* */ } }
  }

  if (sub === "show" || sub === undefined) {
    const json = args.includes("--json");
    let ledger: Ledger | undefined;
    try {
      ledger = new Ledger();
      const vouched = (c: BriefCard): boolean => briefReceiptHolds(c, ledger!);
      if (rest[0]) {
        const card = briefFor(normalizeScope(rest[0], cwd), ctx.home);
        if (!card) { console.log(json ? "null" : `No brief for ${normalizeScope(rest[0], cwd)} (or a directory above it).`); return 0; }
        console.log(json ? JSON.stringify({ ...card, text: redact(card.text), vouched: vouched(card) }) : describe(card, vouched(card)));
        return 0;
      }
      const cards = listBriefs(ctx.home);
      if (json) { console.log(JSON.stringify(cards.map((c) => ({ ...c, text: redact(c.text), vouched: vouched(c) })))); return 0; }
      if (!cards.length) { console.log("No briefing cards. `opengate brief set <scope> --text \"…\"` writes one (operator only)."); return 0; }
      const here = briefFor(cwd, ctx.home);
      for (const c of cards) console.log(`${describe(c, vouched(c))}${here && here.scope === c.scope ? "\n  (applies to this directory)" : ""}\n`);
      return 0;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), 1);
    } finally { try { ledger?.close(); } catch { /* */ } }
  }

  console.error(USAGE);
  return 2;
}
