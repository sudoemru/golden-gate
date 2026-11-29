/**
 * Vault — secrets live in the OS keychain; policy and env hold only names.
 *
 * Every secret this project reads today (Telegram bot token, SMTP password, a
 * judge provider's API key, an approver's chat id) comes from an environment
 * variable, and the CONFIG that names which one (`policy.judge.keyEnv`,
 * `approvers[].to`) is already just a NAME — never a value — by the rule that
 * shaped 2.43 and P6. This file gives that name a second place to point: the
 * operator's own OS keychain, instead of the shell's environment.
 *
 * Backends, zero dependencies, `node:child_process` only:
 *   - macOS:  `security add-generic-password|find-generic-password|delete-generic-password`
 *   - Linux:  `secret-tool store|lookup|clear` (attributes `service=opengate name=<name>`)
 *   - Windows (S2, 03.10): DPAPI through Windows PowerShell's
 *     `[System.Security.Cryptography.ProtectedData]`, CurrentUser scope, the
 *     secret's name as entropy; the protected blob lives in
 *     `$OPENGATE_HOME/vault/<name>.dpapi`. Written, NOT verified live — there was
 *     no Windows machine in the run that wrote it (tests drive a fake PowerShell).
 *   - anything else: no keychain available — `set`/`remove` refuse outright and
 *     say what to do instead (NO_KEYCHAIN_HINT). The ONE exception is an
 *     explicit opt-in: with OPENGATE_VAULT_PASSPHRASE set, an encrypted-file
 *     backend (scrypt + AES-256-GCM, ADR-022) is used. Never silent, never default.
 *
 * ARGV EXPOSURE, STATED HONESTLY: `security add-generic-password -w` with no
 * value attached prompts for the password from stdin (two lines: value, then
 * the same value again — verified live, 24.09) rather than taking it as an
 * argument, so `set` never puts the secret on this process's argv and it
 * never appears in `ps`. `find-generic-password -w` and `secret-tool lookup`
 * return the value on THEIR stdout, which this file reads programmatically
 * and only `secret get --reveal` ever prints — the value still exists as
 * plaintext on that command's own argv for `security find-generic-password`
 * (name only, not value — the flag `-w` here means "output the password", not
 * "here is the password") so there is no exposure there either. `remove`
 * passes only the name. Net: the secret VALUE is never an argv byte anywhere
 * in this file, on either backend.
 *
 * LISTING NAMES: neither `security` nor `secret-tool` offers "list every
 * opengate entry" without dumping the whole keychain (`security dump-keychain`,
 * with no way to scope it — see notes). `list`/`status` are instead backed by
 * a small local index of NAMES ONLY, never values, kept next to the ledger
 * and updated on every `set`/`remove` in this file — so the source of truth
 * for a secret's VALUE is always the keychain, and the index can only ever be
 * stale about which names exist, never wrong about what one holds.
 */
import { execFileSync, type StdioOptions } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { seal, unseal } from "./crypto.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { opengateHome } from "./ledger.ts";

/** The one service/collection name every entry this file writes is filed under. */
export const SERVICE = "opengate";

export type VaultBackendName = "macos-keychain" | "linux-secret-tool" | "windows-dpapi" | "encrypted-file";

/** Runs a command, returns stdout, throws on a non-zero exit. Injectable so tests never spawn a real process. */
export type ExecFn = (cmd: string, args: string[], input?: string) => string;

export type VaultDeps = {
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  hasBinary?: (bin: string) => boolean;
  /** Where the names-only index lives. Defaults under opengateHome() (OPENGATE_HOME-aware, so tests never touch the real one). */
  indexPath?: string;
  /** Where Windows DPAPI blobs live. Defaults to `<opengateHome()>/vault`. */
  vaultDir?: string;
  env?: NodeJS.ProcessEnv;
};

const realExec: ExecFn = (cmd, args, input) => {
  const options = {
    input,
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] as StdioOptions,
    encoding: "utf8" as const,
    // A new session with no controlling terminal. `security` asks for the
    // password on /dev/tty when there is one, and reads the piped stdin only
    // when there is not: the 24.09 check ran in an agent shell (no terminal)
    // and passed; the first operator run from a real terminal (26.09) sat at
    // "password data for new item:" until the timeout. Without a terminal to
    // open, the value arrives on stdin as designed — never on argv. Node's
    // sync spawn honours `detached` (setsid); its type for execFileSync does
    // not list it, hence the option object is built apart from the call.
    // On Windows `detached` means a new console window instead; there is no
    // tty prompt to dodge there, so it stays attached and hidden.
    detached: process.platform !== "win32",
    windowsHide: true,
    // A bound, not a tuning knob: `telegramEnv`/`smtpEnv` call into this on
    // every gate decision when the matching env var is unset (the vault
    // fallback), which is on the gate's own fail-closed timing budget
    // (gate.ts's DEADLINE_MS). A keychain item with an unusual ACL could in
    // principle block on a GUI unlock prompt; this keeps that a fast "not
    // found" instead of a hang. 3s is generous next to the ~25ms a normal
    // lookup measured at (24.09, this machine).
    timeout: 3000,
  };
  return execFileSync(cmd, args, options);
};

