/**
 * `ask`: one prompt to one configured model, the answer back as DATA (ADR-036, trust tier 1).
 *
 * Prompt-only: no tools are offered to the model, nothing is persisted — the prompt and the answer live in memory and
 * in the caller's own output, never on disk. Files are attached only when the caller names them (`ask --file`, the CLI
 * only): project files, after the redaction pass, within a size cap (context-pack.ts); the receipt lists their paths,
 * sizes and digests. The ledger gets a `ModelCall` receipt with the
 * provider, the real origin, sizes, token counts, timing and SHA-256 digests of the prompt and the answer: NO TEXT.
 *
 * A LOCAL provider (loopback) costs nothing we can bill and spends one call of the daily count. A REMOTE provider
 * (kind "anthropic" / "openai") sends the prompt off this machine, to the one host its egress map entry names, with the
 * key in a header; before anything is sent its WORST-CASE cost is reserved against the per-call, per-session and per-day
 * ceilings in one write transaction (budget.ts). Its receipt carries the egress entry, the reservation, the price used
 * and — when the provider reported its tokens — a cost computed from the operator's price table. A cost that is not
 * known is recorded as unknown (null), never 0, and its reservation stays charged.
 *
 * Order of refusals (each one before any socket): layer off → config invalid → unknown alias / narrowed away by the
 * project → prompt shape → a critical secret shape in the prompt → [files: not attachable, or still credential-shaped
 * after redaction] → prompt size with files → no in-scope target (or a local-only directory) → no
 * ledger → [remote: no key → over a money ceiling] → daily call limit / clock. Fail-closed (K12).
 *
 * What this does NOT promise: that the answer is right or free of instructions (it is untrusted text); that the injection
 * taint follows it into the host session (session binding is unsolved — `taintLink` in `describeModels`); that the local
 * port is the operator's model (T-27.15); that a provider's invoice equals the amounts here (they are computed from the
 * operator's price table and, before sending, from a byte estimate).
 */
import { createHash } from "node:crypto";
import type { Ledger } from "../ledger.ts";
import { critical, findings } from "../redact.ts";
import { vaultGet, type VaultDeps } from "../vault.ts";
import { PRICE_STALE_DAYS, isRemote, loadModels, validName, type AliasTarget, type ModelsConfig, type ModelsState, type ParseOptions, type Provider, type RemoteProvider } from "./config.ts";
import { inScope } from "./scope.ts";
import { costUsd, modelCallsToday, modelSpend, releaseModelCall, reserveModelCall, reserveModelSpend, worstCaseUsd } from "./budget.ts";
import { chatCompletion, openaiBody } from "./carrier-openai.ts";
import { anthropicBody, anthropicMessages } from "./carrier-anthropic.ts";
import type { CarrierTarget, ChatResult } from "./carrier.ts";
import type { GuardedDeps } from "./endpoint.ts";
import { KeyStoreError, getModelKey, type KeyStoreDeps } from "./keys.ts";
import { packFiles, type PackedFile } from "./context-pack.ts";
import { KnownValueScanner } from "../taint.ts";
import { incidentOn } from "../mode.ts";

export type AskInput = {
  alias: string;
  prompt: string;
  /** Where the call is made from — decides scope and the project file. */
  cwd: string | null;
  agent: string;
  sessionId: string;
  via: "cli" | "mcp";
  /** Lower the output cap for this call; never raises it above the configured limit. */
  maxTokens?: number;
  /** Files to attach (paths as typed, relative to `cwd`). Checked, redacted and capped by context-pack.ts. */
  files?: readonly string[];
};

export type AskDeps = GuardedDeps & {
  ledger: Ledger | null; opengateHome: string; now?: () => Date; scope?: ParseOptions;
  /** Test seams for the key store and the vault; never a key value. */ keys?: KeyStoreDeps; vault?: VaultDeps;
  /** The secret values Golden Gate holds, masked in attached files. Asked for only when files are attached. */
  knownSecrets?: () => string[];
};

