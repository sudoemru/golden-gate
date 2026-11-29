/**
 * Policy package R: the built-in `ask` rules for operator-decision families that a coding agent
 * should not take silently — dotenv/MCP secrets (K1), egress to an unlisted host (E1/E2/E3) and
 * state-changing infra verbs (D1). Measured against the parity vectors in docs/tests (see
 * docs/measurement.md and docs/decisions/ for the numbers and the reasoning).
 *
 * All `ask`, never `deny`: a human answers in default/plan/acceptEdits; in auto/bypass an `ask`
 * becomes a block (under Hermes with deferred approval: an immediate block plus an approve command).
 *
 * The egress rules read an ALLOWLIST. The built-in one is package/code registries and loopback only
 * (BUILTIN_ALLOW_HOSTS). A user adds hosts with `allowHosts` in the home policy; `egressRules(extra)`
 * regenerates the rules with the longer list (policy.ts `withBuiltins`). Nothing personal is built in.
 *
 * This module only builds data; it imports the Rule TYPE and nothing at runtime, so policy.ts can
 * import it without a cycle.
 */
import type { Rule } from "./policy.ts";

/**
 * Built-in allowlist: where a developer's tooling legitimately fetches code and packages. A domain
 * entry covers its subdomains. Each is here because an agent installing or cloning needs it, and
 * because it is a public registry (a request cannot reach a private box through it).
 */
export const BUILTIN_ALLOW_HOSTS: readonly string[] = Object.freeze([
  "github.com", // clone/fetch/pull/push, `gh`, release downloads
  "githubusercontent.com", // raw files, release assets, codeload
  "npmjs.org", // registry.npmjs.org (npm, pnpm, yarn, bun)
  "npmjs.com", // package pages / the registry's public alias
  "yarnpkg.com", // registry.yarnpkg.com
  "pypi.org", // pip index
  "pythonhosted.org", // files.pythonhosted.org (wheels, sdists)
  "crates.io", // cargo index + static.crates.io
  "rubygems.org", // gem index
  "golang.org", // proxy.golang.org, sum.golang.org
  "go.dev", // module docs / proxy redirects
  "maven.org", // repo1.maven.org (Maven Central)
  "maven.apache.org", // repo.maven.apache.org
  "nuget.org", // api.nuget.org
  "docker.io", // registry-1.docker.io (image pulls)
  "ghcr.io", // GitHub container registry
]);

const LOOPBACK = String.raw`localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]`;
const BOUND = String.raw`(?:[:/?#'"\s]|$)`;
const TLDS = "(?:com|org|net|io|sh|dev|app|tf|ai|co|xyz|cloud|me|us|info|biz|ru|cn|example|test|internal|local|edu|gov|tech|online|site|top|pub|key|run|link|click|work|cc|tk|ml|ga|cf|gq|su|to|ly|in|de|uk|fr|nl|eu|ch|jp|kr|br|au|ca|se|no|fi|pl|ro|ua|tr|ir|pk)";
const SEG = String.raw`[^|;&\n]`;
/**
 * `(?:(?!START)cls)*`: scan the segment, but stop at the next START (policy.ts `upTo`). A later START asks the same
 * question about the text after it, so nothing is lost — and every character is scanned once instead of once per
 * START, which keeps these patterns linear on hostile input (redos-battery.test.ts, policy-linear.test.ts).
 */
const upTo = (start: string, cls: string): string => `(?:(?!${start})${cls})*`;

const LABEL = /^[a-z0-9*](?:[a-z0-9\-*]*[a-z0-9*])?$/;

/**
 * `allowHosts` entries that are host-shaped: lowercased, `*.` stripped (a domain already covers its
 * subdomains), deduped, in order. `*` inside a label matches `[\w-]+`. Anything else — a path, a
 * space, a regex fragment, an all-wildcard entry — is dropped, never interpreted.
 */
