/**
 * The model carrier's egress contract (ADR-036 §5, threat model T-27.2).
 *
 * The gate's egress rules judge TOOL INPUT; they never see a socket this process opens itself. So the model layer has its
 * own single enforcement point: nothing in src/models/ opens a connection except through `guardedLocalFetch`, which
 *
 *   1. accepts only an endpoint `parseLocalEndpoint` accepted: http/https, no user info, no query, no fragment, a loopback
 *      host written as `localhost`, 127.0.0.0/8 or [::1] (the URL parser canonicalises 2130706433 / 0x7f.1 / 127.1 first, so
 *      the CANONICAL address is what is judged);
 *   2. resolves a name itself and requires EVERY resolved address to be loopback, then connects to the resolved address
 *      literal — there is no second resolution between the check and the connect;
 *   3. refuses when this process would hand fetch to a proxy (a local call is never proxied), and reports proxy variables;
 *   4. never follows a redirect: a 3xx is a refusal, and the Location is not requested.
 *
 * THIS VERSION HAS NO REMOTE PROVIDERS. `classifyAddress` already knows the non-public ranges a remote rule will need
 * (private, link-local, CGNAT, metadata…), and is tested, but nothing here connects off this machine.
 *
 * Honest limit: "local" is a promise about the ADDRESS, not about who listens there. A port forward on loopback carries the
 * request elsewhere, and another process of the same user can own the port (T-27.15).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type AddressClass = "loopback" | "private" | "link-local" | "metadata" | "cgnat" | "unspecified" | "multicast" | "reserved" | "public" | "invalid";

/** 4 bytes of a strict dotted-decimal IPv4 address, or null. (No octal, hex, short or integer forms: those are for the URL parser.) */
function v4Bytes(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x, i) => x <= 255 && String(x) === m[i + 1]) ? b : null;
}

/** 16 bytes of an IPv6 address (no zone id), or null. */
function v6Bytes(ip: string): number[] | null {
  if (isIP(ip) !== 6 || ip.includes("%")) return null;
  let text = ip;
  const tail: number[] = [];
  const dot = text.lastIndexOf(":");
  if (text.slice(dot + 1).includes(".")) { // embedded IPv4 tail
    const v4 = v4Bytes(text.slice(dot + 1));
    if (!v4) return null;
    tail.push(...v4);
    text = text.slice(0, dot + 1) + "0:0";
  }
  const [head, rest] = text.split("::") as [string, string | undefined];
  const groups = (s: string): number[] => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const a = groups(head), b = rest === undefined ? [] : groups(rest);
  const fill = rest === undefined ? 0 : 8 - a.length - b.length;
  if (fill < 0 || a.length + b.length + fill !== 8) return null;
  const all = [...a, ...Array<number>(fill).fill(0), ...b];
  if (all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  const bytes = all.flatMap((g) => [g >> 8, g & 0xff]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

function classifyV4(b: readonly number[]): AddressClass {
  const [a, c, d, e] = b as [number, number, number, number];
  if (a === 127) return "loopback";
  if (a === 0) return "unspecified";
  if (a === 10 || (a === 172 && c >= 16 && c <= 31) || (a === 192 && c === 168)) return "private";
  if (a === 169 && c === 254) return d === 169 && e === 254 ? "metadata" : "link-local";
  if (a === 100 && c >= 64 && c <= 127) return "cgnat";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  if ((a === 192 && c === 0 && (d === 0 || d === 2)) || (a === 198 && (c === 18 || c === 19)) || (a === 198 && c === 51 && d === 100) || (a === 203 && c === 0 && d === 113) || (a === 192 && c === 88 && d === 99)) return "reserved";
  return "public";
}

/**
 * What kind of address is this literal? A v4-mapped, v4-compatible or NAT64 IPv6 address is classed by the IPv4 address it
 * carries (and never as better than "reserved" → a mapped public address is "reserved": write the IPv4 address instead).
 */
export function classifyAddress(ip: string): AddressClass {
  if (typeof ip !== "string") return "invalid";
  const v4 = v4Bytes(ip);
  if (v4) return classifyV4(v4);
  const b = v6Bytes(ip);
  if (!b) return "invalid";
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 15)) return b[15] === 0 ? "unspecified" : b[15] === 1 ? "loopback" : "reserved";
  const embedded = (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) || zero(0, 12) || (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12));
  if (embedded) { const c = classifyV4(b.slice(12)); return c === "public" ? "reserved" : c; }
  if ((b[0]! & 0xfe) === 0xfc) return "private";                       // fc00::/7 unique local (AWS IMDS fd00:ec2::254 is in here)
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return "link-local";   // fe80::/10
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return "private";      // fec0::/10 site-local (deprecated)
  if (b[0] === 0xff) return "multicast";
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return "reserved"; // 2001:db8::/32 documentation
  return "public";
}

