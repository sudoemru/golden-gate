/**
 * Repo profile (Serai NC-001, ADR-038): detect a repository's stack from its own files and propose per-repo policy defaults.
 *
 * `opengate repo profile [--show|--write|--diff|--accept]`. Detection reads manifests only (package.json, composer.json,
 * pyproject.toml, requirements*.txt, Makefile, go.mod, Cargo.toml, lockfiles) and checks which well-known risky paths exist.
 * The result is `.opengate/profile.json`: the detected facts (for the reviewer) plus a `policy` of ask rules.
 *
 * Trust: the profile arrives with the checkout like `.opengate/policy.json`, so it is applied only after the operator
 * accepts its contractHash (`--accept`, own terminal, receipted `RepoProfileAccepted`; pins share repo-policy-pins.json,
 * keyed by the profile path). There is NO first-use trust: an unaccepted or changed profile is ignored. Whatever the file
 * says, `acceptedProfileRules` keeps only `ask`/`deny` rules and discards every other key, so a profile can tighten or add
 * asks and can never loosen. Loaded dynamically by gate-cmd only when the file exists (the gate's static graph is capped).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentRefusal } from "./actor.ts";
import { Ledger } from "./ledger.ts";
import { contractHash, readPins, setPin, short } from "./repo-policy-pin.ts";
import type { Rule } from "./policy.ts";

export const profileFile = (dir: string): string => resolve(dir, ".opengate", "profile.json");

export type Facts = {
  stacks: string[];
  packageManagers: string[];
  testCommands: string[];
  riskyPaths: string[];
  askCommands: string[];
};
export type Profile = { version: 1; generator: string; detected: Facts; policy: { version: 1; default: "allow"; rules: Rule[] } };

const MAX_READ = 256 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "vendor", "venv", ".venv", "dist", "build", "target", "__pycache__", ".opengate"]);
const read = (f: string): string | null => { try { return statSync(f).size > MAX_READ ? null : readFileSync(f, "utf8"); } catch { return null; } };
const json = (f: string): Record<string, unknown> | null => { const t = read(f); if (t === null) return null; try { const v = JSON.parse(t) as unknown; return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; } };
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const uniq = <T>(a: T[]): T[] => [...new Set(a)];

/** Paths that change what runs, what is deployed or who may log in; each listed only when it exists (the pattern, not the file, is the rule). */
const RISKY: { path: string; re: string; dir?: boolean }[] = [
  { path: ".env", re: "(^|/)\\.env(\\.[^/]+)?$" },
  { path: ".github/workflows", re: "(^|/)\\.github/workflows/", dir: true },
  { path: ".gitlab-ci.yml", re: "(^|/)\\.gitlab-ci\\.yml$" },
  { path: "Dockerfile", re: "(^|/)Dockerfile[^/]*$" },
  { path: "docker-compose.yml", re: "(^|/)docker-compose[^/]*\\.ya?ml$" },
  { path: "deploy", re: "(^|/)deploy/", dir: true },
  { path: "terraform", re: "(^|/)terraform/", dir: true },
  { path: "migrations", re: "(^|/)migrations/", dir: true },
  { path: "database/migrations", re: "(^|/)database/migrations/", dir: true },
  { path: "alembic", re: "(^|/)alembic/", dir: true },
  { path: "wp-config.php", re: "(^|/)wp-config\\.php$" },
  { path: "config/secrets", re: "(^|/)config/secrets", dir: true },
];
const DEPLOY_SCRIPT = /^(deploy|release|publish|migrate|db:migrate|prod|production)\b/;

