/**
 * The masked secret form behind `opengate secret request` — served by the same
 * listener as the approval page, under `/s/<link>` only.
 *
 * GET shows one form and changes nothing (chat apps prefetch links). POST:
 *   - the link must be live: pending, unexpired, never used — anything else,
 *     including a link that never existed, is the same 410 page (no oracle);
 *   - same-origin only: an `Origin` that is not this page's own host, or a
 *     `Sec-Fetch-Site` of cross-site, is a 410;
 *   - a CSRF field bound to the link (HMAC of the link under the local approval
 *     secret) must match; wrong ones count toward a lock (MAX_FAILURES);
 *   - a fresh TOTP code is required whenever a second factor is configured;
 *   - the use-once claim is an O_EXCL file: two racing submits store at most one;
 *   - the value goes to the keychain and nowhere else. It is never put in a
 *     response, a ledger event, a log or an error message; a failed write
 *     gives the claim back and says only that the keychain refused.
 */
import { createHmac } from "node:crypto";
import { LINK_TOKEN, approvalSecret, eqHash } from "./approval-sign.ts";
import { opengateHome } from "./ledger.ts";
import { totpCheck, totpConfigured } from "./totp.ts";
import { NoVaultBackendError, vaultGet, vaultSet, type VaultDeps } from "./vault.ts";
import {
  MAX_FAILURES, MAX_VALUE_CHARS, FORM_BODY_MAX, claim, closeRequest, dropMeta, findByLink, live, markStored, noteFailure, receipt, releaseClaim, writeMeta,
  type Deps, type SecretRequest,
} from "./secret-request.ts";

export type SecretWebRequest = { method: string; path: string; body?: string; headers?: Record<string, string | undefined> };
export type SecretWebResponse = { status: number; headers: Record<string, string>; body: string };
export type SecretWebDeps = Deps & {
  vault?: VaultDeps;
  /** After the value is stored: e.g. edit the Telegram message so the link disappears. Never gets a value. */
  afterStore?: (req: SecretRequest) => Promise<unknown>;
  /** Render helpers from approval-web (kept injectable so this file has no import cycle). */
  render: { page: (status: number, title: string, inner: string) => SecretWebResponse; esc: (s: string) => string };
};

export const csrfFor = (link: string, home?: string): string =>
  createHmac("sha256", approvalSecret(home)).update(`secret-form\0${link}`).digest("hex").slice(0, 32);

const gone = (d: SecretWebDeps): SecretWebResponse =>
  d.render.page(410, "Link not valid", "<p>This link is not valid anymore — it was used, it ran out, or it never existed. Ask the agent to request it again.</p>");

function formPage(d: SecretWebDeps, req: SecretRequest, link: string, needCode: boolean, exists: boolean, note = ""): SecretWebResponse {
  const { esc } = d.render;
  const home = d.home ?? opengateHome();
  const mins = Math.max(0, Math.round((req.expiresAt - (d.now ?? Date.now)()) / 60_000));
  const user = req.kind === "login"
    ? `<label>Username<input name="username" autocomplete="off" autocapitalize="off" maxlength="200" value="${esc(req.username ?? "")}" required></label>` : "";
  const field = req.kind === "token" ? "Token" : "Password";
  return d.render.page(200, `Secret for: ${req.label}`, `${note}<p><small>stores as <b>${esc(req.name)}</b> in the OS keychain · requested by ${esc(req.requester)} · expires in ~${mins} min${req.origin ? ` · ${esc(req.origin)}` : ""}${exists ? " · <b>replaces the value already stored</b>" : ""}</small></p>
<form method="post" action="/s/${link}" autocomplete="off"><input type="hidden" name="c" value="${csrfFor(link, home)}">
${user}<label>${field}<input type="password" name="v" autocomplete="new-password" autocapitalize="off" spellcheck="false" maxlength="${MAX_VALUE_CHARS}" required></label>
<label>Repeat<input type="password" name="v2" autocomplete="new-password" autocapitalize="off" spellcheck="false" maxlength="${MAX_VALUE_CHARS}" required></label>
${needCode ? '<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" required></label>' : ""}
<button class="y" type="submit">Store in keychain</button></form><p><small>Typed here, not in chat. The agent never sees it.</small></p>`);
}