export type LocalEndpoint = {
  /** `http://127.0.0.1:11434` — scheme, host as written (canonical), explicit port. What a receipt shows. */
  origin: string;
  protocol: "http:" | "https:";
  /** `localhost`, a 127.x.y.z literal, or `::1` (no brackets). */
  host: string;
  port: number;
  /** `` or `/v1` — never ends with a slash. */
  basePath: string;
};

export type EndpointVerdict = { ok: true; endpoint: LocalEndpoint } | { ok: false; reason: string };

const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Static judgment of a LOCAL provider's base URL. No DNS, no network. */
export function parseLocalEndpoint(raw: unknown): EndpointVerdict {
  if (typeof raw !== "string" || !raw) return no("the endpoint must be a URL string");
  if (raw.length > 2048) return no("the endpoint URL is too long");
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) return no("the endpoint URL holds whitespace, a control character or a backslash");
  if (raw.includes("#")) return no("the endpoint URL has a fragment");
  if (raw.includes("?")) return no("the endpoint URL has a query string (nothing — least of all a key — travels in the URL)");
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw)?.[1]?.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return no("the endpoint must be http:// or https://");
  let u: URL;
  try { u = new URL(raw); } catch { return no("the endpoint is not a URL"); }
  if (u.username || u.password || raw.slice(scheme.length + 3).split("/")[0]!.includes("@")) return no("the endpoint URL carries user info (user:password@)");
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  if (!host) return no("the endpoint has no host");
  const kind = isIP(host);
  if (kind === 0) {
    if (host !== "localhost") return no(`"${host.slice(0, 80)}" is not a loopback host — this version has local providers only (localhost, 127.0.0.0/8, [::1])`);
  } else {
    const c = classifyAddress(host);
    if (c !== "loopback") return no(`${host} is a ${c} address, not loopback — this version has local providers only`);
    if (kind === 6 && host !== "::1") return no(`write the loopback address as 127.0.0.1 or [::1], not ${host}`);
  }
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return no("the endpoint port is not 1–65535");
  if (/(^|\/)\.\.?(\/|$)/.test(raw.slice(scheme.length + 3)) || u.pathname.includes("//")) return no("the endpoint path holds a . or .. or an empty segment");
  const basePath = u.pathname.replace(/\/+$/, "");
  const protocol = u.protocol as "http:" | "https:";
  return { ok: true, endpoint: { origin: `${protocol}//${kind === 6 ? `[${host}]` : host}:${port}`, protocol, host, port, basePath } };
}

export type Lookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
const systemLookup: Lookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export type Resolved = { ok: true; address: string; family: 4 | 6; connectOrigin: string } | { ok: false; reason: string };

/**
 * The address to connect to. A literal is itself; a name is resolved here and EVERY answer must be loopback (a `localhost`
 * that some resolver sends elsewhere is refused, not followed). IPv4 is preferred when both are offered.
 */