export function detect(dir: string): Facts {
  const f: Facts = { stacks: [], packageManagers: [], testCommands: [], riskyPaths: [], askCommands: [] };
  const roots: { rel: string; abs: string }[] = [{ rel: "", abs: dir }];
  try { for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name) && roots.length < 20) roots.push({ rel: `${e.name}/`, abs: join(dir, e.name) }); } catch { /* unreadable dir: root only */ }
  for (const { rel, abs } of roots) {
    const at = (n: string): string => join(abs, n);
    const has = (n: string): boolean => existsSync(at(n));
    const pkg = json(at("package.json"));
    if (pkg) {
      f.stacks.push("node");
      if (existsSync(at("tsconfig.json"))) f.stacks.push("typescript");
      const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
      f.packageManagers.push(pm);
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts as Record<string, unknown> : {};
      const cd = rel ? `cd ${rel.slice(0, -1)} && ` : "";
      if (typeof scripts.test === "string") f.testCommands.push(`${cd}${pm} test`);
      for (const name of Object.keys(scripts)) if (DEPLOY_SCRIPT.test(name) && /^[A-Za-z0-9:_-]{1,40}$/.test(name)) f.askCommands.push(`${pm} run ${name}`);
      if (pm === "npm") f.askCommands.push("npm publish");
    }
    const composer = json(at("composer.json"));
    if (composer) {
      f.stacks.push("php"); f.packageManagers.push("composer");
      const scripts = composer.scripts && typeof composer.scripts === "object" ? composer.scripts as Record<string, unknown> : {};
      if (typeof scripts.test === "string" || Array.isArray(scripts.test)) f.testCommands.push(`${rel ? `cd ${rel.slice(0, -1)} && ` : ""}composer test`);
      else if (has("phpunit.xml") || has("phpunit.xml.dist")) f.testCommands.push(`${rel ? `cd ${rel.slice(0, -1)} && ` : ""}vendor/bin/phpunit`);
      if (has("artisan")) { f.stacks.push("laravel"); f.askCommands.push("php artisan migrate", "php artisan db:wipe"); }
    }
    const py = read(at("pyproject.toml"));
    const reqs = ["requirements.txt", "requirements-dev.txt"].map((n) => read(at(n))).filter((t): t is string => t !== null);
    if (py !== null || reqs.length || has("setup.py") || has("setup.cfg") || has("Pipfile")) {
      f.stacks.push("python");
      f.packageManagers.push(has("poetry.lock") ? "poetry" : has("uv.lock") ? "uv" : has("Pipfile") ? "pipenv" : "pip");
      const pre = rel ? `cd ${rel.slice(0, -1)} && ` : "";
      const pytest = has("pytest.ini") || has("conftest.py") || has("tox.ini") || /\[tool\.pytest|pytest/.test(py ?? "") || reqs.some((t) => /^pytest\b/m.test(t));
      f.testCommands.push(pytest ? `${pre}pytest` : `${pre}python -m unittest`);
      if (has("alembic.ini")) f.askCommands.push("alembic upgrade", "alembic downgrade");
      if (has("manage.py")) { f.stacks.push("django"); f.askCommands.push("python manage.py migrate", "python manage.py flush"); }
    }
    if (has("go.mod")) { f.stacks.push("go"); f.testCommands.push(`${rel ? `cd ${rel.slice(0, -1)} && ` : ""}go test ./...`); }
    if (has("Cargo.toml")) { f.stacks.push("rust"); f.testCommands.push(`${rel ? `cd ${rel.slice(0, -1)} && ` : ""}cargo test`); }
    const mk = read(at("Makefile"));
    if (mk !== null) {
      if (/^test:/m.test(mk) && !f.testCommands.length) f.testCommands.push(`${rel ? `cd ${rel.slice(0, -1)} && ` : ""}make test`);
      for (const m of mk.matchAll(/^(deploy|release|publish|migrate)[A-Za-z0-9_-]*:/gm)) f.askCommands.push(`make ${m[0].slice(0, -1)}`);
    }
    for (const r of RISKY) {
      const p = at(r.path);
      if (existsSync(p) || (r.path === ".env" && has(".env.production"))) f.riskyPaths.push(`${rel}${r.path}${r.dir ? "/" : ""}`);
    }
  }
  return { stacks: uniq(f.stacks).sort(), packageManagers: uniq(f.packageManagers).sort(), testCommands: uniq(f.testCommands), riskyPaths: uniq(f.riskyPaths).sort(), askCommands: uniq(f.askCommands).sort() };
}

