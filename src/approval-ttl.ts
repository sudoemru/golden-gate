/**
 * `approvals.ttl` — how long an approved call stays usable (phone approvals).
 *
 * The operator who answers from a phone needs minutes, not seconds, between "approve" and the agent's
 * retry. The default stays 2 minutes. The knob lives in the HOME policy only (a project policy can only
 * tighten the gate, ADR-005, and a longer window is a loosening), so changing it is a policy-file edit —
 * which the gate itself treats as governance (an ask) and which leaves a PolicyChanged receipt.
 *
 * It never widens WHAT is approved: the approval still binds to the exact call (tool + input + session +
 * cwd fingerprint) and is spent on first use. It only widens WHEN that one call may run.
 */

/** Default: unchanged from before the knob existed. */
export const APPROVAL_TTL_DEFAULT_MS = 2 * 60 * 1000;
export const APPROVAL_TTL_MIN_MS = 30 * 1000;
export const APPROVAL_TTL_MAX_MS = 30 * 60 * 1000;

/**
 * `approvals.pending`: how long a Hermes (deferred) request stays ANSWERABLE. A different lifetime from `ttl`: the ttl
 * starts when the operator approves, this one starts when the agent asks. Default 30 minutes (10 until 0.9.0-beta.34:
 * measured over 30 days, 47 of 325 requests — 14.5% — ran out unanswered at the 10-minute wall while the p90 answer took
 * 234 s). A request nobody answered by then is expired; the phone message then offers "Yeniden iste" (approval-reask.ts).
 * The field report of 07.11, where two requests "expired in 10 minutes although approvals.ttl was 30m", was this window,
 * not the ttl.
 */
export const APPROVAL_PENDING_DEFAULT_MS = 30 * 60 * 1000;
export const APPROVAL_PENDING_MIN_MS = 30 * 1000;
export const APPROVAL_PENDING_MAX_MS = 60 * 60 * 1000;

/**
 * "90s", "5m", "30m" or a bare number of seconds. Anything else — out of range, fractional, negative,
 * a sentence — is `null`: the caller keeps the default. A typo can therefore never loosen the gate.
 */
export function parseApprovalTtl(raw: unknown): number | null {
  return parseSpan(raw, APPROVAL_TTL_MIN_MS, APPROVAL_TTL_MAX_MS);
}

/** Same grammar as the ttl, bounded 30s–60m. */
export function parseApprovalPending(raw: unknown): number | null {
  return parseSpan(raw, APPROVAL_PENDING_MIN_MS, APPROVAL_PENDING_MAX_MS);
}

function parseSpan(raw: unknown, minMs: number, maxMs: number): number | null {
  let seconds: number;
  if (typeof raw === "number") seconds = raw;
  else if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    const unit = s.endsWith("m") ? 60 : s.endsWith("s") ? 1 : s.length > 0 && !Number.isNaN(Number(s)) ? 1 : 0;
    if (unit === 0) return null;
    const digits = unit === 1 && !s.endsWith("s") ? s : s.slice(0, -1).trim();
    if (digits.length === 0 || digits.length > 5 || [...digits].some((c) => c < "0" || c > "9")) return null;
    seconds = Number(digits) * unit;
  } else return null;
  if (!Number.isInteger(seconds)) return null;
  const ms = seconds * 1000;
  return ms >= minMs && ms <= maxMs ? ms : null;
}

const spanText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`);

/**
 * `approvals.standing` / `approvals.standingMax`: standing approvals (standing.ts), a grant for the EXACT same call that lasts a
 * duration instead of one use. Default ON with a 7-day cap; `standing: false` switches the whole feature off (existing grants
 * stop matching at once). `standingMax` is bounded 1m–30d: a value outside it is ignored (the 7-day default applies), so a typo
 * can never raise the cap.
 */
export const STANDING_MAX_DEFAULT_MS = 7 * 86_400_000;
export const STANDING_MIN_MS = 60_000;
export const STANDING_HARD_MAX_MS = 30 * 86_400_000;

/** "90m", "12h", "7d" (whole numbers, one unit). Anything else is null. */
export function parseStandingSpan(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{1,4})\s*([mhd])\s*$/i.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "m" | "h" | "d"];
  const ms = n * unit;
  return n > 0 && ms >= STANDING_MIN_MS && ms <= STANDING_HARD_MAX_MS ? ms : null;
}

export function standingSpanText(ms: number): string {
  return ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${Math.round(ms / 60_000)}m`;
}

/** `approvals.standing` (home policy, default ON): false switches standing approvals off. Only the literal boolean `false` does. */
export function standingEnabled(policy: { approvals?: { standing?: boolean } } | undefined): boolean {
  return policy?.approvals?.standing !== false;
}

