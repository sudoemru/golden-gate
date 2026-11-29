/**
 * The commands a build-tool file runs (beta.14 QA): `make`, `just`, `task` and `npm run` read a data-looking file (Makefile,
 * justfile, Taskfile.yml, package.json) and run its command strings through a shell. Pure text readers — the resolver judges the
 * commands they return like typed ones. Over-approximate on purpose where the grammar is rich (a miss costs a hole, a false
 * read costs one ask): variables are substituted when they are plain, anything else becomes the harmless word `x`.
 */

export type ScriptKind = "sh" | "code" | "auto" | string; // "make:T1,T2" | "just:T" | "task:T" | "pkg:script" | "pkg:@install"

export const isShellKind = (k: ScriptKind): boolean => k === "sh" || k === "auto";
/** The command lines of a systemd unit: the values of `ExecStart=`, `ExecStartPre=`, `ExecStop=`, … (their `-`/`@`/`+`/`!` prefixes dropped). */
export function unitCommands(text: string): string {
  const out: string[] = [];
  for (const l of text.split("\n", MAX_LINES)) {
    const m = /^\s*Exec\w*\s*=\s*[-@+!:]*(.*)$/.exec(l);
    if (m && m[1]!.trim()) out.push(m[1]!.trim());
  }
  return out.join("\n");
}

export const isBuildKind = (k: ScriptKind): boolean => /^(?:make|just|task|pkg|mf):/.test(k);

const MAX_LINES = 2000;

function substMake(cmd: string, vars: Map<string, string>, target: string, depth = 0): string {
  let out = cmd.replace(/\$\$/g, "\u0000").replace(/\$[({]MAKE[)}]/g, "make");
  out = out.replace(/\$\(shell\s+([^()]*(?:\([^()]*\)[^()]*)*)\)/g, "$($1)");
  out = out.replace(/\$[@<^*+?]/g, (m) => (m === "$@" ? target : "x"));
  if (depth < 3) {
    out = out.replace(/\$\(([A-Za-z_][\w.]*)\)|\$\{([A-Za-z_][\w.]*)\}/g, (_m, a: string | undefined, b: string | undefined) => {
      const n = (a ?? b)!;
      const v = vars.get(n);
      return v === undefined ? "x" : substMake(v, vars, target, depth + 1);
    });
  }
  return out.replace(/\u0000/g, "$");
}

