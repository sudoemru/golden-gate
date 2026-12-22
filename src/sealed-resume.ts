/**
 * Sealed resume — an approved call can be re-run exactly once, from exactly the input that was approved.
 *
 * The problem: a Hermes ask never waits (deferred-approval.ts). The call is blocked at once, the operator approves
 * later, and the agent must retry the IDENTICAL call, which then passes once. If the agent forgets, rephrases or its
 * context rolled over, the approval is wasted. Serai calls the fix "sealed resume". This is ours, built so it cannot
 * widen what an approval means:
 *
 *  - SEAL: when an ask is recorded — for Hermes by default (H3: an approved call could not be reproduced from its
 *    120-character summary), for Claude Code / Codex / the MCP proxy only if the operator ran `opengate sealed enable`;
 *    `opengate sealed disable` switches it off for every harness — the exact call
 *    (tool, input, cwd) is stored encrypted — AES-256-GCM, key = HMAC(approval-secret, "og-resume-key"), AAD = the
 *    request nonce — in `<home>/resume/<nonce>.seal` (0600). It never enters the ledger and never reaches a panel,
 *    a chat or a log; the ledger keeps only the fingerprint it already held.
 *  - HANDLE: `rs1:<nonce>:<mac>` where mac = HMAC(secret, nonce, fingerprint). Printed by `opengate resume list`
 *    to the operator's terminal only.
 *  - REDEEM: the operator (or a harness the operator drives) presents the handle. We require, from the ledger,
 *    that the request's FIRST answer is an approve, inside the same use window the agent's retry would have had,
 *    that its stored command hash still describes the stored summary, and that nobody consumed it yet. The
 *    `ApprovalDeferredConsumed` receipt is appended BEFORE the input is decrypted, and the earliest receipt wins a
 *    race — the same spent-once rule the agent's own retry obeys, on the same receipt type. So an approval is used
 *    by the retry OR by the resume, never both. After decrypting, the input is re-fingerprinted and must equal the
 *    fingerprint the approval was bound to; the seal file is deleted either way.
 *
 * Authority: redeeming is an operator verb (`refusedForAgent`), exactly like approving. A handle held by an agent
 * would be an approval it did not earn, so the CLI refuses agent sessions and the panel never shows handles.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { approvalSecret, commandHash } from "./approval-sign.ts";
import { DeferredApprovals, deferredFingerprint, effectiveUseMs, DEFERRED_USE_MS } from "./deferred-approval.ts";
import { callFingerprint, type ApprovalCall } from "./session-approval.ts";

export const MAX_SEAL_BYTES = 256 * 1024;
const SEAL_KEEP_MS = 2 * 3600_000;
const dir = (home: string): string => join(home, "resume");
const NONCE = /^[0-9a-f]{24}$/;
const HANDLE = /^rs1:([0-9a-f]{24}):([0-9a-f]{20})$/;

/** Explicitly ON (`opengate sealed enable`): what Claude Code, Codex and the MCP proxy need before anything is parked or sealed. */
export const resumeEnabled = (home: string): boolean => existsSync(join(dir(home), "enabled"));

/**
 * Three states, two marker files: `enabled` (the operator said on), `disabled` (the operator said off), neither = the
 * default. The default is ON for Hermes only: its ask never waits, so without the seal an approved call has to be
 * reproduced by the agent from memory. An explicit `disabled` wins over everything.
 */
export type ResumeSetting = "on" | "off" | "default";
export function resumeSetting(home: string): ResumeSetting {
  if (existsSync(join(dir(home), "disabled"))) return "off";
  return resumeEnabled(home) ? "on" : "default";
}
/** Does an ask of this harness get sealed? `on` → every harness; `default` → Hermes only; `off` → none. */
export function resumeEnabledFor(home: string, harness: string | undefined): boolean {
  const s = resumeSetting(home);
  return s === "on" || (s === "default" && harness === "hermes");
}
export function setResumeEnabled(home: string, on: boolean): void {
  mkdirSync(dir(home), { recursive: true, mode: 0o700 });
  const yes = join(dir(home), "enabled"), no = join(dir(home), "disabled");
  if (on) { rmSync(no, { force: true }); writeFileSync(yes, "1\n", { mode: 0o600 }); }
  else { rmSync(yes, { force: true }); writeFileSync(no, "1\n", { mode: 0o600 }); }
}
/** One line for `sealed status` and `doctor`. */
export function resumeSettingLine(home: string): string {
  const s = resumeSetting(home);
  return s === "on" ? "ON for every harness (opengate sealed enable)"
    : s === "off" ? "OFF (opengate sealed disable): no ask is sealed; \"Onayla ve çalıştır\" and `opengate sealed run` have nothing to run"
    : "default: ON for Hermes, off for Claude Code / Codex / the MCP proxy (opengate sealed enable turns those on, opengate sealed disable turns all off)";
}

