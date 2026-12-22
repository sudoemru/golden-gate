/**
 * Known-value taint scan (S-043): a secret Golden Gate itself holds, found verbatim in text that
 * came back from an upstream server, is replaced before the agent or the ledger sees it.
 *
 * `redact()` finds credential SHAPES. It cannot know that a particular opaque string is the value
 * stored under `vault:NAME`: a keychain secret that is a plain passphrase, a custom token, an
 * internal key has no shape. This scan is the other half: it knows the values and looks for them.
 *
 * Rules, each measured by a test:
 *  - Values live only in this object's private fields, in memory. Nothing here logs, stores,
 *    serialises or inspects them (`toJSON`/`inspect` print a count). A receipt carries counts only.
 *  - One pass. Each text position costs one 8-character slice and one hash lookup, so the scan is
 *    O(text) however many secrets are loaded. A value of 16+ characters is indexed by ALL its
 *    8-character windows (a truncated or partially echoed secret is still caught); a value of 8-15
 *    characters is indexed by its 8-character prefix and checked whole (a window of a short value
 *    would redact ordinary words); under 8 characters a value is not indexed at all, since it is
 *    indistinguishable from prose.
 *  - Bounds: at most MAX_SECRETS values, MAX_SECRET_LEN characters each, MAX_WINDOWS windows in
 *    all. A value past a bound is skipped, never partially indexed.
 *  - Windows made of fewer than 3 distinct characters (`========`, `00000000`) are not indexed, so
 *    a secret with a padded stretch does not redact every separator line; a secret with no
 *    indexable window is skipped as not credential-like.
 *  - Hits become intervals, overlapping or touching intervals merge, and each merged interval is
 *    replaced by one `[redacted]`.
 * Encodings (URL-encoded, base64, JSON-escaped text scanned as a string) are out of scope: this is
 * the verbatim case, in the strings of a structured result.
 */
import { inspect } from "node:util";
import { secretRef, vaultGet, vaultList, type VaultDeps } from "./vault.ts";
import { isGoldenGateSecret } from "./child-env.ts";
import type { Policy } from "./policy.ts";

export const WINDOW = 8;
export const WINDOW_MIN_SECRET = 16;
export const MAX_SECRETS = 64;
export const MAX_SECRET_LEN = 8192;
export const MAX_WINDOWS = 100_000;
const MASK = "[redacted]";

const distinct3 = (w: string): boolean => {
  let a = w[0]!;
  let b = "";
  for (let i = 1; i < w.length; i++) {
    const c = w[i]!;
    if (c === a || c === b) continue;
    if (b === "") b = c;
    else return true;
  }
  return false;
};

export class KnownValueScanner {
  readonly #prefixes = new Map<string, string[]>();
  readonly #windows = new Set<string>();
  #count = 0;