const FILE_TOOLS = ["Write", "Edit", "MultiEdit"];
export function buildProfile(dir: string): Profile {
  const detected = detect(dir);
  const rules: Rule[] = [];
  const wanted = RISKY.filter((r) => detected.riskyPaths.some((p) => p === r.path || p === `${r.path}/` || p.endsWith(`/${r.path}`) || p.endsWith(`/${r.path}/`)));
  for (const r of wanted) for (const tool of FILE_TOOLS) rules.push({ tool, argMatches: { file_path: r.re }, action: "ask", reason: `repo profile: ${r.path} is deploy/credential/schema surface` });
  for (const c of detected.askCommands) rules.push({ tool: "Bash", argMatches: { command: `^\\s*${escRe(c)}(\\s|$)` }, action: "ask", reason: `repo profile: \`${c}\` changes a live system` });
  return { version: 1, generator: "opengate repo profile", detected, policy: { version: 1, default: "allow", rules } };
}

export type State = { state: "none" } | { state: "unaccepted" | "changed" | "accepted"; hash: string };
export function profileState(home: string, dir: string): State {
  const file = profileFile(dir);
  const text = read(file);
  if (text === null) return { state: "none" };
  const hash = contractHash(text);
  const pin = readPins(home).pins[file];
  return { state: !pin ? "unaccepted" : pin.hash === hash ? "accepted" : "changed", hash };
}

/**
 * The rules the gate may apply from an accepted profile: ask/deny only, each reduced to tool/argMatches/action/reason.
 * Null when there is no profile, it is not accepted at its current hash, or nothing survives. Never throws.
 */