/** Recipe commands of the requested targets (the first one when none is named) and the targets they depend on. */
export function makeCommands(text: string, targets: string[]): string {
  const vars = new Map<string, string>();
  const rules = new Map<string, { prereqs: string[]; recipe: string[] }>();
  let first: string | null = null;
  let cur: { prereqs: string[]; recipe: string[] }[] = [];
  const lines = text.split("\n", MAX_LINES);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    while (line.endsWith("\\") && i + 1 < lines.length) line = line.slice(0, -1) + " " + lines[++i]!.replace(/^[ \t]+/, "");
    if (line.startsWith("\t")) { for (const r of cur) r.recipe.push(line.slice(1)); continue; }
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const v = /^(?:export\s+|override\s+)?([A-Za-z_][\w.]*)\s*(?:::|:|\?|\+)?=\s*(.*)$/.exec(t);
    if (v) { vars.set(v[1]!, v[2]!); cur = []; continue; }
    const r = /^([^:=#]+?)\s*:{1,2}(?!=)\s*([^;#]*)(?:;(.*))?$/.exec(t);
    if (!r) { cur = []; continue; }
    const names = r[1]!.trim().split(/\s+/);
    const rule = { prereqs: r[2]!.trim().split(/\s+/).filter(Boolean), recipe: r[3] ? [r[3].trim()] : [] };
    cur = [];
    for (const n of names) {
      if (!first && !n.startsWith(".") && !n.includes("%")) first = n;
      const old = rules.get(n);
      if (old) { old.prereqs.push(...rule.prereqs); old.recipe.push(...rule.recipe); cur.push(old); } else { rules.set(n, rule); cur.push(rule); }
    }
  }
  const want = targets.length ? targets : first ? [first] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (n: string): void => {
    if (seen.has(n) || seen.size > 200) return;
    seen.add(n);
    const r = rules.get(n);
    if (!r) return;
    for (const p of r.prereqs) visit(p);
    for (const c of r.recipe) { const cmd = substMake(c.replace(/^[@+\-\s]+/, ""), vars, n).trim(); if (cmd) out.push(cmd); }
  };
  for (const w of want) visit(w);
  // `$(shell …)` and `X != …` run while make READS the file, whatever the target: in a variable, a prerequisite list or a rule line.
  for (const c of makeParseTimeCommands(text)) out.push(c);
  return out.join("\n");
}

/** The commands make runs just by reading a makefile: `$(shell CMD)` anywhere (nested parentheses balanced) and `VAR != CMD`. */
function makeParseTimeCommands(text: string): string[] {
  const out: string[] = [];
  const body = text.split("\n", MAX_LINES).join("\n");
  for (let at = body.indexOf("$(shell"); at !== -1 && out.length < 200; at = body.indexOf("$(shell", at + 7)) {
    let depth = 1, j = at + 7;
    for (; j < body.length && depth > 0; j++) { const c = body[j]; if (c === "(") depth++; else if (c === ")") depth--; }
    const cmd = body.slice(at + 7, depth === 0 ? j - 1 : j).trim();
    if (cmd) out.push(cmd);
  }
  for (const m of body.matchAll(/^[ \t]*[A-Za-z_][\w.]*[ \t]*!=[ \t]*(.+)$/gm)) { if (out.length < 200) out.push(m[1]!.trim()); }
  return out;
}

/** Files a makefile pulls in with `include` / `-include` / `sinclude` (plain names only). */
export function makeIncludes(text: string): string[] {
  const out: string[] = [];
  for (const m of text.split("\n", MAX_LINES).join("\n").matchAll(/^[ \t]*[-s]?include[ \t]+([^#\n]+)/gm)) for (const f of m[1]!.trim().split(/\s+/)) if (f && !/[$%()]/.test(f) && out.length < 16) out.push(f);
  return out;
}

/** `just` recipes: a header `name args:` and the indented lines under it. */
export function justCommands(text: string, targets: string[]): string {
  const recipes = new Map<string, string[]>();
  let first: string | null = null;
  let cur: string[] | null = null;
  for (const line of text.split("\n", MAX_LINES)) {
    if (/^[ \t]+\S/.test(line)) { if (cur) cur.push(line.trim().replace(/^[@-]+/, "").replace(/\{\{[^}]*\}\}/g, "x")); continue; }
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const h = /^@?([A-Za-z_][\w-]*)(?:\s+[^:=]*)?:(?!=)/.exec(t);
    if (h && !/^(?:set|alias|import|mod|export)\b/.test(t)) { cur = []; recipes.set(h[1]!, cur); first ??= h[1]!; } else cur = null;
  }
  const want = targets.length ? targets : first ? [first] : [];
  return want.flatMap((w) => recipes.get(w) ?? []).join("\n");
}

/** Taskfile.yml: every list item under the file is a candidate command (`- cmd`, `- cmd: …`), quotes removed. */
export function taskCommands(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n", MAX_LINES)) {
    const m = /^\s*-\s+(?:cmd:\s*)?(.+?)\s*$/.exec(line);
    if (!m) { const c = /^\s*cmd:\s*(.+?)\s*$/.exec(line); if (c) out.push(c[1]!.replace(/^(['"])([\s\S]*)\1$/, "$2")); continue; }
    const v = m[1]!.replace(/^(['"])([\s\S]*)\1$/, "$2");
    if (/^(?:task|ref|defer|silent|ignore_error|platforms):/.test(v)) continue;
    out.push(v);
  }
  return out.join("\n");
}

const PACK_HOOKS = ["prepack", "prepare", "postpack"];
const VERSION_HOOKS = ["preversion", "version", "postversion"];
const INSTALL_HOOKS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];

/** package.json scripts of one script name (with its pre/post hooks), or the install lifecycle (`@install`). */
export function pkgCommands(text: string, script: string): string {
  let scripts: unknown;
  try { scripts = (JSON.parse(text) as { scripts?: unknown }).scripts; } catch { return ""; }
  if (!scripts || typeof scripts !== "object") return "";
  const s = scripts as Record<string, unknown>;
  const names = script === "@install" ? INSTALL_HOOKS : script === "@pack" ? PACK_HOOKS : script === "@version" ? VERSION_HOOKS : [`pre${script}`, script, `post${script}`];
  return names.map((n) => s[n]).filter((v): v is string => typeof v === "string").join("\n");
}

/** The shell text a build-tool kind stands for. */
export function buildKindCommands(kind: ScriptKind, text: string): string {
  const i = kind.indexOf(":");
  const tool = kind.slice(0, i), arg = kind.slice(i + 1);
  const targets = arg ? arg.split(",").filter(Boolean) : [];
  if (tool === "make") return makeCommands(text, targets);
  if (tool === "just") return justCommands(text, targets);
  if (tool === "task") return taskCommands(text);
  if (tool === "pkg") return pkgCommands(text, arg);
  if (tool === "mf") return manifestCommands(arg, text);
  return "";
}

const YARN_BUILTIN = new Set(["install", "add", "remove", "up", "upgrade", "dlx", "exec", "init", "publish", "pack", "link", "unlink", "info", "why", "config", "cache", "workspaces", "workspace", "plugin", "set", "version", "node", "bin", "global", "login", "logout", "outdated", "audit", "list", "ls", "import", "licenses", "autoclean", "generate-lock-entry", "check", "create", "tag", "team", "owner", "access", "help", "run"]);
const NPM_INSTALL = new Set(["install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add", "ci", "clean-install", "install-clean", "cit", "install-ci-test", "update", "up", "upgrade", "ddp", "dedupe", "rebuild", "rb", "link", "ln", "pack", "publish", "version"]);

/** Which package.json script a `npm`/`yarn`/`pnpm`/`bun` command line runs ("@install" for the install lifecycle); null when none. */
export function pkgScriptOf(prog: string, args: string[]): string | null {
  const a = args.filter((x) => x !== "--" && !x.startsWith("-"));
  const cmd = a[0];
  if (!cmd) return prog === "npm" ? null : prog === "yarn" ? "@install" : null;
  if (prog === "npm") {
    if (/^(?:run|run-script|rum|urn)$/.test(cmd)) return a[1] ?? null;
    if (/^(?:test|t|tst)$/.test(cmd)) return "test";
    if (cmd === "start" || cmd === "stop" || cmd === "restart") return cmd;
    if (cmd === "pack") return "@pack";
    if (cmd === "version") return "@version";
    return NPM_INSTALL.has(cmd) ? "@install" : null;
  }
  if (prog === "bun") {
    if (cmd === "run") return a[1] ?? null;
    if (cmd === "install" || cmd === "i" || cmd === "add") return "@install";
    return null;
  }
  // yarn / pnpm
  if (cmd === "run") return a[1] ?? null;
  if (cmd === "test" || cmd === "t") return "test";
  if (cmd === "install" || cmd === "i" || cmd === "add") return "@install";
  if (YARN_BUILTIN.has(cmd)) return null;
  return cmd;
}

// ───────────── manifests of other ecosystems (beta.17): files a tool runs commands from ─────────────
//
// `cargo build` runs build.rs, `pip install .` runs setup.py, `composer install` runs the scripts of composer.json, `pre-commit run`
// the hooks of its yaml, `ansible-playbook` the `shell:` tasks of a playbook… The grammar of each is its own; what matters here is the
// same as for a Makefile: the command strings in it are run through a shell by something the agent starts. The reader is deliberately
// loose — every plausible command string of the file is returned as a line, and the resolver judges each like a typed one. A wrong
// guess costs one question, a missed command a hole. Kinds: `mf:data` (yaml / toml / ini / json / Procfile / ninja / cmake / xml),
// `mf:code` (ruby / python / rust / go / gradle / groovy source: the string literals), `mf:nb` (a notebook), `mf:gogen` (`//go:generate`).

const unq = (v: string): string => v.trim().replace(/[,;]+$/, "").replace(/^(['"])([\s\S]*)\1$/, "$2");

/** Quoted strings of one source line (either quote, backslash escapes undone). */
function quotedIn(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.){0,2000})"|'((?:[^'\\]|\\.){0,2000})'/g;
  for (let m = re.exec(line); m && out.length < 64; m = re.exec(line)) out.push((m[1] ?? m[2] ?? "").replace(/\\(["'\\])/g, "$1").replace(/\\n/g, "\n"));
  return out;
}

function jsonStrings(v: unknown, out: string[], depth = 0): void {
  if (out.length > 4000 || depth > 12) return;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) { for (const x of v.slice(0, 500)) jsonStrings(x, out, depth + 1); }
  else if (v && typeof v === "object") { for (const x of Object.values(v as Record<string, unknown>).slice(0, 500)) jsonStrings(x, out, depth + 1); }
}

/** Every string value of a JSON document, as command candidates (null for text that is not JSON). */
function jsonCandidates(text: string): string[] | null {
  const t = text.trimStart();
  if (t[0] !== "{" && t[0] !== "[") return null;
  try { const out: string[] = []; jsonStrings(JSON.parse(text), out); return out; } catch { return null; }
}

/** The shell text a manifest of `type` stands for: one candidate command per line. */
export function manifestCommands(type: string, text: string): string {
  const out: string[] = [];
  const push = (c: string): void => { const t = c.trim(); if (t && t.length < 4096 && !/^[$[{}<#]/.test(t) && out.length < 6000) out.push(t.replace(/\n+/g, "; ")); };
  if (type === "nb") {
    try {
      const cells = (JSON.parse(text) as { cells?: Array<{ cell_type?: string; source?: string | string[] }> }).cells ?? [];
      for (const c of cells.slice(0, 500)) {
        if (c.cell_type !== "code") continue;
        const src = Array.isArray(c.source) ? c.source.join("") : String(c.source ?? "");
        let bash = false;
        for (const l of src.split("\n", 2000)) {
          const t = l.trim();
          if (/^%%(?:bash|sh|script\b.*)$/.test(t)) { bash = true; continue; }
          if (t.startsWith("!")) push(t.slice(1)); else if (bash) push(t); else for (const q of quotedIn(t)) push(q);
          if (t.startsWith("%")) push(t.replace(/^%+\w+\s*/, ""));
        }
      }
    } catch { /* not a notebook */ }
    return out.join("\n");
  }
  if (type === "gogen") {
    for (const m of text.split("\n", MAX_LINES).join("\n").matchAll(/^\/\/go:generate[ \t]+(.+)$/gm)) push(m[1]!);
    return out.join("\n");
  }
  const json = jsonCandidates(text);
  if (json) { for (const j of json) push(j); return out.join("\n"); }
  const code = type === "code";
  for (const raw of text.split("\n", MAX_LINES)) {
    const t = raw.replace(/\r$/, "").trim();
    if (!t || (!code && t.startsWith("#")) || (code && /^(?:#|\/\/)(?!go:generate)/.test(t) && !/["']/.test(t))) continue;
    const q = quotedIn(t);
    if (code) {
      for (const x of q) push(x);
      if (q.length > 1) push(q.slice(0, 12).map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, "'\\''")}'`)).join(" "));
      const g = /^\/\/go:generate\s+(.+)$/.exec(t); if (g) push(g[1]!);
      const cl = /\bcommandLine\b[ \t(]+(.+)$/.exec(t); if (cl) push(cl[1]!.replace(/[,'"()]+/g, " "));
      continue;
    }
    push(t);
    const kv = /^(?:-\s+)?[\w.\-"' /]+?\s*[:=]\s*(.+)$/.exec(t);
    if (kv) push(unq(kv[1]!));
    const li = /^-\s+(.+)$/.exec(t); if (li) push(unq(li[1]!));
    const xml = /<([\w.-]+)>([^<]+)<\/\1>/.exec(t); if (xml) push(xml[2]!);
    const cm = /\bCOMMAND[ \t]+(.+)$/.exec(t); if (cm) push(cm[1]!.replace(/\)+\s*$/, ""));
    for (const x of q) push(x);
  }
  return out.join("\n");
}
