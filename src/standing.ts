/**
 * Standing approvals — "Bir kez · 1 gün · 7 gün · Reddet".
 *
 * A standing grant is an approval for the EXACT same call that lasts a duration instead of one use. What it binds:
 * agent + tool + the byte-identical canonical bound input + cwd. It does NOT bind the session: a standing grant must
 * survive new sessions of the same agent (a sub-agent, a resumed or a next-day session), or "7 days" would be useless.
 * That is the same reach the opt-in `approvals.handoff` already gives a one-time approval, and the same limit holds:
 * a different byte of the input, another directory, another tool or another agent matches nothing and asks again.
 * (`NON_SEMANTIC_PARAMS` — `timeout`, `background`, … — are not part of the call, exactly as for a one-time approval.)
 *
 * Who can create one: only a human answer. The grant is written next to the `ApprovalDecision` of a request the gate
 * itself filed (Telegram signed button, `opengate approve <id> --for 7d`, the panel), from the fingerprint the GATE
 * recorded in that request — a caller cannot name a call, only answer one. An agent cannot approve (those verbs refuse
 * agent sessions) and so cannot mint a grant.
 *
 * State is the hash-chained ledger only (no mutable grants file to forge):
 *   StandingGrantCreated  {grant, fp, agent, tool, summary(redacted), cwd, createdAt, expiresAt, class, critical, via, nonce}
 *   StandingGrantUsed     {grant, use}            one per call a grant let through
 *   StandingGrantRevoked  {grant, by, why}
 *   StandingGrantRefused  {nonce, why}            a duration was asked for and refused (off / over the cap / unknown request)
 * No input text is stored: a SHA-256 fingerprint and the same redacted summary an approval shows.
 *
 * BLANKET ("Genel onay"): one human answer that lets EVERY ask of one agent pass for a period (default 7d, capped by
 * `approvals.standingMax`). Same ledger events with `kind:"blanket"` (fp = hash of the agent only; each pass is a
 * `StandingGrantUsed` with `kind:"blanket"` and a GateDecision with approver.via "blanket-grant"). Same people-only creation
 * (Telegram two-tap, `opengate approve --all`), same exclusions as an exact grant, plus: a (softened) built-in deny stays a
 * deny, and the classes in `approvals.blanketExclude` (default governance, destructive, database, deploy) still ask. `approvals.blanket:false` or
 * `approvals.standing:false` switches it off.
 *
 * TRUST-ALL ("Her şeye onay", `opengate trust all --for 1h|1d|1w [--critical]`): the blanket widened to EVERY agent, for a span the
 * operator picks when opening it (capped by `approvals.standingMax`). Same ledger events with `kind:"all"` (each pass is a
 * `StandingGrantUsed` with `kind:"all"` and a GateDecision with approver.via "trust-all"). People-only creation (the operator's terminal,
 * or the signed Telegram card of trust-telegram.ts). Its exclusions are fixed, not policy: the class `governance` and a (softened)
 * built-in deny NEVER pass; destructive, database and deploy asks pass only when it was opened with "critical included".
 * `approvals.blanketExclude` does not apply to it. It ends at its span, at `opengate trust off` / a revoke, and when an operator halt
 * (incident mode) is in force — the first gate call or chat-loop pass that sees the halt revokes it for good.
 *
 * Never applies to: an ask the injection taint raised, a judge escalation, a team-routed ask, a scope with `via:"none"`.
 * Policy (HOME policy only): `approvals.standing: false` turns it off (existing grants stop matching at once);
 * `approvals.standingMax` (default 7d, 1m–30d) caps the length; a lowered cap shortens existing grants too.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { incidentOn } from "./mode.ts";
import { canonical, boundInput, type ApprovalCall } from "./session-approval.ts";
import { HERMES_TOOLS } from "./adapters.ts";
import { builtinRuleLevel } from "./lease.ts";
import type { Rule } from "./policy.ts";
import { BLANKET_EXCLUDE_DEFAULT, STANDING_MAX_DEFAULT_MS, STANDING_MIN_MS, blanketEnabled, blanketExclude, parseStandingSpan, standingEnabled, standingMaxMs, standingSpanText, TRUST_CRITICAL, TRUST_NEVER } from "./approval-ttl.ts";

/** The two durations a button offers (more can be asked for on the CLI, up to the cap). */
export const BUTTON_SPANS = ["1d", "7d"] as const;

export type StandingClass = "governance" | "destructive" | "database" | "deploy" | "custom" | "elevated" | "routine";
export type StandingPolicy = { approvals?: { standing?: boolean; standingMax?: string; blanket?: boolean; blanketExclude?: string[] } };
export type GrantKind = "exact" | "blanket" | "all";

/** What "Her şeye onay" passes: never governance, never a (softened) deny; the critical classes only when it was opened with them. */
export const trustAllCovers = (klass: string, rule: Rule | null | undefined, includeCritical: boolean): boolean =>
  rule?.action !== "deny" && !TRUST_NEVER.includes(klass) && (includeCritical || !TRUST_CRITICAL.includes(klass));

/** The blanket's length: a week, or the cap when that is shorter. */
export const blanketSpanMs = (policy: StandingPolicy): number => Math.min(STANDING_MAX_DEFAULT_MS, standingMaxMs(policy));
/** The blanket "Genel onay" a buttton/CLI offers for an ask of this class (a softened built-in deny never). */
export const blanketCovers = (policy: StandingPolicy, klass: string, rule?: Rule | null): boolean =>
  blanketEnabled(policy) && rule?.action !== "deny" && !blanketExclude(policy).includes(klass);

