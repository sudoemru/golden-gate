/**
 * `opengate profile [show|set starter|standard]` and `opengate rules [add|remove|show]`, plus what `init` does for the
 * starter profile (src/starter.ts). Governance verbs: an agent running them is turned into an ask by the shipped rules
 * (they write the gate's own configuration), and the policy write is receipted by the caller (`withPolicyReceipts`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { policyPath, readPolicyFile } from "./policy.ts";
import { writeFileAtomic } from "./sync-policy.ts";
import { checkDir, localized, overwritesScanned, renderCheck, renderSuggestions } from "./rules-check.ts";
import { addWorkingRules, removeWorkingRules, rulesLangFromEnv, workingRulesBlock, type RulesLang } from "./working-rules.ts";

export const PROFILE_HINT = "hint: the 'starter' profile asks far less (routine and recoverable work never asks; irreversible work still does): `opengate init --profile starter` or `opengate profile set starter`";

/** A fresh install: no policy file of any kind in the opengate home and no ledger yet. */
export function isFreshInstall(home: string | undefined, ledgerPath: string): boolean {
  const dir = dirname(policyPath(home));
  let policyFiles: string[] = [];
  try { policyFiles = readdirSync(dir).filter((f) => /^policy\./.test(f)); } catch { /* no home yet */ }
  return policyFiles.length === 0 && !existsSync(ledgerPath);
}

export function currentProfile(home?: string): "starter" | "standard" {
  const p = existsSync(policyPath(home)) ? readPolicyFile(policyPath(home)) : null;
  return p?.profile === "starter" ? "starter" : "standard";
}

/** Writes `profile` into the home policy (creating a minimal one). Throws, writing nothing, on a policy the gate cannot read. */
export function setProfile(profile: "starter" | "standard", home?: string): { path: string; changed: boolean } {
  const path = policyPath(home);
  let raw: Record<string, unknown> = { version: 1, default: "allow", rules: [] };
  if (existsSync(path)) {
    if (!readPolicyFile(path)) throw new Error(`${path} is not a policy the gate can read; fix or move it first (nothing was written)`);
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  }
  const had = raw.profile === "starter";
  if (profile === "starter") raw.profile = "starter"; else delete raw.profile;
  const changed = had !== (profile === "starter") || !existsSync(path);
  if (changed) writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { path, changed };
}

const langArg = (args: string[]): RulesLang => {
  const i = args.indexOf("--lang");
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === "tr" || v === "en" ? v : rulesLangFromEnv();
};
const dirArg = (args: string[]): string => { const i = args.indexOf("--dir"); return resolve(i >= 0 && args[i + 1] ? args[i + 1]! : process.cwd()); };

export function cmdProfile(args: string[], home?: string): number {
  const sub = args[0] ?? "show";
  if (sub === "show") {
    console.log(`profile: ${currentProfile(home)}`);
    if (currentProfile(home) !== "starter") console.log(PROFILE_HINT);
    return 0;
  }
  if (sub === "set" && (args[1] === "starter" || args[1] === "standard")) {
    try {
      const r = setProfile(args[1], home);
      console.log(r.changed ? `profile: ${args[1]} (written to ${r.path})` : `profile: already ${args[1]}`);
      return 0;
    } catch (e) { console.error(e instanceof Error ? e.message : String(e)); return 1; }
  }
  console.error("Usage: opengate profile [show] | opengate profile set starter|standard");
  return 2;
}

export function cmdRules(args: string[]): number {
  const sub = args[0] ?? "show";
  if (sub === "show") { process.stdout.write(workingRulesBlock(langArg(args))); return 0; }
  if (sub === "add" || sub === "remove") {
    const dir = dirArg(args);
    const res = sub === "add" ? addWorkingRules(dir, langArg(args)) : removeWorkingRules(dir);
    for (const r of res) console.log(`rules: ${r.action} ${r.file}`);
    if (!res.length) console.log("rules: nothing to remove");
    return 0;
  }
  if (sub === "check") return cmdRulesCheck(args);
  console.error("Usage: opengate rules [show|add|remove] [--lang en|tr] [--dir <project>] | opengate rules check [--dir <project>] [--json] [--lang en|tr] [--write-suggestions <file>] [--strict]");
  return 2;
}

/** `opengate rules check` — read-only; `--write-suggestions <file>` writes a markdown proposal (never over a scanned doc). */
function cmdRulesCheck(args: string[]): number {
  const dir = dirArg(args);
  if (!existsSync(dir)) { console.error(`opengate: ${dir} does not exist`); return 2; }
  const lang = langArg(args);
  const r = checkDir(dir);
  const wi = args.indexOf("--write-suggestions");
  if (wi >= 0) {
    const target = args[wi + 1];
    if (!target || target.startsWith("--")) { console.error("opengate: --write-suggestions needs a file path"); return 2; }
    if (overwritesScanned(r, target)) { console.error(`opengate: ${target} is one of the scanned documents; rules check never edits them. Pick another file.`); return 2; }
    writeFileAtomic(resolve(target), renderSuggestions(r, lang));
  }
  if (args.includes("--json")) console.log(JSON.stringify({ dir: r.dir, files: r.files, skipped: r.skipped, counts: r.counts, total: r.findings.length, readTables: r.readTables, findings: r.findings.map((f) => ({ file: f.file, line: f.line, type: f.type, text: f.text, wins: f.wins, suggestion: localized(f, lang).suggestion })) }, null, 2));
  else process.stdout.write(renderCheck(r, lang) + (wi >= 0 ? `suggestions: ${resolve(args[wi + 1]!)}\n` : ""));
  return args.includes("--strict") && r.findings.length ? 1 : 0;
}
