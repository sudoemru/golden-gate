/**
 * The environment of a process the model layer starts (ADR-036 §6, threat model T-27.6): an ALLOWLIST.
 *
 * `thirdPartyEnv` (child-env.ts) is a blocklist — it removes the secrets it knows and passes everything else, so an
 * `AWS_SECRET_ACCESS_KEY`, a `GITHUB_TOKEN` or a customer `DATABASE_URL` rides along. A model subprocess gets the reverse:
 * what a program needs to start and find its own files, and nothing else. No proxy variables, no NODE_OPTIONS / LD_PRELOAD /
 * DYLD_* / GIT_* (each of those runs code or redirects traffic), no OPENGATE_* at all.
 *
 * This version has no remote providers, so there is no way to pass a provider key here; that parameter arrives with the
 * first remote carrier, one key for the one selected provider.
 *
 * Honest limit: PATH and HOME pass, so the child can still read the user's config files and credential helpers from DISK.
 * The allowlist narrows the environment, not the filesystem.
 */

/** Exact names that pass (POSIX names compared exactly; on Windows names are case-insensitive). */
export const ALLOWED_ENV: readonly string[] = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP", "TERM",
];
/** What Windows needs to start a process and find the profile. */
export const ALLOWED_ENV_WINDOWS: readonly string[] = [
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
];
/** `LC_ALL`, `LC_CTYPE`, … */
const LOCALE = /^LC_[A-Z_]{1,24}$/;
/** A carrier's own home variable, e.g. `CODEX_HOME`. Never one of ours. */
const CARRIER_HOME = /^[A-Z][A-Z0-9]{1,30}(?:_[A-Z0-9]{1,30}){0,3}_HOME$/;

export type ChildEnvOptions = {
  /** Names of the carrier's own home variables to pass when set (must look like `X_HOME`; `OPENGATE_*` is never passed). */
  carrierHome?: readonly string[];
  /** Default: process.platform. */
  platform?: NodeJS.Platform;
};

/** Why a requested carrier-home name is refused, or null. */
export function carrierHomeProblem(name: string): string | null {
  if (typeof name !== "string" || !CARRIER_HOME.test(name)) return "a carrier home variable must look like NAME_HOME";
  if (name.startsWith("OPENGATE_")) return "OPENGATE_* is never passed to a model subprocess";
  return null;
}

/**
 * The environment for a model subprocess: only allowlisted names, only string values without NUL. Unknown names are dropped
 * silently (that is the point); a refused `carrierHome` name is dropped too — asking for more never widens the list.
 */
export function modelChildEnv(env: Record<string, string | undefined>, o: ChildEnvOptions = {}): Record<string, string> {
  const win = (o.platform ?? process.platform) === "win32";
  const exact = new Set<string>(ALLOWED_ENV);
  for (const n of o.carrierHome ?? []) if (carrierHomeProblem(n) === null) exact.add(n);
  const windows = new Set<string>(ALLOWED_ENV_WINDOWS);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.includes("\u0000") || name.includes("\u0000") || name.includes("=")) continue;
    const key = win ? name.toUpperCase() : name;
    if (exact.has(key) || LOCALE.test(key) || (win && windows.has(key))) out[name] = value;
  }
  return out;
}

/** The names `modelChildEnv` would drop — for a receipt or a `--verbose` line. Names only, never values. */
export function droppedEnvNames(env: Record<string, string | undefined>, o: ChildEnvOptions = {}): string[] {
  const kept = modelChildEnv(env, o);
  return Object.keys(env).filter((n) => env[n] !== undefined && !(n in kept)).sort();
}