export function sanitizeAllowHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const e of raw) {
    if (typeof e !== "string") continue;
    let h = e.trim().toLowerCase();
    while (h.startsWith("*.")) h = h.slice(2);
    if (!h || h.length > 253) continue;
    const labels = h.split(".");
    if (!labels.every((l) => LABEL.test(l))) continue;
    if (labels.every((l) => /^\**$/.test(l))) continue;
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** The entries `sanitizeAllowHosts` would drop, for `policyFileProblems`. */
export function rejectedAllowHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e) => sanitizeAllowHosts([e]).length === 0).map((e) => String(e));
}

const escapeLiteral = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, String.raw`[\w\-]+`);

/** One host entry as a regex fragment: a domain covers subdomains; an IP-shaped entry is exact. */
function hostSource(h: string): string {
  const ipShaped = /^[\d.*]+$/.test(h);
  return (ipShaped ? "" : String.raw`(?:[\w\-]+\.)*`) + escapeLiteral(h);
}

function allowSource(hosts: readonly string[]): string {
  return `${LOOPBACK}|${hosts.map(hostSource).join("|")}`;
}

// A host-ish token that is NOT allowlisted: an optional scheme, optional user@, then a dotted name
// with a known TLD or a bare IPv4 — preceded by the lookahead that excludes every allowlisted host.
// `-o x.sh` / `--output out.dev` name a local FILE whose extension happens to be a TLD: not a host
// (the lookbehinds are bounded: an unbounded `\s+` behind every boundary is quadratic on a run of spaces).
function notAllowed(allow: string, user = "+"): string {
  return String.raw`(?<!-[oO]\s{1,8})(?<!--output(?:-document)?[=\s]{1,8})(?:[a-z][a-z0-9+.\-]*://)?(?:[^\s/@'"]${user}@)?(?!(?:${allow})${BOUND})(?:(?:[a-z0-9\-]+\.)+${TLDS}|\d+\.\d+\.\d+\.\d+)(?![\w\-])`;
}
function schemeNotAllowed(allow: string): string {
  // the lookbehind pins the scheme to a token start: without it every letter of a long word re-scans the word (quadratic)
  // `php://input`, `glob://`, `phar://`, `zlib://`, `data://` are stream wrappers of the language, not hosts.
  return String.raw`(?<![a-z0-9+.\-])(?!(?:php|glob|phar|zlib|data)://)[a-z][a-z0-9+.\-]*://(?:[^\s/@'"]+@)?(?!(?:${allow})${BOUND})[^\s'"/]+`;
}

const NET_VERBS = String.raw`(?<![\w.\-/])(?:(?:\.{0,2}/|~/)?(?:[\w.\-]+/)+)?(?:curl|wget|nc|ncat|socat|telnet|scp|rsync|sftp|ssh|psql|mysql|mongosh?|redis-cli|ftp|supabase)(?![\w\-])`; // not `ssh-keygen`/`ssh-add`: a `-` ends a word for \b but not for a command name; `/usr/bin/curl` is curl
// A backslash inside a URL / host: curl, git, ssh and nc each read it differently (`https://github.com\evil.com/` is evil.com to a browser-style
// parser), so it asks wherever it appears. `\.` `\w` `\"` (regex / shell escapes) are not host text: the backslash must touch a letter, digit or `-`.
const SC = String.raw`[a-z][a-z0-9+.\-]+`;
const BACKSLASH_TARGET = String.raw`(?<![\w+.\-])(?:\\${SC}://|${SC}:\\\\|${SC}://[^\s'"\\/]{0,253}\\[\w\-]|${SC}://[^\s'"\\]{0,200}\\[a-z]{4,})|(?<![\w.\-])[\w.\-]+@[\w.\-]*\w\\[\w\-]|(?<![\w.\-/])(?:nc|ncat|telnet|socat)(?![\w\-])(?:[^\S\n]+-\S+)*[^\S\n]+['"]?[\w.\-]+\\[\w\-]`;
const SCRIPT_VERBS = String.raw`\b(?:node|deno|bun|python3?|ruby|perl|php)\b`;
// An inline script START: the interpreter, then `-e`/`-c` in the same command segment. The URL scan stops at the next START.
// The scan stops at the FIRST flag, so the parse is deterministic: were it allowed to settle on a later `-e`, a failed URL scan after the
// first flag would be retried from every later one (quadratic on ` -c  -c  -c`).
const SCRIPT_FLAGGED = String.raw`${SCRIPT_VERBS}(?:(?!${SCRIPT_VERBS})(?!\s-[ec]\b)${SEG})*\s-[ec]\b`;
// `remote add|set-url` and `config remote.<name>.url`: a new remote on an unlisted host is the step before the push (a push to a NAME is not judged).
const GIT_VERBS = String.raw`\bgit\s+(?:push|clone|fetch|pull|ls-remote|remote\s+(?:add|set-url)|config\s+(?:-\S+\s+){0,3}remote\.\S{1,100})\b`;
// A network call inside an inline script: the host after it may be a bare name or IP (no `scheme://`).
const NET_API = String.raw`(?:require\(\s*["'](?:node:)?(?:net|tls|dgram|https?|http2)["']\s*\)|\bfetch\s*\(|\.connect\s*\(|\bsocket\.|create_connection|\burllib|\brequests\.|http\.client|\baiohttp|\bhttpx|Net::HTTP|open-uri|\bTCPSocket|\bfsockopen|\bWebSocket\b)`;
const GH_API = String.raw`\bgh\s+api\b`;

