/**
 * Who says yes.
 *
 * An interface, plus the only implementation v1 needs: none. When there is no
 * out-of-band approver, the gate hands `ask` back to the harness and lets it
 * show its own dialog — which is better than anything we would build, as long
 * as the harness will actually show it. It will not in every mode; see gate.ts.
 *
 * A Telegram approver is specified in the F3 plan (Task 4) for the case where
 * nobody is at the keyboard. It is deliberately not here yet: it needs a token,
 * a chat id and a network round trip, and the gate is worth shipping without it.
 */
import type { ApproverScope } from "./policy.ts";
import type { StandingOffer } from "./standing.ts";

export type Approval = { approved: boolean; via: string; detail: string };

export type Approver = {
  /** Can this approver reach a human right now? Checked before every ask. */
  available: () => boolean;
  ask: (question: { toolName: string; summary: string; reason: string; risk?: string; /** Durations the operator may answer with (standing.ts); absent = once or deny only. */ standing?: StandingOffer }) => Promise<Approval>;
};

/**
 * Built on first use, once. Building a remote approver resolves its secrets,
 * and a `vault:` reference spawns the OS keychain (~47 ms per gate call for
 * Telegram + SMTP on macOS, measured 04.10) — while most calls are allowed
 * and never ask anyone.
 */
export function lazyApprover(build: () => Approver): Approver {
  let built: Approver | undefined;
  const get = (): Approver => (built ??= build());
  return { available: () => get().available(), ask: (q) => get().ask(q) };
}

/** The default: nobody to ask out of band. */
export const noApprover: Approver = {
  available: () => false,
  ask: async () => ({ approved: false, via: "none", detail: "no approver configured" }),
};

/**
 * Used for a per-scope approver (2.43) that has nobody to ask — either
 * `via:"none"` on purpose, or a misconfigured scope (`via` names a channel
 * but `to` is missing). Unlike `noApprover`, whose `available()` is false
 * and lets gate.ts fall through to the harness's own dialog when the mode
 * permits it, this is ALWAYS available, so an `ask` in this scope resolves
 * to `deny` unconditionally — never to the operator's own terminal. A scope
 * that names nobody is a deliberate wall, not a fallback.
 */
export const denyApprover: Approver = {
  available: () => true,
  ask: async () => ({ approved: false, via: "none", detail: "no approver configured for this scope" }),
};

/**
 * The order `ask` is escalated in when more than one out-of-band approver
 * exists (2.47): Telegram first — it is interactive, a click away — then
 * SMTP, then nobody. `forced` (from `policy.approver`) skips the auto-pick
 * entirely and always uses the named one, even if the other is also
 * configured; if the forced one is not configured, the chain is simply
 * unavailable rather than falling back, the same way a Telegram-only setup
 * does not silently try SMTP today.
 */
export function chainApprover(deps: { telegram: Approver; smtp: Approver; forced?: "telegram" | "smtp" }): Approver {
  const pick = (): Approver => {
    if (deps.forced === "telegram") return deps.telegram;
    if (deps.forced === "smtp") return deps.smtp;
    if (deps.telegram.available()) return deps.telegram;
    if (deps.smtp.available()) return deps.smtp;
    return noApprover;
  };
  return {
    available: () => pick().available(),
    ask: (q) => pick().ask(q),
  };
}

// ── per-scope approver (2.43) ────────────────────────────────────────────────
//
// A directory-prefix override on top of the chain above. `chainApprover` is
// still the answer for anything a scope does not cover; this only decides
// what happens WHEN a scope matches the event's cwd.

/** `scope`'s trailing slash, if any, does not change what it matches. */
const normScope = (s: string): string => (s.length > 1 ? s.replace(/\/+$/, "") : s);

/**
 * Longest directory-prefix match on the event's `cwd` — the brief's own rule
 * (2.43): the more specific scope wins, the same "operator's own ordering
 * decides" spirit as policy.ts's first-match-wins, but for prefixes instead
 * of list position. A tie in length falls back to list order (first listed
 * wins), so two equally-specific entries are not ambiguous by accident.
 *
 * `null` cwd (a harness that never sent one) or an empty/absent `scopes`
 * array both mean "no override" — the caller falls back to the default chain.
 */
export function matchApproverScope(scopes: readonly ApproverScope[] | undefined, cwd: string | null): ApproverScope | null {
  if (!scopes?.length || !cwd) return null;
  let best: ApproverScope | null = null;
  let bestLen = -1;
  for (const s of scopes) {
    const prefix = normScope(s.scope);
    const matches = cwd === prefix || cwd.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
    if (!matches) continue;
    if (prefix.length > bestLen) {
      best = s;
      bestLen = prefix.length;
    }
  }
  return best;
}

export type ScopedApproverBuilders = {
  /** Builds a Telegram approver whose chat id comes from THIS env var name. */
  telegramFor: (chatEnvName: string) => Approver;
  /** Builds an SMTP approver whose recipient address comes from THIS env var name. */
  smtpFor: (toEnvName: string) => Approver;
};

/**
 * The approver a matched scope resolves to. `via:"none"`, or a channel with
 * no `to` (nothing to read the recipient from), is `denyApprover` — never
 * `noApprover`, so it never falls through to the harness's own dialog (see
 * `denyApprover`'s doc comment). `builders` is optional so a caller that has
 * already ruled out the telegram/smtp cases (or a test exercising only the
 * `none`/misconfigured paths) does not need to supply them.
 */
export function scopedApprover(scope: ApproverScope, builders?: ScopedApproverBuilders): Approver {
  if (scope.via === "none" || !scope.to) return denyApprover;
  if (scope.via === "telegram") return builders ? builders.telegramFor(scope.to) : denyApprover;
  if (scope.via === "smtp") return builders ? builders.smtpFor(scope.to) : denyApprover;
  return denyApprover;
}
