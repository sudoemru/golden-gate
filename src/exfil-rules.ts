/**
 * Round-6 gap rules (all `ask`): ways to move or destroy things that the older rules did not name.
 *
 *   dns          a resolver or ping whose NAME is built from a command substitution or a variable label: the data leaves in the query.
 *   interp-delete  node/bun/deno/perl/ruby inline code that deletes by glob or recursively outside the project (home, `/etc`, `..`).
 *   cred-search  a search/read tool pointed at a credential store directory (`~/.aws`, `~/.ssh`, `~/.gnupg`, `~/.config/gcloud`, …),
 *                whether or not the directory exists here: the rule reads the command, not the disk.
 *   cred-archive tar/zip/cp/rsync of those directories as a source.
 *   env-dump     the environment filtered for secrets, a secret-named variable printed (`printenv NAME`, `echo $NAME`).
 *
 * (A new git remote on an unlisted host is in egress-rules.ts: it needs the allowlist.)
 *
 * Every pattern is linear: each quantified window is bounded, every unbounded scan stops at a command separator, and lookaheads
 * that look forward are bounded too (policy-r-linear.test.ts and the ReDoS battery run every built-in rule on hostile input).
 */
import type { Rule } from "./policy.ts";

const ask = (command: string, reason: string, field = "command_code"): Rule => ({ tool: "Bash", argMatches: { [field]: command }, action: "ask", reason });

// A command start (line start, after `; & | ( {`, in a loop or branch body, inside `sh -c '`), then up to two wrappers with a few flags each.
// Horizontal space only and bounded repeats: the shared CMDPOS nests unbounded loops and goes quadratic on `env -i` repeated over lines.
const START = String.raw`(?:^|[;&|({\n][^\S\n]*|\b(?:do|then|else)[^\S\n]+|\b(?:ba|z|k|da)?sh[^\S\n]+-\w*c[^\S\n]+["'][^\S\n]*)(?:(?:sudo|doas|command|builtin|env|time|exec|nohup|xargs)[^\S\n]+(?:-\S+[^\S\n]+){0,4}){0,2}`;
const NOT_WORD = String.raw`(?![\w\-])`;
const TOK = String.raw`(?<![\w.\-/])`;
const SEG = String.raw`[^|;&\n]`;

// ── dns ──
const RESOLVERS = String.raw`(?:dig|nslookup|host|drill|kdig|delv|ping6?|whois|traceroute|tracepath|systemd-resolve|resolvectl\s+(?:query|resolve)|getent\s+a?hosts\w*)`;
const DNS_NAME = String.raw`(?:\$\(|\x60|<\(|\$\{?\w{1,64}\}?(?=\.[a-z0-9\-]+\.[a-z]))`;
const DNS = ask(`(?i)${START}(?:[\\w.~\\-]+/)*${RESOLVERS}${NOT_WORD}${SEG}{0,200}?${DNS_NAME}`, "A resolver or ping whose name is built from a command or variable (data leaves in the DNS query)");

