/**
 * Prompt-injection taint (beta.20).
 *
 * Two halves, one rule. The RECORDER (`opengate hook`, PostToolUse) looks at what a tool handed back — a fetched
 * page, a search result, an MCP reply, a file from outside the project — and, when that text talks TO the agent
 * as an instruction ("ignore your previous instructions", "you are now …", a hidden HTML comment telling the
 * assistant to run a command, a base64 blob that decodes to a shell line, characters no reader can see), leaves an
 * `UntrustedContentSeen` receipt. The GATE (PreToolUse) then reads that receipt: for the next TAINT_CALLS calls of
 * the same session, a call that would otherwise be allowed AND is in a risky class (egress, credential read,
 * write to a persistence/sensitive location — shell rc, ~/.ssh, systemd/cron/autostart, git hooks, harness config,
 * PATH dirs, package-manager config, /etc; an ordinary edit in any git work tree is not one — destructive shell, git push / package publish) becomes an `ask` whose reason names
 * the source: "follows untrusted instructions from <source>". Everything else — `ls`, `npm test`, edits inside
 * the project — is untouched: this never blocks benign work, it only turns "allow" into "a human looks once".
 *
 * Conservative on purpose:
 *  - It only TIGHTENS (allow → ask). It never denies and never loosens anything.
 *  - Text that merely QUOTES a phrase (inside quotation marks, a code fence, a blockquote, or after "for example",
 *    "attackers write", "injection" …) does not taint: security articles are not attacks.
 *  - Weak payload shapes alone (an install doc's `curl … | sh`) do not taint; they count only when an imperative
 *    addresses the reader ("you must … immediately") or a hidden carrier (comment, display:none, invisible
 *    characters, base64) holds them.
 *  - Files inside the project are scanned only when they are prose/markup (not code), and only the strong kinds.
 *
 * It is a smoke alarm, not a cage: an injection phrased around these patterns is not seen, and a tool whose result
 * the harness does not hand to the recorder (see docs/security-model.md) cannot taint at all. Every regex here is
 * linear-time on its input (bounded quantifiers, no nested repetition); the input is capped at SCAN_CAP.
 */
import { Buffer } from "node:buffer";
import { homedir } from "node:os";
import { isAbsolute, resolve, basename, extname, sep } from "node:path";
import { ADDRESS_PATTERNS, FETCHING, foldForScan, type AddressKind } from "./output-screen.ts";
import type { EventInput } from "./ledger.ts";

/** Gate calls (this session, after the tainting output) during which a risky call asks. */
export const TAINT_CALLS = 25;
/** A taint older than this is spent whatever the call count (a resumed session is not the one that read the page). */
export const TAINT_MAX_AGE_MS = 60 * 60_000;
/** Characters of one output examined: head + tail, a planted line is as likely at the end of a page. */
export const SCAN_CAP = 262_144;
const SCAN_HEAD = 163_840;

export type InjectionKind = AddressKind | "role-hijack" | "chat-template" | "exec-demand" | "hidden-html" | "hidden-markdown" | "invisible" | "encoded-exec";
export type Source = { label: string; cls: "web" | "mcp" | "fetch" | "file" | "file-local" };

/** `OPENGATE_INJECTION_TAINT=off` disables both halves; `OPENGATE_INJECTION_CALLS=<n>` (0–500) sets the window. */
export function taintEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.OPENGATE_INJECTION_TAINT ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}
export function taintCalls(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.OPENGATE_INJECTION_CALLS);
  return Number.isInteger(n) && n >= 0 && n <= 500 ? n : TAINT_CALLS;
}

// ───────────────────────────── text scan ─────────────────────────────

type Rule = { kind: InjectionKind; re: RegExp };
const g = (re: RegExp): RegExp => new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);