/** What the gate attaches to a question so every channel can offer durations — and so the answer can become a grant. */
export type StandingOffer = {
  /** SHA-256 of agent + tool + canonical bound input + cwd. */
  fp: string;
  agent: string;
  cwd: string | null;
  klass: StandingClass;
  critical: boolean;
  /** Durations a button may offer under the policy's cap ("1d", "7d"); may be empty (the CLI can still ask for a shorter one). */
  spans: string[];
  /** The blanket's length ("7d") when a "Genel" button may be offered for this ask; absent = no blanket for it. */
  blanket?: string;
};

/** The part of an offer a request records (the durations on offer are policy, read again when the answer comes). */
export const standingRecord = (o: StandingOffer) => ({ fp: o.fp, agent: o.agent, cwd: o.cwd, klass: o.klass, critical: o.critical, ...(o.blanket ? { blk: true } : {}) });

const sha = (x: unknown): string => createHash("sha256").update(JSON.stringify(x)).digest("hex");

/** The identity a standing grant binds: agent, tool, exact bound input, cwd. Not the session. */
export function standingFingerprint(call: ApprovalCall): string {
  const tool = call.agent === "hermes" ? HERMES_TOOLS[call.toolName] ?? call.toolName : call.toolName;
  return sha(["standing", call.agent, tool, canonical(boundInput(call.toolInput)), call.cwd]);
}

const DB_REASONS = new Set(["Pushes a schema to a database", "UPDATE with no WHERE clause", "DELETE with no WHERE clause", "Drops or truncates a table", "Empties a Redis database", "Drops a MongoDB database or collection"]);
const DEPLOY_REASON = /^(Applies infrastructure changes|Tears down infrastructure|Publishes )/;

/**
 * The class of the rule that asked. Critical = the gate's own governance, deletes and other level-3 shipped rules, database
 * writes, deploys/publishes, and anything the gate cannot classify (an operator's own rule, a default ask): fail toward warning.
 */
export function standingClass(rule: Rule | null | undefined, policy?: Parameters<typeof builtinRuleLevel>[1]): { klass: StandingClass; critical: boolean } {
  const lv = builtinRuleLevel(rule, policy);
  if (lv === null) return { klass: "custom", critical: true };
  if (lv === "never") return { klass: "governance", critical: true };
  const reason = rule?.reason ?? "";
  if (DB_REASONS.has(reason)) return { klass: "database", critical: true };
  if (DEPLOY_REASON.test(reason)) return { klass: "deploy", critical: true };
  if (lv === 3) return { klass: "destructive", critical: true };
  return { klass: lv === 2 ? "elevated" : "routine", critical: false };
}

const CLASS_TR: Record<StandingClass, string> = {
  governance: "kapının kendi yönetimi", destructive: "silme / yıkıcı", database: "veritabanı yazımı", deploy: "dağıtım / yayın",
  custom: "sınıfı belirsiz / özel kural", elevated: "yükseltilmiş", routine: "rutin",
};