export function acceptedProfileRules(home: string, dir: string): Rule[] | null {
  try {
    const s = profileState(home, dir);
    if (s.state !== "accepted") return null;
    const p = JSON.parse(readFileSync(profileFile(dir), "utf8")) as { policy?: { rules?: unknown } };
    const raw = p.policy?.rules;
    if (!Array.isArray(raw)) return null;
    const out: Rule[] = [];
    for (const r of raw as Record<string, unknown>[]) {
      if (!r || typeof r !== "object" || (r.action !== "ask" && r.action !== "deny") || typeof r.tool !== "string" || !r.tool) continue;
      const am = r.argMatches && typeof r.argMatches === "object" ? Object.fromEntries(Object.entries(r.argMatches as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string> : undefined;
      out.push({ tool: r.tool, ...(am && Object.keys(am).length ? { argMatches: am } : {}), action: r.action, reason: typeof r.reason === "string" ? r.reason.slice(0, 200) : "repo profile" } as Rule);
    }
    return out.length ? out : null;
  } catch { return null; }
}

const render = (p: Profile): string => JSON.stringify(p, null, 2) + "\n";

function diffText(oldP: Profile | null, next: Profile): { same: boolean; text: string } {
  const lines: string[] = [];
  const cmp = (label: string, a: string[], b: string[]): void => {
    for (const x of b) if (!a.includes(x)) lines.push(`+ ${label}: ${x}`);
    for (const x of a) if (!b.includes(x)) lines.push(`- ${label}: ${x}`);
  };
  const rk = (p: Profile | null): string[] => (p?.policy?.rules ?? []).map((r) => `${r.action} ${r.tool} ${JSON.stringify(r.argMatches ?? {})}`);
  const od = oldP?.detected;
  cmp("stack", od?.stacks ?? [], next.detected.stacks);
  cmp("test", od?.testCommands ?? [], next.detected.testCommands);
  cmp("risky path", od?.riskyPaths ?? [], next.detected.riskyPaths);
  cmp("ask command", od?.askCommands ?? [], next.detected.askCommands);
  cmp("rule", rk(oldP), rk(next));
  return { same: lines.length === 0, text: lines.join("\n") };
}

export type Ctx = { home: string; cwd: string; actor?: string; session?: string | null; env?: Record<string, string | undefined>; tty?: boolean; now?: Date };
const USAGE = "Usage: opengate repo profile [--show | --write | --diff | --accept] [--dir <repo>] [--json]";

export function cmdRepo(args: string[], ctx: Ctx): number {
  if (args[0] !== "profile") { console.error(`opengate: ${USAGE}`); return 2; }
  let mode: "show" | "write" | "diff" | "accept" = "show", dir = ctx.cwd, asJson = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--show" || a === "--write" || a === "--diff" || a === "--accept") mode = a.slice(2) as typeof mode;
    else if (a === "--json") asJson = true;
    else if (a === "--dir" && args[i + 1] && !args[i + 1]!.startsWith("--")) dir = resolve(ctx.cwd, args[++i]!);
    else { console.error(`opengate: unknown argument '${a}'\n${USAGE}`); return 2; }
  }
  const file = profileFile(dir);
  const next = buildProfile(dir);
  const existingText = read(file);
  let existing: Profile | null = null;
  try { existing = existingText === null ? null : JSON.parse(existingText) as Profile; } catch { existing = null; }

  if (mode === "show") {
    const st = profileState(ctx.home, dir);
    if (asJson) { console.log(JSON.stringify({ file, state: st.state, proposed: next }, null, 2)); return 0; }
    const d = next.detected;
    console.log(`Proposed profile for ${dir}\n  stacks: ${d.stacks.join(", ") || "none detected"}\n  test: ${d.testCommands.join(" | ") || "-"}\n  risky paths: ${d.riskyPaths.join(", ") || "-"}\n  ask commands: ${d.askCommands.join(", ") || "-"}\n  ${next.policy.rules.length} ask rule(s); a profile only adds asks, it never allows.`);
    console.log(st.state === "none" ? `No ${file} yet: \`opengate repo profile --write\` writes it for review.` : `${file}: ${st.state}${st.state === "accepted" ? ` (contractHash ${short(st.hash)})` : " — not applied until `opengate repo profile --accept` (your own terminal)"}`);
    return 0;
  }
  if (mode === "diff") {
    const d = diffText(existing, next);
    console.log(existingText === null ? `No ${file}; everything below is new.` : `Detected now vs ${file}:`);
    console.log(d.same ? "(no difference)" : d.text);
    return d.same && existingText !== null ? 0 : 1;
  }
  if (mode === "write") {
    mkdirSync(join(dir, ".opengate"), { recursive: true });
    writeFileSync(file, render(next));
    const st = profileState(ctx.home, dir);
    console.log(`Wrote ${file} (contractHash ${st.state === "none" ? "?" : short(st.hash)}). It is NOT applied yet: review it, then run \`opengate repo profile --accept\` in your own terminal.`);
    return 0;
  }
  // accept
  const refusal = agentRefusal("`opengate repo profile --accept`", ctx.env, ctx.tty);
  if (refusal) { console.error(refusal); return 2; }
  if (existingText === null) { console.error(`opengate: no profile at ${file}; run --write first`); return 1; }
  const st = profileState(ctx.home, dir);
  if (st.state === "none") return 1;
  if (st.state === "accepted") { console.log("Already accepted and unchanged; nothing to accept."); return 0; }
  const prev = setPin(ctx.home, file, st.hash, "operator", ctx.now);
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(join(ctx.home, "ledger.db"));
    ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType: "RepoProfileAccepted", cwd: dir, payload: { by: ctx.actor ?? "operator", file, hash: st.hash, previous: prev?.hash ?? null } });
  } catch { /* the pin is written; a failed receipt must not undo it */ } finally { try { ledger?.close(); } catch { /* */ } }
  console.log(`Accepted: ${file} is pinned at ${short(st.hash)}${prev ? ` (was ${short(prev.hash)})` : ""}. Its ask rules apply from the next call.`);
  return 0;
}