export async function resolveLocalEndpoint(ep: LocalEndpoint, lookup: Lookup = systemLookup): Promise<Resolved> {
  let answers: Array<{ address: string; family: number }>;
  if (isIP(ep.host)) answers = [{ address: ep.host, family: isIP(ep.host) }];
  else {
    try { answers = await lookup(ep.host); } catch { return no(`${ep.host} could not be resolved`); }
  }
  if (!Array.isArray(answers) || !answers.length) return no(`${ep.host} resolved to nothing`);
  for (const a of answers) {
    const c = classifyAddress(a?.address);
    if (c !== "loopback") return no(`${ep.host} resolves to a ${c} address — a local provider must resolve to loopback only`);
  }
  const pick = answers.find((a) => isIP(a.address) === 4) ?? answers[0]!;
  const family = isIP(pick.address) as 4 | 6;
  return { ok: true, address: pick.address, family, connectOrigin: `${ep.protocol}//${family === 6 ? `[${pick.address}]` : pick.address}:${ep.port}` };
}

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] as const;

/**
 * Proxy variables present (names only — a proxy URL can carry credentials), and whether THIS process would route fetch
 * through them: Node does that only when started with NODE_USE_ENV_PROXY=1 or --use-env-proxy.
 */
export function proxyState(env: Record<string, string | undefined> = process.env, execArgv: readonly string[] = process.execArgv): { vars: string[]; active: boolean } {
  const vars: string[] = [];
  for (const name of PROXY_VARS) for (const n of [name, name.toLowerCase()]) if (env[n]) vars.push(n);
  const on = (v: string | undefined): boolean => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
  const routed = on(env.NODE_USE_ENV_PROXY) || execArgv.some((a) => a === "--use-env-proxy" || a.startsWith("--use-env-proxy=")) || /(^|\s)--use-env-proxy\b/.test(env.NODE_OPTIONS ?? "");
  return { vars, active: routed && vars.length > 0 };
}

export type GuardedInit = { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string; signal?: AbortSignal };
export type GuardedDeps = { fetch?: typeof fetch; lookup?: Lookup; env?: Record<string, string | undefined>; execArgv?: readonly string[] };
export type GuardedResult =
  | { ok: true; response: Response; origin: string; address: string; proxyVars: string[] }
  | { ok: false; kind: "endpoint" | "proxy" | "redirect" | "network"; reason: string; origin: string; proxyVars: string[] };

/** A request path under the endpoint's base path: starts with one `/`, no `..`, no query, no fragment, nothing odd. */
const SAFE_PATH = /^(?:\/[A-Za-z0-9._~-]+)+$/;

/**
 * The only way the model layer talks to a local provider. Every refusal happens BEFORE a socket is opened, except the
 * redirect one — there the provider answered 3xx, the Location is never requested, and the answer is discarded.
 */
export async function guardedLocalFetch(ep: LocalEndpoint, path: string, init: GuardedInit = {}, deps: GuardedDeps = {}): Promise<GuardedResult> {
  const proxy = proxyState(deps.env, deps.execArgv);
  const fail = (kind: "endpoint" | "proxy" | "redirect" | "network", reason: string): GuardedResult => ({ ok: false, kind, reason, origin: ep.origin, proxyVars: proxy.vars });
  // The endpoint object is re-judged from its own fields: a hand-built or mutated one gets no socket.
  const again = parseLocalEndpoint(`${ep.origin}${ep.basePath}`);
  if (!again.ok) return fail("endpoint", again.reason);
  if (!SAFE_PATH.test(path) || /(^|\/)\.\.?(\/|$)/.test(path)) return fail("endpoint", "the request path is not a plain path");
  if (proxy.active) return fail("proxy", `this process routes fetch through a proxy (${proxy.vars.join(", ")}) — a local model call is never proxied`);
  const resolved = await resolveLocalEndpoint(again.endpoint, deps.lookup);
  if (!resolved.ok) return fail("endpoint", resolved.reason);
  const url = `${resolved.connectOrigin}${again.endpoint.basePath}${path}`;
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url, { method: init.method ?? "GET", redirect: "manual", ...(init.headers ? { headers: init.headers } : {}), ...(init.body !== undefined ? { body: init.body } : {}), ...(init.signal ? { signal: init.signal } : {}) });
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    return fail("network", name === "AbortError" || name === "TimeoutError" ? "the request timed out" : "the provider did not answer (connection failed)");
  }
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect" || response.redirected) {
    try { await response.body?.cancel(); } catch { /* nothing to discard */ }
    return fail("redirect", `the provider answered ${response.status || "a redirect"} — redirects are not followed`);
  }
  return { ok: true, response, origin: ep.origin, address: resolved.address, proxyVars: proxy.vars };
}