/** The longest standing grant this (home) policy allows. */
export function standingMaxMs(policy: { approvals?: { standingMax?: string } } | undefined): number {
  return parseStandingSpan(policy?.approvals?.standingMax) ?? STANDING_MAX_DEFAULT_MS;
}

/**
 * `approvals.blanket` / `approvals.blanketExclude`: the blanket standing approval ("Genel onay", standing.ts) — one human answer that
 * lets every ask of ONE agent pass for a period. Default ON, but it exists only when a person creates it. `blanket: false` switches
 * it off (an existing one stops matching at once); standing approvals off (`standing: false`) switches it off too.
 * `blanketExclude` names the classes a blanket never covers. Default ["governance", "destructive", "database", "deploy"]
 * (until 0.9.0-beta.34 only "governance": one measured blanket then passed 192 asks, about half of them critical —
 * recursive deletes, DROP/TRUNCATE, DELETE without WHERE). Those classes still ASK under a blanket; an exact standing
 * approval ("1 gün" / "7 gün" for one command) is unaffected. An operator who wants the old reach writes the list:
 * `["governance"]`, or `[]` for everything (even the gate's own governance). Unknown class names are ignored; a value that
 * is not a list keeps the default (a typo never loosens the gate).
 */
export const BLANKET_CLASSES = ["governance", "destructive", "database", "deploy", "custom", "elevated", "routine"] as const;
export const BLANKET_EXCLUDE_DEFAULT: readonly string[] = ["governance", "destructive", "database", "deploy"];

export function blanketEnabled(policy: { approvals?: { standing?: boolean; blanket?: boolean } } | undefined): boolean {
  return policy?.approvals?.standing !== false && policy?.approvals?.blanket !== false;
}

/** The classes a blanket never passes. Present-and-valid list wins (even empty); anything else is the default. */
export function blanketExclude(policy: { approvals?: { blanketExclude?: unknown } } | undefined): string[] {
  const raw = policy?.approvals?.blanketExclude;
  if (!Array.isArray(raw)) return [...BLANKET_EXCLUDE_DEFAULT];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && (BLANKET_CLASSES as readonly string[]).includes(x)))];
}

/**
 * "Her şeye onay" (`opengate trust all`, standing.ts kind "all"): the blanket, widened to every agent for a span the operator
 * picks when opening it. It has no policy key of its own: it is on while the blanket is (`approvals.blanket` / `approvals.standing`),
 * capped by `approvals.standingMax`, and its exclusions are NOT configurable:
 *   - TRUST_NEVER: the gate's own governance never passes, whatever the operator chose (built-in denies never do either);
 *   - TRUST_CRITICAL: deletes, database writes and deploys still ask unless the operator opened it with "critical included".
 * `approvals.blanketExclude` does not apply to it in either direction.
 */
export const TRUST_NEVER: readonly string[] = ["governance"];
export const TRUST_CRITICAL: readonly string[] = ["destructive", "database", "deploy"];
/** The spans a phone card offers (the CLI takes any span up to the cap). */
export const TRUST_BUTTON_SPANS = ["1h", "1d", "1w"] as const;
export type TrustButtonSpan = typeof TRUST_BUTTON_SPANS[number];

/** "90m", "1h", "1d", "1w" (whole numbers, one unit; a week is 7 days). Same bounds as a standing span (1m–30d); anything else is null. */
export function parseTrustSpan(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{1,4})\s*w\s*$/i.exec(raw);
  if (!m) return parseStandingSpan(raw);
  const n = Number(m[1]);
  return n > 0 && n <= 4 ? parseStandingSpan(`${n * 7}d`) : null;
}

/** The normalised policy value (`{ttl:"2m"}`, `{pending:"20m"}`), or undefined when the file has no usable key. */
export function sanitizeApprovals(raw: unknown): { ttl?: string; pending?: string; handoff?: true; panel?: true; standing?: false; standingMax?: string; blanket?: false; blanketExclude?: string[]; phoneRun?: false } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const ttl = parseApprovalTtl(o.ttl);
  const pending = parseApprovalPending(o.pending);
  // Only the literal boolean `true` turns hand-off on; "yes", 1, "true" are ignored (off): a typo never loosens the gate.
  const handoff = o.handoff === true;
  const panel = o.panel === true; // same rule: only the literal `true` opens the web panel's approve path
  const standing = o.standing === false; // only the literal `false` turns it off; anything else keeps the default
  const standingMax = parseStandingSpan(o.standingMax);
  const blanketOff = o.blanket === false;
  const phoneRunOff = o.phoneRun === false; // "Onayla ve çalıştır" (phone-run.ts) is on by default; only the literal `false` removes the button
  const exclude = Array.isArray(o.blanketExclude) ? blanketExclude({ approvals: { blanketExclude: o.blanketExclude } }) : null;
  if (ttl === null && pending === null && !handoff && !panel && !standing && standingMax === null && !blanketOff && exclude === null && !phoneRunOff) return undefined;
  return { ...(phoneRunOff ? { phoneRun: false as const } : {}), ...(blanketOff ? { blanket: false as const } : {}), ...(exclude === null ? {} : { blanketExclude: exclude }), ...(standing ? { standing: false as const } : {}), ...(standingMax === null ? {} : { standingMax: standingSpanText(standingMax) }), ...(ttl === null ? {} : { ttl: spanText(ttl) }), ...(pending === null ? {} : { pending: spanText(pending) }), ...(handoff ? { handoff: true as const } : {}), ...(panel ? { panel: true as const } : {}) };
}

