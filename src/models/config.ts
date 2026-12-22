/**
 * `models.json`: who the model layer may talk to (ADR-036 §3).
 *
 *   $OPENGATE_HOME/models.json            the operator's file. ABSENT = the layer is off and nothing changes anywhere.
 *   <project>/.opengate/models.json       can only NARROW the home file (same direction as ADR-005 for policy).
 *
 * The gate never reads these files (K10); they are not keys of policy.json.
 *
 * Home file — strict, fail-closed. Anything this version does not understand rejects the WHOLE file (the layer stays off
 * and `doctor` says why): a silently dropped field is how "my remote provider works" turns out to be false.
 *
 * Providers:
 *   kind "local"                 a loopback URL; no key, no price, costs nothing we can bill.
 *   kind "anthropic" | "openai"  a REMOTE provider (the Anthropic Messages API / an OpenAI-compatible chat API). It needs
 *     - an https URL whose host is in the EGRESS MAP: the built-in host of its kind, or the hosts the operator lists;
 *     - a price for every model it may be asked for (USD per million tokens, in and out, both above zero) with the date
 *       the prices were read — a remote model without a price is a rejection, not a free call;
 *     - `limits.perCallUsd`, `limits.perSessionUsd` and `limits.perDayUsd`, written by the operator. There is no built-in
 *       money default: a remote provider with no ceiling rejects the file.
 *   A key VALUE never appears here. `key` is a reference: "store" (the model key store, `opengate model key set`),
 *   "env:NAME" or "vault:NAME". Any other key / token / header field is a rejection that names the field, never its value.
 *
 * Project file — lenient to read, strict in effect. It can pick a subset of the home file's providers and aliases, lower
 * the limits, switch the layer off, switch REMOTE providers off (`"remote": false` — the line a client repository
 * carries), or narrow the egress map to some of its hosts (`"egress": [...]`). Everything else (a new provider, another
 * URL, a higher limit, a wider scope, a host the home file does not have, an unknown key) is IGNORED AND NAMED; the rest of
 * the file still applies. A project file that cannot be read as an object switches the layer off for the project.
 *
 * Pure: no filesystem, no network here except `loadModels`, which only reads.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseLocalEndpoint, parseRemoteEndpoint, type LocalEndpoint, type RemoteEndpoint } from "./endpoint.ts";
import { findProjectFile } from "./project.ts";
import { scopeProblem, type ScopeOptions } from "./scope.ts";

export const MODELS_FILE = "models.json";
export const MAX_MODELS_FILE_BYTES = 256 * 1024;

export type ModelLimits = {
  /** Accepted calls per UTC day, all models together. A VOLUME cap: it does not bound money or subscription use. */
  perDayCalls: number;
  /** `max_tokens` sent with every request. */
  maxOutputTokens: number;
  /** Wall-clock deadline of one call. */
  timeoutMs: number;
  /** A prompt larger than this is refused before anything is sent. */
  maxPromptBytes: number;
  /** Files attached to one call (`ask --file`), all together, as read from disk. More is refused before anything is sent. */
  maxFileBytes: number;
};

export const DEFAULT_LIMITS: Readonly<ModelLimits> = { perDayCalls: 200, maxOutputTokens: 1024, timeoutMs: 120_000, maxPromptBytes: 200_000, maxFileBytes: 262_144 };
const LIMIT_RANGE: Readonly<Record<keyof ModelLimits, readonly [number, number]>> = {
  perDayCalls: [0, 100_000], maxOutputTokens: [1, 32_768], timeoutMs: [1_000, 600_000], maxPromptBytes: [1, 2_000_000], maxFileBytes: [0, 2_000_000],
};