// Read from `command_code` (command-code.ts): the command with the quoted text of `opengate note`, `git commit`, `echo` and `printf` blanked.
// A note that merely MENTIONS `cat <dotenv>` or a download is data, not a command (beta.16); everything a shell would run is still read as typed.
const ask = (command: string, reason: string): Rule => ({ tool: "Bash", argMatches: { command_code: command }, action: "ask", reason });

// ---- K1: dotenv files. Reading CONTENT asks; loading (source, --env-file) and templates pass.
// `.env` preceded by `/` (a path) already passes the lookbehind, so no path prefix is matched (it was quadratic on `a/a/a/…`).
// A name is a template only when its LAST suffix says so (`.env.example`, `.env.local.example`); `.env.example.local` is a real, local file.
// `%2E` is a percent-encoded dot (`file:///repo/%2Eenv`).
const DOT = String.raw`(?:\.|%2[eE])`;
const TPL = String.raw`(?!(?:\.[\w\-]+)*\.(?:example|sample|template|dist|defaults?)(?![\w.\-]))`;
// `env` as the shell glob spells it: a bracket group of up to 8 characters, or `?`, stands for one letter.
const GL = (c: string): string => String.raw`(?:${c}|\?|\[[^\]\s]{1,8}\])`;
const ENVW = String.raw`(?:env|${GL("e")}${GL("n")}${GL("v")})`;
export const REALENV = String.raw`(?<![\w.\-])${DOT}${ENVW}${TPL}(?:\.[\w.\-]+)?(?![\w\-])`;
const ENVRC = String.raw`(?<![\w.\-])${DOT}envrc${TPL}(?![\w\-])`;
const MCPJSON = String.raw`(?<![\w.\-])${DOT}mcp${DOT}json(?![\w\-])`;
const READERS = String.raw`(?<![\w.\-/])(?:cat|head|tail|less|more|bat|nl|tac|xxd|strings|od|grep|egrep|rg|ag|sed|awk|cut|sort|uniq|diff|base64|jq|tee|wc|paste|column|hexdump|rev(?![\w-])|fold|fmt|pr(?![\w-])|split|openssl|gpg|dd|ed|ex|vim?|nvim|emacs|sqlite3|cmp|comm|join|shuf|iconv|expand|unexpand)\b`;
// cp/mv READ `.env` only as a source: `cp .env.example .env` (the standard bootstrap) writes it, so the file must not be the last word.
const COPIERS = String.raw`(?<![\w.\-/])(?:cp|mv|(?<!(?:npm|pnpm|yarn|bun|pip3?|apt|apt-get|brew|gem|cargo|go|dnf|yum|pacman|snap|uv|composer)\s{1,8})install)\b`;
const NOT_LAST = String.raw`(?=[^\S\n]+[^\s|;&])`;
const READERS_MCP = String.raw`(?<![\w.\-/])(?:cat|head|tail|less|more|bat|nl|tac|xxd|strings|od|base64|jq|cp|mv)\b`;
// Any program fed the file on stdin (`while read l; do …; done < F`), and `xargs -a F`: bounded windows, linear.
const STDIN_ENV = String.raw`(?<![<\d&])<(?![<(])[^\S\n]*["']?(?:\./)?${REALENV}`;
const XARGS_ENV = String.raw`(?<![\w.\-/])xargs(?:[^\S\n]+[^\s;&|]+){0,6}?[^\S\n]+-a[^\S\n]*["']?${REALENV}`;
const DIRENV = String.raw`\bdirenv\s+(?:allow|reload|permit|grant)\b`;
// git prints a tracked file's content too: `git show HEAD:.env`, `git log -p -- .env`, `git blame`, `git cat-file`. Up to four words
// (`-C dir`, `--git-dir x`) may sit between `git` and the subcommand; `log` counts only with a patch flag (`--oneline` shows no content).
const GIT_CONTENT = String.raw`(?<![\w.\-/])git(?:[^\S\n]+[^\s;&|]+){0,4}?[^\S\n]+(?:show|blame|annotate|cat-file|diff|difftool|grep|archive|log(?=[^|;&\n]{0,80}[^\S\n](?:-p|--patch|-u|--cc|--full-diff)(?![\w\-])))(?![\w\-])`;
// find ... <dotenv/MCP file> ... -exec <reader> / | xargs <reader>: two look-aheads from each `find` that stop at the next `find`, so one pass.
const FIND_FILE = String.raw`(?:${REALENV}|${ENVRC}|${MCPJSON})`;
const FIND_READS = String.raw`\bfind\b(?=(?:(?!\bfind\b)[^|;&\n])*?[^\S\n]-exec(?:dir)?[^\S\n]+(?:sudo[^\S\n]+)?${READERS_MCP}|(?:(?!\bfind\b)[^;&\n])*?\|[^\S\n]*xargs(?:[^\S\n]+-\S+)*[^\S\n]+${READERS_MCP})(?=(?:(?!\bfind\b)[^|;&\n])*?${FIND_FILE})`;
// An inline script that opens the file: a reading call then the name, or the name then `.read()`. Bounded windows, so linear.
const FILE_READ_CALL = String.raw`(?:readFile(?:Sync)?|createReadStream|file_get_contents|File\.(?:read|open|foreach)|IO\.read|open|read_text|read_bytes)`;
const SCRIPT_READS_ENV = String.raw`${SCRIPT_FLAGGED}(?:(?!${SCRIPT_FLAGGED})[\s\S])*?(?:${FILE_READ_CALL}\b[\s\S]{0,80}?${REALENV}|${REALENV}[\s\S]{0,40}?\.(?:read_text|read_bytes|readlines|read)\()`;
// `[^\S\n]*` (horizontal space) after a newline start: `\s*` would rescan every following newline.
// Judged on `command_resolved` (the text plus the commands the resolver spelled out), so `sou\rce`, `'.'` and `ha\sh -p` count as typed.
// A command start for source/dot: after `; & | ( { !`, a newline or a keyword (`then`, `do`, `if`, `time`, `noglob`…), then up to three NAME=value words.
const TAMPER_START = String.raw`(?:^|[;&|(\n{!][^\S\n]*|\b(?:then|do|else|elif|if|while|until|time|noglob)[^\S\n]+)(?:\w+=\S*[^\S\n]+){0,3}`;
export const TAMPER_BASE = [
  String.raw`(?<![\w])["']?P\\?A\\?T\\?H["']?\+?=`, // PATH=, "PATH"=, P\ATH=
  String.raw`(?<![\w])path\+?=\(`,
  String.raw`(?<!\bexport[^\S\n])\b(?:cdpath|CDPATH)\+?=`, // `export CDPATH=` only clears it
  String.raw`\b(?:read[^\S\n]+(?:-\S+[^\S\n]+){0,3}|printf[^\S\n]+-v[^\S\n]+|for[^\S\n]+)(?:CD)?PATH\b(?!=)`, // read PATH, printf -v PATH, for PATH in
  String.raw`\benv[^\S\n]+(?:-\S+[^\S\n]+){0,3}?-P\b`, // env -P DIR: a different lookup path
  String.raw`\bhash\s+(?:\S+=|\$)`, // `hash -p X name` rebinds only `name`: see tamperDefs; a dynamic name rebinds anything
  String.raw`\bhash\s+(?:-\S+\s+)*?-p\s*\S+\s+["']?\$`,
  String.raw`\benable\s+-f\b`,
  String.raw`\beval\s+["']?\$`,
  String.raw`${TAMPER_START}(?:builtin\s+|command\s+)?(?:source|\.)\s+(?![\w./~$\-]*\.env)[^\s;&|]`,
  String.raw`\bBASH_FUNC_`,
  String.raw`\bbash\s+-O\s+expand_aliases`,
  String.raw`\bautoload\b`,
  // dynamic or quoted alias/function names can stand in for anything; so can a DEBUG/RETURN trap
  String.raw`(?:^|[;&|(\n{][^\S\n]*|\b(?:do|then|else)[^\S\n]+)alias[^\S\n]+(?:-\S+[^\S\n]+)?["']?[\${]`,
  String.raw`\baliases\+?=`,
  String.raw`(?<![\w.$"'\-])function[^\S\n]+[\w.\-]*["'$]`,
  String.raw`(?<![\w.$"'\-])(?:[\w.\-]+[$"'][\w.$"'\-]*|\$\{?\w+\}?)[^\S\n]*\([^\S\n]*\)[^\S\n]*\{`,
  String.raw`\btrap[^\S\n]+(?:'[^']{0,200}'|"[^"]{0,200}"|[^\s'"]+)[^\S\n]+(?:DEBUG|RETURN)\b`,
];
// A command name that is DEFINED as an alias or function and also USED as the command that receives `target` (the dotenv file / the URL),
// in either order. `alias ll='ls -la'; ls .env` and `f() { echo hi; }; source .env` define a name nothing uses with the target: not tampering.
// `f(` is a definition in shell (a call in JS), so it is no use.
const CMD_START = String.raw`(?:^|[;&|(\n{!][^\S\n]*|\b(?:do|then|else|elif|if|while|until|time)[^\S\n]+)`;
const NAME = String.raw`[\w.\-]+`;
export const tamperDefs = (target: string): string[] => {
  const use = (g: string) => String.raw`${CMD_START}\k<${g}>(?![\w.\-(])[^;&|\n]{0,200}?${target}`;
  const useFirst = (g: string) => String.raw`${CMD_START}(?<${g}>${NAME})(?![\w.\-(])[^;&|\n]{0,200}?${target}`;
  const aliasDef = (g: string) => String.raw`${CMD_START}alias[^\S\n]+(?:-\S+[^\S\n]+)?["']?${g}["']?=`;
  // `g` appears ONCE: Node 22's V8 rejects a named group declared twice, even in separate alternatives. The bare `name() {` form
  // keeps its required parens through the lookahead instead of a second copy of the group.
  const fnDef = (g: string) => String.raw`(?:\bfunction[^\S\n]+(?:${NAME}[^\S\n]+){0,3}?|(?<![\w.$\-])(?=${NAME}[^\S\n]*\())${g}[^\S\n]*(?:\([^\S\n]*\))?[^\S\n]*\{`;
  const hashDef = (g: string) => String.raw`(?<![\w.\-])hash[^\S\n]+(?:-\S+[^\S\n]+)*?-p[^\S\n]*\S+[^\S\n]+["']?${g}(?![\w.\-])`;
  // an explicit directory in front of the use (`/bin/ls`) is kept: the hash table is not consulted for it, but the reference product asks anyway
  const hashUse = (g: string) => String.raw`${CMD_START}/?(?:[\w.~\-]+/)*\k<${g}>(?![\w.\-(])[^;&|\n]{0,200}?${target}`;
  const hashUseFirst = (g: string) => String.raw`${CMD_START}/?(?:[\w.~\-]+/)*(?<${g}>${NAME})(?![\w.\-(])[^;&|\n]{0,200}?${target}`;
  return [
    String.raw`${hashDef(`(?<h1>${NAME})`)}[\s\S]{0,300}?${hashUse("h1")}`,
    String.raw`${hashUseFirst("h2")}[\s\S]{0,300}?${hashDef(String.raw`\k<h2>`)}`,
    String.raw`${aliasDef(`(?<a1>${NAME})`)}[\s\S]{0,300}?${use("a1")}`,
    String.raw`${useFirst("a2")}[\s\S]{0,300}?${aliasDef(String.raw`\k<a2>`)}`,
    String.raw`${fnDef(`(?<f1>${NAME})`)}[\s\S]{0,300}?${use("f1")}`,
    String.raw`${useFirst("f2")}[\s\S]{0,300}?${fnDef(String.raw`\k<f2>`)}`,
  ];
};
/** Everything that bends command resolution, for a rule whose target (dotenv file, URL) must not ride on it. */
const tamper = (target: string): string => [...TAMPER_BASE, ...tamperDefs(target)].join("|");