/** `approvals.handoff` (home policy, default off): may an approval given to another session of the same agent be spent here? */
export function approvalHandoff(policy: { approvals?: { handoff?: boolean } } | undefined): boolean {
  return policy?.approvals?.handoff === true;
}

/** `approvals.panel` (home policy, default off): may `opengate panel serve --approve` answer asks from the browser? */
export function approvalPanel(policy: { approvals?: { panel?: boolean } } | undefined): boolean {
  return policy?.approvals?.panel === true;
}

/** How long a deferred request stays answerable under this (home) policy. */
export function approvalPendingMs(policy: { approvals?: { pending?: string } } | undefined): number {
  return parseApprovalPending(policy?.approvals?.pending) ?? APPROVAL_PENDING_DEFAULT_MS;
}

/** Effective validity of an approved call under this (home) policy. */
export function approvalTtlMs(policy: { approvals?: { ttl?: string } } | undefined): number {
  return parseApprovalTtl(policy?.approvals?.ttl) ?? APPROVAL_TTL_DEFAULT_MS;
}

/** One readable problem for `doctor`/`policyFileProblems`, or null. */
export function approvalsProblem(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `"approvals" is not an object — ignored (the 2-minute default applies)`;
  const { ttl, pending, handoff, panel, standing, standingMax, blanket, blanketExclude: bex, phoneRun } = raw as Record<string, unknown>;
  const out: string[] = [];
  if (phoneRun !== undefined && phoneRun !== true && phoneRun !== false) out.push(`"approvals.phoneRun" ${String(JSON.stringify(phoneRun)).slice(0, 30)} is not true/false — ignored ("Onayla ve çalıştır" stays on)`);
  if (blanket !== undefined && blanket !== true && blanket !== false) out.push(`"approvals.blanket" ${String(JSON.stringify(blanket)).slice(0, 30)} is not true/false — ignored (the blanket approval stays on)`);
  if (bex !== undefined && !Array.isArray(bex)) out.push(`"approvals.blanketExclude" ${String(JSON.stringify(bex)).slice(0, 30)} is not a list of classes — ignored (the default ${JSON.stringify(BLANKET_EXCLUDE_DEFAULT)} applies)`);
  if (Array.isArray(bex)) { const bad = bex.filter((x) => typeof x !== "string" || !(BLANKET_CLASSES as readonly string[]).includes(x)); if (bad.length) out.push(`"approvals.blanketExclude" names unknown classes ${String(JSON.stringify(bad)).slice(0, 60)} — ignored (known: ${BLANKET_CLASSES.join(", ")})`); }
  if (standing !== undefined && standing !== true && standing !== false) out.push(`"approvals.standing" ${String(JSON.stringify(standing)).slice(0, 30)} is not true/false — ignored (standing approvals stay on)`);
  if (standingMax !== undefined && parseStandingSpan(standingMax) === null) out.push(`"approvals.standingMax" ${String(JSON.stringify(standingMax)).slice(0, 30)} is not 1m–30d (like "1d" or "7d") — ignored (the 7-day cap applies)`);
  if (panel !== undefined && panel !== true && panel !== false) out.push(`"approvals.panel" ${String(JSON.stringify(panel)).slice(0, 30)} is not true/false — ignored (panel approvals stay off)`);
  if (handoff !== undefined && handoff !== true && handoff !== false) out.push(`"approvals.handoff" ${String(JSON.stringify(handoff)).slice(0, 30)} is not true/false — ignored (hand-off stays off)`);
  if (ttl !== undefined && parseApprovalTtl(ttl) === null) out.push(`"approvals.ttl" ${String(JSON.stringify(ttl)).slice(0, 30)} is not 30s–30m (like "5m" or "90s") — ignored (the 2-minute default applies)`);
  if (pending !== undefined && parseApprovalPending(pending) === null) out.push(`"approvals.pending" ${String(JSON.stringify(pending)).slice(0, 30)} is not 30s–60m (like "20m") — ignored (the 30-minute default applies)`);
  return out.length ? out.join("; ") : null;
}