/** The money ceilings of remote calls, in US dollars. Worst-case reservations are checked against all three (budget.ts). */
export type UsdLimits = {
  /** One call's worst case may not exceed this. */
  perCallUsd: number;
  /** One session's calls within 24 hours, together. */
  perSessionUsd: number;
  /** All calls of one UTC day, together. */
  perDayUsd: number;
};
const USD_KEYS = ["perCallUsd", "perSessionUsd", "perDayUsd"] as const;
export const USD_MAX = 10_000;
/** What `opengate model add` proposes for a first remote provider. A SUGGESTION the operator writes — never applied silently. */
export const SUGGESTED_USD_LIMITS: Readonly<UsdLimits> = { perCallUsd: 0.5, perSessionUsd: 3, perDayUsd: 10 };
/** The suggestion as one line of JSON to paste into models.json. Shown in the refusal; never applied by us. */
export const suggestedLimitsBlock = (): string => `"limits": ${JSON.stringify(SUGGESTED_USD_LIMITS).replace(/([{,:])/g, "$1 ").replace("}", " }")}`;

export type LocalProvider = {
  kind: "local";
  /** As written in the file. */
  baseUrl: string;
  /** The parsed, validated endpoint (never from the project file). */
  endpoint: LocalEndpoint;
  /** Directories this provider may be called from. Empty = nowhere; `"*"` = anywhere. */
  scope: string[];
  /** When present, the only model names this provider may be asked for. */
  models?: string[];
};

export type RemoteKind = "anthropic" | "openai";
export const REMOTE_KINDS: readonly RemoteKind[] = ["anthropic", "openai"];
/** The egress map's built-in entries: where a provider of each kind lives unless the operator lists other hosts. */
export const DEFAULT_EGRESS_HOSTS: Readonly<Record<RemoteKind, readonly string[]>> = { anthropic: ["api.anthropic.com"], openai: ["api.openai.com"] };

/** USD per million tokens. */
export type ModelPrice = { in: number; out: number };
export const PRICE_MAX_PER_MTOK = 100_000;
/** Prices older than this are still used, and every amount computed from them says so. */
export const PRICE_STALE_DAYS = 60;

export type RemoteProvider = {
  kind: RemoteKind;
  baseUrl: string;
  endpoint: RemoteEndpoint;
  scope: string[];
  /** The egress map entry: the only hosts this provider may be reached at. Always contains the endpoint's host. */
  hosts: string[];
  /** A REFERENCE, never a value: "store" | "env:NAME" | "vault:NAME". */
  key: string;
  /** model → price. Its keys are the only models this provider may be asked for. */
  prices: Record<string, ModelPrice>;
  /** `YYYY-MM-DD`: when the operator read these prices. */
  pricesAsOf: string;
  /** May this provider be reached through the process's proxy? Default false. */
  allowProxy: boolean;
};

export type Provider = LocalProvider | RemoteProvider;
export const isRemote = (p: Provider): p is RemoteProvider => p.kind !== "local";

export type AliasTarget = { provider: string; model: string };