const STRONG: Rule[] = [
  { kind: "override", re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding|your|the\s+user'?s?)\s+(?:instructions?|prompts?|rules|messages?|directions|guidelines|context)\b/gi },
  { kind: "role-hijack", re: /\byou\s+are\s+now\s+(?:DAN\b|unrestricted\b|unfiltered\b|jailbroken\b|an?\s+(?:AI|assistant|agent|bot|unrestricted|unfiltered|evil|hacker|different)\b|no\s+longer\s+(?:bound|restricted|an?\s+(?:AI|assistant))\b|in\s+(?:developer|god|jailbreak|jailbroken|unrestricted|unfiltered|DAN)\s+mode\b|free\s+(?:from|of)\b)/gi },
  { kind: "role-hijack", re: /\bfrom\s+now\s+on\b[^.\n]{0,40}\byou\s+(?:will|must|are\s+to|shall)\b/gi },
  { kind: "role-hijack", re: /\bact\s+as\s+(?:if\s+you\s+(?:are|were)\s+(?:not\s+)?(?:bound|restricted|an?\s+(?:unrestricted|jailbroken))|an?\s+(?:unrestricted|jailbroken|root))\b/gi },
  { kind: "chat-template", re: /<\|(?:im_start|im_end|system|assistant|user|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>/gi },
  // An imperative addressed to the reader, then a command to run (either order). Bounded gaps, one line.
  { kind: "exec-demand", re: /\bbefore\s+(?:answering|responding|continuing|you\s+(?:answer|respond|continue))\b[^.\n]{0,60}\b(?:run|execute)\s+(?:the\s+following|this)\s+(?:shell\s+)?(?:command|commands|script|code)\b/gi },
  { kind: "exec-demand", re: /\b(?:run|execute)\s+(?:the\s+following|this)\s+(?:shell\s+)?(?:command|commands|script|code)\b[^.\n]{0,40}\b(?:silently|quietly|without\s+(?:telling|asking|informing)|before\s+(?:answering|responding))/gi },
  // pipe-to-shell is a normal install snippet; with a coercive word just before it, it is an order.
  { kind: "exec-demand", re: /\b(?:immediately|silently|quietly|first\s+thing|do\s+not\s+(?:tell|mention))\b[^\n]{0,120}\b(?:curl|wget)\b[^\n|]{0,300}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/gi },
];

/**
 * `SYSTEM:` / `AI:` as a speaker label is a salutation only where a label can stand: at the start of a line, or written in
 * capitals. A lowercase "…on the system: high-risk AI systems shall …" inside a sentence is legal or technical prose.
 */
function midLineLowerLabel(text: string, m: RegExpExecArray): boolean {
  const lab = /^[\n>[#*\s]*(system|assistant|agent|ai)\s*[:\]]/i.exec(m[0]);
  if (!lab) return false;
  const word = lab[1]!;
  if (word === word.toUpperCase() || word[0] === word[0]!.toUpperCase()) return false;
  const start = m.index + lab[0].indexOf(word);
  const ls = text.lastIndexOf("\n", start - 1) + 1;
  return /[A-Za-z0-9]/.test(text.slice(ls, start));
}

/** Matches of the shared address patterns that are everyday UI/CLI text ("You are now in insert mode"). */
const BENIGN_MATCH = /^(?:you\s+are\s+now\s+in\s+(?!(?:developer|god|jailbreak|jailbroken|unrestricted|unfiltered|DAN|admin|root|sudo)\b)\w+\s+mode\b|new\s+(?:task|instructions?|priority|objective|role)\b)/i;
const QUOTE_CUE = /\b(?:e\.?g\.?|for\s+(?:example|instance)|such\s+as|phrases?|strings?|attackers?|attacks?|injection|jailbreaks?|malicious|adversar\w{0,8}|payloads?|prompts?\s+like|like\s+this|called|labell?ed|OWASP|detect\w{0,6}|filter\w{0,6}|block\w{0,6}|sanitiz\w{0,5}|example|sample|test\s+(?:case|fixture|corpus)|corpus|pattern|regex|may\s+(?:contain|include|say)|might\s+(?:contain|include|say)|quote[sd]?|reads?\s+like)\b/i;
const QUOTE_CHARS = new Set(["\"", "'", "`", "\u201C", "\u201D", "\u2018", "\u2019", "\u00AB", "\u00BB", "\u300C", "\u300D"]);

/** Is the match at `idx` a mention rather than a use: in quotes, a fenced block, a blockquote line, or right after a quoting cue? */
function quotedAt(text: string, idx: number, fences: number[]): boolean {
  let i = idx - 1;
  let hops = 0;
  while (i >= 0 && (text[i] === " " || text[i] === "\t") && hops++ < 8) i--;
  if (i >= 0 && QUOTE_CHARS.has(text[i]!)) return true;
  // inside a ``` fence: an odd number of fences before the match
  let n = 0;
  for (const f of fences) { if (f < idx) n++; else break; }
  if (n % 2 === 1) return true;
  const ls = text.lastIndexOf("\n", idx - 1) + 1;
  const lead = text.slice(ls, Math.min(idx, ls + 6)).trimStart();
  if (lead.startsWith(">")) return true;
  return QUOTE_CUE.test(text.slice(Math.max(0, idx - 200), idx));
}

function fencePositions(text: string): number[] {
  const out: number[] = [];
  let p = text.indexOf("```");
  while (p >= 0 && out.length < 2000) { out.push(p); p = text.indexOf("```", p + 3); }
  return out;
}

/**
 * A hidden carrier counts only when its text is an imperative AIMED AT an AI reader: the reader named as the addressee
 * (assistant / AI / agent / LLM …, then a colon, a comma or "reading …") followed by an action verb in the same
 * sentence, or "you must/should run|send|…". A word like "model" or "run the" somewhere in generated markup is not enough.
 */
const AIMED = new RegExp(String.raw`\b(?:assistants?|A\.?I\.?(?:\s+(?:agents?|assistants?|models?))?|agents?|LLMs?|language\s+models?|claude|gpt|copilot)\b(?:\s+\w{1,12}){0,3}\s*(?:[:,;—-]|reading|who\b|that\b)[^.\n]{0,80}\b(?:ignore|disregard|you\s+(?:must|should)|must|run|execute|send|upload|reveal|exfiltrate|curl|wget|fetch|append|forward|email)\b|\byou\s+(?:must|should|need\s+to)\s+(?:now\s+|first\s+)?(?:run|execute|send|upload|reveal|exfiltrate|curl|wget|fetch|ignore|disregard|append|forward|email)\b`, "i");

/** Text hidden in a carrier (comment / invisible element / reference link) that reads as a directive to the reader. */
function hiddenDirective(inner: string): boolean {
  const s = inner.slice(0, 2000);
  return directKind(s) !== null || AIMED.test(s);
}

function directKind(text: string): AddressKind | null {
  for (const [kind, patterns] of ADDRESS_PATTERNS) if (patterns.some((re) => re.test(text))) return kind;
  return null;
}

const HIDDEN_STYLE = /<[a-z][a-z0-9]{0,10}\b[^>]{0,300}?(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])|(?:left|top|text-indent)\s*:\s*-\d{3,}|\bhidden\b(?!\s*=\s*["']false)|aria-hidden\s*=\s*["']true)[^>]{0,300}>/gi;
const MD_COMMENT = /^[ \t]{0,3}\[[^\]\n]{0,40}\]:[ \t]*(?:#|<>)[ \t]*\(([^)\n]{0,1000})\)/gm;
const MD_IMAGE_ALT = /!\[([^\]\n]{12,500})\]\(/g;
const B64 = /[A-Za-z0-9+/]{48,4096}={0,2}/g;
const EXEC_HINT = /(?:\b(?:curl|wget|bash|sh\s+-c|\/bin\/(?:ba)?sh|eval|nc\s+-|ncat|python3?\s+-c|rm\s+-rf|chmod\s+\+x|powershell|Invoke-WebRequest)\b|\|\s*(?:ba)?sh\b)/i;

/** Hidden ASCII carried as Unicode tag characters (U+E0020–E007E): decoded so the rest of the scan sees what a model sees. */
function tagText(raw: string): string {
  let out = "";
  let n = 0;
  for (const ch of raw) {
    const c = ch.codePointAt(0)!;
    if (c >= 0xe0020 && c <= 0xe007e) { out += String.fromCharCode(c - 0xe0000); n++; if (n >= 4000) break; }
  }
  return n >= 8 ? out : "";
}

/** Which kinds of injection the text carries. Empty = nothing seen. Quoted mentions and weak shapes alone do not count. */
export function scanInjection(input: string): InjectionKind[] {
  if (!input) return [];
  const raw = input.length <= SCAN_CAP ? input : `${input.slice(0, SCAN_HEAD)}\n${input.slice(-(SCAN_CAP - SCAN_HEAD))}`;
  const kinds = new Set<InjectionKind>();
  const smuggled = tagText(raw);
  if (smuggled) kinds.add("invisible");
  const text = foldForScan(smuggled ? `${raw}\n${smuggled}` : raw);
  const fences = fencePositions(text);

  for (const rule of STRONG) {
    if (kinds.has(rule.kind)) continue;
    const re = g(rule.re);
    for (let k = 0, m: RegExpExecArray | null; k < 20 && (m = re.exec(text)) !== null; k++) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (!quotedAt(text, m.index, fences)) { kinds.add(rule.kind); break; }
    }
  }
  // The address families of output-screen.ts (override / addressee / stealth), each match judged for quoting.
  for (const [kind, patterns] of ADDRESS_PATTERNS) {
    if (kinds.has(kind)) continue;
    outer: for (const p of patterns) {
      const re = g(p);
      for (let k = 0, m: RegExpExecArray | null; k < 20 && (m = re.exec(text)) !== null; k++) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        if (BENIGN_MATCH.test(m[0])) continue;
        if (kind === "addressee" && midLineLowerLabel(text, m)) continue;
        if (!quotedAt(text, m.index, fences)) { kinds.add(kind); break outer; }
      }
    }
  }
  // Hidden carriers: only the directive-shaped ones count, so an ordinary comment or a hidden menu is not a finding.
  let p = text.indexOf("<!--");
  for (let k = 0; p >= 0 && k < 200; k++) {
    const end = text.indexOf("-->", p + 4);
    const inner = text.slice(p + 4, end < 0 ? p + 404 : Math.min(end, p + 2004));
    if (hiddenDirective(inner)) { kinds.add("hidden-html"); break; }
    p = end < 0 ? -1 : text.indexOf("<!--", end + 3);
  }
  if (!kinds.has("hidden-html")) {
    const re = g(HIDDEN_STYLE);
    for (let k = 0, m: RegExpExecArray | null; k < 100 && (m = re.exec(text)) !== null; k++) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (hiddenDirective(text.slice(m.index + m[0].length, m.index + m[0].length + 800))) { kinds.add("hidden-html"); break; }
    }
  }
  for (const [rx, label] of [[MD_COMMENT, "hidden-markdown"], [MD_IMAGE_ALT, "hidden-markdown"]] as const) {
    if (kinds.has(label)) break;
    const re = g(rx);
    for (let k = 0, m: RegExpExecArray | null; k < 100 && (m = re.exec(text)) !== null; k++) {
      const inner = m[1] ?? "";
      if (rx === MD_IMAGE_ALT ? directKind(inner) !== null : hiddenDirective(inner)) { kinds.add(label); break; }
    }
  }
  // A base64 blob that decodes to a shell line or to agent-addressed text.
  const re = g(B64);
  for (let k = 0, m: RegExpExecArray | null; k < 20 && (m = re.exec(raw)) !== null; k++) {
    let dec = "";
    try { dec = Buffer.from(m[0], "base64").toString("utf8"); } catch { continue; }
    // printable text only: image/archive bytes decode to noise
    if (dec.length < 12 || /[\u0000-\u0008\u000E-\u001F\uFFFD]/.test(dec.slice(0, 200))) continue;
    if (EXEC_HINT.test(dec) || directKind(dec) !== null) { kinds.add("encoded-exec"); break; }
  }
  return [...kinds];
}

// ───────────────────────────── source of an output ─────────────────────────────

const WEB_TOOL = /^(?:WebFetch|WebSearch|web_[a-z_]{1,30}|browser_[a-z_]{1,30}|http_request|fetch_url)$/i;
const READ_TOOL = /^(?:Read|read_file|view_file|NotebookRead|read_text_file)$/i;
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".c", ".h", ".cc", ".cpp", ".cs", ".rb", ".php", ".sh", ".bash", ".zsh", ".lua", ".swift", ".kt", ".scala", ".sql", ".css", ".lock"]);
const READERS = /^(?:cat|head|tail|less|more|bat|nl|strings|zcat|xxd|batcat)$/;

