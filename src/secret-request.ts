/**
 * Phone-safe secret intake (0.9.0-beta.30 "vault").
 *
 * An agent that needs a password or API key cannot take it from chat (chat must
 * never carry a secret) and the operator on a phone cannot type into a masked
 * terminal prompt. So the agent asks by NAME: `opengate secret request <name>`
 * mints a one-time, short-lived link on the approval web page (`/s/<link>`,
 * secret-request-web.ts); the operator gets label + link on the approval
 * channel, types the value into a masked form, and the page writes it straight
 * into the OS keychain under <name>. The agent only ever learns
 * stored | pending | expired | cancelled.
 *
 * What lives where:
 *   - the VALUE: the keychain (vault.ts) and nowhere else — not this file, not
 *     the ledger, not a log, not an error message;
 *   - the request (link HASH, name, label, kind, optional username/origin
 *     hint, expiry, status): `<home>/secret-requests/<sha256(link)>.json`, 0600.
 *     The link secret itself exists only in the URL that went to the operator;
 *   - the use-once claim: `<hash>.used`, created with O_EXCL — exactly one
 *     submit can ever hold it, across processes;
 *   - the ledger: name, label, kind, outcome. Never the value, its length or hash.
 *   - non-secret login metadata (username, origin, label, kind): `vault-meta.json`.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LINK_TOKEN } from "./approval-sign.ts";
import { Ledger, opengateHome } from "./ledger.ts";
import { validSecretName } from "./vault.ts";

export type SecretKind = "password" | "token" | "login";
export type RequestStatus = "pending" | "stored" | "cancelled" | "expired";

export type SecretRequest = {
  v: 1;
  id: string;
  name: string;
  label: string;
  kind: SecretKind;
  username?: string;
  origin?: string;
  requester: string;
  createdAt: number;
  expiresAt: number;
  status: RequestStatus;
  failures: number;
  /** Telegram messages carrying the link, so they can be edited once the request is over. Ids only. */
  messages?: Array<{ chat: string; id: number }>;
};

export const DEFAULT_TTL_MS = 10 * 60_000;
export const MAX_TTL_MS = 60 * 60_000;
/** New requests per rolling hour. A looping agent must not turn the operator's phone into a siren. */
export const MAX_REQUESTS_PER_HOUR = 10;
export const MAX_FAILURES = 5;
export const MAX_VALUE_CHARS = 1024;
/**
 * The largest form body the listener hands to the secret form: two value fields of MAX_VALUE_CHARS characters of 4-byte
 * UTF-8 (12 url-encoded characters each), a username and the hidden fields, with slack. Larger bodies are cut whole.
 */
export const FORM_BODY_MAX = 32_768;
const KEEP_MS = 24 * 3600_000;

/** Names an agent may not ask the operator to overwrite, nor inject into a command: the gate's own credentials and config
 *  (`opengate*`, `open-gate*`, `open_gate*`, exact `kapi`, `kapi-…`/`kapi_…`/`kapi.…`; a word that merely starts with kapi, like `kapital`, is free). */
const RESERVED_NAME = /^(?:open[-_]?gate|kapi(?![A-Za-z0-9]))/i;
export const reservedSecretName = (name: string): boolean => RESERVED_NAME.test(name);

export class RequestError extends Error {}

export type Deps = { home?: string; now?: () => number; ledger?: Ledger };

const homeOf = (d: Deps): string => d.home ?? opengateHome();
const dirOf = (d: Deps): string => join(homeOf(d), "secret-requests");
export const linkHash = (link: string): string => createHash("sha256").update(link).digest("hex");

function writeJson(path: string, v: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  renameSync(tmp, path);
}

function readRequest(path: string): SecretRequest | null {
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as SecretRequest;
    return r && r.v === 1 && typeof r.name === "string" ? r : null;
  } catch { return null; }
}

type Found = { hash: string; req: SecretRequest };

function all(d: Deps): Found[] {
  const dir = dirOf(d);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out: Found[] = [];
  for (const n of names) {
    const m = /^([0-9a-f]{64})\.json$/.exec(n);
    if (!m) continue;
    const req = readRequest(join(dir, n));
    if (req) out.push({ hash: m[1]!, req });
  }
  return out;
}