const key = (home: string): Buffer => createHmac("sha256", approvalSecret(home)).update("og-resume-key").digest();
const mac = (home: string, nonce: string, fingerprint: string): string =>
  createHmac("sha256", approvalSecret(home)).update(`og-resume\0${nonce}\0${fingerprint}`).digest("hex").slice(0, 20);

/**
 * Store the exact call, encrypted. Returns false (and stores nothing) when sealing is off, the call is too big or anything fails.
 * `harness` is whose ask it is: absent = only an explicit `sealed enable` seals (Claude Code, Codex, the proxy); "hermes" is
 * sealed by default.
 */
export function sealCall(home: string, nonce: string, call: ApprovalCall, ext = ".seal", harness?: string): boolean {
  try {
    if (!resumeEnabledFor(home, harness) || !NONCE.test(nonce)) return false;
    const plain = Buffer.from(JSON.stringify({ toolName: call.toolName, toolInput: call.toolInput, cwd: call.cwd }), "utf8");
    if (plain.length > MAX_SEAL_BYTES) return false;
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key(home), iv);
    c.setAAD(Buffer.from(nonce));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const body = JSON.stringify({ v: 1, iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("hex") });
    mkdirSync(dir(home), { recursive: true, mode: 0o700 });
    const f = join(dir(home), `${nonce}${ext}`);
    writeFileSync(f, body, { mode: 0o600 });
    try { chmodSync(f, 0o600); } catch { /* best effort */ }
    sweepSeals(home);
    return true;
  } catch { return false; }
}

// ── Claude Code: the sealed input comes back through the PreToolUse hook (`updatedInput`) ─────────────────────
//
// Claude Code's PreToolUse hook may return `hookSpecificOutput.updatedInput` (docs: code.claude.com/docs/en/hooks;
// the installed 2.1.321 binary carries the field and its "updatedInput failed schema" check). So when the agent
// retries an approved call, the gate hands back the input that was APPROVED, not the one the agent re-sent:
// whatever the fingerprint deliberately ignores (timeout, run_in_background, description …) cannot be changed
// between the approval and the run, and a seal that no longer matches the approved fingerprint denies the call.
const ccNonce = (home: string, fp: string): string =>
  createHmac("sha256", approvalSecret(home)).update(`og-cc-seal\0${fp}`).digest("hex").slice(0, 24);

/** Called when a Claude Code ask is recorded: store the exact call under a name only this machine's secret can derive. */
export function sealSessionCall(home: string, call: ApprovalCall): boolean {
  return sealCall(home, ccNonce(home, callFingerprint(call)), call, ".ccseal");
}

export type SessionSealResult = { kind: "none" } | { kind: "input"; input: unknown } | { kind: "tampered" };

/** Called once the retry's approval was spent. Reads and removes the seal; `tampered` = it does not describe the approved call. */
export function takeSessionSeal(home: string, call: ApprovalCall): SessionSealResult {
  try {
    if (!resumeEnabled(home)) return { kind: "none" };
    const fp = callFingerprint(call);
    const nonce = ccNonce(home, fp);
    const f = join(dir(home), `${nonce}.ccseal`);
    if (!existsSync(f)) return { kind: "none" };
    const sealed = openSeal(home, nonce, ".ccseal");
    rmSync(f, { force: true });
    if (!sealed) return { kind: "tampered" };
    // The seal must be the very call the approval was bound to (same tool, same bound input, same cwd).
    if (callFingerprint({ ...call, toolName: sealed.toolName, toolInput: sealed.toolInput, cwd: sealed.cwd }) !== fp) return { kind: "tampered" };
    return { kind: "input", input: sealed.toolInput };
  } catch { return { kind: "none" }; }
}