const realHasBinary = (bin: string): boolean => {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
};

/** Which backend this machine can use, or null when neither is available. Never throws. */
export function detectBackend(deps: VaultDeps = {}): VaultBackendName | null {
  const plat = deps.platform ?? process.platform;
  const hasBinary = deps.hasBinary ?? realHasBinary;
  if (plat === "darwin" && hasBinary("security")) return "macos-keychain";
  if (plat === "linux" && hasBinary("secret-tool")) return "linux-secret-tool";
  // `powershell` is Windows PowerShell 5.1, present on every Windows 10+ install.
  if (plat === "win32" && hasBinary("powershell")) return "windows-dpapi";
  // Opt-in only (ADR-022): a headless box with no keychain, and a passphrase the operator put in the environment.
  if (fileVaultPassphrase(deps)) return "encrypted-file";
  return null;
}

/** The opt-in file vault's passphrase (ADR-022). Env only: never stored, never printed. */
export function fileVaultPassphrase(deps: VaultDeps = {}): string | undefined {
  const v = (deps.env ?? process.env)["OPENGATE_VAULT_PASSPHRASE"];
  return v && v.length >= 12 ? v : undefined;
}

export const NO_KEYCHAIN_HINT = "on a headless Linux box either install `libsecret-tools` and run a D-Bus session (`dbus-run-session -- opengate …` with gnome-keyring), or pass the secret as an environment variable (OPENGATE_TG_TOKEN / OPENGATE_TG_CHAT), or opt in to the encrypted-file vault with OPENGATE_VAULT_PASSPHRASE (12+ characters; docs/telefon-onayi.md)";

export class NoVaultBackendError extends Error {}

/** A secret name: keychain-account / secret-tool-attribute safe, no argv-flag collision. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const validSecretName = (name: string): boolean => NAME_RE.test(name);

// ── the names-only index ────────────────────────────────────────────────────

function indexPath(deps: VaultDeps): string {
  return deps.indexPath ?? join(opengateHome(), "vault-index.json");
}

function readIndex(deps: VaultDeps): string[] {
  const p = indexPath(deps);
  if (!existsSync(p)) return [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as { names?: unknown };
    return Array.isArray(raw.names) ? raw.names.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/** Atomic (write-temp, rename) so a crash mid-write cannot leave a half-written index. */
function writeIndex(deps: VaultDeps, names: string[]): void {
  const p = indexPath(deps);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ names: [...new Set(names)].sort() }), { mode: 0o600 });
  renameSync(tmp, p);
}

function indexAdd(deps: VaultDeps, name: string): void {
  const names = readIndex(deps);
  if (!names.includes(name)) writeIndex(deps, [...names, name]);
}

function indexRemove(deps: VaultDeps, name: string): void {
  writeIndex(deps, readIndex(deps).filter((n) => n !== name));
}

// ── macOS: security(1) ──────────────────────────────────────────────────────

/** No value on argv: `-w` with nothing after it reads two lines from stdin (value, confirm). Verified live, 24.09. */
function macSet(exec: ExecFn, name: string, value: string): void {
  exec("security", ["add-generic-password", "-U", "-a", name, "-s", SERVICE, "-w"], `${value}\n${value}\n`);
}
function macGet(exec: ExecFn, name: string): string | undefined {
  try {
    return exec("security", ["find-generic-password", "-a", name, "-s", SERVICE, "-w"]).replace(/\r?\n$/, "");
  } catch {
    return undefined;
  }
}
function macRemove(exec: ExecFn, name: string): boolean {
  try {
    exec("security", ["delete-generic-password", "-a", name, "-s", SERVICE]);
    return true;
  } catch {
    return false;
  }
}

// ── Linux: secret-tool(1) (libsecret) ───────────────────────────────────────
// Written, not verified live (no Linux box in this run) — same class as the
// other adapters CLAUDE.md already marks "yazıldı, canlı doğrulanmadı".