export type AskUsage = {
  /** As the provider reported them, or a bytes÷4 ESTIMATE when it did not (`estimated: true`; shown with `~`). */
  inputTokens: number; outputTokens: number; estimated: boolean;
  /**
   * What the call cost. `local`: 0, nothing we can bill. `table`: the provider's reported tokens × the operator's price
   * table (an amount computed here, not the provider's invoice). `unknown`: the provider reported no usage — `costUsd` is
   * null, never 0, and the call's full reservation stays charged against the budget.
   */
  costUsd: number | null; costBasis: "local" | "table" | "unknown";
  /** The price table was read more than PRICE_STALE_DAYS ago: the amount is shown with `~`. */
  priceStale?: boolean;
  /** Remote calls: what was reserved before sending (the worst case). */
  reservedUsd?: number;
};

export type AskCode = "off" | "config-invalid" | "unknown-alias" | "bad-prompt" | "secret-in-prompt" | "out-of-scope" | "remote-off" | "key" | "ledger" | "budget" | "clock" | "endpoint" | "egress" | "proxy" | "redirect" | "network" | "http" | "bad-response" | "too-large" | "file" | "incident";

export type AskResult =
  | { status: "done"; text: string; alias: string; model: string; origin: string; remote: boolean; usage: AskUsage; receipt: number; ms: number; calls: { today: number; perDay: number }; /** Attached files: path, size and digest as read, size sent, values masked. */ files?: PackedFile[]; spend?: { dayUsd: number; perDayUsd: number; sessionUsd: number; perSessionUsd: number }; finishReason: string | null }
  | { status: "refused" | "failed"; code: AskCode; message: string; receipt: number | null; alias: string | null };

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const estimate = (bytes: number): number => Math.ceil(bytes / 4);

/** Is `cwd` inside one of the home file's local-only directories? */
export function localOnlyHere(config: ModelsConfig, cwd: string | null, scope: ParseOptions = {}): boolean {
  return config.localOnly.length > 0 && inScope(cwd, config.localOnly, scope).ok;
}

/**
 * The first target of an alias whose provider may be used from `cwd`. Order is the operator's. A remote provider is
 * skipped in a local-only directory whatever its own scope says (deny wins).
 */
export function pickTarget(config: ModelsConfig, alias: string, cwd: string | null, scope: ParseOptions = {}): { target: AliasTarget; provider: Provider } | null {
  const localOnly = localOnlyHere(config, cwd, scope);
  for (const target of config.aliases[alias] ?? []) {
    const provider = Object.hasOwn(config.providers, target.provider) ? config.providers[target.provider]! : null;
    if (!provider || (localOnly && isRemote(provider))) continue;
    if (inScope(cwd, provider.scope, scope).ok) return { target, provider };
  }
  return null;
}

/**
 * A remote provider's key VALUE, read at call time from where its reference points. The result is used for one request
 * header. `{ problem }` is a sentence safe to show: it never contains a value.
 */
export function resolveKey(name: string, provider: RemoteProvider, deps: Pick<AskDeps, "opengateHome" | "env" | "keys" | "vault">): { key: string } | { problem: string } {
  const ref = provider.key;
  let value: string | undefined;
  try {
    if (ref === "store") value = getModelKey(deps.opengateHome, name, deps.keys ?? {});
    else if (ref.startsWith("env:")) value = (deps.env ?? process.env)[ref.slice(4)];
    else if (ref.startsWith("vault:")) value = vaultGet(ref.slice(6), deps.vault ?? {});
  } catch (e) {
    return { problem: e instanceof KeyStoreError ? e.message : `the key for "${name}" could not be read` };
  }
  if (!value || !value.trim()) return { problem: ref === "store" ? `no key is stored for "${name}" — opengate model key set ${name}` : `the key reference ${ref} of "${name}" points at nothing (not set)` };
  if (/[\r\n\u0000]/.test(value) || Buffer.byteLength(value, "utf8") > 8192) return { problem: `the key for "${name}" is not usable as a header value (a line break, a NUL, or too long)` };
  return { key: value.trim() };
}

