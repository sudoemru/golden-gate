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
 *
 * Two more buttons ride the same MAC, each with its own code inside it:
 *   - `x`  "Onayla ve çalıştır" (approve AND run the sealed shell command once, phone-run.ts). The MAC covers
 *          `approve:run`, so a plain approve can never be replayed as a run nor the reverse, and only a surface that
 *          passes `run: true` reads it at all — everywhere else it is refused, never read as a plain approve.
 *   - `r`  "Yeniden iste" on an EXPIRED request (approval-reask.ts). It approves nothing: it only re-issues the
 *          identical question. It has its own verifier (`verifyReask`); `verifyCallback` does not know the code.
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
/** A standing approval's length: the "1 gün" / "7 gün" buttons (standing.ts). Absent = once. */
export type Span = "1d" | "7d";
/** "Genel onay" (blanket): a two-tap flow. `arm` shows the confirmation, `confirm` approves AND makes the blanket, `cancel` goes back. */
export type BlanketStep = "arm" | "confirm" | "cancel";
export type Bound = { nonce: string; cmdHash: string; expiresAt: number };

// The span is part of what the MAC covers: a "1 gün" button cannot be turned into "7 gün", nor into a plain approve.
const mac = (secret: Buffer, b: Bound, d: Decision, span?: Span | `blanket-${BlanketStep}` | "run"): string =>
  createHmac("sha256", secret).update(`og2\0${b.nonce}\0${d}${span ? `:${span}` : ""}\0${b.cmdHash}\0${b.expiresAt}`).digest("hex").slice(0, MAC_HEX);

const CODE: Record<string, string> = { once: "y", "1d": "d", "7d": "w" };
export function signCallback(secret: Buffer, b: Bound, d: Decision, span?: Span): string {
  return `og2:${b.nonce}:${d === "approve" ? CODE[span ?? "once"] : "n"}:${mac(secret, b, d, span)}`;
}

const STEP_CODE: Record<BlanketStep, string> = { arm: "g", confirm: "b", cancel: "c" };
/** Signed like every other button; the step is part of what the MAC covers, so "arm" can never be replayed as "confirm". */
export function signBlanket(secret: Buffer, b: Bound, step: BlanketStep): string {
  return `og2:${b.nonce}:${STEP_CODE[step]}:${mac(secret, b, "approve", `blanket-${step}`)}`;
}

/** "Onayla ve çalıştır": approve this request AND run its sealed shell command once. The MAC covers the `run`. */
export function signRun(secret: Buffer, b: Bound): string {
  return `og2:${b.nonce}:x:${mac(secret, b, "approve", "run")}`;
}

export type Verified =
  | { ok: true; nonce: string; decision: Decision; span?: Span; blanket?: BlanketStep; run?: true }
  | { ok: false; reason: "malformed" | "unknown" | "expired" | "bad-signature" | "tampered" | "unsupported"; nonce?: string };

const SHAPE = /^og2:([0-9a-f]{24}):([ynwdgbcx]):([0-9a-f]{20})$/;
const STEP_OF: Record<string, BlanketStep> = { g: "arm", b: "confirm", c: "cancel" };

/**
 * `lookup` returns the LIVE (not decided) record for a nonce, with the hash
 * the ledger holds and the fields it was computed from, or null.
 */
