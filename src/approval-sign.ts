/**
 * Signed approval callbacks and one-time link tokens (ADR-021).
 *
 * An approval answer that arrives from a phone — a Telegram button, a web
 * page — is only as good as the proof that it answers THIS request about THIS
 * command. Three bindings, all checked against the ledger record, never
 * against anything the sender supplies:
 *
 *   - `cmdHash`  sha256(toolName NUL summary) of what the operator was shown;
 *   - `nonce`    the request id;
 *   - `expiresAt` the request's own deadline.
 *
 * The callback MAC is HMAC-SHA256 over those plus the decision, keyed with a
 * local 256-bit secret (`approval-secret`, 0600, created on first use). A
 * button for request A cannot answer B; a "yes" button cannot be turned into
 * "no" or the reverse; a forged payload without the secret fails. Replay is
 * stopped by the ledger: a decided nonce is no longer pending.
 *
 * Telegram limits callback_data to 64 bytes: `og2:` + 24 hex nonce + `:y|n:`
 * + 20 hex MAC (80 bits) = 51.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opengateHome } from "./ledger.ts";

export const MAC_HEX = 20;

/** What the operator is shown, as one hash. Computed over the STORED (already redacted) summary. */
export function commandHash(toolName: string, summary: string): string {
  return createHash("sha256").update(`${toolName}\0${summary}`).digest("hex");
}

/** The local HMAC key. Created on first use; never leaves the machine, never printed. */
export function approvalSecret(home = opengateHome()): Buffer {
  const path = join(home, "approval-secret");
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  }
  mkdirSync(home, { recursive: true });
  const secret = randomBytes(32);
  writeFileSync(path, secret.toString("hex"), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without modes */ }
  return secret;
}

export type Decision = "approve" | "deny";
export type Bound = { nonce: string; cmdHash: string; expiresAt: number };

const mac = (secret: Buffer, b: Bound, d: Decision): string =>
  createHmac("sha256", secret).update(`og2\0${b.nonce}\0${d}\0${b.cmdHash}\0${b.expiresAt}`).digest("hex").slice(0, MAC_HEX);

export function signCallback(secret: Buffer, b: Bound, d: Decision): string {
  return `og2:${b.nonce}:${d === "approve" ? "y" : "n"}:${mac(secret, b, d)}`;
}

export type Verified =
  | { ok: true; nonce: string; decision: Decision }
  | { ok: false; reason: "malformed" | "unknown" | "expired" | "bad-signature" | "tampered"; nonce?: string };

const SHAPE = /^og2:([0-9a-f]{24}):([yn]):([0-9a-f]{20})$/;

/**
 * `lookup` returns the LIVE (not decided) record for a nonce, with the hash
 * the ledger holds and the fields it was computed from, or null.
 */
export function verifyCallback(
  data: string,
  secret: Buffer,
  lookup: (nonce: string) => (Bound & { toolName: string; summary: string }) | null,
  now = Date.now(),
): Verified {
  const m = SHAPE.exec(data);
  if (!m) return { ok: false, reason: "malformed" };
  const nonce = m[1]!;
  const decision: Decision = m[2] === "y" ? "approve" : "deny";
  const rec = lookup(nonce);
  if (!rec) return { ok: false, reason: "unknown", nonce };
  if (rec.expiresAt <= now) return { ok: false, reason: "expired", nonce };
  // The stored hash must still describe the stored command: a record edited after the fact is refused.
  if (commandHash(rec.toolName, rec.summary) !== rec.cmdHash) return { ok: false, reason: "tampered", nonce };
  const want = Buffer.from(mac(secret, rec, decision));
  const got = Buffer.from(m[3]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad-signature", nonce };
  return { ok: true, nonce, decision };
}

// ── one-time web links ──────────────────────────────────────────────────────

/** 128 random bits. Only sha256(token) is ever written to the ledger. */
export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(16).toString("hex");
  return { token, hash: linkHash(token) };
}
export const linkHash = (token: string): string => createHash("sha256").update(`og-link\0${token}`).digest("hex");
export const LINK_TOKEN = /^[0-9a-f]{32}$/;

export function eqHash(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