// ── remote providers ────────────────────────────────────────────────────────────────────────────────────────────────

export type RemoteEndpoint = {
  /** `https://api.anthropic.com:443` — scheme, lower-case host name, explicit port. What a receipt shows. */
  origin: string;
  protocol: "https:";
  /** A DNS name, lower case. Never an address literal. */
  host: string;
  port: number;
  /** `` or `/v1` — never ends with a slash. */
  basePath: string;
};

export type RemoteVerdict = { ok: true; endpoint: RemoteEndpoint } | { ok: false; reason: string };

/** One DNS label: letters, digits, inner hyphens. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names that are local by construction, whatever a resolver says. */
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa)$/;

/**
 * Static judgment of a REMOTE provider's base URL (ADR-036 §5, remote column). No DNS, no network.
 * https only; a host NAME with at least two labels (an address literal has no certificate to check and is where SSRF
 * lives); no user info, query or fragment — a key travels in a header, never in the URL.
 */
export function parseRemoteEndpoint(raw: unknown): RemoteVerdict {
  if (typeof raw !== "string" || !raw) return no("the endpoint must be a URL string");
  if (raw.length > 2048) return no("the endpoint URL is too long");
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) return no("the endpoint URL holds whitespace, a control character or a backslash");
  if (raw.includes("#")) return no("the endpoint URL has a fragment");
  if (raw.includes("?")) return no("the endpoint URL has a query string (nothing — least of all a key — travels in the URL)");
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw)?.[1]?.toLowerCase();
  if (scheme !== "https") return no("a remote provider's endpoint must be https://");
  let u: URL;
  try { u = new URL(raw); } catch { return no("the endpoint is not a URL"); }
  if (u.username || u.password || raw.slice(scheme.length + 3).split("/")[0]!.includes("@")) return no("the endpoint URL carries user info (user:password@)");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return no("the endpoint has no host");
  if (u.hostname.startsWith("[") || isIP(host) !== 0) return no("a remote provider is named by host name, not by an address literal");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1]!)) return no(`"${host.slice(0, 80)}" is not a public host name`);
  if (LOCAL_SUFFIX.test(host)) return no(`"${host.slice(0, 80)}" is a local name — a remote provider must be a public host (a local one is kind "local" on loopback)`);
  const port = u.port ? Number(u.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return no("the endpoint port is not 1–65535");
  if (/(^|\/)\.\.?(\/|$)/.test(raw.slice(scheme.length + 3)) || u.pathname.includes("//")) return no("the endpoint path holds a . or .. or an empty segment");
  return { ok: true, endpoint: { origin: `https://${host}:${port}`, protocol: "https:", host, port, basePath: u.pathname.replace(/\/+$/, "") } };
}

export type RemoteResolved = { ok: true; addresses: string[] } | { ok: false; reason: string };

/** Resolve a remote host: EVERY answer must be a public address. One private, loopback, link-local, CGNAT or metadata answer refuses the call. */
export async function resolveRemoteEndpoint(ep: RemoteEndpoint, lookup: Lookup = systemLookup): Promise<RemoteResolved> {
  let answers: Array<{ address: string; family: number }>;
  try { answers = await lookup(ep.host); } catch { return no(`${ep.host} could not be resolved`); }
  if (!Array.isArray(answers) || !answers.length) return no(`${ep.host} resolved to nothing`);
  for (const a of answers) {
    const c = classifyAddress(a?.address);
    if (c !== "public") return no(`${ep.host} resolves to a ${c} address — a remote provider must resolve to public addresses only`);
  }
  return { ok: true, addresses: answers.slice(0, 8).map((a) => a.address) };
}