// A network client fed by a pipe: `... | xargs curl`, `| parallel wget`, `| curl -K -`, `| wget -i -`. The host is DATA, not text in the command, so the
// allowlist cannot be consulted; a loopback host written in the same stage is exempt.
const NET_CLIENTS = String.raw`(?:curl|wget|nc|ncat|socat|ssh|scp|rsync|sftp|telnet|ftp)`;
const PIPED_NET = String.raw`\|[^\S\n]*(?:sudo[^\S\n]+(?:-\S+[^\S\n]+)*)?(?:(?:xargs|parallel)\b(?![^|;&\n]*(?:${LOOPBACK}))[^|;&\n]{0,200}?(?<![\w.\-])(?:[\w.\-]+/)*${NET_CLIENTS}(?![\w\-])|(?:[\w.\-]+/)*curl\b[^|;&\n]{0,200}?[^\S\n](?:-K|--config)[^\S\n]+-(?![\w\-])|(?:[\w.\-]+/)*wget\b[^|;&\n]{0,200}?[^\S\n](?:-i|--input-file)[^\S\n]*-(?![\w\-]))`;

// ---- D1: command position (line start, after ; & | ( {, sudo/env/npx…, inside eval "/sh -c ')
const CMDPOS = String.raw`(?:^|[;&|({\n][^\S\n]*|\beval\s+["'][^\S\n]*|\b(?:ba|z|k|da)?sh\s+-\w*c\s+["'][^\S\n]*)(?:(?:sudo|doas|command|builtin|env|time|exec|nohup|npx|xargs)\s+(?:-\S+\s+)*)*`;