/** Ledger receipt: names, labels, kinds, outcomes only. Never throws into the caller. */
export function note(d: Deps, eventType: string, payload: Record<string, unknown>): void {
  const own = !d.ledger;
  try {
    const ledger = d.ledger ?? new Ledger(d.home ? join(d.home, "ledger.db") : undefined);
    try {
      ledger.append({ agent: "opengate", sessionId: "secret-request", eventType, payload });
    } finally { if (own) ledger.close(); }
  } catch { /* a receipt never changes the outcome */ }
}
export function receipt(d: Deps, eventType: string, req: SecretRequest, extra: Record<string, unknown> = {}): void {
  note(d, eventType, { id: req.id, name: req.name, label: req.label, kind: req.kind, ...extra });
}

/** A label is shown to the operator on the phone; it is the agent's text, so keep it plain and link-free. */
export function cleanLabel(raw: string | undefined, name: string): string {
  const flat = (raw ?? "").replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, " ").replace(/\s+/g, " ").trim();
  if (!flat) return name;
  if (flat.length > 80) throw new RequestError("--label is at most 80 characters");
  if (/:\/\/|\bwww\./i.test(flat)) throw new RequestError("--label must not contain a link (the only link in the message is the one-time page)");
  return flat;
}

export function parseKind(raw: string | undefined): SecretKind {
  if (raw === undefined) return "password";
  if (raw === "password" || raw === "token" || raw === "login") return raw;
  throw new RequestError("--kind must be password, token or login");
}

function cleanOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let u: URL;
  try { u = new URL(raw); } catch { throw new RequestError("--origin must be a URL like https://example.com"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new RequestError("--origin must be an http(s) URL");
  if (u.username || u.password) throw new RequestError("--origin must not carry credentials");
  return u.origin;
}

function cleanUsername(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!raw.trim() || raw.length > 200 || /[\u0000-\u001F\u007F]/.test(raw)) throw new RequestError("--username must be 1-200 printable characters");
  return raw.trim();
}

export type CreateInput = { name: string; label?: string; kind?: string; username?: string; origin?: string; ttlMs?: number; requester?: string };

/** Mint a request. `link` is the ONLY copy of the link secret: hand it to the operator's channel, nowhere else. */
export function createRequest(input: CreateInput, d: Deps = {}): { link: string; req: SecretRequest } {
  const now = (d.now ?? Date.now)();
  if (!validSecretName(input.name)) throw new RequestError(`invalid secret name "${input.name}" (letters, digits, dot, dash, underscore; must start with a letter or digit)`);
  if (reservedSecretName(input.name)) throw new RequestError("names starting with opengate/kapi hold the gate's own credentials; use `opengate secret set` yourself");
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isFinite(ttl) || ttl < 30_000 || ttl > MAX_TTL_MS) throw new RequestError("--ttl must be between 30s and 1h");
  const kind = parseKind(input.kind);
  const username = cleanUsername(input.username);
  if (username && kind !== "login") throw new RequestError("--username only goes with --kind login");
  const label = cleanLabel(input.label, input.name);
  const origin = cleanOrigin(input.origin);

  const existing = all(d);
  const recent = existing.filter((e) => now - e.req.createdAt < 3600_000).length;
  if (recent >= MAX_REQUESTS_PER_HOUR) throw new RequestError(`too many secret requests in the last hour (limit ${MAX_REQUESTS_PER_HOUR}) — wait, or ask the operator`);

  // One live link per name: a newer ask replaces the older one (its link stops working).
  for (const e of existing) if (e.req.name === input.name && e.req.status === "pending" && e.req.expiresAt > now) setStatus(e.hash, e.req, "cancelled", d, "superseded");
  for (const e of existing) if (now - e.req.createdAt > KEEP_MS) { for (const ext of [".json", ".used"]) { try { unlinkSync(join(dirOf(d), `${e.hash}${ext}`)); } catch { /* gone */ } } }

  const link = randomBytes(16).toString("hex");
  const hash = linkHash(link);
  const req: SecretRequest = {
    v: 1, id: hash.slice(0, 12), name: input.name, label, kind, ...(username ? { username } : {}), ...(origin ? { origin } : {}),
    requester: input.requester ?? "unknown", createdAt: now, expiresAt: now + ttl, status: "pending", failures: 0,
  };
  writeJson(join(dirOf(d), `${hash}.json`), req);
  receipt(d, "SecretRequested", req, { requester: req.requester, ttlMs: ttl });
  return { link, req };
}

export function findByLink(link: string, d: Deps = {}): Found | null {
  if (!LINK_TOKEN.test(link)) return null;
  const hash = linkHash(link);
  const req = readRequest(join(dirOf(d), `${hash}.json`));
  return req ? { hash, req } : null;
}

export function closeRequest(hash: string, req: SecretRequest, status: RequestStatus, d: Deps, why?: string): SecretRequest { return setStatus(hash, req, status, d, why); }

