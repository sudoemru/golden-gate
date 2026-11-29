/**
 * Structural shell reader — the one tokeniser every command reader is meant to share
 * (docs/plans/2026-10-17-tek-ayristirici.md, step 2: moved here from shell-resolve.ts unchanged).
 *
 * It splits text into segments of words, quote-aware, with substitution bodies and heredoc bodies attached;
 * it does not interpret them. Resolving variables, aliases and functions, deciding whether a heredoc is data,
 * and canonicalising paths stay with the callers. Every scan is charged to `budget`; the resolver sizes it
 * (see the budget comment in shell-resolve.ts). No runtime dependencies.
 */

export interface Word {
  /** Unquoted text. Expansions are left as written (`$X`, `$(…)`). */
  value: string;
  raw: string;
  /** An unquoted or double-quoted `$name`, `${…}`, `$(…)` or backtick appears. */
  dyn: boolean;
  /** Bodies of command substitutions inside the word. */
  subs: string[];
  /** Quoting changed the spelling (`r\m`, `'rm'`, `$'\x2e'`). */
  respelled: boolean;
  /** Pure data made by splitting a value (variable, `env -S`): never shell syntax. */
  lit?: boolean;
}

/** A segment of words; `pipeIn`: it reads the previous segment's output; `heredocs`: bodies fed to it. */
/** `label`: a `case` pattern (`*.php)`, `a|b)`), not a command. */
export type Seg = Word[] & { pipeIn?: boolean; heredocs?: string[]; label?: boolean };

export class ParseBudgetSpent extends Error {}
/** Work left for the current read; the resolver sets and splits it (shell-resolve.ts, WORK_PER_CHAR). */
export const budget = { left: Infinity };
export function charge(n: number): void {
  if ((budget.left -= n) < 0) throw new ParseBudgetSpent();
}

export function ansiC(body: string): string {
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|u[0-9a-fA-F]{1,4}|.)/g, (_m, e: string) => {
    if (e[0] === "x" && e.length > 1) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "u" && e.length > 1) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v" };
    return map[e] ?? e;
  });
}

/** Index of the `}` that closes a `{` whose body starts at `from`; -1 if none. */
export function matchBrace(s: string, from: number): number {
  return matchPair(s, from, "{", "}");
}

/** Index of the `)` that closes a `$(` whose body starts at `from`; -1 if none. */
export function matchParen(s: string, from: number): number {
  return matchPair(s, from, "(", ")");
}

/** Quote-aware matching close bracket; `from` is just after the opener. */
export function matchPair(s: string, from: number, open: string, close: string): number {
  const end = scanPair(s, from, open, close);
  charge((end === -1 ? s.length : end) - from);
  return end;
}

export function scanPair(s: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") { i++; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j === -1) return -1; i = j; continue; }
    if (c === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === "\\") i++;
        else if (s[i] === "$" && s[i + 1] === "(") { const j = matchParen(s, i + 2); if (j === -1) return -1; i = j; }
      }
      continue;
    }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}

/** Substitutions nested in an arithmetic body: `$(( $(cmd) + 1 ))` runs `cmd`. */
export function arithSubs(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "$" && body[i + 1] === "(" && body[i + 2] !== "(") {
      const e = matchParen(body, i + 2);
      const stop = e === -1 ? body.length : e;
      out.push(body.slice(i + 2, stop)); i = stop;
    } else if (body[i] === "`") {
      const e = body.indexOf("`", i + 1);
      const stop = e === -1 ? body.length : e;
      out.push(body.slice(i + 1, stop)); i = stop;
    }
  }
  return out;
}