function openSeal(home: string, nonce: string, ext = ".seal"): ApprovalCall | null {
  try {
    const o = JSON.parse(readFileSync(join(dir(home), `${nonce}${ext}`), "utf8")) as { v: number; iv: string; tag: string; ct: string };
    const d = createDecipheriv("aes-256-gcm", key(home), Buffer.from(o.iv, "hex"));
    d.setAAD(Buffer.from(nonce));
    d.setAuthTag(Buffer.from(o.tag, "hex"));
    const p = JSON.parse(Buffer.concat([d.update(Buffer.from(o.ct, "hex")), d.final()]).toString("utf8")) as { toolName: string; toolInput: unknown; cwd: string | null };
    return { agent: "hermes", sessionId: "resume", cwd: p.cwd, toolName: p.toolName, toolInput: p.toolInput };
  } catch { return null; }
}

/** Is the exact call of this request on disk (so it can be re-asked or run from the phone)? */
export const hasSeal = (home: string, nonce: string): boolean => NONCE.test(nonce) && existsSync(join(dir(home), `${nonce}.seal`));

/**
 * "Yeniden iste" (approval-reask.ts): the re-issued request gets a new id, and the seal's AAD is the id, so the stored call
 * is opened under the old id and sealed again under the new one. The old file is removed. False = there was nothing to move
 * (sealing off, swept, damaged): the new request still works through the agent's identical retry.
 */
export function resealCall(home: string, oldNonce: string, newNonce: string, harness?: string): boolean {
  try {
    if (!NONCE.test(oldNonce) || !NONCE.test(newNonce) || !hasSeal(home, oldNonce)) return false;
    const call = openSeal(home, oldNonce);
    rmSync(join(dir(home), `${oldNonce}.seal`), { force: true });
    return call ? sealCall(home, newNonce, call, ".seal", harness) : false;
  } catch { return false; }
}

/** Seals older than their possible use window are removed: an input that cannot be redeemed has no reason to stay on disk. */
export function sweepSeals(home: string, now = Date.now()): number {
  let n = 0;
  try {
    for (const f of readdirSync(dir(home))) {
      if (!f.endsWith(".seal") && !f.endsWith(".ccseal") && !f.endsWith(".out")) continue;
      const p = join(dir(home), f);
      try { if (now - statSync(p).mtimeMs > SEAL_KEEP_MS) { rmSync(p, { force: true }); n++; } } catch { /* raced */ }
    }
  } catch { /* no dir */ }
  return n;
}