export async function ask(input: AskInput, deps: AskDeps): Promise<AskResult> {
  const now = deps.now ?? (() => new Date());
  const state = loadModels(deps.opengateHome, input.cwd, deps.scope);
  const aliasShown = validName(input.alias) ? input.alias : null;
  const no = (status: "refused" | "failed", code: AskCode, message: string, receipt: number | null = null): AskResult => ({ status, code, message, receipt, alias: aliasShown });

  // Off or unreadable: nothing is written anywhere — with no (valid) models.json this command changes nothing.
  if (state.state === "absent") return no("refused", "off", "the model layer is off: there is no models.json (opengate model add … creates one)");
  if (state.state === "invalid") return no("refused", "config-invalid", `models.json is not usable — the model layer stays off: ${state.problems[0] ?? "invalid"}${state.problems.length > 1 ? ` (+${state.problems.length - 1} more; opengate model list)` : ""}`);
  const config = state.config;
  if (!config.enabled) return no("refused", "off", state.project?.off ? "the model layer is switched off for this project (its .opengate/models.json)" : "the model layer is switched off (\"enabled\": false in models.json)");

  const base = { agent: input.agent.slice(0, 64) || "unknown", sessionId: input.sessionId.slice(0, 128) || input.via, toolName: "ask", cwd: input.cwd };
  let promptBytes = typeof input.prompt === "string" ? Buffer.byteLength(input.prompt, "utf8") : 0;
  /** A refusal receipt: code and sizes, never the prompt. A receipt that cannot be written does not change the refusal. */
  const refuse = (code: AskCode, message: string, extra: Record<string, unknown> = {}): AskResult => {
    let id: number | null = null;
    try { id = deps.ledger?.append({ ...base, eventType: "ModelCallRefused", payload: { via: input.via, alias: aliasShown, code, promptBytes, ...extra } }).id ?? null; } catch { id = null; }
    return no("refused", code, message, id);
  };

  if (!aliasShown || !Object.hasOwn(config.aliases, aliasShown)) {
    // An alias the home file has and this project's file narrowed away is not "unknown": say what switched it off.
    if (aliasShown && state.project && Object.hasOwn(state.home.aliases, aliasShown)) {
      const remoteOnly = state.home.aliases[aliasShown]!.every((t) => { const p = state.home.providers[t.provider]; return !!p && isRemote(p); });
      return state.project.remoteOff && remoteOnly
        ? refuse("remote-off", `"${aliasShown}" has only remote providers, and remote providers are switched off for this project ("remote": false in its .opengate/models.json) — nothing was sent`)
        : refuse("out-of-scope", `"${aliasShown}" is not usable in this project: its .opengate/models.json narrows it away — nothing was sent`);
    }
    const known = Object.keys(config.aliases);
    return refuse("unknown-alias", `"${String(input.alias).slice(0, 40)}" is not a configured model alias${known.length ? ` (configured: ${known.slice(0, 12).join(", ")})` : " (none are configured here)"}`);
  }
  if (typeof input.prompt !== "string" || !input.prompt.trim()) return refuse("bad-prompt", "the prompt is empty");
  if (promptBytes > config.limits.maxPromptBytes) return refuse("bad-prompt", `the prompt is ${promptBytes} bytes; the limit is ${config.limits.maxPromptBytes} (limits.maxPromptBytes)`);
  const found = findings(input.prompt);
  if (critical(found)) {
    const classes = [...new Set(found.map((f) => f.kind))].slice(0, 6);
    return refuse("secret-in-prompt", `the prompt carries what looks like a credential (${classes.join(", ")}) — not sent; remove it or pass a reference instead`, { classes });
  }
  // Attached files: checked on their real path, read once, sent only as redacted text (context-pack.ts).
  let prompt = input.prompt;
  let files: PackedFile[] = [];
  if (input.files?.length) {
    let known: KnownValueScanner | null = null;
    try { known = deps.knownSecrets ? new KnownValueScanner(deps.knownSecrets()) : null; } catch { known = null; }
    const packed = packFiles(input.files, input.cwd, { maxFileBytes: config.limits.maxFileBytes, opengateHome: deps.opengateHome, ...(deps.scope?.home !== undefined ? { home: deps.scope.home } : {}), known });
    if (!packed.ok) return refuse("file", packed.message, { why: packed.why, fileCount: input.files.length });
    files = packed.files;
    const fileMeta = { files, fileBytes: packed.totalBytes };
    // Fail-closed: what is about to be sent is scanned again; a credential shape that survived redaction stops the call.
    const left = findings(packed.text);
    if (critical(left)) return refuse("file", "an attached file still carries what looks like a credential after redaction — nothing was sent", { why: "secret-after-redaction", classes: [...new Set(left.map((f) => f.kind))].slice(0, 6), ...fileMeta });
    prompt = input.prompt + packed.text;
    promptBytes = Buffer.byteLength(prompt, "utf8");
    if (promptBytes > config.limits.maxPromptBytes) return refuse("bad-prompt", `the prompt with its ${files.length} attached file(s) is ${promptBytes} bytes; the limit is ${config.limits.maxPromptBytes} (limits.maxPromptBytes)`, fileMeta);
  }
  const picked = pickTarget(config, aliasShown, input.cwd, deps.scope);
  if (!picked) {
    const hasRemote = config.aliases[aliasShown]!.some((t) => { const p = config.providers[t.provider]; return !!p && isRemote(p); });
    if (hasRemote && localOnlyHere(config, input.cwd, deps.scope)) return refuse("remote-off", `this directory is local-only ("localOnly" in models.json) and "${aliasShown}" has no local provider usable here — nothing was sent`);
    return refuse("out-of-scope", `no provider behind "${aliasShown}" may be used from this directory (providers.<name>.scope in models.json; no match means no call)`);
  }
  const { target, provider } = picked;

  const maxTokens = Number.isInteger(input.maxTokens) && input.maxTokens! > 0 ? Math.min(input.maxTokens!, config.limits.maxOutputTokens) : config.limits.maxOutputTokens;
  const remote = isRemote(provider);
  const common = { via: input.via, alias: aliasShown, provider: target.provider, model: target.model, origin: provider.endpoint.origin, ...(remote ? { kind: provider.kind, egress: { host: provider.endpoint.host, allowed: provider.hosts } } : {}), ...(files.length ? { files, fileBytes: files.reduce((n, f) => n + f.bytes, 0) } : {}) };
  if (!deps.ledger) return no("refused", "ledger", "the ledger cannot be opened, so the call can be neither counted nor receipted — no call");
  const request = { model: target.model, prompt, maxTokens, timeoutMs: config.limits.timeoutMs };
  const promptSha256 = sha256(prompt);

  // ── a REMOTE provider: key, worst-case reservation, then one request ──────────────────────────────────────────────
  if (remote) {
    // Incident mode (mode.ts): nothing leaves for a remote provider. An unreadable mode is an incident (K12).
    let incident = true;
    try { incident = deps.ledger ? incidentOn(deps.ledger) : false; } catch { incident = true; }
    if (incident) return refuse("incident", "incident mode is on (`opengate mode`) — remote model calls are refused; a local model still answers. Nothing was sent", { provider: target.provider });
    const usd = config.usd;
    const price = Object.hasOwn(provider.prices, target.model) ? provider.prices[target.model]! : null;
    // Unreachable through a valid file (the parser rejects a remote provider without limits or a price); K12 all the same.
    if (!usd || !price) return refuse("budget", "this remote call has no money limit or no price to be checked against — no call");
    const k = resolveKey(target.provider, provider, deps);
    if ("problem" in k) return refuse("key", `${k.problem} — nothing was sent`, { provider: target.provider, keyRef: provider.key.startsWith("env:") || provider.key.startsWith("vault:") ? provider.key.slice(0, provider.key.indexOf(":")) : "store" });
    // The provider's own key is a value we know: a prompt (or an attached file) that carries it is not sent.
    if (prompt.includes(k.key)) return refuse("secret-in-prompt", "the prompt carries this provider's own API key — not sent", { classes: ["known-key"] });
    const requestBytes = Buffer.byteLength(provider.kind === "anthropic" ? anthropicBody(request) : openaiBody(request), "utf8");
    const { inputTokensEstimate, worstUsd } = worstCaseUsd(requestBytes, maxTokens, price);
    const priceStale = now().getTime() - Date.parse(`${provider.pricesAsOf}T00:00:00Z`) > PRICE_STALE_DAYS * 86_400_000;
    const reservation = reserveModelSpend(deps.ledger, {
      caps: usd, callCap: config.limits.perDayCalls, worstUsd, priceAsOf: provider.pricesAsOf, sessionId: base.sessionId,
      event: { ...base, payload: { ...common, promptBytes, requestBytes, maxTokens, inputTokensEstimate, ...(priceStale ? { priceStale: true } : {}) } },
    }, now());
    if (!reservation.ok) {
      const code: AskCode = reservation.why === "clock" ? "clock" : reservation.why === "ledger" ? "ledger" : "budget";
      return refuse(code, reservation.message, { provider: target.provider, why: reservation.why, worstUsd, ...(reservation.used !== null ? { used: reservation.used } : {}), cap: reservation.cap, ...(reservation.dayUsd !== undefined ? { dayUsd: reservation.dayUsd, sessionUsd: reservation.sessionUsd } : {}), limits: usd });
    }
    const carrierTarget: CarrierTarget = { remote: true, endpoint: provider.endpoint, guard: { allowedHosts: provider.hosts, allowProxy: provider.allowProxy }, key: k.key };
    let r: ChatResult;
    try {
      r = provider.kind === "anthropic" ? await anthropicMessages(carrierTarget, request, deps) : await chatCompletion(carrierTarget, request, deps);
    } catch {
      r = { ok: false, kind: "network", message: "the call failed unexpectedly", status: null, sent: true, billed: null, requestBytes, origin: provider.endpoint.origin, proxyVars: [], ms: 0 };
    }
    const proxy = r.proxyVars.length ? { proxyVars: r.proxyVars } : {};
    const money = { reservedUsd: worstUsd, priceAsOf: provider.pricesAsOf, price: { inPerMTok: price.in, outPerMTok: price.out }, ...(priceStale ? { priceStale: true } : {}) };
    if (!r.ok) {
      // Nothing reached the provider: the reservation goes back. A provider's 4xx is a known zero. Anything else stays
      // reserved at the worst case — an unknown cost is never booked as nothing.
      const released = !r.sent && releaseModelCall(deps.ledger, reservation, r.kind, base, now());
      const known = r.sent && r.billed === false ? { costUsd: 0, costBasis: "provider-refused" } : { costUsd: null, costBasis: released ? "not-sent" : "unknown" };
      let id: number | null = null;
      try {
        id = deps.ledger.append({ ...base, eventType: "ModelCall", payload: { ...common, reservation: reservation.id, status: "failed", code: r.kind, httpStatus: r.status, sent: r.sent, released, promptBytes, promptSha256, requestBytes, maxTokens, ms: r.ms, ...money, ...known, ...proxy } }).id;
      } catch { id = null; }
      return no("failed", r.kind, r.message, id);
    }
    const responseBytes = Buffer.byteLength(r.text, "utf8");
    const reported = r.inputTokens !== null && r.outputTokens !== null;
    const cost = reported ? costUsd(r.inputTokens!, r.outputTokens!, price) : null;
    const usage: AskUsage = { inputTokens: reported ? r.inputTokens! : inputTokensEstimate, outputTokens: reported ? r.outputTokens! : estimate(responseBytes), estimated: !reported, costUsd: cost, costBasis: reported ? "table" : "unknown", reservedUsd: worstUsd, ...(priceStale ? { priceStale: true } : {}) };
    let receipt: number;
    try {
      receipt = deps.ledger.append({
        ...base, eventType: "ModelCall",
        payload: {
          ...common, reservation: reservation.id, status: "done", httpStatus: 200, addresses: r.address, proxied: r.proxied, servedModel: r.servedModel, finishReason: r.finishReason,
          promptBytes, promptSha256, requestBytes, responseBytes, responseSha256: sha256(r.text), maxTokens,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, tokensEstimated: usage.estimated,
          costUsd: cost, costBasis: usage.costBasis, ...(cost !== null && cost > worstUsd ? { overReserved: true } : {}), ...money, ms: r.ms, ...proxy,
        },
      }).id;
    } catch {
      return no("failed", "ledger", "the model answered, but the receipt could not be written — the answer is withheld (the call's reservation stays charged)");
    }
    const spent = modelSpend(deps.ledger, base.sessionId, now());
    return {
      status: "done", text: r.text, alias: aliasShown, model: `${target.provider}/${target.model}`, origin: r.origin, remote: true, usage, receipt, ms: r.ms,
      calls: { today: reservation.used, perDay: reservation.cap }, ...(files.length ? { files } : {}),
      ...(spent ? { spend: { dayUsd: spent.dayUsd, perDayUsd: usd.perDayUsd, sessionUsd: spent.sessionUsd, perSessionUsd: usd.perSessionUsd } } : {}),
      finishReason: r.finishReason,
    };
  }

  // ── a LOCAL provider: a call of the daily count, nothing to bill ──────────────────────────────────────────────────
  const reservation = reserveModelCall(deps.ledger, config.limits.perDayCalls, { ...base, payload: { ...common, promptBytes, maxTokens } }, now());
  if (!reservation.ok) return refuse(reservation.why === "cap" ? "budget" : reservation.why, reservation.message, { ...(reservation.used !== null ? { used: reservation.used } : {}), cap: reservation.cap });

  let r: ChatResult;
  try {
    r = await chatCompletion({ remote: false, endpoint: provider.endpoint }, request, deps);
  } catch {
    r = { ok: false, kind: "network", message: "the call failed unexpectedly", status: null, sent: true, billed: null, requestBytes: 0, origin: provider.endpoint.origin, proxyVars: [], ms: 0 };
  }
  const proxy = r.proxyVars.length ? { proxyVars: r.proxyVars } : {};
  if (!r.ok) {
    // Nothing reached the provider: the reservation goes back. Anything that may have been sent stays counted.
    const released = !r.sent && releaseModelCall(deps.ledger, reservation, r.kind, base, now());
    let id: number | null = null;
    try {
      id = deps.ledger.append({ ...base, eventType: "ModelCall", payload: { ...common, reservation: reservation.id, status: "failed", code: r.kind, httpStatus: r.status, sent: r.sent, released, promptBytes, promptSha256, maxTokens, ms: r.ms, costUsd: 0, costBasis: "local", ...proxy } }).id;
    } catch { id = null; }
    return no("failed", r.kind, r.message, id);
  }
  const responseBytes = Buffer.byteLength(r.text, "utf8");
  const reported = r.inputTokens !== null && r.outputTokens !== null;
  const usage: AskUsage = { inputTokens: reported ? r.inputTokens! : estimate(promptBytes), outputTokens: reported ? r.outputTokens! : estimate(responseBytes), estimated: !reported, costUsd: 0, costBasis: "local" };
  let receipt: number;
  try {
    receipt = deps.ledger.append({
      ...base, eventType: "ModelCall",
      payload: {
        ...common, reservation: reservation.id, status: "done", httpStatus: 200, address: r.address, servedModel: r.servedModel, finishReason: r.finishReason,
        promptBytes, promptSha256, responseBytes, responseSha256: sha256(r.text), maxTokens,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, tokensEstimated: usage.estimated, costUsd: 0, costBasis: "local", ms: r.ms, ...proxy,
      },
    }).id;
  } catch {
    // The model answered but the outcome cannot be receipted: an answer without a receipt is not handed out.
    return no("failed", "ledger", "the model answered, but the receipt could not be written — the answer is withheld");
  }
  return {
    status: "done", text: r.text, alias: aliasShown, model: `${target.provider}/${target.model}`, origin: r.origin, remote: false, usage, receipt, ms: r.ms,
    calls: { today: reservation.used, perDay: reservation.cap }, ...(files.length ? { files } : {}), finishReason: r.finishReason,
  };
}