/** Split text into segments of words. Segment boundaries: `; & | newline ( )`. */
export function tokenise(text: string, raw?: ReadonlySet<string>): Seg[] {
  const segs: Seg[] = [];
  let seg: Seg = [];
  let pipePending = false;
  let cur: Word | null = null;
  let pendingHeredoc: Array<{ word: string; dash: boolean; owner: Seg }> = [];
  const open = (): Word => (cur ??= { value: "", raw: "", dyn: false, subs: [], respelled: false });
  const endWord = () => { if (cur) { if (!seg.length && pipePending) { seg.pipeIn = true; pipePending = false; } seg.push(cur); cur = null; } };
  // `case WORD in` … `esac`: the words that close with `)` right after `in` / `;;` are patterns. Only there: a glob word closing a
  // subshell elsewhere stays a command.
  let caseDepth = 0;
  let patPos = false;
  const endSeg = () => {
    endWord();
    if (seg.length) {
      const first = seg[0]!.value;
      if (first === "case" && seg.some((w) => w.value === "in")) { caseDepth++; patPos = seg[seg.length - 1]!.value === "in"; }
      else if (first === "esac") { caseDepth = Math.max(0, caseDepth - 1); patPos = false; }
      else patPos = false;
      segs.push(seg);
    }
    seg = [] as Seg;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") {
      endSeg();
      // Skip heredoc bodies announced on the line that just ended.
      for (const h of pendingHeredoc) {
        charge(text.length - i);
        const lines = text.slice(i + 1).split("\n");
        const t = lines.findIndex((l) => (h.dash ? l.replace(/^\t+/, "") : l) === h.word || l.trim() === h.word);
        // No terminator left in the text. If the command as typed HAD one, policy.ts removed an inert
        // body and what follows is commands (skipping it would hide everything after a stripped
        // heredoc). If it never had one, the body runs to the end of the text, as in a shell.
        if (t === -1) {
          if (raw?.has(h.word)) continue;
          (h.owner.heredocs ??= []).push(text.slice(i + 1)); // runs to the end, as a shell reads it
          i = text.length; break;
        }
        (h.owner.heredocs ??= []).push(lines.slice(0, t).join("\n"));
        i += lines.slice(0, t + 1).join("\n").length + 1;
      }
      pendingHeredoc = [];
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    if (c === "#" && !cur) { const nl = text.indexOf("\n", i); if (nl === -1) break; i = nl - 1; continue; }
    // `(( … ))` / `for (( … ))`: arithmetic, not commands. Only substitutions inside it run anything.
    if (c === "(" && text[i + 1] === "(" && !cur) {
      const e = matchParen(text, i + 1);
      if (e !== -1 && text[e - 1] === ")") {
        endSeg();
        const subs = arithSubs(text.slice(i + 2, e - 1));
        seg.push({ value: "((", raw: "((", dyn: false, subs, respelled: false });
        endSeg(); i = e; continue;
      }
    }
    if (c === ")" && patPos && caseDepth > 0 && (cur || seg.length)) { endWord(); seg.label = true; endSeg(); continue; }
    if (c === ";" || c === "(" || c === ")") {
      endSeg();
      if (c === ";") { pipePending = false; if (caseDepth > 0 && text[i + 1] === ";") { patPos = true; i++; if (text[i + 1] === "&") i++; } else if (caseDepth > 0 && text[i + 1] === "&") { patPos = true; i++; } }
      continue;
    }
    if (c === "&" || c === "|") {
      const prev = text[i - 1];
      // `>&2`, `2>&1`, `&>file`, `>|file` are redirections, not separators.
      if ((prev === ">" || prev === "<")) { open().raw += c; open().value += c; continue; }
      if (c === "&" && text[i + 1] === ">") { open().raw += c; open().value += c; continue; }
      const inPattern = c === "|" && text[i + 1] !== "|" && patPos && caseDepth > 0 && (cur || seg.length);
      if (inPattern) { endWord(); seg.label = true; }
      endSeg();
      if (inPattern) patPos = true;
      if (c === "|" && text[i + 1] !== "|") { pipePending = true; if (text[i + 1] === "&") i++; }
      else pipePending = false;
      continue;
    }
    if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
      const m = /^<<(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2/.exec(text.slice(i));
      if (m) {
        pendingHeredoc.push({ word: m[3]!, dash: m[1] === "-", owner: seg });
        endWord();
        seg.push({ value: "<<", raw: "<<", dyn: false, subs: [], respelled: false });
        i += m[0].length - 1;
        continue;
      }
    }
    const w = open();
    const start = i;
    if (c === "\\") {
      if (text[i + 1] === "\n") { i++; continue; }
      if (i + 1 < text.length) { w.value += text[i + 1]; w.respelled = true; i++; }
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1);
      const end = j === -1 ? text.length : j;
      w.value += text.slice(i + 1, end); w.respelled = true; i = end;
    } else if (c === '"') {
      w.respelled = true;
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        const d = text[j]!;
        if (d === "\\") {
          const n = text[j + 1];
          if (n !== undefined && '$`"\\'.includes(n)) { w.value += n; j++; } else if (n === "\n") j++; else w.value += d;
        } else if (d === "$" && text[j + 1] === "(" && text[j + 2] !== "(") {
          const e = matchParen(text, j + 2);
          const stop = e === -1 ? text.length : e;
          w.subs.push(text.slice(j + 2, stop)); w.dyn = true; w.value += text.slice(j, stop + 1); j = stop;
        } else if (d === "`") {
          const e = text.indexOf("`", j + 1);
          const stop = e === -1 ? text.length : e;
          w.subs.push(text.slice(j + 1, stop)); w.dyn = true; w.value += text.slice(j, stop + 1); j = stop;
        } else if (d === "$" && /[A-Za-z_{]/.test(text[j + 1] ?? "")) { w.dyn = true; w.value += d; }
        else w.value += d;
      }
      i = j;
    } else if (c === "$" && text[i + 1] === "'") {
      const m = /^\$'((?:\\.|[^'\\])*)'/s.exec(text.slice(i));
      if (m) { w.value += ansiC(m[1]!); w.respelled = true; i += m[0].length - 1; } else w.value += c;
    } else if (c === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      const e = matchParen(text, i + 2);
      const stop = e === -1 ? text.length : e;
      w.subs.push(...arithSubs(text.slice(i + 3, Math.max(i + 3, stop - 1)))); w.dyn ||= w.subs.length > 0;
      w.value += text.slice(i, stop + 1); i = stop;
    } else if (c === "$" && text[i + 1] === "(") {
      const e = matchParen(text, i + 2);
      const stop = e === -1 ? text.length : e;
      w.subs.push(text.slice(i + 2, stop)); w.dyn = true; w.value += text.slice(i, stop + 1); i = stop;
    } else if (c === "`") {
      const e = text.indexOf("`", i + 1);
      const stop = e === -1 ? text.length : e;
      w.subs.push(text.slice(i + 1, stop)); w.dyn = true; w.value += text.slice(i, stop + 1); i = stop;
    } else if (c === "$" && /[A-Za-z_{]/.test(text[i + 1] ?? "")) {
      w.dyn = true;
      if (text[i + 1] === "{") {
        const e = text.indexOf("}", i + 2);
        const stop = e === -1 ? text.length : e;
        w.value += text.slice(i, stop + 1); i = stop;
      } else w.value += c;
    } else w.value += c;
    w.raw += text.slice(start, i + 1);
  }
  endSeg();
  return segs;
}

/** `env`'s own split rule for the -S string. */
export function envSplit(s: string): string[] {
  const out: string[] = [];
  let cur = "", has = false, q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === "\\" && i + 1 < s.length) {
      const n = s[++i]!;
      if (n === "_") { if (has || cur) { out.push(cur); cur = ""; has = false; } else { /* leading \_ is a separator */ } }
      else if (n === "c") break;
      else cur += n;
      continue;
    }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ""; has = false; } continue; }
    cur += c; has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}