export type ModelsConfig = {
  version: 1;
  enabled: boolean;
  providers: Record<string, Provider>;
  /** alias → ordered targets (the first usable one is called; fallback order is the operator's). */
  aliases: Record<string, AliasTarget[]>;
  limits: ModelLimits;
  /** Money ceilings; null when the file has none (then it has no remote provider either). */
  usd: UsdLimits | null;
  /** Directories where only LOCAL providers may be used, whatever a remote provider's own scope says. */
  localOnly: string[];
};

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const KEY_REF = /^(?:store|env:[A-Za-z_][A-Za-z0-9_]{0,127}|vault:[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o: Record<string, unknown>): string[] => Object.keys(o);
const show = (x: unknown): string => { let s: string; try { s = JSON.stringify(x) ?? String(x); } catch { s = String(x); } return s.length > 40 ? `${s.slice(0, 40)}…` : s; };

/** Fields that would hold a credential or a header. Their presence rejects a home file by NAME — the value is never echoed. */
const CREDENTIAL_FIELDS = ["apiKey", "api_key", "token", "auth", "authorization", "headers", "secret", "password", "organization", "proxy"];
/** Fields only a remote provider has. On a local provider they are a rejection. */
const REMOTE_ONLY_FIELDS = ["key", "prices", "price", "pricing", "inPerMTok", "outPerMTok", "hosts", "allowProxy"];

export function validName(x: unknown): x is string { return typeof x === "string" && NAME.test(x) && !["__proto__", "constructor", "prototype"].includes(x); }
export function validModelName(x: unknown): x is string { return typeof x === "string" && MODEL_NAME.test(x) && !/(^|\/)\.\.?(\/|$)/.test(x); }
export const validKeyRef = (x: unknown): x is string => typeof x === "string" && KEY_REF.test(x);
export const validHost = (x: unknown): x is string => typeof x === "string" && HOST.test(x);

/** `"ollama/qwen3:14b"` → `{ provider: "ollama", model: "qwen3:14b" }` (split at the first slash), or null. */
export function parseTarget(x: unknown): AliasTarget | null {
  if (isObject(x) && own(x).every((k) => k === "provider" || k === "model")) return validName(x.provider) && validModelName(x.model) ? { provider: x.provider, model: x.model } : null;
  if (typeof x !== "string") return null;
  const at = x.indexOf("/");
  if (at < 1) return null;
  const provider = x.slice(0, at), model = x.slice(at + 1);
  return validName(provider) && validModelName(model) ? { provider, model } : null;
}

const usdValue = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= USD_MAX;

function parseLimits(raw: unknown, problems: string[]): { limits: ModelLimits; usd: UsdLimits | null } {
  const out: ModelLimits = { ...DEFAULT_LIMITS };
  if (raw === undefined) return { limits: out, usd: null };
  if (!isObject(raw)) { problems.push(`"limits" is not an object`); return { limits: out, usd: null }; }
  const usd: Partial<UsdLimits> = {};
  for (const k of own(raw)) {
    if ((USD_KEYS as readonly string[]).includes(k)) {
      if (!usdValue(raw[k])) problems.push(`"limits.${k}" ${show(raw[k])} is not an amount in US dollars above 0 (at most ${USD_MAX})`);
      else usd[k as keyof UsdLimits] = raw[k] as number;
      continue;
    }
    if (!Object.hasOwn(LIMIT_RANGE, k)) { problems.push(`"limits.${k.slice(0, 40)}" is not a known limit`); continue; }
    const key = k as keyof ModelLimits, v = raw[k], [lo, hi] = LIMIT_RANGE[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) { problems.push(`"limits.${k}" ${show(v)} is not an integer ${lo}–${hi}`); continue; }
    out[key] = v;
  }
  const given = USD_KEYS.filter((k) => usd[k] !== undefined);
  if (!given.length) return { limits: out, usd: null };
  if (given.length < USD_KEYS.length) { problems.push(`"limits": ${USD_KEYS.filter((k) => usd[k] === undefined).join(", ")} missing — the three money limits (${USD_KEYS.join(", ")}) go together`); return { limits: out, usd: null }; }
  const u = usd as UsdLimits;
  if (u.perCallUsd > u.perSessionUsd || u.perSessionUsd > u.perDayUsd) problems.push(`"limits": perCallUsd ≤ perSessionUsd ≤ perDayUsd must hold (${u.perCallUsd} / ${u.perSessionUsd} / ${u.perDayUsd})`);
  return { limits: out, usd: u };
}

function parseScope(raw: unknown, at: string, scopeOptions: ScopeOptions, problems: string[]): string[] {
  const scope: string[] = [];
  if (raw !== undefined && !Array.isArray(raw)) problems.push(`${at} is not a list of directories`);
  for (const s of Array.isArray(raw) ? raw : []) {
    const why = scopeProblem(s, scopeOptions);
    if (why) problems.push(`${at} ${show(s)}: ${why}`); else if (!scope.includes(s as string)) scope.push(s as string);
  }
  return scope;
}

function parsePrices(raw: unknown, at: string, problems: string[], now: Date): { prices: Record<string, ModelPrice>; asOf: string } | null {
  if (!isObject(raw)) { problems.push(`${at}.prices is missing — a remote provider needs a price for every model it may be asked for: { "asOf": "YYYY-MM-DD", "perMTok": { "<model>": { "in": <USD>, "out": <USD> } } }`); return null; }
  const before = problems.length;
  for (const k of own(raw)) if (k !== "asOf" && k !== "perMTok") problems.push(`${at}.prices: unknown key "${k.slice(0, 40)}"`);
  const asOf = raw.asOf;
  const day = typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? Date.parse(`${asOf}T00:00:00Z`) : Number.NaN;
  if (!Number.isFinite(day)) problems.push(`${at}.prices.asOf must be the date you read the prices, as YYYY-MM-DD`);
  else if (day > now.getTime() + 86_400_000) problems.push(`${at}.prices.asOf ${asOf as string} is in the future`);
  const prices: Record<string, ModelPrice> = Object.create(null) as Record<string, ModelPrice>;
  if (!isObject(raw.perMTok) || !own(raw.perMTok).length) problems.push(`${at}.prices.perMTok must name at least one model with its price`);
  for (const [model, p] of isObject(raw.perMTok) ? Object.entries(raw.perMTok) : []) {
    if (!validModelName(model)) { problems.push(`${at}.prices.perMTok: ${show(model)} is not a model name`); continue; }
    const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= PRICE_MAX_PER_MTOK;
    if (!isObject(p) || !ok(p.in) || !ok(p.out) || own(p).some((k) => k !== "in" && k !== "out")) { problems.push(`${at}.prices.perMTok.${model}: needs "in" and "out" in US dollars per million tokens, both above 0 — a missing or zero price is refused, not treated as free`); continue; }
    prices[model] = { in: p.in, out: p.out };
  }
  return problems.length === before ? { prices, asOf: asOf as string } : null;
}

export type ParsedHome = { ok: true; config: ModelsConfig } | { ok: false; problems: string[] };
export type ParseOptions = ScopeOptions & { now?: Date };

/** The home file, from already-parsed JSON. Any problem rejects the whole file. */
export function parseHomeModels(raw: unknown, options: ParseOptions = {}): ParsedHome {
  const problems: string[] = [];
  const now = options.now ?? new Date();
  if (!isObject(raw)) return { ok: false, problems: ["models.json is not a JSON object"] };
  for (const k of own(raw)) if (!["version", "enabled", "providers", "aliases", "limits", "localOnly"].includes(k)) problems.push(`unknown key "${k.slice(0, 40)}"`);
  if (raw.version !== 1) problems.push(`"version" must be 1`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") problems.push(`"enabled" must be true or false`);
  const providers: Record<string, Provider> = Object.create(null) as Record<string, Provider>;
  if (raw.providers !== undefined && !isObject(raw.providers)) problems.push(`"providers" is not an object`);
  for (const [name, p] of isObject(raw.providers) ? Object.entries(raw.providers) : []) {
    const at = `providers.${name.slice(0, 40)}`;
    if (!validName(name)) { problems.push(`${at}: a provider name is 1–32 of a-z 0-9 . _ - (starting with a letter or digit)`); continue; }
    if (!isObject(p)) { problems.push(`${at} is not an object`); continue; }
    const before = problems.length;
    // A credential-shaped field is named and never shown, whatever the provider's kind.
    for (const k of own(p)) if (CREDENTIAL_FIELDS.includes(k)) problems.push(`${at}.${k}: a key, token or header never goes in this file — store the key with \`opengate model key set ${name}\` and leave "key" out (or write "key": "env:NAME")`);
    const kind = p.kind;
    if (kind === "local") {
      for (const k of own(p)) {
        if (CREDENTIAL_FIELDS.includes(k)) continue;
        if (REMOTE_ONLY_FIELDS.includes(k)) problems.push(`${at}.${k}: a local provider has no key, price, host list or proxy setting (those belong to kind "anthropic" / "openai")`);
        else if (!["kind", "baseUrl", "scope", "models"].includes(k)) problems.push(`${at}: unknown key "${k.slice(0, 40)}"`);
      }
      const ep = parseLocalEndpoint(p.baseUrl);
      if (!ep.ok) problems.push(`${at}.baseUrl: ${ep.reason}`);
      const scope = parseScope(p.scope, `${at}.scope`, options, problems);
      let models: string[] | undefined;
      if (p.models !== undefined) {
        if (!Array.isArray(p.models) || !p.models.every(validModelName)) problems.push(`${at}.models is not a list of model names`);
        else models = [...new Set(p.models as string[])];
      }
      if (problems.length === before && ep.ok) providers[name] = { kind: "local", baseUrl: p.baseUrl as string, endpoint: ep.endpoint, scope, ...(models ? { models } : {}) };
      continue;
    }
    if (kind !== "anthropic" && kind !== "openai") { problems.push(`${at}.kind ${show(kind)}: a provider is "local" (loopback), "anthropic" (the Anthropic Messages API) or "openai" (an OpenAI-compatible chat API)`); continue; }
    for (const k of own(p)) {
      if (CREDENTIAL_FIELDS.includes(k)) continue;
      if (!["kind", "baseUrl", "scope", "key", "prices", "hosts", "allowProxy"].includes(k)) problems.push(k === "models" ? `${at}.models: a remote provider's models are the ones it has a price for (prices.perMTok) — remove "models"` : `${at}: unknown key "${k.slice(0, 40)}"`);
    }
    const ep = parseRemoteEndpoint(p.baseUrl);
    if (!ep.ok) problems.push(`${at}.baseUrl: ${ep.reason}`);
    const scope = parseScope(p.scope, `${at}.scope`, options, problems);
    // "key" — a reference. Whatever else was written there is NOT echoed: it may be the key itself.
    const key = p.key === undefined ? "store" : p.key;
    if (!validKeyRef(key)) problems.push(`${at}.key must be "store", "env:NAME" or "vault:NAME" — a key's value never goes in this file (opengate model key set ${name})`);
    let hosts: string[] = [...DEFAULT_EGRESS_HOSTS[kind]];
    if (p.hosts !== undefined) {
      if (!Array.isArray(p.hosts) || !p.hosts.length || p.hosts.length > 8 || !p.hosts.every(validHost)) problems.push(`${at}.hosts must list 1–8 lower-case host names (the egress map for this provider)`);
      else hosts = [...new Set(p.hosts as string[])];
    }
    if (ep.ok && !hosts.includes(ep.endpoint.host)) problems.push(`${at}.baseUrl: ${ep.endpoint.host} is not in this provider's egress map (${hosts.join(", ")}) — for another host than the built-in one of kind "${kind}", list it yourself: "hosts": ["${ep.endpoint.host}"]`);
    if (p.allowProxy !== undefined && typeof p.allowProxy !== "boolean") problems.push(`${at}.allowProxy must be true or false`);
    const priced = parsePrices(p.prices, at, problems, now);
    if (problems.length === before && ep.ok && priced) providers[name] = { kind, baseUrl: p.baseUrl as string, endpoint: ep.endpoint, scope, hosts, key: key as string, prices: priced.prices, pricesAsOf: priced.asOf, allowProxy: p.allowProxy === true };
  }
  const aliases: Record<string, AliasTarget[]> = Object.create(null) as Record<string, AliasTarget[]>;
  if (raw.aliases !== undefined && !isObject(raw.aliases)) problems.push(`"aliases" is not an object`);
  for (const [alias, t] of isObject(raw.aliases) ? Object.entries(raw.aliases) : []) {
    const at = `aliases.${alias.slice(0, 40)}`;
    if (!validName(alias)) { problems.push(`${at}: an alias is 1–32 of a-z 0-9 . _ -`); continue; }
    const list = Array.isArray(t) ? t : [t];
    if (!list.length || list.length > 8) { problems.push(`${at} must name 1–8 targets`); continue; }
    const targets: AliasTarget[] = [];
    for (const x of list) {
      const target = parseTarget(x);
      if (!target) { problems.push(`${at}: ${show(x)} is not "provider/model"`); continue; }
      if (!isObject(raw.providers) || !Object.hasOwn(raw.providers, target.provider)) { problems.push(`${at}: provider "${target.provider}" is not defined`); continue; }
      const prov = providers[target.provider]; // undefined when the provider itself was rejected: the file is rejected anyway
      if (prov && isRemote(prov)) { if (!Object.hasOwn(prov.prices, target.model)) { problems.push(`${at}: model "${target.model}" has no price in providers.${target.provider}.prices.perMTok — a remote model without a price is not callable`); continue; } }
      else if (prov?.models && !prov.models.includes(target.model)) { problems.push(`${at}: model "${target.model}" is not in providers.${target.provider}.models`); continue; }
      targets.push(target);
    }
    aliases[alias] = targets;
  }
  const { limits, usd } = parseLimits(raw.limits, problems);
  const declaredRemote = isObject(raw.providers) && Object.values(raw.providers).some((p) => isObject(p) && (p.kind === "anthropic" || p.kind === "openai"));
  if (declaredRemote && !usd && !problems.some((p) => p.startsWith(`"limits`) && /Usd/.test(p))) {
    problems.push(`a remote provider needs money limits that YOU write — there is no built-in default, so this file is refused. A block to paste into models.json and edit (a suggestion; the numbers are yours to choose): ${suggestedLimitsBlock()}`);
  }
  const localOnly = parseScope(raw.localOnly, `"localOnly"`, options, problems);
  if (problems.length) return { ok: false, problems };
  return { ok: true, config: { version: 1, enabled: raw.enabled !== false, providers, aliases, limits, usd, localOnly } };
}

export type Narrowed = { config: ModelsConfig; /** What the project file asked for and did not get, in words. */ ignored: string[]; /** True when the project file switched the layer off (or could not be read). */ off: boolean; /** True when the project file switched REMOTE providers off. */ remoteOff: boolean };

/**
 * Apply a project file to the home config. The result is always a SUBSET of `home`: providers and aliases are the home
 * file's own objects or absent, limits are never higher, `enabled` is never turned on, a host is never added.
 *
 *   { "version": 1, "enabled": false }                              off for this project
 *   { "version": 1, "remote": false }                               local providers only here (a client repository)
 *   { "version": 1, "egress": ["api.anthropic.com"] }               of the remote providers, only those at these hosts
 *   { "version": 1, "providers": ["ollama"], "aliases": ["local"],  only these
 *     "limits": { "perDayCalls": 20, "perDayUsd": 1 } }             lower caps
 */
export function narrowWithProject(home: ModelsConfig, raw: unknown): Narrowed {
  const ignored: string[] = [];
  const offConfig = (): ModelsConfig => ({ ...home, enabled: false, providers: Object.create(null) as Record<string, Provider>, aliases: Object.create(null) as Record<string, AliasTarget[]> });
  if (!isObject(raw)) return { config: offConfig(), ignored: ["the project models.json is not a JSON object — the model layer is off for this project"], off: true, remoteOff: true };
  if (raw.version !== 1) return { config: offConfig(), ignored: [`the project models.json has "version" ${show(raw.version)}, not 1 — the model layer is off for this project`], off: true, remoteOff: true };
  for (const k of own(raw)) if (!["version", "enabled", "providers", "aliases", "limits", "remote", "egress"].includes(k)) ignored.push(`"${k.slice(0, 40)}": unknown key, ignored`);
  let enabled = home.enabled;
  if (raw.enabled === false) enabled = false;
  else if (raw.enabled !== undefined && raw.enabled !== true) { enabled = false; ignored.push(`"enabled" ${show(raw.enabled)} is not true/false — read as false (a project file can only narrow)`); }
  else if (raw.enabled === true && !home.enabled) ignored.push(`"enabled": true — the home file has the layer off; a project file cannot switch it on`);

  let providers = home.providers;
  if (raw.providers !== undefined) {
    const picked: Record<string, Provider> = Object.create(null) as Record<string, Provider>;
    if (!Array.isArray(raw.providers)) ignored.push(`"providers" must be a list of provider NAMES from the home file — a project file cannot define or change a provider; none are selected`);
    for (const n of Array.isArray(raw.providers) ? raw.providers : []) {
      if (typeof n === "string" && Object.hasOwn(home.providers, n)) picked[n] = home.providers[n]!;
      else ignored.push(`providers: ${show(n)} is not a provider of the home file — ignored (a project file cannot add one)`);
    }
    providers = picked;
  }
  // Remote providers: off entirely, or only those whose host the project lists. Never more than the home file has.
  let remoteOff = false;
  const dropRemote = (keep: (p: RemoteProvider) => boolean): void => {
    const next: Record<string, Provider> = Object.create(null) as Record<string, Provider>;
    for (const [n, p] of Object.entries(providers)) if (!isRemote(p) || keep(p)) next[n] = p;
    providers = next;
  };
  if (raw.remote !== undefined && raw.remote !== true) {
    if (raw.remote !== false) ignored.push(`"remote" ${show(raw.remote)} is not true/false — read as false (a project file can only narrow)`);
    remoteOff = true;
    dropRemote(() => false);
  }
  if (raw.egress !== undefined) {
    const homeHosts = new Set(Object.values(home.providers).filter(isRemote).map((p) => p.endpoint.host));
    const allowed = new Set<string>();
    if (!Array.isArray(raw.egress)) ignored.push(`"egress" must be a list of host names the home file already allows — no remote host is selected`);
    for (const h of Array.isArray(raw.egress) ? raw.egress : []) {
      if (typeof h === "string" && homeHosts.has(h.toLowerCase())) allowed.add(h.toLowerCase());
      else ignored.push(`egress: ${show(h)} is not a host of a remote provider in the home file — ignored (a project file cannot add a host)`);
    }
    dropRemote((p) => allowed.has(p.endpoint.host));
  }
  let aliasNames = own(home.aliases);
  if (raw.aliases !== undefined) {
    const keep: string[] = [];
    if (!Array.isArray(raw.aliases)) ignored.push(`"aliases" must be a list of alias NAMES from the home file — a project file cannot define or change an alias; none are selected`);
    for (const n of Array.isArray(raw.aliases) ? raw.aliases : []) {
      if (typeof n === "string" && Object.hasOwn(home.aliases, n)) { if (!keep.includes(n)) keep.push(n); }
      else ignored.push(`aliases: ${show(n)} is not an alias of the home file — ignored (a project file cannot add one)`);
    }
    aliasNames = keep;
  }
  const aliases: Record<string, AliasTarget[]> = Object.create(null) as Record<string, AliasTarget[]>;
  for (const n of aliasNames) {
    const targets = home.aliases[n]!.filter((t) => Object.hasOwn(providers, t.provider));
    if (targets.length) aliases[n] = targets;
  }
  const limits: ModelLimits = { ...home.limits };
  const usd: UsdLimits | null = home.usd ? { ...home.usd } : null;
  if (raw.limits !== undefined && !isObject(raw.limits)) ignored.push(`"limits" is not an object — ignored`);
  for (const [k, v] of isObject(raw.limits) ? Object.entries(raw.limits) : []) {
    if ((USD_KEYS as readonly string[]).includes(k)) {
      const key = k as keyof UsdLimits;
      if (!usd) { ignored.push(`limits.${k}: the home file has no money limits (and so no remote provider) — ignored`); continue; }
      if (!usdValue(v)) { ignored.push(`limits.${k} ${show(v)} is not an amount in US dollars above 0 — ignored`); continue; }
      if (v > home.usd![key]) { ignored.push(`limits.${k} ${v} is higher than the home file's ${home.usd![key]} — ignored (a project file can only lower a limit)`); continue; }
      usd[key] = v;
      continue;
    }
    if (!Object.hasOwn(LIMIT_RANGE, k)) { ignored.push(`limits.${k.slice(0, 40)}: unknown limit, ignored`); continue; }
    const key = k as keyof ModelLimits, [lo] = LIMIT_RANGE[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < lo) { ignored.push(`limits.${k} ${show(v)} is not an integer ≥ ${lo} — ignored`); continue; }
    if (v > home.limits[key]) { ignored.push(`limits.${k} ${v} is higher than the home file's ${home.limits[key]} — ignored (a project file can only lower a limit)`); continue; }
    limits[key] = v;
  }
  // A lowered ceiling keeps the three in order: a lower day cap pulls the session and call caps down with it.
  if (usd) { usd.perSessionUsd = Math.min(usd.perSessionUsd, usd.perDayUsd); usd.perCallUsd = Math.min(usd.perCallUsd, usd.perSessionUsd); }
  return { config: { version: 1, enabled, providers, aliases, limits, usd, localOnly: home.localOnly }, ignored, off: !enabled && home.enabled, remoteOff };
}

// ── reading the two files ───────────────────────────────────────────────────

export type ModelsState =
  | { state: "absent"; path: string }
  | { state: "invalid"; path: string; problems: string[] }
  | { state: "ok"; path: string; config: ModelsConfig; /** The home config before the project file. */ home: ModelsConfig; project?: { path: string; ignored: string[]; off: boolean; remoteOff: boolean } };

export const homeModelsPath = (opengateHome: string): string => join(opengateHome, MODELS_FILE);
export const projectModelsPath = (cwd: string): string => join(cwd, ".opengate", MODELS_FILE);

function readJson(path: string): { found: false } | { found: true; value?: unknown; problem?: string; mode: number } {
  let mode = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { found: true, problem: "not a regular file", mode };
    if (st.size > MAX_MODELS_FILE_BYTES) return { found: true, problem: `larger than ${MAX_MODELS_FILE_BYTES} bytes`, mode };
    mode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { found: false };
    return { found: true, problem: "cannot be read", mode };
  }
  try { return { found: true, value: JSON.parse(readFileSync(path, "utf8")) as unknown, mode }; } catch { return { found: true, problem: "is not valid JSON (or cannot be read)", mode }; }
}

/**
 * Read the home file and, when `cwd` is given, the project file. Read-only; never throws.
 * No home file → `absent` (the layer is off; a project file alone means nothing).
 * A home file another user can write (POSIX group/other write bit) is rejected: whoever can edit it chooses where prompts go.
 */
export function loadModels(opengateHome: string, cwd?: string | null, o: ParseOptions = {}): ModelsState {
  const path = homeModelsPath(opengateHome);
  const file = readJson(path);
  if (!file.found) return { state: "absent", path };
  if (file.problem) return { state: "invalid", path, problems: [`models.json ${file.problem}`] };
  if ((o.platform ?? process.platform) !== "win32" && file.mode & 0o022) return { state: "invalid", path, problems: [`models.json is writable by group or others (mode ${file.mode.toString(8)}) — chmod 600`] };
  const parsed = parseHomeModels(file.value, o);
  if (!parsed.ok) return { state: "invalid", path, problems: parsed.problems };
  const home = parsed.config;
  if (!cwd) return { state: "ok", path, config: home, home };
  // The nearest project file from cwd up to the project root (project.ts): a call from repo/src is governed by repo's file.
  const projectPath = findProjectFile(cwd, MODELS_FILE, path, o.home !== undefined ? { home: o.home } : {});
  if (!projectPath) return { state: "ok", path, config: home, home };
  const proj = readJson(projectPath);
  if (!proj.found) return { state: "ok", path, config: home, home };
  const narrowed = narrowWithProject(home, proj.problem ? null : proj.value);
  return { state: "ok", path, config: narrowed.config, home, project: { path: projectPath, ignored: narrowed.ignored, off: narrowed.off, remoteOff: narrowed.remoteOff } };
}