/** Turkish span label for a button or a line: 1d → "1 gün". */
export function spanLabelTr(span: string): string {
  const ms = parseStandingSpan(span);
  if (ms === null) return span;
  return ms % 86_400_000 === 0 ? `${ms / 86_400_000} gün` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} saat` : `${Math.round(ms / 60_000)} dk`;
}

/** The lines a phone message appends when durations are on offer: what they mean, plus the warning for a critical class. */
export function standingLinesTr(offer: StandingOffer | undefined): string {
  if (!offer || (!offer.spans.length && !offer.blanket)) return "";
  const lines: string[] = [];
  if (offer.spans.length) {
    const labels = offer.spans.map(spanLabelTr).join(" / ");
    lines.push(`${labels}: bu birebir çağrı (aynı ajan, araç, girdi ve dizin) o süre boyunca sormadan çalışır; iptal: opengate revoke`);
    if (offer.critical) lines.push(`⚠ kritik (${CLASS_TR[offer.klass]}): ${spanLabelTr(offer.spans[offer.spans.length - 1]!)} boyunca bu birebir komut sormadan çalışır`);
  }
  if (offer.blanket) lines.push(`Genel ${spanLabelTr(offer.blanket)}: ${offer.agent} ajanının TÜM soruları ${spanLabelTr(offer.blanket)} sormadan geçer (politikadaki hariç sınıflar — varsayılan: kapı yönetimi, silme, veritabanı, dağıtım — ve yasaklar hariç); onay iki dokunuş ister; iptal: opengate revoke --all`);
  return `\n\n${lines.join("\n")}`;
}

/** What the gate attaches to a question, or undefined when standing approvals are off. */
export function standingOfferFor(call: ApprovalCall, rule: Rule | null | undefined, policy: StandingPolicy & Parameters<typeof builtinRuleLevel>[1]): StandingOffer | undefined {
  if (!standingEnabled(policy)) return undefined;
  const cap = standingMaxMs(policy);
  const c = standingClass(rule, policy);
  return { fp: standingFingerprint(call), agent: call.agent, cwd: call.cwd, ...c, spans: BUTTON_SPANS.filter((s) => (parseStandingSpan(s) ?? Infinity) <= cap), ...(blanketCovers(policy, c.klass, rule) ? { blanket: standingSpanText(blanketSpanMs(policy)) } : {}) };
}

// ── state, read from the ledger ─────────────────────────────────────────────

export type GrantState = "active" | "expired" | "revoked" | "off";

/** Incident mode is on (mode.ts), or the mode cannot be read: blanket and trust-all grants pass nothing and none is opened. */
function wideSuspended(ledger: Ledger): boolean {
  try { return incidentOn(ledger); } catch { return true; }
}
const INCIDENT_REFUSAL = "incident mode is on (`opengate mode`) — blanket and trust-all approvals are suspended";

export type GrantView = {
  id: string; agent: string; tool: string; summary: string; cwd: string | null;
  klass: StandingClass; critical: boolean; createdAt: number;
  /** Effective end: the grant's own, or created + the policy's CURRENT cap, whichever is earlier. */
  expiresAt: number; spanMs: number; uses: number; state: GrantState; via: string; fp: string; eventId: number; kind: GrantKind;
  /** Kind "all" only: opened with "critical included" (destructive, database and deploy asks pass too). */
  includeCritical: boolean;
  /** A blanket only: the classes it did not cover WHEN IT WAS MADE (the receipt's `exclude`). Today's policy list decides; this is the record. */
  exclude?: string[];
};

const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** Every grant ever created (newest last) with its state at `now`. */
export function grantViews(ledger: Ledger, policy: StandingPolicy, now = Date.now()): GrantView[] {
  const created = ledger.ofTypeAfter("StandingGrantCreated", 0);
  if (!created.length) return [];
  const revoked = new Set<string>();
  for (const e of ledger.ofTypeAfter("StandingGrantRevoked", 0)) { const g = parse(e.payload).grant; if (typeof g === "string") revoked.add(g); }
  const firstId = Math.min(...created.map((e) => e.id));
  const uses = new Map<string, number>();
  for (const e of ledger.ofTypeAfter("StandingGrantUsed", firstId - 1)) { const g = parse(e.payload).grant; if (typeof g === "string") uses.set(g, (uses.get(g) ?? 0) + 1); }
  const cap = standingMaxMs(policy);
  const on = standingEnabled(policy);
  const blanketOn = blanketEnabled(policy);
  const out: GrantView[] = [];
  for (const e of created) {
    const p = parse(e.payload);
    const id = p.grant, fp = p.fp, createdAt = num(p.createdAt), expiresAt = num(p.expiresAt);
    if (typeof id !== "string" || typeof fp !== "string" || createdAt === null || expiresAt === null) continue;
    const end = Math.min(expiresAt, createdAt + cap);
    const kind: GrantKind = p.kind === "blanket" ? "blanket" : p.kind === "all" ? "all" : "exact";
    const state: GrantState = revoked.has(id) ? "revoked" : end <= now ? "expired" : !(kind === "exact" ? on : blanketOn) ? "off" : "active";
    out.push({
      id, fp, agent: String(p.agent ?? e.agent), tool: String(p.tool ?? ""), summary: String(p.summary ?? ""), cwd: typeof p.cwd === "string" ? p.cwd : null,
      klass: (typeof p.class === "string" ? p.class : "custom") as StandingClass, critical: p.critical !== false, createdAt, expiresAt: end,
      spanMs: expiresAt - createdAt, uses: uses.get(id) ?? 0, state, via: String(p.via ?? ""), eventId: e.id, kind, includeCritical: kind === "all" && p.includeCritical === true,
      ...(kind === "blanket" && Array.isArray(p.exclude) ? { exclude: p.exclude.filter((x): x is string => typeof x === "string") } : {}),
    });
  }
  return out;
}

export const activeGrants = (ledger: Ledger, policy: StandingPolicy, now = Date.now()): GrantView[] => grantViews(ledger, policy, now).filter((g) => g.state === "active");

// ── creating ────────────────────────────────────────────────────────────────

export type MadeGrant = { ok: true; grant: GrantView } | { ok: false; message: string };

const REQUEST_LOOKBACK_MS = 61 * 60_000;

/** The `standing` offer the GATE recorded in the request with this nonce (never a caller-supplied call). */
function requestOf(ledger: Ledger, nonce: string, now: number): { offer: StandingOffer; tool: string; summary: string; deferred: boolean } | null {
  const since = new Date(now - REQUEST_LOOKBACK_MS).toISOString();
  const rows = ledger.database
    .prepare("SELECT payload FROM events WHERE ts >= ? AND event_type = 'ApprovalRequested' ORDER BY id DESC")
    .all(since) as Array<{ payload: string | null }>;
  for (const r of rows) {
    const p = parse(r.payload);
    if (p.nonce !== nonce) continue;
    const s = p.standing as Record<string, unknown> | undefined;
    if (!s || typeof s.fp !== "string" || typeof s.agent !== "string") return null;
    return {
      offer: { fp: s.fp, agent: s.agent, cwd: typeof s.cwd === "string" ? s.cwd : null, klass: (typeof s.klass === "string" ? s.klass : "custom") as StandingClass, critical: s.critical !== false, spans: [], ...(s.blk === true ? { blanket: "7d" } : {}) },
      tool: String(p.toolName ?? ""), summary: String(p.summary ?? ""), deferred: p.deferred === true,
    };
  }
  return null;
}

/**
 * Turn the approval of request `nonce` into a standing grant of `forMs`. Call it right after the human's `ApprovalDecision`.
 * Refused (with a receipt, and a message the answering surface can show) when standing approvals are off, the duration is over
 * the cap or under a minute, or the request carries no gate-recorded fingerprint (SMTP/web-link asks, older requests).
 * The approval itself stands either way: a refused grant leaves the ordinary one-time approval.
 */
export function grantFromRequest(ledger: Ledger, nonce: string, forMs: number, a: { via: string; policy: StandingPolicy; now?: number }): MadeGrant {
  const now = a.now ?? Date.now();
  const refuse = (why: string, message: string): MadeGrant => {
    try { ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRefused", payload: { nonce, why, forMs } }); } catch { /* a receipt that cannot be written never changes the answer */ }
    return { ok: false, message };
  };
  if (!standingEnabled(a.policy)) return refuse("off", "standing approvals are switched off (approvals.standing: false) — approved once instead");
  const cap = standingMaxMs(a.policy);
  if (!Number.isFinite(forMs) || forMs < STANDING_MIN_MS) return refuse("too-short", "a standing approval must last at least 1m — approved once instead");
  if (forMs > cap) return refuse("over-cap", `${standingSpanText(forMs)} is over the policy cap of ${standingSpanText(cap)} (approvals.standingMax) — approved once instead`);
  const req = requestOf(ledger, nonce, now);
  if (!req) return refuse("no-fingerprint", "this request carries no standing fingerprint (only asks from the gate's phone/CLI paths can become standing) — approved once instead");
  // A newer grant for the same call replaces the older one: one live grant per call, one list line, one revoke.
  for (const g of activeGrants(ledger, a.policy, now)) {
    if (g.fp === req.offer.fp) ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRevoked", payload: { grant: g.id, by: a.via, why: "replaced by a newer grant for the same call" } });
  }
  const id = randomBytes(4).toString("hex");
  const ev = ledger.append({
    agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantCreated", toolName: req.tool,
    payload: {
      grant: id, fp: req.offer.fp, agent: req.offer.agent, tool: req.tool, summary: redact(req.summary).slice(0, 300), cwd: req.offer.cwd,
      createdAt: now, expiresAt: now + forMs, span: standingSpanText(forMs), class: req.offer.klass, critical: req.offer.critical, via: a.via, nonce,
    },
  });
  // A parked/deferred ask (Hermes, sealed resume) is answered "later, then the identical retry passes once": that one-time approval
  // has become this grant, so it is marked spent — otherwise it would outlive a revoke for its use window, or pass a call the
  // grant (which also binds the agent) does not cover.
  if (req.deferred) {
    try { ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDeferredConsumed", toolName: req.tool, cwd: null, payload: { nonce, fingerprint: req.offer.fp, via: "standing-grant", grant: id } }); } catch { /* the grant stands; a leftover one-time approval only expires with its window */ }
  }
  const g = grantViews(ledger, a.policy, now).find((v) => v.eventId === ev.id);
  return g ? { ok: true, grant: g } : { ok: false, message: "the grant could not be read back" };
}

// ── creating a blanket ─────────────────────────────────────────────────────

const AGENT_NAME = /^[A-Za-z0-9][\w.:@-]{0,63}$/;

/**
 * Make a blanket grant for `agent` that lasts `forMs`. Only a human surface calls this: the Telegram confirm button
 * (`blanketFromRequest`) and `opengate approve --all` (operator terminal). Refused, with a receipt, when blankets or standing
 * approvals are off, the length is under a minute or over `approvals.standingMax`, or the agent name is not a plain name.
 * A newer blanket for the same agent replaces the older one. Refused while incident mode is on.
 */
export function createBlanket(ledger: Ledger, a: { agent: string; forMs: number; via: string; policy: StandingPolicy; now?: number; nonce?: string }): MadeGrant {
  const now = a.now ?? Date.now();
  const refuse = (why: string, message: string): MadeGrant => {
    try { ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRefused", payload: { kind: "blanket", ...(a.nonce ? { nonce: a.nonce } : {}), agent: a.agent.slice(0, 64), why, forMs: a.forMs } }); } catch { /* a receipt that cannot be written never changes the answer */ }
    return { ok: false, message };
  };
  if (wideSuspended(ledger)) return refuse("incident", `${INCIDENT_REFUSAL}; no blanket was made`);
  if (!standingEnabled(a.policy)) return refuse("off", "standing approvals are switched off (approvals.standing: false) — no blanket was made");
  if (!blanketEnabled(a.policy)) return refuse("off", "the blanket approval is switched off (approvals.blanket: false) — none was made");
  const cap = standingMaxMs(a.policy);
  if (!Number.isFinite(a.forMs) || a.forMs < STANDING_MIN_MS) return refuse("too-short", "a blanket approval must last at least 1m — none was made");
  if (a.forMs > cap) return refuse("over-cap", `${standingSpanText(a.forMs)} is over the policy cap of ${standingSpanText(cap)} (approvals.standingMax) — none was made`);
  if (!AGENT_NAME.test(a.agent)) return refuse("bad-agent", `"${a.agent.slice(0, 40)}" is not an agent name — none was made`);
  for (const g of activeGrants(ledger, a.policy, now)) {
    if (g.kind === "blanket" && g.agent === a.agent) ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRevoked", payload: { grant: g.id, by: a.via, why: "replaced by a newer blanket for the same agent" } });
  }
  const id = randomBytes(4).toString("hex");
  const exclude = blanketExclude(a.policy);
  const ev = ledger.append({
    agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantCreated", toolName: "*",
    payload: {
      grant: id, kind: "blanket", fp: sha(["blanket", a.agent]), agent: a.agent, tool: "*", summary: `every ask of ${a.agent} (except: ${exclude.length ? exclude.join(", ") : "nothing"})`,
      cwd: null, createdAt: now, expiresAt: now + a.forMs, span: standingSpanText(a.forMs), class: "custom", critical: true, via: a.via, exclude, ...(a.nonce ? { nonce: a.nonce } : {}),
    },
  });
  const g = grantViews(ledger, a.policy, now).find((v) => v.eventId === ev.id);
  return g ? { ok: true, grant: g } : { ok: false, message: "the blanket could not be read back" };
}

/** The agent and recorded class of the (live or answered) request with this nonce — never a caller-supplied value. */
export function blanketOfferOf(ledger: Ledger, nonce: string, policy: StandingPolicy, now = Date.now()): StandingOffer | null {
  const req = requestOf(ledger, nonce, now);
  if (!req || !req.offer.blanket) return null;
  const cap = standingMaxMs(policy);
  return { ...req.offer, spans: BUTTON_SPANS.filter((s) => (parseStandingSpan(s) ?? Infinity) <= cap), ...(blanketEnabled(policy) && standingEnabled(policy) && !blanketExclude(policy).includes(req.offer.klass) ? { blanket: standingSpanText(blanketSpanMs(policy)) } : { blanket: undefined }) } as StandingOffer;
}

/**
 * The offer a RE-ISSUED request carries on its card (approval-reask.ts): the class and agent the gate recorded in the request,
 * the durations and the blanket today's policy still allows. Undefined when standing approvals are off or the request has none.
 */
export function offerOfRequest(ledger: Ledger, nonce: string, policy: StandingPolicy, now = Date.now()): StandingOffer | undefined {
  if (!standingEnabled(policy)) return undefined;
  const req = requestOf(ledger, nonce, now);
  if (!req) return undefined;
  const cap = standingMaxMs(policy);
  const { blanket: offered, ...base } = req.offer;
  return { ...base, spans: BUTTON_SPANS.filter((s) => (parseStandingSpan(s) ?? Infinity) <= cap), ...(offered && blanketEnabled(policy) && !blanketExclude(policy).includes(base.klass) ? { blanket: standingSpanText(blanketSpanMs(policy)) } : {}) };
}

/** The agent a waiting ask belongs to, as the gate recorded it (null when the request carries none). */
export const requestAgent = (ledger: Ledger, nonce: string, now = Date.now()): string | null => requestOf(ledger, nonce, now)?.offer.agent ?? null;

/** The confirm tap of "Genel": the blanket for the agent of request `nonce`. The ask must have offered one (it carries `blk`). */
export function blanketFromRequest(ledger: Ledger, nonce: string, a: { via: string; policy: StandingPolicy; now?: number }): MadeGrant {
  const now = a.now ?? Date.now();
  const offer = blanketOfferOf(ledger, nonce, a.policy, now);
  if (!offer?.blanket) {
    try { ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRefused", payload: { kind: "blanket", nonce, why: "not-offered", forMs: 0 } }); } catch { /* receipt only */ }
    return { ok: false, message: "this ask did not offer a blanket approval (off, a class it never covers, or an older request) — approved once instead" };
  }
  const made = createBlanket(ledger, { agent: offer.agent, forMs: blanketSpanMs(a.policy), via: a.via, policy: a.policy, now, nonce });
  if (made.ok) {
    // Same as an exact grant: a parked/deferred ask answered now is "later, then the identical retry passes once"; the blanket
    // covers that retry (and is receipted as such), so the one-time approval is spent.
    const req = requestOf(ledger, nonce, now);
    if (req?.deferred) {
      try { ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDeferredConsumed", toolName: req.tool, cwd: null, payload: { nonce, fingerprint: req.offer.fp, via: "blanket-grant", grant: made.grant.id } }); } catch { /* the grant stands */ }
    }
  }
  return made;
}

// ── using ───────────────────────────────────────────────────────────────────

export type StandingUse = { grant: string; uses: number; expiresAt: number; klass: StandingClass; critical: boolean; span: string; kind: GrantKind };

/** Spend one use of the live grant for exactly this call, or null. Writes the `StandingGrantUsed` receipt. */
export function useGrant(ledger: Ledger, call: ApprovalCall, policy: StandingPolicy, now = Date.now()): StandingUse | null {
  if (!standingEnabled(policy)) return null;
  const fp = standingFingerprint(call);
  const g = activeGrants(ledger, policy, now).filter((v) => v.kind === "exact" && v.fp === fp).at(-1);
  if (!g) return null;
  return spend(ledger, call, g);
}

function spend(ledger: Ledger, call: ApprovalCall, g: GrantView, /** Kind "all": the class of the ASK that passed (the grant itself has none), so the receipt and the hourly digest can say what went through. */ ask?: { klass: StandingClass; critical: boolean }): StandingUse {
  const klass = ask?.klass ?? g.klass, critical = ask?.critical ?? g.critical;
  const mine = ledger.append({ agent: call.agent, sessionId: call.sessionId, eventType: "StandingGrantUsed", toolName: call.toolName, payload: { grant: g.id, use: g.uses + 1, kind: g.kind, class: klass, critical, expiresAt: g.expiresAt } });
  // The use count is the number of receipts up to and including this one, so two racing calls still number 1, 2.
  const n = ledger.ofTypeAfter("StandingGrantUsed", g.eventId).filter((e) => e.id <= mine.id && parse(e.payload).grant === g.id).length;
  return { grant: g.id, uses: n, expiresAt: g.expiresAt, klass, critical, span: standingSpanText(g.spanMs), kind: g.kind };
}

/** Spend one use of the agent's live BLANKET for this ask, or null. The ask's own rule decides whether a blanket covers it. */
export function useBlanket(ledger: Ledger, call: ApprovalCall, rule: Rule | null | undefined, policy: StandingPolicy & Parameters<typeof builtinRuleLevel>[1], now = Date.now()): StandingUse | null {
  if (!blanketEnabled(policy) || !standingEnabled(policy)) return null;
  const klass = standingClass(rule, policy).klass;
  if (!blanketCovers(policy, klass, rule)) {
    if (rule?.action !== "deny") noteNarrowed(ledger, call.agent, klass, policy, now);
    return null;
  }
  const g = activeGrants(ledger, policy, now).filter((v) => v.kind === "blanket" && v.agent === call.agent).at(-1);
  return g ? spend(ledger, call, g) : null;
}

/**
 * The migration receipt. A blanket records the classes it did not cover when it was made; the list that DECIDES is today's
 * (`approvals.blanketExclude`, or the default — which grew from governance to governance + destructive + database + deploy).
 * The first time a live blanket does not pass an ask it would have passed under its own recorded list, one
 * `BlanketScopeNarrowed` receipt is written for that grant: which grant, the list it was made with, the list now, the class
 * that asked. Once per grant; never changes the answer (the ask still asks); a receipt that cannot be written is dropped.
 */
function noteNarrowed(ledger: Ledger, agent: string, klass: string, policy: StandingPolicy, now: number): void {
  try {
    const g = activeGrants(ledger, policy, now).filter((v) => v.kind === "blanket" && v.agent === agent).at(-1);
    if (!g || !g.exclude || g.exclude.includes(klass)) return;
    if (ledger.ofTypeAfter("BlanketScopeNarrowed", g.eventId).some((e) => parse(e.payload).grant === g.id)) return;
    const today = blanketExclude(policy);
    const granted = g.exclude;
    ledger.append({
      agent: "opengate", sessionId: "gate", eventType: "BlanketScopeNarrowed",
      payload: { grant: g.id, agent: g.agent, klass, grantedExclude: granted, exclude: today, added: today.filter((c) => !granted.includes(c)), source: Array.isArray(policy.approvals?.blanketExclude) ? "policy" : "default" },
    });
  } catch { /* a receipt only */ }
}

/** The classes today's list keeps asking that this blanket passed when it was made (empty when none, or when the grant has no record). */
export function narrowedSince(g: GrantView, policy: StandingPolicy): string[] {
  const granted = g.exclude;
  return granted ? blanketExclude(policy).filter((c) => !granted.includes(c)) : [];
}

// ── "Her şeye onay": trust all ──────────────────────────────────────────────

const TRUST_SUMMARY = (critical: boolean): string =>
  `every ask of every agent (never: ${TRUST_NEVER.join(", ")}, built-in denies; ${TRUST_CRITICAL.join(", ")}: ${critical ? "INCLUDED" : "still ask"})`;

/**
 * Open "Her şeye onay" for `forMs`. Only a human surface calls this: `opengate trust all` in the operator's terminal (trust-cmd.ts
 * refuses every other actor first) and the signed Telegram card (trust-telegram.ts). Refused, with a receipt, when the blanket or
 * standing approvals are off, or the span is under a minute or over `approvals.standingMax`. A newer one replaces the older.
 */
export function createTrustAll(ledger: Ledger, a: { forMs: number; critical: boolean; via: string; policy: StandingPolicy; now?: number; nonce?: string; /** An operator halt (incident mode) is in force: nothing is opened. */ halted?: boolean }): MadeGrant {
  const now = a.now ?? Date.now();
  const refuse = (why: string, message: string): MadeGrant => {
    try { ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRefused", payload: { kind: "all", ...(a.nonce ? { nonce: a.nonce } : {}), why, forMs: a.forMs, includeCritical: a.critical } }); } catch { /* a receipt that cannot be written never changes the answer */ }
    return { ok: false, message };
  };
  if (a.halted) return refuse("halted", "the gate is halted (incident mode) — trust-all cannot be opened until `opengate resume`");
  if (wideSuspended(ledger)) return refuse("incident", `${INCIDENT_REFUSAL}; trust-all was not opened`);
  if (!standingEnabled(a.policy)) return refuse("off", "standing approvals are switched off (approvals.standing: false) — trust-all was not opened");
  if (!blanketEnabled(a.policy)) return refuse("off", "the blanket approval is switched off (approvals.blanket: false), and trust-all with it — not opened");
  const cap = standingMaxMs(a.policy);
  if (!Number.isFinite(a.forMs) || a.forMs < STANDING_MIN_MS) return refuse("too-short", "trust-all must last at least 1m — not opened");
  if (a.forMs > cap) return refuse("over-cap", `${standingSpanText(a.forMs)} is over the policy cap of ${standingSpanText(cap)} (approvals.standingMax) — trust-all was not opened`);
  for (const g of grantViews(ledger, a.policy, now)) {
    if (g.kind === "all" && g.state === "active") ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantRevoked", payload: { grant: g.id, kind: "all", by: a.via, why: "replaced by a newer trust-all" } });
  }
  const id = randomBytes(4).toString("hex");
  const ev = ledger.append({
    agent: "opengate", sessionId: `${a.via}-approval`, eventType: "StandingGrantCreated", toolName: "*",
    payload: {
      grant: id, kind: "all", fp: sha(["all"]), agent: "*", tool: "*", summary: TRUST_SUMMARY(a.critical), cwd: null, createdAt: now, expiresAt: now + a.forMs,
      span: standingSpanText(a.forMs), class: "custom", critical: true, includeCritical: a.critical, via: a.via, never: [...TRUST_NEVER], ...(a.critical ? {} : { exclude: [...TRUST_CRITICAL] }), ...(a.nonce ? { nonce: a.nonce } : {}),
    },
  });
  const g = grantViews(ledger, a.policy, now).find((v) => v.eventId === ev.id);
  return g ? { ok: true, grant: g } : { ok: false, message: "the trust-all grant could not be read back" };
}

/** The live trust-all grant, or null. */
export const trustAllActive = (ledger: Ledger, policy: StandingPolicy, now = Date.now()): GrantView | null =>
  activeGrants(ledger, policy, now).filter((g) => g.kind === "all").at(-1) ?? null;

/** End every live (or policy-suspended) trust-all grant now: `trust off`, the phone's "Kapat", incident mode. Returns what it ended. */
export function endTrustAll(ledger: Ledger, policy: StandingPolicy, a: { by: string; why: string; now?: number; /** End only this grant (a phone button names one). */ only?: string }): GrantView[] {
  const hit = grantViews(ledger, policy, a.now ?? Date.now()).filter((g) => g.kind === "all" && (g.state === "active" || g.state === "off") && (a.only === undefined || g.id === a.only));
  for (const g of hit) ledger.append({ agent: "opengate", sessionId: `${a.by}-revoke`, eventType: "StandingGrantRevoked", payload: { grant: g.id, kind: "all", by: a.by, why: a.why } });
  return hit;
}

/** Why an operator halt ended it. The grant is revoked, so it does not come back at `opengate resume`. */
export const INCIDENT_WHY = "incident mode (operator halt)";

/** Spend one use of the live trust-all grant for this ask, or null. The ask's own rule decides whether it is covered. */
export function useTrustAll(ledger: Ledger, call: ApprovalCall, rule: Rule | null | undefined, policy: StandingPolicy & Parameters<typeof builtinRuleLevel>[1], now = Date.now()): StandingUse | null {
  if (!blanketEnabled(policy) || !standingEnabled(policy)) return null;
  const g = trustAllActive(ledger, policy, now);
  if (!g) return null;
  const c = standingClass(rule, policy);
  if (!trustAllCovers(c.klass, rule, g.includeCritical)) return null;
  return spend(ledger, call, g, c);
}

/**
 * The seam gate.ts uses: `offer` for the question, `use` before any approver is asked, `incident` when an operator halt is in
 * force (it ends "Her şeye onay" on the spot; cheap when none was ever opened).
 */
export function standingFor(ledger: Ledger, policy: StandingPolicy & Parameters<typeof builtinRuleLevel>[1]): { offer(call: ApprovalCall, rule: Rule | null): StandingOffer | undefined; use(call: ApprovalCall, now: number, rule?: Rule | null): StandingUse | null; incident(now: number): void } {
  return {
    offer: (call, rule) => standingOfferFor(call, rule, policy),
    // Incident mode (mode.ts) suspends the wide grants: only a grant for this exact call passes. An unreadable mode is an incident.
    use: (call, now, rule) => useGrant(ledger, call, policy, now) ?? (wideSuspended(ledger) ? null : useBlanket(ledger, call, rule, policy, now) ?? useTrustAll(ledger, call, rule, policy, now)),
    incident: (now) => { endTrustAll(ledger, policy, { by: "gate", why: INCIDENT_WHY, now }); },
  };
}

// ── revoking ────────────────────────────────────────────────────────────────

export function revokeGrants(ledger: Ledger, policy: StandingPolicy, which: string | "all", by: string, now = Date.now()): { ok: boolean; message: string; revoked: string[] } {
  const live = grantViews(ledger, policy, now).filter((g) => g.state === "active" || g.state === "off");
  let hit: GrantView[];
  if (which === "all") hit = live;
  else {
    const want = which.trim().toLowerCase();
    if (!/^[0-9a-f]{4,16}$/.test(want)) return { ok: false, message: `give a grant id from \`opengate grants\` (at least 4 hex characters), or --all`, revoked: [] };
    hit = live.filter((g) => g.id.startsWith(want));
    if (hit.length > 1) return { ok: false, message: `${want} matches more than one grant — give more of it`, revoked: [] };
    if (!hit.length) return { ok: false, message: `no active grant ${want} (opengate grants --all shows ended ones)`, revoked: [] };
  }
  for (const g of hit) ledger.append({ agent: "opengate", sessionId: `${by}-revoke`, eventType: "StandingGrantRevoked", payload: { grant: g.id, by, why: which === "all" ? "revoke --all" : "revoke" } });
  return { ok: true, message: hit.length ? `revoked ${hit.length} standing grant${hit.length === 1 ? "" : "s"}: ${hit.map((g) => g.id).join(", ")}` : "no active standing grants", revoked: hit.map((g) => g.id) };
}

