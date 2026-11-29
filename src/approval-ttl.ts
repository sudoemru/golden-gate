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
 * starts when the operator approves, this one starts when the agent asks. Default 10 minutes (deferred-approval.ts);
 * a request nobody answered by then is expired and the agent must ask again — the field report of 07.11, where two
 * requests "expired in 10 minutes although approvals.ttl was 30m", was this window, not the ttl.
 */
export const APPROVAL_PENDING_DEFAULT_MS = 10 * 60 * 1000;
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

/** The normalised policy value (`{ttl:"2m"}`, `{pending:"20m"}`), or undefined when the file has no usable key. */
export function sanitizeApprovals(raw: unknown): { ttl?: string; pending?: string; handoff?: true; panel?: true } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const ttl = parseApprovalTtl(o.ttl);
  const pending = parseApprovalPending(o.pending);
  // Only the literal boolean `true` turns hand-off on; "yes", 1, "true" are ignored (off): a typo never loosens the gate.
  const handoff = o.handoff === true;
  const panel = o.panel === true; // same rule: only the literal `true` opens the web panel's approve path
  if (ttl === null && pending === null && !handoff && !panel) return undefined;
  return { ...(ttl === null ? {} : { ttl: spanText(ttl) }), ...(pending === null ? {} : { pending: spanText(pending) }), ...(handoff ? { handoff: true as const } : {}), ...(panel ? { panel: true as const } : {}) };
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
  const { ttl, pending, handoff, panel } = raw as Record<string, unknown>;
  const out: string[] = [];
  if (panel !== undefined && panel !== true && panel !== false) out.push(`"approvals.panel" ${String(JSON.stringify(panel)).slice(0, 30)} is not true/false — ignored (panel approvals stay off)`);
  if (handoff !== undefined && handoff !== true && handoff !== false) out.push(`"approvals.handoff" ${String(JSON.stringify(handoff)).slice(0, 30)} is not true/false — ignored (hand-off stays off)`);
  if (ttl !== undefined && parseApprovalTtl(ttl) === null) out.push(`"approvals.ttl" ${String(JSON.stringify(ttl)).slice(0, 30)} is not 30s–30m (like "5m" or "90s") — ignored (the 2-minute default applies)`);
  if (pending !== undefined && parseApprovalPending(pending) === null) out.push(`"approvals.pending" ${String(JSON.stringify(pending)).slice(0, 30)} is not 30s–60m (like "20m") — ignored (the 10-minute default applies)`);
  return out.length ? out.join("; ") : null;
}