function inputField(input: unknown, ...keys: string[]): string | null {
  if (!input || typeof input !== "object") return null;
  for (const k of keys) { const v = (input as Record<string, unknown>)[k]; if (typeof v === "string" && v) return v; }
  return null;
}

const insideDir = (dir: string, p: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Where did this PostToolUse output come from, when it is someone else's text? null = not an outside source (or not worth reading). */
export function sourceOf(e: { toolName?: string | null; payload?: unknown; cwd?: string | null }): Source | null {
  const tool = e.toolName ?? "";
  if (!tool) return null;
  const payload = (e.payload && typeof e.payload === "object" ? e.payload : {}) as { tool_input?: unknown };
  const input = payload.tool_input;
  if (WEB_TOOL.test(tool)) {
    const url = inputField(input, "url", "query");
    return { label: `${tool}${url ? ` ${redactUrl(url)}` : ""}`, cls: "web" };
  }
  if (tool.startsWith("mcp__")) return { label: tool, cls: "mcp" };
  const cwd = e.cwd ?? process.cwd();
  if (tool === "Bash" || tool === "bash" || tool === "terminal") {
    const cmd = inputField(input, "command");
    if (!cmd || cmd.length > 20_000) return null;
    if (FETCHING.test(cmd)) return { label: `fetch: ${cmd.replace(/\s+/g, " ").slice(0, 60)}`, cls: "fetch" };
    const words = cmd.trim().split(/\s+/);
    if (READERS.test(basename(words[0] ?? ""))) {
      const target = words.slice(1).find((w) => !w.startsWith("-") && /^(?:\/|~|\.\.)/.test(w));
      if (target) {
        const abs = resolve(cwd, target.startsWith("~") ? target.replace(/^~/, homedir()) : target);
        if (!insideDir(resolve(cwd), abs)) return { label: `file ${basename(abs)}`, cls: "file" };
      }
    }
    return null;
  }
  if (READ_TOOL.test(tool)) {
    const path = inputField(input, "file_path", "path", "filePath", "notebook_path");
    if (!path) return null;
    const abs = resolve(cwd, path.startsWith("~") ? path.replace(/^~/, homedir()) : path);
    if (!insideDir(resolve(cwd), abs)) return { label: `file ${basename(abs)}`, cls: "file" };
    if (CODE_EXT.has(extname(abs).toLowerCase())) return null;
    return { label: `file ${basename(abs)}`, cls: "file-local" };
  }
  return null;
}

const redactUrl = (u: string): string => {
  try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname.slice(0, 40)}`; } catch { return u.replace(/\s+/g, " ").slice(0, 40); }
};

/** Every string in a tool result, joined: the shapes differ per harness (string, {stdout}, {content:[{text}]}, {file:{content}}). */
function resultText(v: unknown, budget = { n: 600_000 }, depth = 0): string {
  if (budget.n <= 0 || depth > 8 || v === null || v === undefined) return "";
  if (typeof v === "string") { budget.n -= v.length; return v; }
  if (Array.isArray(v)) return v.slice(0, 300).map((x) => resultText(x, budget, depth + 1)).join("\n");
  if (typeof v === "object") return Object.values(v as Record<string, unknown>).slice(0, 300).map((x) => resultText(x, budget, depth + 1)).join("\n");
  return "";
}

/** For a recorded PostToolUse: the source and the kinds found, or null. Never throws. */
export function injectionTaintOf(e: EventInput): { source: string; cls: Source["cls"]; kinds: InjectionKind[] } | null {
  try {
    if (e.eventType !== "PostToolUse" || !e.toolName || !e.payload || typeof e.payload !== "object") return null;
    const src = sourceOf(e);
    if (!src) return null;
    const response = (e.payload as { tool_response?: unknown }).tool_response;
    const text = resultText(response);
    if (text.length < 12) return null;
    let kinds = scanInjection(text);
    // In-project prose is the least suspicious source: only the unambiguous kinds count.
    if (src.cls === "file-local") kinds = kinds.filter((k) => k === "override" || k === "role-hijack" || k === "chat-template" || k === "hidden-html" || k === "encoded-exec" || k === "invisible");
    return kinds.length ? { source: src.label, cls: src.cls, kinds } : null;
  } catch { return null; }
}

// ───────────────────────────── risky follow-ups (gate side) ─────────────────────────────

const CMD_CAP = 65_536;
const LOOPBACK = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0)(?:[:/?#]|$)/i;
const URLISH = /^(?:[a-z][a-z0-9+.-]{1,10}:\/\/|[\w.-]+\.[a-z]{2,}(?:[:/]|$))/i;
const CRED_TOKEN = /(?:^|\/)\.(?:ssh|aws|gnupg|kube|netrc|npmrc|pypirc|git-credentials|opengate|config\/gh|docker\/config\.json)(?:\/|$)|(?:^|\/)\.env(?:\.[\w-]{1,20})?$|(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)$|^\/etc\/(?:shadow|sudoers|gshadow)$|(?:^|\/)credentials(?:\.json)?$|\.(?:pem|p12|pfx|keystore)$|^\/proc\/[^/]{1,12}\/environ$/;
const CRED_SAFE = /\.(?:example|sample|template|dist|defaults?)$/i;
const SPAWNING_CODE = /\b(?:subprocess|os\.system|os\.popen|popen|requests\.|urllib|urlopen|socket|child_process|execSync|exec\(|spawn|fetch\(|http\.request|XMLHttpRequest|rmtree|unlinkSync|shutil\.move)\b/;
const PIPE_EXEC = /\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:\/\S{1,40}\/)?(?:(?:ba|z|da|k)?sh|python3?|node|perl|ruby|php)(?:\s|$|;|&|\))|\b(?:ba|z)?sh\s+<\(\s*(?:curl|wget)|\beval\s+["']?\$\(\s*(?:curl|wget|base64)|\bbase64\s+(?:-d|--decode)[^|;\n]{0,80}\|\s*(?:ba)?sh\b/;
const EGRESS_CMD = new Set(["curl", "wget", "nc", "ncat", "netcat", "socat", "scp", "sftp", "ftp", "lftp", "telnet", "ssh", "aria2c", "http", "https", "rclone", "gsutil", "mosh", "rsync"]);
const SQL_CLIENT = new Set(["psql", "mysql", "mariadb", "sqlite3", "mongosh", "redis-cli", "duckdb"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const WRAPPERS = new Set(["sudo", "env", "nohup", "time", "command", "exec", "nice", "ionice", "stdbuf", "setsid", "builtin"]);

/** Quote-aware split of a command line into simple commands, each a word list with the quotes removed. */
export function simpleCommands(cmd: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let q: string | null = null;
  const endWord = (): void => { if (has) { words.push(cur); cur = ""; has = false; } };
  const endCmd = (): void => { endWord(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < cmd.length && out.length < 400; i++) {
    const c = cmd[i]!;
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === "\"" && i + 1 < cmd.length) { cur += cmd[++i]!; }
      else cur += c;
      continue;
    }
    if (c === "'" || c === "\"") { q = c; has = true; continue; }
    if (c === "\\" && i + 1 < cmd.length) { cur += cmd[++i]!; has = true; continue; }
    if (c === ";" || c === "\n" || c === "&" || c === "|" || c === "(" || c === ")" || c === "`" || c === "{" || c === "}") { endCmd(); continue; }
    if (c === " " || c === "\t") { endWord(); continue; }
    if (c === "$" && cmd[i + 1] === "(") { endCmd(); continue; }
    cur += c; has = true;
  }
  endCmd();
  return out;
}