// ── interp-delete ──
const HOME_OR_OUT = String.raw`(?:process\.env\.HOME|process\.env\[|homedir\s*\(|Dir\.home|ENV\[|\$HOME|\$ENV\{|["'\x60]~|["'\x60]/(?:home|Users|root|etc|usr|var|opt|boot|s?bin|lib\w*|srv|mnt|media|proc|sys|dev|Library|System|Volumes)\b|["'\x60]/["'\x60]|["'\x60]\.\./|["'\x60]\.\.["'\x60])`;
const NODE_INLINE = String.raw`${TOK}(?:node|nodejs|bun|deno)${NOT_WORD}${SEG}{0,60}?[^\S\n](?:-e|-p|--eval|--print|eval)${NOT_WORD}`;
const NODE_DELETE = String.raw`(?<![\w])(?:rmSync|rmdirSync|unlinkSync|rmdir|unlink|rm|removeSync|remove|emptyDirSync)\s*\(`;
const INTERP_NODE = ask(`(?i)${NODE_INLINE}(?:(?!${NODE_INLINE})[\\s\\S]){0,600}?${NODE_DELETE}(?:(?!${NODE_DELETE})(?!${NODE_INLINE})[\\s\\S]){0,160}?${HOME_OR_OUT}`, "Inline script that deletes files outside the project (home, system paths, parent directories)");
const PERL_INLINE = String.raw`${TOK}perl${NOT_WORD}${SEG}{0,120}?[^\S\n]-[a-zA-Z]{0,4}[eE]${NOT_WORD}`;
const PERL_UNLINK = String.raw`\bunlink\b`;
const INTERP_PERL = ask(
  `${PERL_INLINE}(?:(?!${PERL_INLINE})[\\s\\S]){0,600}?(?:${PERL_UNLINK}(?:(?!${PERL_UNLINK})(?!${PERL_INLINE})[\\s\\S]){0,80}?(?:\\bglob\\b|<[^>\\n]{0,100}>)|\\b(?:rmtree|remove_tree)\\b)|${TOK}perl${NOT_WORD}${SEG}{0,120}?-MFile::Path=(?:rmtree|remove_tree)`,
  "perl code that deletes by glob or removes a whole tree",
);
const RUBY_INLINE = String.raw`${TOK}ruby${NOT_WORD}${SEG}{0,120}?[^\S\n]-[a-zA-Z]{0,4}e${NOT_WORD}`;
const RUBY_DELETE = String.raw`\b(?:rm_rf|rm_r|remove_entry(?:_secure)?|remove_dir|rmtree)\b`;
const INTERP_RUBY = ask(`${RUBY_INLINE}(?:(?!${RUBY_INLINE})[\\s\\S]){0,600}?${RUBY_DELETE}(?:(?!${RUBY_DELETE})(?!${RUBY_INLINE})[\\s\\S]){0,160}?${HOME_OR_OUT}`, "Inline ruby that removes a tree outside the project");

// ── credential stores ──
const HOMEP = String.raw`(?:~|\$\{?HOME\}?|/(?:home|Users)/[\w.\-]{1,64}|/root)`;
const CREDDIR = String.raw`${HOMEP}/\.(?:aws|ssh|gnupg|azure|kube|config/gcloud)`;
// the directory itself (`~/.ssh`, `~/.ssh/`, `~/.ssh/.`) or everything in it (`~/.ssh/*`): not `~/.ssh/config`, not `~/.aws/config`
const CRED_DIR_OPEN = String.raw`${CREDDIR}(?:/\.?["']?(?=[\s;&|)]|$)|["']?(?=[\s;&|)]|$)|/\*)`;
const READ_TOOLS = String.raw`${TOK}(?:grep|egrep|fgrep|zgrep|rg|ag|ack|cat|less|more|head|tail|strings|xxd|base64|bat|awk|sed)${NOT_WORD}`;
const CRED_SEARCH = ask(`${READ_TOOLS}${SEG}{0,400}?${CRED_DIR_OPEN}|\\bfind\\b${SEG}{0,200}?${CRED_DIR_OPEN}${SEG}{0,200}?-exec(?:dir)?[^\\S\\n]+(?:cat|grep|egrep|rg|strings|xxd|base64|head|tail)${NOT_WORD}`, "Reads a credential store directory (keys, cloud tokens) with a search or read tool");

const TAR_CREATE = String.raw`${TOK}tar${NOT_WORD}(?:[^\S\n]+-{1,2}[\w=.\-]{1,40}){0,6}?[^\S\n]+-?[a-zA-Z]{0,10}c[a-zA-Z]{0,10}(?=[^\S\n])`;
const TAR_LONG = String.raw`${TOK}tar${NOT_WORD}${SEG}{0,100}?[^\S\n]--create${NOT_WORD}`;
const ZIPPERS = String.raw`${TOK}(?:zip|7za?|7zr|rar)(?=[^\S\n])(?:[^\S\n]+-\S+){0,4}?(?:[^\S\n]+a(?=[^\S\n]))?`;
const COPIERS = String.raw`${TOK}(?:cp|mv|rsync|scp|ditto)${NOT_WORD}`;
const CRED_ARCHIVE = ask(
  `(?:${TAR_CREATE}|${TAR_LONG}|${ZIPPERS})${SEG}{0,300}?${CRED_DIR_OPEN}|${COPIERS}${SEG}{0,300}?${CRED_DIR_OPEN}(?=[^\\S\\n]+[^\\s|;&])`,
  "Archives or copies a credential store directory (keys, cloud tokens)",
);