const sameOrigin = (h: Record<string, string | undefined>): boolean => {
  const site = h["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = h["origin"];
  // A browser always sends Origin on a POST; a request with neither header is a script, not the form.
  if (origin === undefined) return site === "same-origin";
  try { return Boolean(h["host"]) && new URL(origin).host === h["host"]; } catch { return false; }
};

export async function handleSecretRequest(req: SecretWebRequest, d: SecretWebDeps): Promise<SecretWebResponse> {
  const home = d.home ?? opengateHome();
  const m = /^\/s\/([0-9a-f]{32})$/.exec(req.path.split("?")[0] ?? "");
  if (!m || !LINK_TOKEN.test(m[1]!) || (req.method !== "GET" && req.method !== "POST")) return gone(d);
  const link = m[1]!;
  const found = findByLink(link, d);
  const r = live(found, d);
  if (!found || !r) return gone(d);
  const needCode = totpConfigured(home);
  const exists = vaultGet(r.name, d.vault ?? {}) !== undefined;
  if (req.method === "GET") return formPage(d, r, link, needCode, exists);

  const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (!sameOrigin(headers)) return gone(d);
  if (r.failures >= MAX_FAILURES) { closeRequest(found.hash, r, "cancelled", d, "locked"); return d.render.page(429, "Locked", "<p>Too many wrong tries. This link is spent; ask the agent to request it again.</p>"); }
  const refuse = (msg: string, count: boolean): SecretWebResponse => {
    const next = count ? noteFailure(found.hash, r, d) : r;
    return formPage(d, next, link, needCode, exists, `<p><b>${d.render.esc(msg)}</b></p>`);
  };
  if ((req.body ?? "").length > FORM_BODY_MAX) return refuse(`Too long (limit ${MAX_VALUE_CHARS} characters).`, false);
  const f = new URLSearchParams(req.body ?? "");
  if (!eqHash(f.get("c") ?? "", csrfFor(link, home))) return refuse("This page is stale — reload it from the link.", true);

  // Every check on what was typed comes BEFORE the second factor: a typo in "Repeat" must not burn the 30-second code.
  const value = f.get("v") ?? "";
  if (!value) return refuse("Nothing typed.", false);
  if (value !== (f.get("v2") ?? "")) return refuse("The two entries differ — type it again.", false);
  if (value.length > MAX_VALUE_CHARS) return refuse(`Too long (limit ${MAX_VALUE_CHARS} characters).`, false);
  if (/[\r\n\u0000]/.test(value)) return refuse("A line break or NUL cannot be stored.", false);
  let username: string | undefined;
  if (r.kind === "login") {
    username = (f.get("username") ?? "").trim();
    if (!username || username.length > 200 || /[\u0000-\u001F\u007F]/.test(username)) return refuse("Username is required (up to 200 characters).", false);
  }
  if (needCode && !totpCheck(f.get("code") ?? "", home, (d.now ?? Date.now)())) return refuse("Wrong or already-used code.", true);

  if (!claim(found.hash, d)) return gone(d);
  try {
    vaultSet(r.name, value, d.vault ?? {});
  } catch (err) {
    releaseClaim(found.hash, d);
    const msg = err instanceof NoVaultBackendError ? "No keychain on this machine — nothing was stored." : "The keychain refused the write — nothing was stored. Try again.";
    receipt(d, "SecretRequestFailed", r, { reason: err instanceof NoVaultBackendError ? "no-keychain" : "keychain-error" });
    return refuse(msg, false);
  }
  try {
    dropMeta(r.name, d);
    writeMeta(r.name, { label: r.label, kind: r.kind, ...(username ? { username } : {}), ...(r.origin ? { origin: r.origin } : {}), storedAt: new Date((d.now ?? Date.now)()).toISOString() }, d);
  } catch { /* metadata is a convenience; the value is stored */ }
  const done = markStored(found.hash, r, d);
  if (d.afterStore) await d.afterStore(done).catch(() => {});
  return d.render.page(200, "Stored", `<p>Stored as <b>${d.render.esc(r.name)}</b>. This link is now spent — you can close this page.</p>`);
}