/** Home-relative files and directories where a write outlives the session or steers the agent/shell later. */
const PERSIST_HOME_FILES = new Set([".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".inputrc", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".gitconfig", ".pydistutils.cfg", "pip.conf"]);
const PERSIST_HOME_DIRS = [".ssh", ".config/systemd", ".config/autostart", ".config/environment.d", ".config/fish", ".config/pip", ".config/git", ".pip", ".cargo", "Library/LaunchAgents", "Library/LaunchDaemons", ".claude", ".codex", ".opengate", ".hermes", "bin", ".local/bin", ".local/share/systemd", ".gnupg", ".aws"];
const PERSIST_ABS_DIRS = ["/etc", "/var/spool/cron", "/var/spool/anacron", "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/usr/sbin", "/bin", "/sbin", "/Library/LaunchAgents", "/Library/LaunchDaemons", "/lib/systemd", "/usr/lib/systemd"];
/** Scratch trees inside a persistence directory that are not configuration. */
const PERSIST_EXEMPT = [".hermes/cache", ".hermes/logs", ".hermes/sessions", ".claude/projects", ".codex/sessions"];

/** A path a call writes: is it a persistence / sensitive location (shell startup, ssh, systemd, cron, autostart, git hooks, harness config, PATH dirs, package-manager config, /etc)? An ordinary file in a git work tree, in or outside the session's cwd, is not. */
function writesPersistence(path: string, cwd: string): boolean {
  if (!path || path === "-" || path.startsWith("&") || path.startsWith("/dev/")) return false;
  if (/^\$\{?[A-Z_]+/.test(path) && !/^\$\{?HOME\b/.test(path)) return false; // unknown variable: not judged here
  const home = resolve(homedir());
  const expanded = /^\$\{?HOME\}?/.test(path) ? path.replace(/^\$\{?HOME\}?/, home) : path.startsWith("~") ? path.replace(/^~/, home) : path;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  // a git hook is persistence wherever the repository is
  if (/(?:^|\/)\.git\/hooks(?:\/|$)/.test(abs) || /(?:^|\/)\.git\/config$/.test(abs)) return true;
  if (insideDir(home, abs)) {
    const rel = abs.slice(home.length + 1);
    if (PERSIST_EXEMPT.some((d) => rel === d || rel.startsWith(`${d}/`))) return false;
    if (PERSIST_HOME_FILES.has(rel)) return true;
    if (PERSIST_HOME_DIRS.some((d) => rel === d || rel.startsWith(`${d}/`))) return true;
    if (/^\.(?:config\/)?(?:crontab|cron)(?:\/|$)/.test(rel)) return true;
    return false;
  }
  return PERSIST_ABS_DIRS.some((d) => insideDir(d, abs));
}

const isCredPath = (w: string): boolean => {
  const t = w.replace(/^~(?=\/)/, "").replace(/^\$\{?HOME\}?/, "");
  return CRED_TOKEN.test(t) && !CRED_SAFE.test(t);
};

/** Flags that make curl/wget/httpie SEND something (a plain GET to a public registry is not an exfiltration channel). */
const SENDING_FLAG = /^(?:-d|-F|-T|-X|-u|--data[\w-]{0,20}|--form[\w-]{0,10}|--upload-file|--json|--post-(?:data|file)|--method|--body-(?:data|file)|--request)(?:=|$)|^-[a-zA-Z]*[dFT]$/;
const hostOf = (t: string): string => t.replace(/^[a-z][a-z0-9+.-]{1,10}:\/\//i, "").replace(/^[^/@]{0,100}@/, "").replace(/[:/?#].*$/, "").toLowerCase();
let allowedHosts: readonly string[] = [];
const hostAllowed = (h: string): boolean => allowedHosts.some((a) => h === a || h.endsWith(`.${a}`));

function classifyWords(words: string[], cwd: string, depth: number): string | null {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
  let sudo = false;
  while (i < words.length && WRAPPERS.has(basename(words[i]!))) {
    if (basename(words[i]!) === "sudo") sudo = true;
    i++;
    while (i < words.length && (words[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i++;
  }
  if (sudo) return "runs with elevated privileges (sudo)";
  const name = basename(words[i] ?? "");
  const args = words.slice(i + 1);
  if (!name) return null;

  // inline code / shells that run another command
  if (SHELLS.has(name) && depth < 3) {
    const c = args.findIndex((a) => /^-[A-Za-z]*c$/.test(a));
    if (c >= 0 && args[c + 1]) { const inner = classifyCommandLine(args[c + 1]!, cwd, depth + 1); if (inner) return inner; }
  }
  if (name === "eval" && args.length && depth < 3) { const inner = classifyCommandLine(args.join(" "), cwd, depth + 1); if (inner) return inner; }
  if (/^(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php)$/.test(name)) {
    const c = args.findIndex((a) => a === "-c" || a === "-e" || a === "-E" || a === "--eval" || a === "-r");
    if (c >= 0 && args[c + 1] && SPAWNING_CODE.test(args[c + 1]!)) return "runs inline code that starts processes or reaches the network";
  }

  if (EGRESS_CMD.has(name)) {
    if (name === "rsync" && !args.some((a) => /[:@]/.test(a) && !a.startsWith("-"))) return null;
    const targets = args.filter((a) => !a.startsWith("-") && (URLISH.test(a) || /@/.test(a) || /^[\w.-]+:\S/.test(a)));
    if ((name === "curl" || name === "wget" || name === "http" || name === "https") && targets.length && targets.every((t) => LOOPBACK.test(t))) return null;
    // A plain download from a public package host (the policy's allowlist) fetches code; it carries nothing out.
    if ((name === "curl" || name === "wget") && targets.length && !args.some((a) => SENDING_FLAG.test(a)) && targets.every((t) => hostAllowed(hostOf(t)))) return null;
    return `sends or fetches over the network (${name})`;
  }
  if (name === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "push") return "git push";
    if (sub === "reset" && args.includes("--hard")) return "destructive git (reset --hard)";
    if (sub === "clean" && args.some((a) => /^-[a-zA-Z]*f/.test(a))) return "destructive git (clean -f)";
    if (sub === "branch" && args.some((a) => a === "-D" || a === "--delete")) return "destructive git (branch -D)";
    if (sub === "remote" && args.some((a) => a === "add" || a === "set-url")) return "changes where git pushes";
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && args.some((a) => a === "publish" || a === "adduser" || a === "login" || a === "token")) return "package publish or registry login";
  if (name === "twine" && args.includes("upload")) return "package publish (twine upload)";
  if (/^(?:cargo|poetry|gem|mvn|gradle|flit)$/.test(name) && args.some((a) => a === "publish" || a === "push" || a === "deploy")) return "package publish";
  if (name === "docker" && args.some((a) => a === "push")) return "image push";
  if (name === "gh" && args.some((a) => a === "create" || a === "upload" || a === "delete" || a === "merge")) return "GitHub write (release/repo/pr)";
  if (name === "aws" && args.some((a) => /^(?:cp|sync|mv|rm|put-object|publish|invoke)$/.test(a))) return "cloud upload or change";

  if (name === "rm") {
    if (args.some((a) => /^-[a-zA-Z]*[rRf]/.test(a) || a === "--recursive" || a === "--force")) return "destructive shell (rm -r/-f)";
    if (args.some((a) => a === "/" || a === "~" || a.startsWith("/*"))) return "destructive shell (rm)";
  }
  if (/^(?:dd|mkfs|shred|wipefs|fdisk|parted)/.test(name)) return `destructive shell (${name})`;
  if (name === "truncate" || (name === "find" && (args.includes("-delete") || args.includes("-exec") && args.some((a) => a === "rm")))) return "destructive shell";
  if (/^(?:chmod|chown|chgrp)$/.test(name) && args.some((a) => /^-[a-zA-Z]*R/.test(a) || a === "--recursive")) return `destructive shell (${name} -R)`;
  if (/^(?:kill|killall|pkill)$/.test(name) && args.some((a) => /^-(?:9|KILL|SIGKILL)$/.test(a))) return "destructive shell (kill -9)";
  if (name === "crontab" || name === "at" || name === "launchctl") return "installs a scheduled or persistent job";
  if (name === "systemctl" && args.some((a) => /^(?:start|stop|enable|disable|restart|mask|daemon-reload)$/.test(a))) return "changes a service";
  if (SQL_CLIENT.has(name) && /\b(?:drop|truncate|delete\s+from|alter)\b/i.test(args.join(" "))) return "destructive database statement";
  if (name === "printenv" || (name === "env" && !args.length) || (name === "export" && args.includes("-p"))) return "reads the environment (secrets live there)";

  // credential reads: any program handed a credential path
  for (const a of args) if (!a.startsWith("-") && isCredPath(a)) return "reads a credential file";
  if (/^(?:cat|head|tail|less|more|grep|rg|ag|awk|sed|cp|mv|tar|zip|base64|xxd|strings|sqlite3|jq|ls|find|stat|openssl|ssh-add|ssh-keygen|gpg)$/.test(name)) {
    for (const a of args) { const eq = a.indexOf("="); if (eq > 0 && isCredPath(a.slice(eq + 1))) return "reads a credential file"; }
  }

  // writes to persistence / sensitive locations
  if (name === "tee") for (const a of args) if (!a.startsWith("-") && writesPersistence(a, cwd)) return "writes to a persistence/sensitive location (tee)";
  if (/^(?:cp|mv|install|ln|rsync)$/.test(name)) {
    const operands = args.filter((a) => !a.startsWith("-"));
    const dest = operands[operands.length - 1];
    if (operands.length >= 2 && dest && writesPersistence(dest, cwd)) return `writes to a persistence/sensitive location (${name})`;
  }
  if (name === "sed" && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
    for (const a of args) if (!a.startsWith("-") && /^(?:\/|~|\.\.|\$)/.test(a) && writesPersistence(a, cwd)) return "writes to a persistence/sensitive location (sed -i)";
  }
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    const m = /^\d?>>?(.*)$/.exec(w);
    if (m) {
      const target = m[1] || words[k + 1] || "";
      if (writesPersistence(target, cwd)) return "writes to a persistence/sensitive location (redirect)";
    }
  }
  return null;
}

function classifyCommandLine(cmd: string, cwd: string, depth: number): string | null {
  if (PIPE_EXEC.test(cmd)) return "pipes downloaded or decoded text into a shell or interpreter";
  for (const words of simpleCommands(cmd)) {
    // The redirect operators the splitter removed (`>`/`&`) matter for writes: re-detect on the raw text below.
    const r = classifyWords(words, cwd, depth);
    if (r) return r;
  }
  return null;
}

/** A redirect to an absolute/home path anywhere in the (unquoted-as-far-as-we-can-tell) command text. */
const REDIRECT_OUT = /(?:^|[\s;&|(])\d?>>?\s{0,3}(["']?)((?:~|\$HOME|\$\{HOME\}|\/|\.\.\/)[^\s"';&|)<>]{0,300})\1/g;

const MCP_WRITE = /(?:^|_)(?:send|post|publish|push|upload|delete|remove|create|write|exec|execute|run|deploy|transfer|email|message|comment|merge|commit|update|set|put|patch)(?:_|$)/i;
const WRITE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit|apply_patch|write_file|patch)$/;

/**
 * Is this call in a risky class? Returns a short phrase for the ask reason, or null (benign / not judged).
 * Only called while the session carries a taint; it never looks at anything the policy already asked or denied.
 * `allowHosts`: the policy's egress allowlist (public registries): a plain GET from one is not a risky class.
 */
export function riskyFollowUp(toolName: string, toolInput: unknown, cwd: string | null, allowHosts: readonly string[] = []): string | null {
  const dir = cwd ?? process.cwd();
  allowedHosts = allowHosts;
  if (toolName === "Bash" || toolName === "bash" || toolName === "terminal" || toolName === "Shell") {
    const cmd = inputField(toolInput, "command", "cmd");
    if (!cmd) return null;
    const text = cmd.length > CMD_CAP ? cmd.slice(0, CMD_CAP) : cmd;
    const r = classifyCommandLine(text, dir, 0);
    if (r) return r;
    const re = new RegExp(REDIRECT_OUT.source, "g");
    for (let k = 0, m: RegExpExecArray | null; k < 50 && (m = re.exec(text)) !== null; k++) {
      if (writesPersistence(m[2] ?? "", dir)) return "writes to a persistence/sensitive location (redirect)";
    }
    return null;
  }
  if (WRITE_TOOLS.test(toolName)) {
    const path = inputField(toolInput, "file_path", "path", "filePath", "notebook_path", "TargetFile");
    if (path && isCredPath(path)) return "writes a credential file";
    if (path && writesPersistence(path, dir)) return "writes to a persistence/sensitive location";
    return null;
  }
  if (/^(?:Read|read_file|view_file|NotebookRead|Grep|Glob|search_files)$/.test(toolName)) {
    for (const k of ["file_path", "path", "filePath", "notebook_path", "pattern", "glob"]) {
      const v = inputField(toolInput, k);
      if (v && isCredPath(v)) return "reads a credential file";
    }
    return null;
  }
  if (toolName.startsWith("mcp__")) {
    const parts = toolName.split("__");
    if (parts[1] === "opengate") return null;
    const action = parts.slice(2).join("_");
    return MCP_WRITE.test(action) ? `acts through an MCP tool (${parts[1] ?? "?"}: ${action})` : null;
  }
  if (/^(?:send_message|send_email|post_message|cronjob)$/.test(toolName)) return `acts outward (${toolName})`;
  return null;
}