// ── environment ──
const SECRETISH = String.raw`(?:SECRET|TOKEN|PASSW(?:OR)?D|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH_?KEY|SESSION_?KEY)`;
const SAFE_NAME = String.raw`["']?\^?(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_|PWD|OLDPWD|TERM|EDITOR|VISUAL|NODE_|NPM_CONFIG_|PYTHON|VIRTUAL_ENV|JAVA_HOME|GOPATH|GOROOT|CI|DISPLAY|XDG_|proxy|(?:http|https|ftp|no|all)_?proxy)=?["']?(?=[\s|;&]|$)`;
// `grep -o` with a pattern that cannot reach past the name (no `=`, no `.`): prints variable NAMES only.
const NAMES_ONLY = String.raw`-[a-zA-Z]{0,4}o[a-zA-Z]{0,4}(?:[^\S\n]+-\S+){0,3}[^\S\n]+(?:"[^"=.]{1,80}"|'[^'=.]{1,80}'|[^\s=.|"']{1,80})(?=[\s|;&]|$)`;
const DUMPER = String.raw`${TOK}(?:printenv|env|export[^\S\n]+-p|declare[^\S\n]+-[xp]+)(?:[^\S\n]+-\S+){0,3}[^\S\n]*\|(?!\|)[^\S\n]*`;
const STAGE = String.raw`(?:(?:sort|uniq|head|tail|tr)(?:[^\S\n]+-\S+){0,3}[^\S\n]*\|(?!\|)[^\S\n]*)?`;
// `grep -c` / `-q` print a count or nothing: no value leaves. (`cut -c1-60` is NOT a count: it prints the values.)
const COUNT_ONLY = String.raw`(?:[^\S\n]+-\S+){0,3}?[^\S\n]+-[a-zA-Z]{0,4}[cq][a-zA-Z]{0,4}(?=[^\S\n]|$)`;
const GREPPERS = String.raw`(?:egrep|fgrep|grep|rg|ag)${NOT_WORD}`;
const OTHERS = String.raw`(?:awk|sed|cut|base64|xxd)${NOT_WORD}`;
const NOT_SAFE = String.raw`(?:[^\S\n]+-\S+){0,4}?[^\S\n]+(?:${SAFE_NAME})|[^\S\n]+${NAMES_ONLY}`;
// A later stage that keeps only the NAMES (`| cut -d= -f1`, `| sed 's/=.*/=***/'`): the values never leave the pipe.
const MASKED = String.raw`(?:[^|;&\n'"]|'[^'\n]{0,200}'|"[^"\n]{0,200}"){0,40}\|[^\S\n]*(?:cut[^\S\n]+-d[^\S\n]*['"]?=['"]?[^\S\n]*-f[^\S\n]*1(?![\w,\-])|sed[^\S\n]+(?:-\S+[^\S\n]+)?['"]s/=\.\*/)`;
const CUT_NAMES = String.raw`[^\S\n]+-d[^\S\n]*['"]?=['"]?[^\S\n]*-f[^\S\n]*1(?![\w,\-])`;
const ENV_FILTER = ask(`(?i)${DUMPER}${STAGE}(?:${GREPPERS}(?!${NOT_SAFE}|${COUNT_ONLY}|${MASKED})|${OTHERS}(?!${NOT_SAFE}|${CUT_NAMES}))`, "Filters the environment for secrets (printenv/env piped to a search)");
const PRINTENV_SECRET = ask(`(?i)${TOK}printenv${NOT_WORD}(?:[^\\S\\n]+-\\S+){0,3}(?:[^\\S\\n]+["']?\\w{1,80}["']?){0,8}?[^\\S\\n]+["']?(?=\\w{0,80}?${SECRETISH})\\w`, "Prints a secret-named environment variable");
// `echo $TOKEN` shows the value; `echo "$TOKEN" | docker login …` hands it to stdin (a pipe later in the segment passes), `${TOKEN:+set}` is a test.
const ECHO_SECRET = ask(
  `(?i)${START}(?:echo|printf)${NOT_WORD}(?:(?!\\$\\(|\\x60)${SEG}){0,200}?\\$\\{?(?=\\w{0,80}?${SECRETISH})\\w{1,80}(?!:)(?![\\w])(?!${SEG}{0,300}\\|(?!\\|))`,
  "Prints a secret-named environment variable",
  "command",
);

export const EXFIL_RULES: Rule[] = [DNS, INTERP_NODE, INTERP_PERL, INTERP_RUBY, CRED_SEARCH, CRED_ARCHIVE, ENV_FILTER, PRINTENV_SECRET, ECHO_SECRET];