// ── text for the CLI / doctor ───────────────────────────────────────────────

const clock = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const left = (ms: number): string => (ms >= 86_400_000 ? `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h` : ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m` : `${Math.max(1, Math.round(ms / 60_000))}m`);

/** One line per grant for `opengate grants`. The summary was redacted when the grant was written. */
export function grantLine(g: GrantView, now = Date.now(), policy?: StandingPolicy): string {
  if (g.kind === "all") {
    const st = g.state === "active" ? `expires ${clock(g.expiresAt)} (in ${left(g.expiresAt - now)})` : g.state === "off" ? "SUSPENDED (approvals.blanket / approvals.standing is false)" : g.state === "revoked" ? "ended early" : `expired ${clock(g.expiresAt)}`;
    return `${g.id}  TRUST-ALL  ${TRUST_SUMMARY(g.includeCritical)}  ⚠ ${st}  uses ${g.uses}`;
  }
  if (g.kind === "blanket") {
    const ex = blanketExclude(policy ?? {});
    const st = g.state === "active" ? `expires ${clock(g.expiresAt)} (in ${left(g.expiresAt - now)})` : g.state === "off" ? "SUSPENDED (approvals.blanket / approvals.standing is false)" : g.state === "revoked" ? "revoked" : `expired ${clock(g.expiresAt)}`;
    return `${g.id}  BLANKET  ${g.agent}  every ask (except: ${ex.length ? ex.join(", ") : "nothing"})  ⚠ ${st}  uses ${g.uses}`;
  }
  const sum = redact(g.summary).replace(/\s+/g, " ").trim().slice(0, 100);
  const status = g.state === "active" ? `expires ${clock(g.expiresAt)} (in ${left(g.expiresAt - now)})` : g.state === "off" ? "SUSPENDED (approvals.standing is false)" : g.state === "revoked" ? "revoked" : `expired ${clock(g.expiresAt)}`;
  return `${g.id}  ${g.agent}  ${sum}  cwd ${g.cwd ?? "-"}  ${g.critical ? `⚠ ${g.klass}  ` : ""}${status}  uses ${g.uses}`;
}

/** doctor: what a blanket ("Genel onay") never covers under this policy — the effective list, and whether it is the default or the operator's. */
export function blanketScopeLine(policy: StandingPolicy): string {
  if (!blanketEnabled(policy)) return `blanket ("Genel onay") OFF (policy approvals.${standingEnabled(policy) ? "blanket" : "standing"}: false)`;
  const ex = blanketExclude(policy);
  const own = Array.isArray(policy.approvals?.blanketExclude);
  const missing = BLANKET_EXCLUDE_DEFAULT.filter((c) => !ex.includes(c));
  return `blanket ("Genel onay") never covers: ${ex.length ? ex.join(", ") : "NOTHING"} (${own ? "policy approvals.blanketExclude" : "the default"})${own && missing.length ? ` — wider than the default: a blanket WOULD pass ${missing.join(", ")} asks` : ""}; those classes still ask under a blanket`;
}

export function doctorLine(ledger: Ledger | null, policy: StandingPolicy, now = Date.now()): { ok: boolean; detail: string } {
  if (!standingEnabled(policy)) {
    const n = (ledger ? grantViews(ledger, policy, now) : []).filter((g) => g.state === "off").length;
    return { ok: true, detail: `OFF (policy approvals.standing: false)${n ? ` — ${n} grant${n === 1 ? "" : "s"} suspended, not matching` : ""}` };
  }
  const act = (ledger ? activeGrants(ledger, policy, now) : []).filter((g) => g.kind === "exact");
  const crit = act.filter((g) => g.critical).length;
  return { ok: true, detail: `${act.length} active grant${act.length === 1 ? "" : "s"}${crit ? ` (${crit} in a critical class)` : ""}; cap ${standingSpanText(standingMaxMs(policy))} (policy approvals.standingMax) — each use is a StandingGrantUsed receipt; \`opengate grants\` lists, \`opengate revoke <id>|--all\` ends them; ${blanketScopeLine(policy)}` };
}