  constructor(values: Iterable<string>) {
    let windows = 0;
    const seen = new Set<string>();
    for (const raw of values) {
      if (this.#count >= MAX_SECRETS) break;
      if (typeof raw !== "string") continue;
      const v = raw.trim();
      if (v.length < WINDOW || v.length > MAX_SECRET_LEN || seen.has(v)) continue;
      seen.add(v);
      if (v.length < WINDOW_MIN_SECRET) {
        if (!distinct3(v.slice(0, WINDOW))) continue;
        const key = v.slice(0, WINDOW);
        const list = this.#prefixes.get(key);
        if (list) list.push(v);
        else this.#prefixes.set(key, [v]);
        this.#count++;
        continue;
      }
      const wins: string[] = [];
      for (let i = 0; i + WINDOW <= v.length; i++) {
        const w = v.slice(i, i + WINDOW);
        if (distinct3(w)) wins.push(w);
      }
      if (wins.length === 0 || windows + wins.length > MAX_WINDOWS) continue;
      windows += wins.length;
      for (const w of wins) this.#windows.add(w);
      this.#count++;
    }
  }

  /** How many values are indexed. */
  get size(): number {
    return this.#count;
  }

  toJSON(): { known: number } {
    return { known: this.#count };
  }

  [inspect.custom](): string {
    return `KnownValueScanner { known: ${this.#count} }`;
  }

  toString(): string {
    return `KnownValueScanner(${this.#count})`;
  }

  /** Replace every occurrence (and every 8-character window of a long value) with `[redacted]`. */
  redactText(text: string): { text: string; hits: number } {
    if (this.#count === 0 || text.length < WINDOW) return { text, hits: 0 };
    const starts: number[] = [];
    const ends: number[] = [];
    const add = (s: number, e: number): void => {
      const last = starts.length - 1;
      if (last >= 0 && s <= ends[last]!) { if (e > ends[last]!) ends[last] = e; return; }
      starts.push(s);
      ends.push(e);
    };
    for (let i = 0, last = text.length - WINDOW; i <= last; i++) {
      const w = text.slice(i, i + WINDOW);
      let end = this.#windows.has(w) ? i + WINDOW : -1;
      const cands = this.#prefixes.get(w);
      if (cands) for (const c of cands) if (i + c.length > end && text.startsWith(c, i)) end = i + c.length;
      if (end > 0) add(i, end);
    }
    if (starts.length === 0) return { text, hits: 0 };
    let out = "";
    let at = 0;
    for (let k = 0; k < starts.length; k++) {
      out += text.slice(at, starts[k]!) + MASK;
      at = ends[k]!;
    }
    return { text: out + text.slice(at), hits: starts.length };
  }

  /** `redactText` over every string inside a value; keys and non-strings are kept, the input is not mutated. */
  redactValue<T>(value: T): { value: T; hits: number } {
    if (this.#count === 0) return { value, hits: 0 };
    let hits = 0;
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") {
        const r = this.redactText(v);
        hits += r.hits;
        return r.text;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) Object.defineProperty(out, k, { value: walk(x), enumerable: true, writable: true, configurable: true });
        return out;
      }
      return v;
    };
    const next = walk(value) as T;
    return hits === 0 ? { value, hits: 0 } : { value: next, hits };
  }
}

const SECRETISH_ENV = /KEY|TOKEN|PASS|SECRET/i;

/**
 * The secrets the RECORDER can know without asking anyone: the values of this process's environment variables whose
 * name says credential (`*KEY*`, `*TOKEN*`, `*PASS*`, `*SECRET*`). The recorder runs once per tool call, so it does
 * not open the keychain (one process or one scrypt per entry; the MCP proxy, which lives for a session, does:
 * `knownSecretValues`). What an agent's shell can print by accident (`env`, `printenv`, a debug dump) is exactly this
 * environment.
 *
 * A value is taken only when it reads like one opaque token: no blank, not a file path, not a URL. A long value is
 * indexed by every 8-character window (see above), so a path or a URL would mask ordinary words; from a URL the
 * password of its `user:password@` part is taken instead. Values under 8 characters are dropped by the scanner.
 */
/** Variable names that say credential, by word (`DB_PASSWORD`, `PGPASSWORD`, `GH_TOKEN`, `MYSQL_PWD`), not by substring (`KEYBOARD_LAYOUT`, `COMPASS_HOME`, `TOKENIZERS_PARALLELISM`, `OLDPWD`). */
const SENSITIVE_ENV = new RegExp(["(?:PASSWORD|PASSWD|PASSPHRASE|TOKEN|SECRET)S?(?:$|_)", "(?:^|_)(?:KEY|PASS)(?:$|_)", "_PWD$"].join("|"), "i");

export function envSecretValues(env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!v || !SENSITIVE_ENV.test(k)) continue;
    const url = /:\/\/[^:@/\s]*:([^@/\s]+)@/.exec(v);
    if (url) { out.push(url[1]!); continue; }
    if (/\s/.test(v) || v.includes("://")) continue;
    if (/^(?:[~.]?\/|[A-Za-z]:\\)/.test(v) || /^[\w.-]+(?:\/[\w.-]+)+\.\w{1,5}$/.test(v)) continue; // a path to a key file is not the key
    out.push(v);
    if (out.length >= MAX_SECRETS) break;
  }
  return out;
}

/**
 * The values Golden Gate holds: every keychain entry in the names-only index (capped), the
 * policy's judge/rerank/fact-grade key references, and the environment values of Golden Gate's
 * own credential variables. Resolved in memory; the caller hands them straight to a scanner.
 * Never throws: a value that cannot be read is simply not scanned for.
 */
export function knownSecretValues(
  policy: Pick<Policy, "judge" | "rerank" | "factGrade"> | null | undefined,
  env: Record<string, string | undefined>,
  vault: VaultDeps = {},
): string[] {
  const out: string[] = [];
  const deps: VaultDeps = { ...vault, env: env as NodeJS.ProcessEnv };
  try {
    for (const name of vaultList(deps).slice(0, MAX_SECRETS)) {
      const v = vaultGet(name, deps);
      if (v) out.push(v);
    }
  } catch { /* an unreadable vault yields fewer values, not an error */ }
  for (const ref of [policy?.judge?.keyEnv, policy?.rerank?.keyEnv, policy?.factGrade?.keyEnv]) {
    try {
      const v = secretRef(ref, deps);
      if (v) out.push(v);
    } catch { /* same */ }
  }
  for (const [k, v] of Object.entries(env)) if (v && isGoldenGateSecret(k) && SECRETISH_ENV.test(k)) out.push(v);
  return out;
}
