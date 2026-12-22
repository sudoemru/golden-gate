/**
 * What the two wire formats share (ADR-036): one request, no streaming, no tools, built-in fetch, no SDK.
 *
 * Nothing here opens a socket itself: a local target goes through `guardedLocalFetch`, a remote one through
 * `guardedRemoteFetch` (endpoint.ts) — the egress map, the address check, the proxy rule and "no redirects" live there.
 * This file adds what is the same for every carrier: the key only ever in a header, a capped read, and a failure message
 * that is safe to show — fixed text, the status, and a redacted, clipped piece of the body with the key scrubbed out.
 *
 * `sent` says whether a request may have reached the provider. The budget gives a reservation back only when it did not.
 * `billed` is the carrier's reading of an answer that arrived: `false` for a 4xx (the provider refused the request and
 * bills nothing), `null` when it cannot say (5xx, a broken or unreadable answer) — an unknown stays reserved.
 */
import { redact } from "../redact.ts";
import { guardedLocalFetch, guardedRemoteFetch, type GuardedDeps, type GuardedInit, type LocalEndpoint, type RemoteEndpoint, type RemoteGuard } from "./endpoint.ts";

/** A provider answer larger than this is not read to the end. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_CHARS = 300;

export type CarrierTarget =
  | { remote: false; endpoint: LocalEndpoint }
  | { remote: true; endpoint: RemoteEndpoint; guard: RemoteGuard; /** The key VALUE, read at call time. It goes into one header and nowhere else. */ key: string };

export type ChatRequest = { model: string; prompt: string; maxTokens: number; timeoutMs: number };

export type FailKind = "endpoint" | "egress" | "proxy" | "redirect" | "network" | "http" | "bad-response" | "too-large";

export type ChatResult =
  | {
    ok: true; text: string; finishReason: string | null;
    /** As the provider reported them; null when it did not. */
    inputTokens: number | null; outputTokens: number | null;
    /** The model name the provider says answered (may differ from the one asked for), or null. */
    servedModel: string | null;
    responseBytes: number; requestBytes: number; origin: string;
    /** The address connected to (local) or the addresses the name resolved to and passed the check (remote). */
    address: string; proxyVars: string[]; proxied: boolean; ms: number;
  }
  | {
    ok: false; kind: FailKind;
    /** Safe to show and to hand to an agent: fixed text, status, redacted clipped body — never the key. */
    message: string; status: number | null; sent: boolean; billed: false | null; requestBytes: number; origin: string; proxyVars: string[]; ms: number;
  };

/** Read a body up to `cap` bytes; null when it is larger (the rest is cancelled, not read). */
export async function readCapped(response: Response, cap: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { try { await reader.cancel(); } catch { /* already closed */ } return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const count = (x: unknown): number | null => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x < 1e9 ? x : null);

/** Text a provider sent, made safe to show: the key (whole, and any long piece of it) out, credential shapes redacted, controls dropped, clipped. */
export function safeDetail(text: string, key?: string): string {
  let t = text;
  if (key && key.length >= 8) {
    t = t.split(key).join("[key]");
    // A provider that echoes a masked key ("sk-abc…wxyz") still shows its ends: take those out as well.
    for (const piece of [key.slice(0, 8), key.slice(-8)]) if (piece.length === 8) t = t.split(piece).join("[key]");
  }
  t = redact(t.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim());
  return t.length > MAX_ERROR_CHARS ? `${t.slice(0, MAX_ERROR_CHARS)}…` : t;
}

type Sent =
  | { ok: true; response: Response; origin: string; address: string; proxyVars: string[]; proxied: boolean }
  | { ok: false; kind: "endpoint" | "egress" | "proxy" | "redirect" | "network"; reason: string; origin: string; proxyVars: string[] };

/** The one place a carrier hands a request to the guarded fetch of its kind. */
export async function send(target: CarrierTarget, path: string, init: GuardedInit, deps: GuardedDeps): Promise<Sent> {
  if (!target.remote) {
    const r = await guardedLocalFetch(target.endpoint, path, init, deps);
    return r.ok ? { ok: true, response: r.response, origin: r.origin, address: r.address, proxyVars: r.proxyVars, proxied: false } : r;
  }
  const r = await guardedRemoteFetch(target.endpoint, path, init, target.guard, deps);
  return r.ok ? { ok: true, response: r.response, origin: r.origin, address: r.addresses.join(","), proxyVars: r.proxyVars, proxied: r.proxied } : r;
}

export type Extracted = { text: string; finishReason: string | null; inputTokens: number | null; outputTokens: number | null; servedModel: string | null } | { problem: string };

/**
 * POST one JSON body, read one JSON answer. `headers` are the carrier's own (including the key header for a remote
 * target); `extract` turns the provider's JSON into text and counts, or says what is missing.
 */
export async function exchange(target: CarrierTarget, path: string, headers: Record<string, string>, body: string, req: ChatRequest, extract: (json: unknown) => Extracted, deps: GuardedDeps = {}): Promise<ChatResult> {
  const started = Date.now();
  const ms = (): number => Date.now() - started;
  const requestBytes = Buffer.byteLength(body, "utf8");
  const key = target.remote ? target.key : undefined;
  const signal = AbortSignal.timeout(req.timeoutMs);
  const r = await send(target, path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...headers }, body, signal }, deps);
  if (!r.ok) return { ok: false, kind: r.kind, message: safeDetail(r.reason, key), status: null, sent: r.kind === "redirect" || r.kind === "network", billed: null, requestBytes, origin: r.origin, proxyVars: r.proxyVars, ms: ms() };
  const fail = (kind: "http" | "bad-response" | "too-large" | "network", message: string, status: number | null, billed: false | null = null): ChatResult => ({ ok: false, kind, message, status, sent: true, billed, requestBytes, origin: r.origin, proxyVars: r.proxyVars, ms: ms() });
  let raw: Buffer | null;
  try { raw = await readCapped(r.response, MAX_RESPONSE_BYTES); } catch { return fail("network", signal.aborted ? "the request timed out" : "the provider's answer broke off", r.response.status); }
  if (raw === null) return fail("too-large", `the provider's answer is larger than ${MAX_RESPONSE_BYTES} bytes — not read`, r.response.status);
  const status = r.response.status;
  if (status !== 200) {
    // A 4xx is the provider refusing the request: nothing was generated, nothing is billed. Anything else is unknown.
    const billed = status >= 400 && status < 500 ? false as const : null;
    // An authentication failure's body is where a provider quotes the key back: it is not shown at all.
    if (target.remote && (status === 401 || status === 403)) return fail("http", `the provider refused the key (HTTP ${status}) — check it with the provider, then: opengate model key set <provider>`, status, billed);
    const detail = safeDetail(raw.toString("utf8"), key);
    return fail("http", `the provider answered HTTP ${status}${detail ? `: ${detail}` : ""}`, status, billed);
  }
  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { return fail("bad-response", "the provider's answer is not JSON", 200); }
  const x = extract(json);
  if ("problem" in x) return fail("bad-response", x.problem, 200);
  return { ok: true, ...x, responseBytes: raw.byteLength, requestBytes, origin: r.origin, address: r.address, proxyVars: r.proxyVars, proxied: r.proxied, ms: ms() };
}