export function verifyCallback(
  data: string,
  secret: Buffer,
  lookup: (nonce: string) => (Bound & { toolName: string; summary: string }) | null,
  now = Date.now(),
  /** Only a surface that implements the two-tap flow may pass `blanket: true`; for every other one a blanket button is refused, never read as a plain approve. */
  opts: { blanket?: boolean; /** Only the Telegram chat loop runs a sealed command; every other surface refuses the run button. */ run?: boolean } = {},
): Verified {
  const m = SHAPE.exec(data);
  if (!m) return { ok: false, reason: "malformed" };
  const nonce = m[1]!;
  const step = STEP_OF[m[2]!];
  if (step && !opts.blanket) return { ok: false, reason: "unsupported", nonce };
  const run = m[2] === "x";
  if (run && !opts.run) return { ok: false, reason: "unsupported", nonce };
  const decision: Decision = m[2] === "n" ? "deny" : "approve";
  const span: Span | undefined = m[2] === "d" ? "1d" : m[2] === "w" ? "7d" : undefined;
  const rec = lookup(nonce);
  if (!rec) return { ok: false, reason: "unknown", nonce };
  if (rec.expiresAt <= now) return { ok: false, reason: "expired", nonce };
  // The stored hash must still describe the stored command: a record edited after the fact is refused.
  if (commandHash(rec.toolName, rec.summary) !== rec.cmdHash) return { ok: false, reason: "tampered", nonce };
  const want = Buffer.from(mac(secret, rec, decision, step ? `blanket-${step}` : run ? "run" : span));
  const got = Buffer.from(m[3]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad-signature", nonce };
  return { ok: true, nonce, decision, ...(span ? { span } : {}), ...(step ? { blanket: step } : {}), ...(run ? { run: true as const } : {}) };
}

// ── "Yeniden iste": re-ask an expired request ───────────────────────────────

const reaskMac = (secret: Buffer, b: Bound): string =>
  createHmac("sha256", secret).update(`og2-reask\0${b.nonce}\0${b.cmdHash}\0${b.expiresAt}`).digest("hex").slice(0, MAC_HEX);

/** The button an EXPIRED request's message gets. Signed over the request it re-asks; it carries no decision. */
export function signReask(secret: Buffer, b: Bound): string {
  return `og2:${b.nonce}:r:${reaskMac(secret, b)}`;
}

const REASK_SHAPE = /^og2:([0-9a-f]{24}):r:([0-9a-f]{20})$/;
export const isReask = (data: string): boolean => REASK_SHAPE.test(data);

export type VerifiedReask = { ok: true; nonce: string } | { ok: false; reason: "malformed" | "unknown" | "bad-signature" | "tampered"; nonce?: string };

/**
 * `lookup` returns the STORED request for a nonce (expired or not — whether it may be re-asked is the caller's question,
 * approval-reask.ts). The signature must be over the stored hash and deadline, and the stored hash must still describe
 * the stored command.
 */
export function verifyReask(data: string, secret: Buffer, lookup: (nonce: string) => (Bound & { toolName: string; summary: string }) | null): VerifiedReask {
  const m = REASK_SHAPE.exec(data);
  if (!m) return { ok: false, reason: "malformed" };
  const nonce = m[1]!;
  const rec = lookup(nonce);
  if (!rec) return { ok: false, reason: "unknown", nonce };
  if (commandHash(rec.toolName, rec.summary) !== rec.cmdHash) return { ok: false, reason: "tampered", nonce };
  const want = Buffer.from(reaskMac(secret, rec)), got = Buffer.from(m[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad-signature", nonce };
  return { ok: true, nonce };
}

// ── "Her şeye onay": the trust-all card ─────────────────────────────────────

/**
 * The card that opens "Her şeye onay" (trust-telegram.ts) is not an answer to a request, so it has its own MAC domain and
 * its own verifier — `verifyCallback` reads none of these codes, and no approval surface can read one as an approve.
 * Bound to the CARD (a nonce the chat loop recorded when it sent the card, and the card's deadline) and to the code:
 *   h d w   open for 1 hour / 1 day / 1 week, critical classes still ask
 *   H D W   the same, critical classes INCLUDED
 *   k u     show the "critical included" keyboard / go back (decide nothing)
 *   c       cancel
 * The code is inside the MAC: `h` can never be replayed as `W`, nor a view change as an open.
 */
export type TrustCard = { nonce: string; expiresAt: number };
export type TrustCode = "h" | "d" | "w" | "H" | "D" | "W" | "k" | "u" | "c";
const trustMac = (secret: Buffer, c: TrustCard, code: string): string =>
  createHmac("sha256", secret).update(`og2-trust\0${c.nonce}\0${code}\0${c.expiresAt}`).digest("hex").slice(0, MAC_HEX);

export function signTrust(secret: Buffer, c: TrustCard, code: TrustCode): string {
  return `og2:${c.nonce}:t${code}:${trustMac(secret, c, code)}`;
}

const TRUST_SHAPE = /^og2:([0-9a-f]{24}):t([hdwHDWkuc]):([0-9a-f]{20})$/;
const TRUST_SPAN: Record<string, "1h" | "1d" | "1w"> = { h: "1h", d: "1d", w: "1w" };

export type VerifiedTrust =
  | { ok: true; nonce: string; action: "open"; span: "1h" | "1d" | "1w"; critical: boolean }
  | { ok: true; nonce: string; action: "view"; critical: boolean }
  | { ok: true; nonce: string; action: "cancel" }
  | { ok: false; reason: "malformed" | "unknown" | "expired" | "bad-signature"; nonce?: string };

/** `lookup` returns the LIVE card (issued by the chat loop, not yet used or cancelled) for a nonce, from the ledger, or null. */
export function verifyTrust(data: string, secret: Buffer, lookup: (nonce: string) => TrustCard | null, now = Date.now()): VerifiedTrust {
  const m = TRUST_SHAPE.exec(data);
  if (!m) return { ok: false, reason: "malformed" };
  const nonce = m[1]!, code = m[2]!;
  const card = lookup(nonce);
  if (!card) return { ok: false, reason: "unknown", nonce };
  if (card.expiresAt <= now) return { ok: false, reason: "expired", nonce };
  const want = Buffer.from(trustMac(secret, card, code)), got = Buffer.from(m[3]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad-signature", nonce };
  if (code === "c") return { ok: true, nonce, action: "cancel" };
  if (code === "k" || code === "u") return { ok: true, nonce, action: "view", critical: code === "k" };
  return { ok: true, nonce, action: "open", span: TRUST_SPAN[code.toLowerCase()]!, critical: code !== code.toLowerCase() };
}

/** "Kapat" under the opened card, each digest and the expiry warning: ends one trust-all grant. It can only tighten, so it has no deadline. */
const trustOffMac = (secret: Buffer, grant: string): string =>
  createHmac("sha256", secret).update(`og2-trust-off\0${grant}`).digest("hex").slice(0, MAC_HEX);
export const signTrustOff = (secret: Buffer, grant: string): string => `og2:off:${grant}:${trustOffMac(secret, grant)}`;
const TRUST_OFF_SHAPE = /^og2:off:([0-9a-f]{8}):([0-9a-f]{20})$/;

export const isTrust = (data: string): boolean => TRUST_SHAPE.test(data) || TRUST_OFF_SHAPE.test(data);
export const isTrustOff = (data: string): boolean => TRUST_OFF_SHAPE.test(data);

export function verifyTrustOff(data: string, secret: Buffer): { ok: true; grant: string } | { ok: false; reason: "malformed" | "bad-signature" } {
  const m = TRUST_OFF_SHAPE.exec(data);
  if (!m) return { ok: false, reason: "malformed" };
  const want = Buffer.from(trustOffMac(secret, m[1]!)), got = Buffer.from(m[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad-signature" };
  return { ok: true, grant: m[1]! };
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