/** doctor: an active blanket is a standing loosening of the whole gate for one agent — always worth a WARN (`ok:false`). Null when none. */
export function blanketDoctorLine(ledger: Ledger | null, policy: StandingPolicy, now = Date.now()): { ok: boolean; detail: string; fix: string } | null {
  if (!ledger) return null;
  const act = activeGrants(ledger, policy, now).filter((g) => g.kind === "blanket");
  if (!act.length) return null;
  const ex = blanketExclude(policy);
  return {
    ok: false,
    detail: `WARN — BLANKET approval active: ${act.map((g) => `${g.agent} until ${clock(g.expiresAt)} (in ${left(g.expiresAt - now)}, ${g.uses} use${g.uses === 1 ? "" : "s"}, id ${g.id}${narrowedSince(g, policy).length ? `; made when a blanket also passed ${narrowedSince(g, policy).join(", ")} asks — those ask now (BlanketScopeNarrowed receipt at the first one)` : ""})`).join("; ")} — every ask of that agent passes unasked${ex.length ? ` except ${ex.join(", ")}` : " (nothing excluded)"}; denies still deny`,
    fix: "opengate revoke --all   (or opengate revoke <id>)",
  };
}

/** One sentence for `trust status`, doctor and the MCP status: what is open, until when, what it never passes. Null when not open. */
export function trustLine(g: GrantView | null, now = Date.now()): string | null {
  if (!g) return null;
  return `TRUST-ALL ("Her şeye onay") is ON until ${clock(g.expiresAt)} (in ${left(g.expiresAt - now)}; opened for ${standingSpanText(g.spanMs)} via ${g.via || "?"}; ${g.uses} pass${g.uses === 1 ? "" : "es"}; id ${g.id}) — every ask of every agent passes unasked; ${TRUST_CRITICAL.join(", ")}: ${g.includeCritical ? "INCLUDED (critical)" : "still ask"}; never: ${TRUST_NEVER.join(", ")} and built-in denies`;
}

/** The short form for a status line (`opengate statusline`): "⚠ TRUST-ALL 42m left" (+CRITICAL). Null when not open. */
export function trustStatusLine(g: GrantView | null, now = Date.now()): string | null {
  return g ? `⚠ TRUST-ALL${g.includeCritical ? " +CRITICAL" : ""} ${left(g.expiresAt - now)} left` : null;
}

/** doctor: an open trust-all is the widest loosening the gate has — always a WARN (`ok:false`). Null when not open. */
export function trustDoctorLine(ledger: Ledger | null, policy: StandingPolicy, now = Date.now()): { ok: boolean; detail: string; fix: string } | null {
  const line = ledger ? trustLine(trustAllActive(ledger, policy, now), now) : null;
  return line ? { ok: false, detail: `WARN — ${line}`, fix: "opengate trust off" } : null;
}