function linuxSet(exec: ExecFn, name: string, value: string): void {
  exec("secret-tool", ["store", "--label", `opengate:${name}`, "service", SERVICE, "name", name], `${value}\n`);
}
function linuxGet(exec: ExecFn, name: string): string | undefined {
  try {
    const out = exec("secret-tool", ["lookup", "service", SERVICE, "name", name]);
    return out.length ? out.replace(/\r?\n$/, "") : undefined;
  } catch {
    return undefined;
  }
}
function linuxRemove(exec: ExecFn, name: string): boolean {
  try {
    exec("secret-tool", ["clear", "service", SERVICE, "name", name]);
    return true;
  } catch {
    return false;
  }
}

// ── Windows: DPAPI through PowerShell ───────────────────────────────────────
// Written, not verified live (no Windows machine in the S2 run; tests use a fake
// PowerShell). Both pipes carry base64 only, so neither the console code page
// nor PowerShell's text handling can change a byte, and the value is never on
// argv: the script is a constant (only the validated NAME is in it) sent as
// -EncodedCommand, the value arrives on stdin. The blob file is written 0600;
// on Windows that mode is advisory — the real boundary is DPAPI's CurrentUser
// scope (another account cannot unprotect it) plus the profile directory's
// default ACL (the user, SYSTEM, Administrators).

const DPAPI_ENTROPY = "opengate-vault-v1:";

function dpapiPath(deps: VaultDeps, name: string): string {
  return join(deps.vaultDir ?? join(opengateHome(), "vault"), `${name}.dpapi`);
}

function dpapiScript(verb: "Protect" | "Unprotect", name: string): string[] {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}${name}')`,
    `$out = [Security.Cryptography.ProtectedData]::${verb}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("\n");
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

function windowsSet(deps: VaultDeps, exec: ExecFn, name: string, value: string): void {
  const blob = exec("powershell.exe", dpapiScript("Protect", name), Buffer.from(value, "utf8").toString("base64")).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) throw new Error("DPAPI returned no protected data");
  const path = dpapiPath(deps, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, blob, { mode: 0o600 });
  renameSync(tmp, path);
}
function windowsGet(deps: VaultDeps, exec: ExecFn, name: string): string | undefined {
  try {
    const blob = readFileSync(dpapiPath(deps, name), "utf8").trim();
    return Buffer.from(exec("powershell.exe", dpapiScript("Unprotect", name), blob).trim(), "base64").toString("utf8");
  } catch {
    return undefined;
  }
}
function windowsRemove(deps: VaultDeps, name: string): boolean {
  try {
    unlinkSync(dpapiPath(deps, name));
    return true;
  } catch {
    return false;
  }
}

// ── opt-in: encrypted file (headless machines; ADR-022) ──────────────────────
// scrypt(passphrase, per-file salt) -> AES-256-GCM key, name as AAD, one 0600 file per secret.
// Weaker than a keychain by construction: the passphrase sits in the same environment that
// would otherwise hold the secret. What it buys: nothing readable at rest in backups or on disk.

const FILE_PREFIX = "scrypt:v1:";
const filePath = (deps: VaultDeps, name: string): string => join(deps.vaultDir ?? join(opengateHome(), "vault"), `${name}.enc`);

function fileSet(deps: VaultDeps, name: string, value: string): void {
  const salt = randomBytes(16);
  const key = scryptSync(fileVaultPassphrase(deps)!, salt, 32);
  const path = filePath(deps, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${FILE_PREFIX}${salt.toString("base64")}:${seal(key, value, name)}`, { mode: 0o600 });
  renameSync(tmp, path);
}
function fileGet(deps: VaultDeps, name: string): string | undefined {
  try {
    const raw = readFileSync(filePath(deps, name), "utf8").trim();
    if (!raw.startsWith(FILE_PREFIX)) return undefined;
    const rest = raw.slice(FILE_PREFIX.length);
    const i = rest.indexOf(":");
    const key = scryptSync(fileVaultPassphrase(deps)!, Buffer.from(rest.slice(0, i), "base64"), 32);
    return unseal(key, rest.slice(i + 1), name);
  } catch {
    return undefined; // wrong passphrase, missing or damaged file: absent, never an error with detail
  }
}
function fileRemove(deps: VaultDeps, name: string): boolean {
  try { unlinkSync(filePath(deps, name)); return true; } catch { return false; }
}

// ── the public surface ──────────────────────────────────────────────────────

/** Store a secret. Throws NoVaultBackendError with no fallback when there is no keychain. */
export function vaultSet(name: string, value: string, deps: VaultDeps = {}): VaultBackendName {
  if (!validSecretName(name)) throw new Error(`invalid secret name: "${name}" (letters, digits, dot, dash, underscore; must start with a letter or digit)`);
  if (!value) throw new Error("refusing to store an empty secret");
  const backend = detectBackend(deps);
  if (!backend) throw new NoVaultBackendError(`no keychain available on this machine (need macOS \`security\`, Linux \`secret-tool\` or Windows PowerShell) — nothing was written; ${NO_KEYCHAIN_HINT}`);
  const exec = deps.exec ?? realExec;
  if (backend === "macos-keychain") macSet(exec, name, value);
  else if (backend === "windows-dpapi") windowsSet(deps, exec, name, value);
  else if (backend === "encrypted-file") fileSet(deps, name, value);
  else linuxSet(exec, name, value);
  indexAdd(deps, name);
  return backend;
}