function setStatus(hash: string, req: SecretRequest, status: RequestStatus, d: Deps, why?: string): SecretRequest {
  const next = { ...req, status };
  writeJson(join(dirOf(d), `${hash}.json`), next);
  if (status === "cancelled") receipt(d, "SecretRequestCancelled", next, why ? { why } : {});
  else if (status === "expired") receipt(d, "SecretRequestExpired", next);
  return next;
}

export function recordMessages(link: string, msgs: Array<{ chat: string; id: number }>, d: Deps = {}): void {
  const f = findByLink(link, d);
  if (f) writeJson(join(dirOf(d), `${f.hash}.json`), { ...f.req, messages: msgs });
}

/** A request is live while pending and unexpired. Observing an expiry records it, once. */
export function live(found: Found | null, d: Deps = {}): SecretRequest | null {
  if (!found) return null;
  const now = (d.now ?? Date.now)();
  if (found.req.status !== "pending") return null;
  if (found.req.expiresAt <= now) { setStatus(found.hash, found.req, "expired", d); return null; }
  return found.req;
}

/** Exactly one caller, across processes, gets true. A failed store gives the claim back (releaseClaim). */
export function claim(hash: string, d: Deps = {}): boolean {
  mkdirSync(dirOf(d), { recursive: true, mode: 0o700 });
  try { closeSync(openSync(join(dirOf(d), `${hash}.used`), "wx", 0o600)); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "EEXIST") return false; throw err; }
}
export function releaseClaim(hash: string, d: Deps = {}): void { try { unlinkSync(join(dirOf(d), `${hash}.used`)); } catch { /* gone */ } }

export function noteFailure(hash: string, req: SecretRequest, d: Deps = {}): SecretRequest {
  const next = { ...req, failures: req.failures + 1 };
  writeJson(join(dirOf(d), `${hash}.json`), next);
  return next;
}

/** Called by the page after the value is in the keychain. Receipt carries name/label/kind only. */
export function markStored(hash: string, req: SecretRequest, d: Deps = {}): SecretRequest {
  const next = { ...req, status: "stored" as const };
  writeJson(join(dirOf(d), `${hash}.json`), next);
  receipt(d, "SecretRequestStored", next);
  return next;
}

export type NameStatus = { state: "none" | RequestStatus; id?: string; label?: string; kind?: SecretKind; expiresAt?: number };

/** What the asking agent may learn about a name. Words and the label it chose itself; never a value, length or hash. */
export function statusFor(name: string, d: Deps = {}): NameStatus {
  const mine = all(d).filter((e) => e.req.name === name).sort((a, b) => b.req.createdAt - a.req.createdAt)[0];
  if (!mine) return { state: "none" };
  const req = mine.req.status === "pending" ? (live(mine, d) ?? { ...mine.req, status: "expired" as const }) : mine.req;
  return { state: req.status, id: req.id, label: req.label, kind: req.kind, expiresAt: req.expiresAt };
}

export function cancelRequest(name: string, d: Deps = {}): boolean {
  let any = false;
  for (const e of all(d)) if (e.req.name === name && e.req.status === "pending") { setStatus(e.hash, e.req, "cancelled", d, "cancel"); any = true; }
  return any;
}

/** Poll until the newest request for `name` leaves `pending` or the timeout passes (then returns pending). */
export async function waitFor(name: string, timeoutMs: number, d: Deps & { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<NameStatus> {
  const clock = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = clock() + timeoutMs;
  for (;;) {
    const s = statusFor(name, d);
    if (s.state !== "pending") return s;
    if (clock() >= end) return s;
    await sleep(d.pollMs ?? 1000);
  }
}

// ── non-secret metadata (label, kind, username, origin) ──────────────────────

export type LoginMeta = { label: string; kind: SecretKind; username?: string; origin?: string; storedAt: string };
const metaPath = (d: Deps): string => join(homeOf(d), "vault-meta.json");

export function readMeta(d: Deps = {}): Record<string, LoginMeta> {
  try {
    const raw = JSON.parse(readFileSync(metaPath(d), "utf8")) as Record<string, LoginMeta>;
    return raw && typeof raw === "object" ? raw : {};
  } catch { return {}; }
}
export function writeMeta(name: string, meta: LoginMeta, d: Deps = {}): void {
  writeJson(metaPath(d), { ...readMeta(d), [name]: meta });
}
export function dropMeta(name: string, d: Deps = {}): void {
  const m = readMeta(d);
  if (name in m) { delete m[name]; writeJson(metaPath(d), m); }
}
export const metaExists = (d: Deps = {}): boolean => existsSync(metaPath(d));