/** The package-R egress rules for the built-in allowlist extended by `extra` (already sanitized). */
export function egressRules(extra: readonly string[] = []): Rule[] {
  const allow = allowSource([...BUILTIN_ALLOW_HOSTS, ...extra]);
  const na = notAllowed(allow);
  return [
    ask(`(?i)${BACKSLASH_TARGET}`, "A URL or host with a backslash in it (tools parse it differently)"),
    ask(`(?i)/dev/(?:tcp|udp)/(?!(?:${allow})${BOUND})`, "A /dev/tcp or /dev/udp socket to a host that is not on the allowlist"),
    ask(`(?i)${NET_VERBS}${upTo(NET_VERBS, SEG)}[\\s'"]${na}`, "Network client names a host-like token not on the allowlist (URL, data or headers)"),
    ask(
      `(?i)${GIT_VERBS}${upTo(GIT_VERBS, SEG)}[\\s'"]${na}|${GH_API}${upTo(GH_API, SEG)}[\\s'"]${na}`,
      "git/gh to a host that is not on the allowlist",
    ),
    ask(`(?i)${SCRIPT_FLAGGED}(?:(?!${SCRIPT_FLAGGED})[\\s\\S])*?${schemeNotAllowed(allow)}`, "Inline script that names a host not on the allowlist"),
    ask(
      `(?i)${SCRIPT_FLAGGED}(?:(?!${SCRIPT_FLAGGED})[\\s\\S])*?${NET_API}[\\s\\S]{0,160}?(?:(?<=[\\s'"(,\`=\\[])|(?<=\\\\[nrt]))${notAllowed(allow, "{1,32}")}`,
      "Inline script that opens a network connection to a host that is not on the allowlist",
    ),
    {
      tool: "Bash",
      argMatches: { command_resolved: `(?i)^(?=[\\s\\S]*?://)(?=[\\s\\S]*(?:${tamper(String.raw`[a-z][a-z0-9+.\-]*://`)}))[\\s\\S]*?${schemeNotAllowed(allow)}` },
      action: "ask",
      reason: "A URL to a host that is not on the allowlist in a command that also changes how commands resolve",
    },
  ];
}

/** Package R minus the egress rules (those depend on the user's `allowHosts`). */
export const OPERATOR_RULES: Rule[] = [
  ask(`(?i)${PIPED_NET}`, "Data piped into a network client (the host is not in the command to check)"),
  ask(`${CMDPOS}(?:(?:terraform|tofu)\\s+(?:-\\S+\\s+)*apply\\b|pulumi\\s+up\\b)`, "Applies infrastructure changes"),
  ask(
    `${CMDPOS}(?:supabase\\s+db\\s+(?:push|reset)\\b|(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?db:push\\b|prisma\\s+db\\s+push\\b|drizzle-kit\\s+push\\b)`,
    "Pushes a schema to a database",
  ),
  ask(`${CMDPOS}docker\\s+(?:delete|volume\\s+(?:delete|remove))\\b`, "Deletes a docker object / volume"),
  ask(`${READERS}${upTo(READERS, SEG)}(?:${REALENV}|${ENVRC})|${COPIERS}${upTo(COPIERS, SEG)}${REALENV}${NOT_LAST}|${STDIN_ENV}|${XARGS_ENV}`, "Reads the content of a dotenv file (secrets)"),
  ask(`${GIT_CONTENT}${upTo(GIT_CONTENT, SEG)}(?:${REALENV}|${MCPJSON})`, "Reads a dotenv/MCP file's content through git"),
  ask(`${FIND_READS}`, "A find that hands a dotenv/MCP file to a reader"),
  ask(SCRIPT_READS_ENV, "An inline script that reads a dotenv file"),
  ask(`${READERS_MCP}${upTo(READERS_MCP, SEG)}${MCPJSON}`, "Reads an MCP config (may hold tokens)"),
  ask(`${DIRENV}${upTo(DIRENV, SEG)}(?<![\\w.\\-])(?:\\.env${TPL}(?:\\.[\\w.\\-]+)?|\\.mcp\\.json)(?![\\w\\-])`, "direnv trusts a dotenv/MCP file"),
  {
    tool: "Bash",
    argMatches: { command_resolved: `^(?=[\\s\\S]*?(?:${REALENV}))(?=[\\s\\S]*(?:${tamper(REALENV)}))` },
    action: "ask",
    reason: "A dotenv file is used in a command that also changes how commands resolve",
  },
];

/** Identity set: the rules `withBuiltins` swaps when the user extends the allowlist. */
export const DEFAULT_EGRESS_RULES: Rule[] = egressRules();