/** Read a secret's value. Undefined when there is no keychain, or no entry by that name. Never logs, never throws. */
export function vaultGet(name: string, deps: VaultDeps = {}): string | undefined {
  const backend = detectBackend(deps);
  if (!backend) return undefined;
  const exec = deps.exec ?? realExec;
  if (backend === "windows-dpapi") return validSecretName(name) ? windowsGet(deps, exec, name) : undefined;
  if (backend === "encrypted-file") return validSecretName(name) ? fileGet(deps, name) : undefined;
  return backend === "macos-keychain" ? macGet(exec, name) : linuxGet(exec, name);
}

/** Remove a secret. Throws when there is no keychain, or nothing by that name existed. The index drops the name either way. */
export function vaultRemove(name: string, deps: VaultDeps = {}): VaultBackendName {
  const backend = detectBackend(deps);
  if (!backend) throw new NoVaultBackendError("no keychain available on this machine (need macOS `security`, Linux `secret-tool` or Windows PowerShell)");
  const exec = deps.exec ?? realExec;
  const removed = backend === "encrypted-file" ? validSecretName(name) && fileRemove(deps, name)
    : backend === "macos-keychain" ? macRemove(exec, name)
    : backend === "windows-dpapi" ? validSecretName(name) && windowsRemove(deps, name)
    : linuxRemove(exec, name);
  indexRemove(deps, name);
  if (!removed) throw new Error(`no secret named "${name}"`);
  return backend;
}

/** Names only, never values — what `list`/`status`/the panel/doctor are allowed to see. */
export function vaultList(deps: VaultDeps = {}): string[] {
  return readIndex(deps);
}

export type VaultStatus = { backend: VaultBackendName | null; count: number };
export function vaultStatus(deps: VaultDeps = {}): VaultStatus {
  return { backend: detectBackend(deps), count: readIndex(deps).length };
}

// ── the resolver ─────────────────────────────────────────────────────────────

/**
 * Resolves a secret reference the way every consumer in this project already
 * stores one — as a STRING naming where the value lives, never the value
 * itself (`policy.judge.keyEnv`, `approvers[].to`, `OPENGATE_TG_TOKEN`'s own
 * value when the operator points it at the vault instead of a literal token).
 *
 *   "vault:NAME"  → OS keychain, entry NAME
 *   "env:NAME"    → process.env[NAME], explicitly
 *   "NAME"        → process.env[NAME] — today's behaviour, unchanged; every
 *                    existing config (`keyEnv: "OPENROUTER_API_KEY"`, a scope's
 *                    `to: "OPENGATE_TG_CHAT_OPS"`) keeps working exactly as
 *                    before. Backwards compatible by construction.
 *
 * Never logs the ref or the resolved value.
 */
/** A secret reference as policy may name it — an env var, `env:NAME` or `vault:NAME`, the forms
 * `secretRef` resolves. The config sanitizers used to accept only a bare name, so the documented
 * `judge.keyEnv: "vault:NAME"` was dropped silently and the key read from the environment. */
export { KEY_REF } from "./key-ref.ts";

/**
 * `secretRef`, except that a `vault:` name the names-only index has never
 * seen is absent without asking the keychain. For hot paths that only need to
 * know whether a key exists: the gate's judge asked on every Bash call and
 * paid a `security` process (~35 ms, measured 04.10) to learn that a key
 * never stored was not there. A key put in the keychain by hand, outside
 * `opengate secret set`, reads as absent here — `doctor` still asks the
 * keychain itself. Use only where absent fails safe (the judge can only tighten).
 */
export function knownSecretRef(ref: string | undefined | null, deps: VaultDeps = {}): string | undefined {
  if (ref?.startsWith("vault:") && !readIndex(deps).includes(ref.slice("vault:".length))) return undefined;
  return secretRef(ref, deps);
}

export function secretRef(ref: string | undefined | null, deps: VaultDeps = {}): string | undefined {
  if (!ref) return undefined;
  if (ref.startsWith("vault:")) return vaultGet(ref.slice("vault:".length), deps);
  const env = deps.env ?? process.env;
  if (ref.startsWith("env:")) return env[ref.slice("env:".length)];
  return env[ref];
}
