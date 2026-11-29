/**
 * RFC 6238 TOTP (HMAC-SHA1, 30 s step) for the optional second factor on the
 * mobile approval page. The secret lives in `approval-totp.json` (0600),
 * written only by the human-only `opengate approve-web totp setup`. A code is
 * single-use, across processes: accepting counter N means creating the claim file
 * `approval-totp.used/N` with O_EXCL (open "wx"), an atomic create-if-absent the
 * filesystem arbitrates — two processes presenting the same code both match, exactly
 * one creates the file. The old read-compare-write of a `last` field let both through.
 * Anything at or below the highest claimed counter (or the legacy `last`) is refused.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opengateHome } from "./ledger.ts";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(buf: Buffer): string {
  let bits = 0, val = 0, out = "";
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Buffer {
  let bits = 0, val = 0; const out: number[] = [];
  for (const c of s.toUpperCase().replace(/=+$/, "")) {
    const i = B32.indexOf(c); if (i < 0) throw new Error("not base32");
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(c).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 10 ** digits).padStart(digits, "0");
}
export const totp = (secret: Buffer, nowMs: number, digits = 6, step = 30): string => hotp(secret, Math.floor(nowMs / 1000 / step), digits);

/** Counter that matches `code` within ±`window` steps, or null. */
export function matchTotp(secret: Buffer, code: string, nowMs: number, window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(nowMs / 1000 / 30);
  for (let d = -window; d <= window; d++) if (now + d >= 0 && hotp(secret, now + d) === code) return now + d;
  return null;
}

const file = (home: string) => join(home, "approval-totp.json");
const usedDir = (home: string) => join(home, "approval-totp.used");
/** Claims older than this many 30 s steps can never match again (the window is ±1) and are pruned. */
const KEEP_COUNTERS = 20;
export function totpConfigured(home = opengateHome()): boolean { return existsSync(file(home)); }

/** Remove every claim (not the directory's own safety: only files this module names, digits only). */
function clearClaims(home: string): void {
  let names: string[] = [];
  try { names = readdirSync(usedDir(home)); } catch { return; }
  for (const n of names) if (/^\d+$/.test(n)) { try { unlinkSync(join(usedDir(home), n)); } catch { /* already gone */ } }
}

export function totpSetup(home = opengateHome(), secret: Buffer = randomBytes(20)): { base32: string; uri: string } {
  mkdirSync(home, { recursive: true });
  const b = base32(secret);
  // A new secret starts a new counter history: claims of the old one must not block it.
  clearClaims(home);
  writeFileSync(file(home), JSON.stringify({ secret: b, last: 0 }), { mode: 0o600 });
  try { chmodSync(file(home), 0o600); } catch { /* ignore */ }
  return { base32: b, uri: `otpauth://totp/Golden%20Gate:approvals?secret=${b}&issuer=Golden%20Gate` };
}
export function totpRemove(home = opengateHome()): boolean {
  clearClaims(home);
  try { unlinkSync(file(home)); return true; } catch { return false; }
}

/** The highest counter already claimed in this home, or 0. */
function highestClaim(home: string): number {
  let max = 0;
  try { for (const n of readdirSync(usedDir(home))) if (/^\d+$/.test(n)) max = Math.max(max, Number(n)); } catch { /* none yet */ }
  return max;
}

/** Atomically claim a counter: true for exactly one caller, across processes. */
function claim(home: string, counter: number): boolean {
  mkdirSync(usedDir(home), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(join(usedDir(home), String(counter)), "wx", 0o600));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err; // an unwritable directory must not read as "accepted"; the caller turns a throw into a refusal
  }
}

/** Verify and burn: a code accepted once is never accepted again, by any process. */
export function totpCheck(code: string, home = opengateHome(), nowMs = Date.now()): boolean {
  let st: { secret: string; last: number };
  try { st = JSON.parse(readFileSync(file(home), "utf8")); } catch { return false; }
  let c: number | null;
  try { c = matchTotp(unbase32(st.secret), code.trim(), nowMs); } catch { return false; }
  if (c === null || c <= (st.last ?? 0) || c <= highestClaim(home)) return false;
  try {
    if (!claim(home, c)) return false;
  } catch { return false; }
  // Prune what can no longer matter, and keep the legacy `last` field current (atomic rename; never lowered).
  try {
    for (const n of readdirSync(usedDir(home))) if (/^\d+$/.test(n) && Number(n) < c - KEEP_COUNTERS) { try { unlinkSync(join(usedDir(home), n)); } catch { /* raced with another pruner */ } }
    const tmp = `${file(home)}.${process.pid}.tmp`;
    const latest = JSON.parse(readFileSync(file(home), "utf8")) as { secret: string; last: number };
    if (latest.secret === st.secret && (latest.last ?? 0) < c) {
      writeFileSync(tmp, JSON.stringify({ secret: st.secret, last: c }), { mode: 0o600 });
      renameSync(tmp, file(home));
    }
  } catch { /* the claim file already burned the code; bookkeeping may fail without reopening it */ }
  return true;
}