export type RemoteGuard = {
  /** The egress map entry for this provider: the only host names it may be reached at. */
  allowedHosts: readonly string[];
  /** The operator's explicit word that this provider may be reached through the process's proxy. */
  allowProxy: boolean;
};
export type RemoteResult =
  | { ok: true; response: Response; origin: string; addresses: string[]; proxyVars: string[]; proxied: boolean }
  | { ok: false; kind: "endpoint" | "egress" | "proxy" | "redirect" | "network"; reason: string; origin: string; proxyVars: string[] };

/**
 * The only way the model layer talks to a remote provider. In order, each before any socket:
 *   1. the endpoint is re-judged from its own fields (https, a public host name, no user info / query / fragment);
 *   2. EGRESS MAP: the host must be one of the provider's allowed hosts — exact, lower-case match;
 *   3. the request path is a plain path;
 *   4. a process that routes fetch through a proxy is refused unless the operator allowed it for this provider;
 *   5. the name is resolved and every address must be public (skipped only when an allowed proxy does the resolving).
 * Then one request by host name over TLS, `redirect: "manual"`: a 3xx is a refusal and its Location is never requested.
 *
 * Honest limit: built-in fetch resolves the name again for its own connection (there is no way to pin the address
 * without a dependency). What binds the connection to the provider is the TLS certificate for the host name; the address
 * check above is what keeps a mistyped or hostile name from reaching a private or metadata address.
 */
export async function guardedRemoteFetch(ep: RemoteEndpoint, path: string, init: GuardedInit, guard: RemoteGuard, deps: GuardedDeps = {}): Promise<RemoteResult> {
  const proxy = proxyState(deps.env, deps.execArgv);
  const fail = (kind: "endpoint" | "egress" | "proxy" | "redirect" | "network", reason: string): RemoteResult => ({ ok: false, kind, reason, origin: ep.origin, proxyVars: proxy.vars });
  const again = parseRemoteEndpoint(`${ep.origin}${ep.basePath}`);
  if (!again.ok) return fail("endpoint", again.reason);
  const e = again.endpoint;
  if (!guard.allowedHosts.some((h) => typeof h === "string" && h.toLowerCase() === e.host)) return fail("egress", `${e.host} is not in this provider's egress list (${guard.allowedHosts.slice(0, 6).join(", ") || "empty"}) — no request`);
  if (!SAFE_PATH.test(path) || /(^|\/)\.\.?(\/|$)/.test(path)) return fail("endpoint", "the request path is not a plain path");
  if (proxy.active && !guard.allowProxy) return fail("proxy", `this process routes fetch through a proxy (${proxy.vars.join(", ")}) and this provider is not allowed through one (allowProxy) — no request`);
  let addresses: string[] = [];
  if (!proxy.active) {
    const resolved = await resolveRemoteEndpoint(e, deps.lookup);
    if (!resolved.ok) return fail("endpoint", resolved.reason);
    addresses = resolved.addresses;
  }
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${e.origin}${e.basePath}${path}`, { method: init.method ?? "GET", redirect: "manual", ...(init.headers ? { headers: init.headers } : {}), ...(init.body !== undefined ? { body: init.body } : {}), ...(init.signal ? { signal: init.signal } : {}) });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return fail("network", name === "AbortError" || name === "TimeoutError" ? "the request timed out" : "the provider did not answer (connection failed)");
  }
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect" || response.redirected) {
    try { await response.body?.cancel(); } catch { /* nothing to discard */ }
    return fail("redirect", `the provider answered ${response.status || "a redirect"} — redirects are not followed`);
  }
  return { ok: true, response, origin: e.origin, addresses, proxyVars: proxy.vars, proxied: proxy.active };
}