type Row = { id: number; ts: string; event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

/** Harness labels whose parked asks `sealed list|run` may redeem. `mcp-proxy` is not one: the proxy itself runs the sealed arguments. */
export const RESUMABLE_HARNESSES: readonly string[] = ["hermes", "claude-code", "codex"];

type Req = { harness: string; nonce: string; fingerprint: string; toolName: string; summary: string; cmdHash: string; expiresAt: number; useMs: number | undefined; /** Released only by the team's verdict (deferred-approval.ts): a local approve is not enough. */ teamOnly: boolean };
type NonceState = { req: Req | null; firstAnswer: { approve: boolean; at: number; via: string } | null; consumed: boolean };

function stateOf(ledger: Ledger, nonce: string, now: number): NonceState {
  const since = new Date(now - 3 * 3600_000).toISOString();
  const rows = ledger.database.prepare("SELECT id, ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalDeferredConsumed') AND payload LIKE ? ORDER BY id").all(since, `%${nonce}%`) as Row[];
  const st: NonceState = { req: null, firstAnswer: null, consumed: false };
  for (const r of rows) {
    const p = parse(r.payload);
    if (p.nonce !== nonce) continue;
    if (r.event_type === "ApprovalRequested") {
      if (typeof p.harness === "string" && RESUMABLE_HARNESSES.includes(p.harness) && typeof p.fingerprint === "string" && typeof p.expiresAt === "number") {
        st.req = { harness: p.harness, nonce, fingerprint: p.fingerprint, toolName: String(p.toolName ?? ""), summary: String(p.summary ?? ""), cmdHash: String(p.cmdHash ?? ""), expiresAt: p.expiresAt, useMs: typeof p.useMs === "number" ? p.useMs : undefined, teamOnly: p.teamOnly === true };
      }
    } else if (r.event_type === "ApprovalDecision") {
      if (!st.firstAnswer) st.firstAnswer = { approve: p.decision === "approve", at: Date.parse(r.ts), via: String(p.via ?? "") };
    } else st.consumed = true;
  }
  return st;
}

export type ResumeState = "awaiting-approval" | "ready" | "spent" | "denied" | "expired";
function classify(st: NonceState, useConfiguredMs: number, now: number): ResumeState {
  if (!st.req) return "expired";
  if (st.consumed) return "spent";
  if (!st.firstAnswer) return st.req.expiresAt > now ? "awaiting-approval" : "expired";
  if (!st.firstAnswer.approve) return "denied";
  return st.firstAnswer.at + effectiveUseMs(st.req.useMs, useConfiguredMs) > now ? "ready" : "expired";
}

/** What is sealed right now and where each stands — no handles, no inputs: safe for a read-only panel. */
export function resumeStates(ledger: Ledger, home: string, now = Date.now(), useMs = DEFERRED_USE_MS): Array<{ id8: string; tool: string; summary: string; state: ResumeState; useLeftSec: number | null }> {
  const out: Array<{ id8: string; tool: string; summary: string; state: ResumeState; useLeftSec: number | null }> = [];
  let files: string[] = [];
  try { files = readdirSync(dir(home)).filter((f) => f.endsWith(".seal")); } catch { return out; }
  for (const f of files.slice(0, 50)) {
    const nonce = f.slice(0, -5);
    if (!NONCE.test(nonce)) continue;
    const st = stateOf(ledger, nonce, now);
    const state = classify(st, useMs, now);
    const left = state === "ready" && st.req && st.firstAnswer ? Math.max(0, Math.round((st.firstAnswer.at + effectiveUseMs(st.req.useMs, useMs) - now) / 1000)) : null;
    out.push({ id8: nonce.slice(0, 8), tool: redact(st.req?.toolName ?? ""), summary: redact(st.req?.summary ?? "").slice(0, 200), state, useLeftSec: left });
  }
  return out;
}

/** Operator view: handles for the approvals that can be redeemed now. */
export function listReady(ledger: Ledger, home: string, now = Date.now(), useMs = DEFERRED_USE_MS) {
  return resumeStates(ledger, home, now, useMs).map((s) => {
    const full = readdirSync(dir(home)).find((f) => f.startsWith(s.id8) && f.endsWith(".seal"))?.slice(0, -5);
    const st = full ? stateOf(ledger, full, now) : null;
    return { ...s, harness: st?.req?.harness ?? "", handle: s.state === "ready" && full && st?.req ? `rs1:${full}:${mac(home, full, st.req.fingerprint)}` : null };
  });
}

export type Redeemed =
  | { ok: true; toolName: string; toolInput: unknown; cwd: string | null; nonce: string; harness: string }
  | { ok: false; reason: "malformed" | "bad-handle" | "unknown" | "not-approved" | "denied" | "expired" | "spent" | "tampered" | "lost-race" | "unreadable" | "mismatch"; message: string };

const no = (reason: Extract<Redeemed, { ok: false }>["reason"], message: string): Redeemed => ({ ok: false, reason, message });

/** Spend the approval and hand back the exact approved input. At most one caller ever gets `ok: true` per approval. */
export function redeem(ledger: Ledger, home: string, handle: string, opts: { now?: number; useMs?: number } = {}): Redeemed {
  const now = opts.now ?? Date.now();
  const m = HANDLE.exec(handle.trim());
  if (!m) return no("malformed", "not a resume handle");
  const nonce = m[1]!;
  const st = stateOf(ledger, nonce, now);
  if (!st.req) return no("unknown", "no such request, or it is older than the ledger window");
  const want = Buffer.from(mac(home, nonce, st.req.fingerprint)), got = Buffer.from(m[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return no("bad-handle", "the handle does not match this approval");
  return spend(ledger, home, nonce, { ...st, req: st.req }, now, opts.useMs ?? DEFERRED_USE_MS, "resume");
}

/**
 * The same spend-once redemption for a caller that has ALREADY proven it speaks for this very request: the Telegram chat
 * loop after it verified the signed "Onayla ve çalıştır" button (approval-sign.ts `signRun`) and wrote the approval. No
 * handle is involved; every other check is the one `redeem` makes — first answer is an approve, inside the use window,
 * hash intact, nobody consumed it, earliest receipt wins, sealed input re-fingerprinted against the approved fingerprint.
 */
export function redeemApproved(ledger: Ledger, home: string, nonce: string, opts: { now?: number; useMs?: number; via?: string } = {}): Redeemed {
  const now = opts.now ?? Date.now();
  if (!NONCE.test(nonce)) return no("malformed", "not a request id");
  const st = stateOf(ledger, nonce, now);
  if (!st.req) return no("unknown", "no such request, or it is older than the ledger window");
  // A team-routed ask is released by the team's verdict only (the gate ignores a local approve for it): a phone tap must not run it.
  if (st.req.teamOnly) return no("not-approved", "this ask is released only by the team's verdict; it is not run from the phone");
  return spend(ledger, home, nonce, { ...st, req: st.req }, now, opts.useMs ?? DEFERRED_USE_MS, opts.via ?? "phone-run");
}

function spend(ledger: Ledger, home: string, nonce: string, st: NonceState & { req: Req }, now: number, useMs: number, via: string): Redeemed {
  if (commandHash(st.req.toolName, st.req.summary) !== st.req.cmdHash) return no("tampered", "the stored request no longer matches its hash");
  const state = classify(st, useMs, now);
  if (state === "awaiting-approval") return no("not-approved", "not approved yet — answer it first (opengate approve " + nonce.slice(0, 8) + ")");
  if (state === "denied") return no("denied", "it was denied");
  if (state === "spent") return no("spent", "this approval was already used (by the agent's retry or an earlier resume)");
  if (state === "expired") return no("expired", "the use window ran out; ask again");
  // Spend FIRST, then read. The earliest receipt wins a race with the agent's own retry or a second resume.
  const mark = ledger.append({ agent: "opengate", sessionId: "resume", eventType: "ApprovalDeferredConsumed", toolName: st.req.toolName, cwd: null, payload: { nonce, fingerprint: st.req.fingerprint, via } });
  const first = ledger.database.prepare("SELECT id FROM events WHERE event_type = 'ApprovalDeferredConsumed' AND payload LIKE ? ORDER BY id LIMIT 1").get(`%${nonce}%`) as { id: number } | undefined;
  if (!first || first.id !== mark.id) return no("lost-race", "another consumer used this approval first");
  const call = openSeal(home, nonce);
  rmSync(join(dir(home), `${nonce}.seal`), { force: true });
  if (!call) return no("unreadable", "the sealed input is missing or damaged; the approval is spent — ask again");
  if (deferredFingerprint(call, st.req.harness) !== st.req.fingerprint) return no("mismatch", "the sealed input is not the call that was approved; refusing to run it");
  return { ok: true, toolName: call.toolName, toolInput: call.toolInput, cwd: call.cwd, nonce, harness: st.req.harness };
}

// ── MCP proxy: the proxy holds both ends of a call, so it can run the APPROVED arguments ───────────────────────
//
// An ask that no approver answered inside the proxy's deadline (or that had no approver at all) used to end there:
// a late approval was wasted and the agent had to start over. With `opengate sealed enable` the proxy files a
// deferred request (`DeferredApprovals`, harness label "mcp-proxy" — it never spends Hermes approvals, nor they its),
// seals the exact arguments, and refuses with the id. After the operator approves it (`opengate approve <id>`, the
// panel, a link) the agent's identical retry passes ONCE, and what is forwarded upstream is the sealed arguments,
// not the retry's: fields the fingerprint ignores cannot change between the approval and the run.
export const PROXY_HARNESS = "mcp-proxy";
const proxyNonce = (home: string, fp: string): string =>
  createHmac("sha256", approvalSecret(home)).update(`og-mcp-seal\0${fp}`).digest("hex").slice(0, 24);

export type ProxyResumeTake = { kind: "input"; input: unknown } | { kind: "none" } | { kind: "tampered" };

export type ProxyResume = {
  enabled(): boolean;
  /** Pending request for this exact call (same id for an identical call still pending); seals the arguments. */
  request(call: ApprovalCall, q: { summary: string; reason: string }): { nonce: string; created: boolean; expiresAt?: number };
  /** Spend one approval of this exact call. */
  consume(call: ApprovalCall): boolean;
  /** After `consume`: the sealed (approved) arguments, removed from disk. */
  take(call: ApprovalCall): ProxyResumeTake;
  pendingMs: number;
  useMs: number;
};

export function proxyResume(ledger: Ledger, home: string, windows: { pendingMs: number; useMs: number }): ProxyResume {
  const seal = (nonce: string, call: ApprovalCall): void => { void nonce; sealCall(home, proxyNonce(home, deferredFingerprint(call, PROXY_HARNESS)), call, ".ccseal"); };
  const store = new DeferredApprovals(ledger, { ...windows, harness: PROXY_HARNESS, seal });
  return {
    enabled: () => resumeEnabled(home),
    request: (call, q) => store.request(call, q),
    consume: (call) => store.consume(call),
    take: (call) => {
      try {
        const fp = deferredFingerprint(call, PROXY_HARNESS);
        const nonce = proxyNonce(home, fp);
        const f = join(dir(home), `${nonce}.ccseal`);
        if (!existsSync(f)) return { kind: "none" };
        const sealed = openSeal(home, nonce, ".ccseal");
        rmSync(f, { force: true });
        if (!sealed) return { kind: "tampered" };
        if (deferredFingerprint({ ...call, toolName: sealed.toolName, toolInput: sealed.toolInput, cwd: sealed.cwd }, PROXY_HARNESS) !== fp) return { kind: "tampered" };
        return { kind: "input", input: sealed.toolInput };
      } catch { return { kind: "none" }; }
    },
    pendingMs: store.pendingMs,
    useMs: store.useMs,
  };
}


// ── Claude Code hook + Codex: park an ask, approve it from anywhere, run it once ────────────────────────────────
//
// Claude Code's session code only works typed into the same session; Codex's ask waits for an approver inside the
// hook and a late answer is lost. With `opengate sealed enable` the gate ALSO files a deferred request for the exact
// call (harness label = the harness, so a Hermes / Claude Code / Codex approval never spends another's: the label is
// part of the fingerprint). The operator answers it wherever they are (`opengate approve <id>`, the panel, a signed
// Telegram button); the answer is the same `ApprovalDecision` every channel writes. Then EITHER the agent's identical
// retry passes once (Claude Code: with the sealed input restored via `updatedInput`) OR the operator re-runs the
// call from another terminal with `opengate sealed run <handle> --run`. One `ApprovalDeferredConsumed` receipt,
// earliest wins: never both. The parked request adds no way to allow anything — an approval still needs the
// operator's own `ApprovalDecision`; with sealing off nothing is filed.
export const PARKABLE_HARNESSES = ["claude-code", "codex"] as const;
export type ParkableHarness = typeof PARKABLE_HARNESSES[number];

export type ParkedAsks = {
  request: DeferredApprovals["request"];
  consumeNonce: DeferredApprovals["consumeNonce"];
  closeOpen(call: ApprovalCall): string[];
  /** After `consumeNonce`: the sealed (approved) input, removed from disk; `tampered` = it is not the approved call. */
  takeSeal(nonce: string, call: ApprovalCall): ProxyResumeTake;
  pendingMs: number;
  useMs: number;
};

export function parkedAsks(ledger: Ledger, home: string, harness: ParkableHarness, windows: { pendingMs: number; useMs: number }): ParkedAsks | null {
  if (!resumeEnabled(home)) return null;
  const store = new DeferredApprovals(ledger, { ...windows, harness, seal: (nonce, call) => { sealCall(home, nonce, call); } });
  return {
    request: (call, q, opts) => store.request(call, q, opts),
    consumeNonce: (call, opts) => store.consumeNonce(call, opts),
    closeOpen: (call) => {
      const closed = store.closeOpen(call);
      for (const n of closed) rmSync(join(dir(home), `${n}.seal`), { force: true });
      return closed;
    },
    takeSeal: (nonce, call) => {
      try {
        if (!NONCE.test(nonce)) return { kind: "none" };
        const f = join(dir(home), `${nonce}.seal`);
        if (!existsSync(f)) return { kind: "none" };
        const sealed = openSeal(home, nonce);
        rmSync(f, { force: true });
        if (!sealed) return { kind: "tampered" };
        if (deferredFingerprint({ ...call, toolName: sealed.toolName, toolInput: sealed.toolInput, cwd: sealed.cwd }, harness) !== deferredFingerprint(call, harness)) return { kind: "tampered" };
        return { kind: "input", input: sealed.toolInput };
      } catch { return { kind: "none" }; }
    },
    pendingMs: store.pendingMs,
    useMs: store.useMs,
  };
}