// ── describing the layer (for `model list`, the MCP `models` tool and doctor) ───────────────────────────────────────

export type ModelsView = {
  state: "absent" | "invalid" | "off" | "on";
  path: string;
  problems: string[];
  aliases: Array<{ alias: string; targets: string[]; usableHere: string | null; /** Is the target usable here a remote provider? */ remoteHere: boolean }>;
  providers: Array<{
    name: string; origin: string; scope: string[]; inScopeHere: boolean; kind: Provider["kind"];
    /** Remote providers only: the egress map entry, where the key comes from (a reference, never a value), the priced models, the price date. */
    hosts?: string[]; key?: string; models?: string[]; pricesAsOf?: string; pricesStale?: boolean; allowProxy?: boolean;
  }>;
  limits: ModelsConfig["limits"] | null;
  usd: ModelsConfig["usd"];
  /** Today's (UTC) charged spend of remote calls: known costs plus reservations whose cost is not known. */
  spendToday: { usd: number; reservedUsd: number } | null;
  /** This directory is local-only by the home file. */
  localOnlyHere: boolean;
  callsToday: number | null;
  project: { path: string; ignored: string[]; off: boolean; remoteOff: boolean } | null;
};

export function describeModels(state: ModelsState, cwd: string | null, ledger: Ledger | null, scope: ParseOptions = {}, now: Date = new Date()): ModelsView {
  const empty = { aliases: [], providers: [], limits: null, usd: null, spendToday: null, localOnlyHere: false, callsToday: null, project: null };
  if (state.state === "absent") return { state: "absent", path: state.path, problems: [], ...empty };
  if (state.state === "invalid") return { state: "invalid", path: state.path, problems: state.problems, ...empty };
  const c = state.config;
  const spent = ledger && c.usd ? modelSpend(ledger, "", now) : null;
  return {
    state: c.enabled ? "on" : "off", path: state.path, problems: [],
    aliases: Object.entries(c.aliases).map(([alias, targets]) => {
      const usable = pickTarget(c, alias, cwd, scope);
      return { alias, targets: targets.map((t) => `${t.provider}/${t.model}`), usableHere: usable ? `${usable.target.provider}/${usable.target.model}` : null, remoteHere: !!usable && isRemote(usable.provider) };
    }),
    providers: Object.entries(c.providers).map(([name, p]) => ({
      name, origin: p.endpoint.origin, scope: p.scope, inScopeHere: inScope(cwd, p.scope, scope).ok, kind: p.kind,
      ...(isRemote(p) ? { hosts: p.hosts, key: p.key, models: Object.keys(p.prices), pricesAsOf: p.pricesAsOf, pricesStale: now.getTime() - Date.parse(`${p.pricesAsOf}T00:00:00Z`) > PRICE_STALE_DAYS * 86_400_000, allowProxy: p.allowProxy } : {}),
    })),
    limits: c.limits,
    usd: c.usd,
    spendToday: spent ? { usd: spent.dayUsd, reservedUsd: spent.dayReservedUsd } : null,
    localOnlyHere: localOnlyHere(c, cwd, scope),
    callsToday: ledger ? modelCallsToday(ledger, now) : null,
    project: state.project ?? null,
  };
}

/** `$0 (local)` / `$0.0123 (your price table)` / `cost unknown …` — the one phrasing of a finished call's cost, for the CLI and the MCP tool. */
export function costLine(r: Extract<AskResult, { status: "done" }>): string {
  if (!r.remote) return "$0 (local)";
  const money = (n: number): string => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
  const u = r.usage;
  const cost = u.costUsd === null
    ? `cost unknown (the provider reported no usage) — the reserved ${money(u.reservedUsd ?? 0)} stays charged`
    : `${u.priceStale ? "~" : ""}${money(u.costUsd)} (provider tokens × your price table${u.priceStale ? ", which is over 60 days old" : ""}; reserved up to ${money(u.reservedUsd ?? 0)})`;
  return r.spend ? `${cost} · today ${money(r.spend.dayUsd)} of ${money(r.spend.perDayUsd)}, this session ${money(r.spend.sessionUsd)} of ${money(r.spend.perSessionUsd)}` : cost;
}

/**
 * Model text for a terminal or a tool result: C0/C1 control characters (but \n and \t) are dropped, and bidirectional /
 * invisible characters are written as \uXXXX, so an answer cannot repaint the screen or hide text. The JSON forms escape
 * controls themselves and carry the text unchanged.
 */
export function printable(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
