/**
 * CLI for the model layer: `opengate ask`, `opengate model list|test|add`, `opengate mcp-models`, and doctor's line.
 * Loaded lazily by cli-main.ts (a dynamic import), so no other command — and never the gate — pays for it (K10).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Ledger, opengateHome } from "../ledger.ts";
import { agentName } from "../agents.ts";
import { actorFromEnv, agentRefusal, hasAgentEnv } from "../actor.ts";
import { readSecret } from "../tty.ts";
import { KEY_DIR, KeyStoreError, listModelKeys, removeModelKey, setModelKey, testModelKey, type KeyStoreDeps } from "./keys.ts";
import type { Check } from "../doctor.ts";
import { ask, costLine, describeModels, printable, resolveKey, type ModelsView } from "./ask.ts";
import { SUGGESTED_USD_LIMITS, homeModelsPath, isRemote, loadModels, parseHomeModels, parseTarget, validModelName, validName, type RemoteKind } from "./config.ts";
import { listModels } from "./carrier-openai.ts";
import { anthropicListModels } from "./carrier-anthropic.ts";
import type { CarrierTarget } from "./carrier.ts";
import { SERVER_NAME, serve } from "./mcp-models.ts";
import { cliSessionId } from "./session.ts";
import { knownSecretValues } from "../taint.ts";

type Out = { log: (s: string) => void; err: (s: string) => void };
const STD: Out = { log: (s) => console.log(s), err: (s) => console.error(s) };

/** `--name value` (the first one), and the words that are neither flags nor flag values. */
function parse(argv: readonly string[], valued: readonly string[]): { flags: Map<string, string[]>; rest: string[]; bools: Set<string> } {
  const flags = new Map<string, string[]>(), bools = new Set<string>(), rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--") && a.length > 2) {
      const name = a.slice(2);
      if (valued.includes(name)) { const v = argv[++i]; if (v !== undefined) flags.set(name, [...(flags.get(name) ?? []), v]); }
      else bools.add(name);
    } else rest.push(a);
  }
  return { flags, rest, bools };
}

function openLedger(): Ledger | null { try { return new Ledger(); } catch { return null; } }
/** One terminal is one session (session.ts); the day's ceiling covers all of them. */
const sessionId = (env: NodeJS.ProcessEnv): string => cliSessionId(env);

/** `opengate ask --model <alias> "<prompt>" [--file <path>]… [--max-tokens N] [--json]` — exit 0 done, 2 refused, 1 failed. */
export async function cmdAsk(argv: readonly string[], out: Out = STD): Promise<number> {
  const { flags, rest, bools } = parse(argv, ["model", "max-tokens", "file"]);
  const alias = flags.get("model")?.[0];
  const prompt = rest.join(" ");
  const json = bools.has("json");
  if (!alias || !prompt.trim()) {
    out.err('Usage: opengate ask --model <alias> "<prompt>" [--file <path>]… [--max-tokens N] [--json]   (aliases: opengate model list; a file is sent after redaction, project files only)');
    return 2;
  }
  const maxRaw = flags.get("max-tokens")?.[0];
  const maxTokens = maxRaw !== undefined ? Number(maxRaw) : undefined;
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1)) { out.err("opengate ask: --max-tokens must be a whole number ≥ 1"); return 2; }
  const files = flags.get("file") ?? [];
  const ledger = openLedger();
  try {
    const r = await ask(
      { alias, prompt, cwd: process.cwd(), agent: agentName(process.env), sessionId: sessionId(process.env), via: "cli", ...(maxTokens !== undefined ? { maxTokens } : {}), ...(files.length ? { files } : {}) },
      { ledger, opengateHome: opengateHome(), ...(files.length ? { knownSecrets: () => knownSecretValues(null, process.env) } : {}) },
    );
    if (json) out.log(JSON.stringify(r));
    else if (r.status === "done") {
      out.log(printable(r.text));
      const t = r.usage.estimated ? "~" : "";
      out.err(`— ${r.model} (alias ${r.alias})${r.remote ? ` · REMOTE ${r.origin}` : ""} · ${t}${r.usage.inputTokens} in / ${t}${r.usage.outputTokens} out tokens · ${costLine(r)} · ${r.ms} ms · receipt #${r.receipt} · call ${r.calls.today} of ${r.calls.perDay} today${r.files?.length ? ` · ${r.files.length} file(s) attached, ${r.files.reduce((n, f) => n + f.bytes, 0)} bytes read, ${r.files.reduce((n, f) => n + f.redactions, 0)} value(s) masked` : ""}`);
    } else out.err(`opengate ask ${r.status} (${r.code}): ${r.message}${r.receipt ? ` [receipt #${r.receipt}]` : ""}`);
    return r.status === "done" ? 0 : r.status === "refused" ? 2 : 1;
  } finally { try { ledger?.close(); } catch { /* closing */ } }
}

const money = (n: number): string => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

export function renderModels(v: ModelsView): string {
  if (v.state === "absent") return `Model layer: OFF — no ${v.path}\n  Nothing changes anywhere while that file is absent.\n  Start: opengate model add <name> --url http://127.0.0.1:11434/v1 --model <model> --alias local   (a local provider; a remote one: docs/guides/remote-models.md)`;
  if (v.state === "invalid") return `Model layer: OFF — ${v.path} is not usable (the whole file is rejected, nothing is half-applied):\n${v.problems.map((p) => `  !! ${p}`).join("\n")}`;
  const remotes = v.providers.filter((p) => p.kind !== "local");
  const lines = [`Model layer: ${v.state === "on" ? "ON" : "OFF (switched off)"} — ${v.path}`, remotes.length
    ? `  ${remotes.length} REMOTE provider(s): a prompt sent to one leaves this machine and costs money. Nothing is stored here either way (the ledger keeps sizes, digests and cost).`
    : "  local providers only: prompts go to this machine's loopback and are not stored (the ledger keeps sizes and digests)"];
  lines.push("Providers:");
  for (const p of v.providers) {
    lines.push(`  ${p.name.padEnd(12)} ${p.kind === "local" ? "local " : "REMOTE"} ${p.origin}   scope: ${p.scope.length ? p.scope.join(", ") : "(none — usable nowhere)"}${p.inScopeHere ? "" : "   [not in scope here]"}`);
    if (p.kind !== "local") lines.push(`               ${p.kind} API · egress: ${(p.hosts ?? []).join(", ")} · key: ${p.key} · priced models: ${(p.models ?? []).join(", ")} · prices as of ${p.pricesAsOf}${p.pricesStale ? " (over 60 days old — amounts are shown with ~)" : ""}${p.allowProxy ? " · may go through the process's proxy" : ""}`);
  }
  if (!v.providers.length) lines.push("  (none)");
  lines.push("Aliases:");
  for (const a of v.aliases) lines.push(`  ${a.alias.padEnd(12)} ${a.targets.join(" → ")}${a.usableHere ? (a.remoteHere ? "   [here: REMOTE]" : "") : "   [no target usable from this directory]"}`);
  if (!v.aliases.length) lines.push("  (none)");
  if (v.limits) lines.push(`Limits: ${v.callsToday ?? "?"} of ${v.limits.perDayCalls} calls today (UTC; a volume cap${v.usd ? "" : ", not a money cap"}) · output ≤ ${v.limits.maxOutputTokens} tokens · prompt ≤ ${v.limits.maxPromptBytes} bytes · ${Math.round(v.limits.timeoutMs / 1000)} s per call`);
  if (v.usd) lines.push(`Money (remote calls): ${v.spendToday ? `${money(v.spendToday.usd)}${v.spendToday.reservedUsd > 0 ? ` (of it ${money(v.spendToday.reservedUsd)} reserved: running, or cost unknown)` : ""}` : "?"} of ${money(v.usd.perDayUsd)} today (UTC) · ≤ ${money(v.usd.perCallUsd)} per call · ≤ ${money(v.usd.perSessionUsd)} per session per 24 h (a session: one agent session, or one terminal) — worst case reserved before sending; amounts are your price table's, not the provider's invoice`);
  if (v.localOnlyHere) lines.push("This directory is LOCAL-ONLY (\"localOnly\" in models.json): no remote provider is used from here.");
  if (v.project) {
    lines.push(`Project file: ${v.project.path}${v.project.off ? " — switches the layer OFF here" : v.project.remoteOff ? " — switches REMOTE providers off here" : " — narrows the above"}`);
    for (const s of v.project.ignored) lines.push(`  ignored: ${s}`);
  }
  lines.push(`MCP (optional, not registered by init): claude mcp add ${SERVER_NAME} -- opengate mcp-models`);
  return lines.join("\n");
}

export type AddArgs = {
  name: string; url: string; scope: string[]; alias?: string; model?: string; calls?: number;
  /** A remote provider: its API kind, the model's price (USD per million tokens), where the key comes from, and — when the file has none yet — the money limits. */
  kind?: RemoteKind; priceIn?: number; priceOut?: number; pricesAsOf?: string; key?: string; hosts?: string[];
  usd?: { perCallUsd?: number; perSessionUsd?: number; perDayUsd?: number };
};

/**
 * Add or replace one provider (and optionally point an alias at one of its models) in the home models.json. The
 * candidate file is validated as a whole BEFORE anything is written; an existing file that is not valid is not touched.
 * Written to a temp file, then renamed, mode 0600. Returns what to print.
 *
 * A remote provider needs a model with its price; the money limits are taken from the arguments, else kept from the
 * file — when neither has them the candidate is rejected by the parser, which says so (no default is written silently).
 */
export function addProvider(home: string, a: AddArgs): { ok: true; path: string; created: boolean; origin: string; remote: boolean } | { ok: false; problems: string[] } {
  const path = homeModelsPath(home);
  let raw: Record<string, unknown> = { version: 1 };
  const created = !existsSync(path);
  if (!created) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { return { ok: false, problems: [`${path} is not valid JSON — fix or remove it first; nothing was written`] }; }
    const current = parseHomeModels(parsed);
    if (!current.ok) return { ok: false, problems: [`${path} is not usable as it is — fix it first; nothing was written`, ...current.problems] };
    raw = parsed as Record<string, unknown>;
  }
  const problems: string[] = [];
  if (!validName(a.name)) problems.push("the provider name is 1–32 of a-z 0-9 . _ -");
  if ((a.alias === undefined) !== (a.model === undefined)) problems.push("--alias and --model go together");
  if (a.alias !== undefined && !validName(a.alias)) problems.push("the alias is 1–32 of a-z 0-9 . _ -");
  if (a.model !== undefined && !validModelName(a.model)) problems.push("the model name holds characters a model name cannot");
  if (a.kind && (!a.model || a.priceIn === undefined || a.priceOut === undefined)) problems.push("a remote provider needs --model with --price-in and --price-out (US dollars per million tokens, from the provider's price page)");
  if (!a.kind && (a.priceIn !== undefined || a.priceOut !== undefined || a.key !== undefined || a.hosts !== undefined || a.usd !== undefined)) problems.push("--price-in / --price-out / --key / --host / --per-…-usd belong to a remote provider (--kind anthropic|openai)");
  if (problems.length) return { ok: false, problems };
  const before = (raw.providers as Record<string, unknown> | undefined)?.[a.name] as { kind?: unknown; prices?: { perMTok?: Record<string, unknown> } } | undefined;
  let entry: Record<string, unknown> = { kind: "local", baseUrl: a.url, scope: a.scope };
  if (a.kind) {
    // Adding a second model to the same remote provider keeps the prices already written for it.
    const kept = before?.kind === a.kind && before.prices?.perMTok && typeof before.prices.perMTok === "object" ? before.prices.perMTok : {};
    entry = {
      kind: a.kind, baseUrl: a.url, scope: a.scope, ...(a.key !== undefined ? { key: a.key } : {}), ...(a.hosts?.length ? { hosts: a.hosts } : {}),
      prices: { asOf: a.pricesAsOf ?? new Date().toISOString().slice(0, 10), perMTok: { ...kept, [a.model!]: { in: a.priceIn, out: a.priceOut } } },
    };
  }
  const providers = { ...((raw.providers as Record<string, unknown> | undefined) ?? {}), [a.name]: entry };
  const aliases = { ...((raw.aliases as Record<string, unknown> | undefined) ?? {}) };
  if (a.alias && a.model) {
    const target = `${a.name}/${a.model}`;
    const existing = aliases[a.alias];
    const list = (Array.isArray(existing) ? existing : existing === undefined ? [] : [existing]).map((x) => { const t = parseTarget(x); return t ? `${t.provider}/${t.model}` : null; }).filter((x): x is string => x !== null);
    aliases[a.alias] = list.includes(target) ? list : [...list, target];
  }
  const usdGiven = a.usd ? Object.fromEntries(Object.entries(a.usd).filter(([, v]) => v !== undefined)) : {};
  const limits = a.calls !== undefined || Object.keys(usdGiven).length ? { ...((raw.limits as Record<string, unknown> | undefined) ?? {}), ...(a.calls !== undefined ? { perDayCalls: a.calls } : {}), ...usdGiven } : raw.limits;
  const next = { ...raw, version: 1, providers, aliases, ...(limits !== undefined ? { limits } : {}) };
  const checked = parseHomeModels(next);
  if (!checked.ok) return { ok: false, problems: checked.problems };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
  renameSync(tmp, path);
  return { ok: true, path, created, origin: checked.config.providers[a.name]!.endpoint.origin, remote: !!a.kind };
}

/**
 * `opengate model key [list] | set <provider> [--stdin] | rm <provider> | test [<provider>]` (keys.ts).
 *
 * The value arrives on stdin and nowhere else: typed at the terminal with echo off, or — with `--stdin`, for a
 * provisioning script — piped. Never an argument (argv is in `ps` and in the agent's transcript), never printed back,
 * never in the receipt (`ModelKeyChanged`: provider, action, place, actor). Setting or removing a key decides which
 * account a provider's calls are made on: the operator's call, refused for an agent session either way.
 */
export async function cmdModelKey(argv: readonly string[], out: Out = STD, io: { env?: NodeJS.ProcessEnv; tty?: boolean; read?: (prompt: string) => Promise<string>; keys?: KeyStoreDeps } = {}): Promise<number> {
  const env = io.env ?? process.env;
  const tty = io.tty ?? !!process.stdin.isTTY;
  const { rest, bools } = parse(argv.slice(1), []);
  const sub = argv[0], provider = rest[0];
  const home = opengateHome();
  const deps: KeyStoreDeps = { ...(env.OPENGATE_MODEL_KEY_STORE === "file" ? { noKeychain: true } : {}), ...(io.keys ?? {}) };
  const usage = "Usage: opengate model key [list] [--json] | set <provider> [--stdin] | rm <provider> | test [<provider>] [--json]   (the value is read from stdin, never an argument)";
  const receipt = (action: "set" | "rm", e: { place: string; backend: string } | null): void => {
    try {
      const ledger = new Ledger();
      try { ledger.append({ agent: "opengate", sessionId: sessionId(env), eventType: "ModelKeyChanged", payload: { actor: actorFromEnv(env, tty), action, provider, ...(e ? { place: e.place, backend: e.backend } : {}) } }); } finally { ledger.close(); }
    } catch { /* the store changed; its receipt could not be written */ }
  };
  if (sub === undefined || sub === "list") {
    const rows = listModelKeys(home);
    if (bools.has("json")) { out.log(JSON.stringify(rows)); return 0; }
    if (!rows.length) { out.log("No model key is stored. A remote provider's key: opengate model key set <provider>   (typed with echo off; encrypted at rest)"); return 0; }
    for (const r of rows) out.log(`  ${r.provider.padEnd(12)} ${r.place === "keychain" ? `OS keychain (${r.backend})` : "sealed file (AES-256-GCM, 0600)"}   set ${r.at.slice(0, 16).replace("T", " ")}Z`);
    out.log("  (names and places only — a key's value is never shown; opengate model key test checks it still opens)");
    return 0;
  }
  if (sub === "test") {
    const names = provider ? [provider] : listModelKeys(home).map((r) => r.provider);
    const rows = names.map((n) => testModelKey(home, n, deps));
    if (bools.has("json")) out.log(JSON.stringify(rows));
    else {
      if (!rows.length) out.log("No model key is stored.");
      for (const r of rows) out.log(!r.stored ? `  !!  ${r.provider.slice(0, 40).padEnd(12)} no key stored — opengate model key set <provider>`
        : r.readable ? `  ok  ${r.provider.padEnd(12)} opens (${r.place === "keychain" ? `OS keychain, ${r.backend}` : "sealed file"}) — the value was read and discarded, not shown, not sent anywhere`
        : `  !!  ${r.provider.padEnd(12)} ${r.problem ?? "cannot be read"}`);
    }
    return rows.length && rows.every((r) => r.stored && r.readable) ? 0 : provider || rows.length ? 1 : 0;
  }
  if (sub === "set" || sub === "rm") {
    if (!provider || !validName(provider)) { out.err(usage); return 2; }
    if (hasAgentEnv(env)) { out.err(agentRefusal(`changing a model key (model key ${sub})`, env, tty) ?? "refused"); return 2; }
    if (sub === "rm") {
      if (!tty && !bools.has("yes")) { out.err("opengate model key rm: no terminal — add --yes to remove without one"); return 2; }
      try {
        const had = listModelKeys(home).find((r) => r.provider === provider) ?? null;
        if (!removeModelKey(home, provider, deps)) { out.err(`opengate model key rm: no key is stored for "${provider}"`); return 1; }
        receipt("rm", had);
        out.log(`Removed the key for "${provider}".`);
        return 0;
      } catch (e) { out.err(`opengate model key rm: ${e instanceof KeyStoreError ? e.message : "the key could not be removed"}`); return 1; }
    }
    if (rest.length > 1) { out.err("opengate model key set: the key is not an argument (an argument is visible in `ps` and in a transcript) — nothing was stored. Run it again and type or pipe the value."); return 2; }
    if (!tty && !bools.has("stdin")) { out.err("opengate model key set: no terminal to type the key at. From a script: printf '%s' \"$KEY\" | opengate model key set <provider> --stdin"); return 2; }
    let value: string;
    try { value = await (io.read ?? readSecret)(`API key for ${provider} (it will not be shown), then Enter: `); } catch { out.err("opengate model key set: cancelled — nothing was stored"); return 1; }
    try {
      const r = setModelKey(home, provider, value, deps);
      receipt("set", r);
      if (r.fellBack) out.err(`note: ${r.fellBack} — stored in the sealed file instead`);
      out.log(r.place === "keychain" ? `Stored the key for "${provider}" in the OS keychain (${r.backend}).` : `Stored the key for "${provider}" in a sealed file (AES-256-GCM; ${KEY_DIR}/ 0700, files 0600). No OS keychain is in use on this machine: the master key is on the same disk, so this keeps the key out of models.json, backups of a single file and the ledger — not away from a process running as you.`);
      return 0;
    } catch (e) { out.err(`opengate model key set: ${e instanceof KeyStoreError ? e.message : "the key could not be stored"}`); return 1; }
  }
  out.err(usage);
  return 2;
}

/** `opengate model list|test|add|key …` */
export async function cmdModel(argv: readonly string[], out: Out = STD): Promise<number> {
  const sub = argv[0];
  if (sub === "key") return cmdModelKey(argv.slice(1), out);
  const { flags, rest, bools } = parse(argv.slice(1), ["url", "scope", "alias", "model", "calls", "kind", "price-in", "price-out", "prices-as-of", "key", "host", "per-call-usd", "per-session-usd", "per-day-usd"]);
  const home = opengateHome(), cwd = process.cwd();
  if (sub === "list" || sub === undefined) {
    const ledger = openLedger();
    try {
      const v = describeModels(loadModels(home, cwd), cwd, ledger);
      out.log(bools.has("json") ? JSON.stringify(v) : renderModels(v));
      return v.state === "invalid" ? 1 : 0;
    } finally { try { ledger?.close(); } catch { /* closing */ } }
  }
  if (sub === "test") {
    const state = loadModels(home, cwd);
    if (state.state !== "ok") { out.err(renderModels(describeModels(state, cwd, null))); return state.state === "invalid" ? 1 : 2; }
    const want = rest[0];
    if (want !== undefined && !Object.hasOwn(state.config.aliases, want)) { out.err(`opengate model test: "${want.slice(0, 40)}" is not a configured alias`); return 2; }
    const names = want ? [...new Set(state.config.aliases[want]!.map((t) => t.provider))] : Object.keys(state.config.providers);
    const rows: Array<Record<string, unknown>> = [];
    let bad = 0;
    for (const name of names) {
      const p = state.config.providers[name];
      if (!p) continue;
      // A probe: GET <base>/models. It sends no prompt and spends no call of the daily limit — and, for a remote provider, no money.
      const timeout = Math.min(10_000, state.config.limits.timeoutMs);
      let r: Awaited<ReturnType<typeof listModels>>;
      if (!isRemote(p)) r = await listModels({ remote: false, endpoint: p.endpoint }, timeout);
      else {
        const k = resolveKey(name, p, { opengateHome: home });
        if ("problem" in k) r = { ok: false, kind: "key", message: k.problem, status: null, origin: p.endpoint.origin, ms: 0 };
        else {
          const target: CarrierTarget = { remote: true, endpoint: p.endpoint, guard: { allowedHosts: p.hosts, allowProxy: p.allowProxy }, key: k.key };
          r = p.kind === "anthropic" ? await anthropicListModels(target, timeout) : await listModels(target, timeout);
        }
      }
      const wanted = want ? state.config.aliases[want]!.filter((t) => t.provider === name).map((t) => t.model) : isRemote(p) ? Object.keys(p.prices) : [];
      const missing = r.ok ? wanted.filter((m) => !r.models.includes(m)) : [];
      if (!r.ok || missing.length) bad++;
      rows.push({ provider: name, kind: p.kind, origin: p.endpoint.origin, ok: r.ok, ms: r.ms, ...(r.ok ? { models: r.models, ...(missing.length ? { missing } : {}) } : { error: r.message }) });
    }
    if (bools.has("json")) out.log(JSON.stringify(rows));
    else for (const row of rows) {
      out.log(row.ok
        ? `  ok  ${String(row.provider).padEnd(12)} ${row.origin}  answered in ${row.ms} ms, ${(row.models as string[]).length} model(s): ${(row.models as string[]).slice(0, 8).join(", ")}${(row.models as string[]).length > 8 ? ", …" : ""}${row.missing ? `\n      !! not offered by this provider: ${(row.missing as string[]).join(", ")}` : ""}`
        : `  !!  ${String(row.provider).padEnd(12)} ${row.origin}  ${row.error}`);
    }
    if (!bools.has("json")) out.log("  (a probe of GET <base>/models: no prompt was sent, no call was counted, nothing was billed; a local port is answered by whoever listens on it — see docs/threat-model.md T-27.15)");
    return bad ? 1 : 0;
  }
  if (sub === "add") {
    // Who may talk to which model, and where prompts go, is the operator's call — like every other loosening of this install.
    const refusal = agentRefusal("changing the model configuration (model add)");
    if (refusal) { out.err(refusal); return 2; }
    const name = rest[0], url = flags.get("url")?.[0];
    const usage = 'Usage: opengate model add <name> --url http://127.0.0.1:11434/v1 [--model <model> --alias <alias>] [--scope <dir>|"*"]… [--calls <per day>]\n       opengate model add <name> --kind anthropic|openai --url https://… --model <model> --alias <alias> --price-in <USD/Mtok> --price-out <USD/Mtok> [--per-call-usd N --per-session-usd N --per-day-usd N] [--key store|env:NAME|vault:NAME] [--host <name>]… [--scope <dir>]…';
    if (!name || !url) { out.err(usage); return 2; }
    const num = (flag: string): number | undefined | null => { const v = flags.get(flag)?.[0]; if (v === undefined) return undefined; const n = Number(v); return Number.isFinite(n) ? n : null; };
    const calls = num("calls");
    const kindRaw = flags.get("kind")?.[0];
    if (kindRaw !== undefined && kindRaw !== "local" && kindRaw !== "anthropic" && kindRaw !== "openai") { out.err(`opengate model add: --kind is local, anthropic or openai`); return 2; }
    const kind = kindRaw === "anthropic" || kindRaw === "openai" ? kindRaw : undefined;
    const priceIn = num("price-in"), priceOut = num("price-out");
    const usd = { perCallUsd: num("per-call-usd"), perSessionUsd: num("per-session-usd"), perDayUsd: num("per-day-usd") };
    if ([calls, priceIn, priceOut, usd.perCallUsd, usd.perSessionUsd, usd.perDayUsd].some((v) => v === null)) { out.err("opengate model add: a number flag is not a number"); return 2; }
    const anyUsd = Object.values(usd).some((v) => v !== undefined);
    const scope = flags.get("scope") ?? [cwd]; // the narrow default: this directory, not everywhere
    const r = addProvider(home, {
      name, url, scope,
      ...(flags.get("alias")?.[0] !== undefined ? { alias: flags.get("alias")![0]! } : {}), ...(flags.get("model")?.[0] !== undefined ? { model: flags.get("model")![0]! } : {}),
      ...(typeof calls === "number" ? { calls } : {}),
      ...(kind ? { kind } : {}), ...(typeof priceIn === "number" ? { priceIn } : {}), ...(typeof priceOut === "number" ? { priceOut } : {}),
      ...(flags.get("prices-as-of")?.[0] ? { pricesAsOf: flags.get("prices-as-of")![0]! } : {}), ...(flags.get("key")?.[0] !== undefined ? { key: flags.get("key")![0]! } : {}), ...(flags.get("host") ? { hosts: flags.get("host")! } : {}),
      ...(anyUsd ? { usd: { ...(typeof usd.perCallUsd === "number" ? { perCallUsd: usd.perCallUsd } : {}), ...(typeof usd.perSessionUsd === "number" ? { perSessionUsd: usd.perSessionUsd } : {}), ...(typeof usd.perDayUsd === "number" ? { perDayUsd: usd.perDayUsd } : {}) } } : {}),
    });
    if (!r.ok) {
      for (const p of r.problems) out.err(`opengate model add: ${p}`);
      if (kind && !anyUsd && r.problems.some((p) => p.includes("money limits"))) out.err(`  e.g. --per-call-usd ${SUGGESTED_USD_LIMITS.perCallUsd} --per-session-usd ${SUGGESTED_USD_LIMITS.perSessionUsd} --per-day-usd ${SUGGESTED_USD_LIMITS.perDayUsd}   (a suggestion — the numbers are yours to choose)`);
      return 1;
    }
    try {
      const ledger = new Ledger();
      ledger.append({ agent: "opengate", sessionId: sessionId(process.env), eventType: "ModelConfigChanged", payload: { actor: actorFromEnv(), action: "add", provider: name, kind: kind ?? "local", origin: r.origin, scope, ...(flags.get("alias")?.[0] ? { alias: flags.get("alias")![0] } : {}), created: r.created } });
      ledger.close();
    } catch { /* the file is written; its receipt could not be */ }
    out.log(`${r.created ? "Created" : "Updated"} ${r.path} (0600): ${r.remote ? "REMOTE " : ""}provider ${name} at ${r.origin}, usable from ${scope.join(", ")}.`);
    if (r.remote) out.log(`A prompt sent to it leaves this machine and costs money. Its key: opengate model key set ${name}   (typed with echo off; encrypted at rest)`);
    out.log("Next: opengate model test   ·   opengate ask --model <alias> \"2+2?\"");
    return 0;
  }
  out.err('Usage: opengate model list [--json] | test [<alias>] [--json] | add <name> --url <URL> [--kind anthropic|openai --price-in N --price-out N …] [--model <m> --alias <a>] [--scope <dir>|"*"]… [--calls N] | key [list|set <provider> [--stdin]|rm <provider>|test [<provider>]]');
  return 2;
}

/** `opengate mcp-models` — the optional second MCP server over stdio. */
export async function cmdMcpModels(): Promise<void> {
  const ledger = openLedger();
  try { await serve({ ledger }); } finally { try { ledger?.close(); } catch { /* closing */ } }
}

/** doctor's "model layer" line, or null when there is no models.json (then doctor says nothing: nothing changed). */
export function modelLayerCheck(home: string, cwd: string, ledger: Ledger | null): Check | null {
  const v = describeModels(loadModels(home, cwd), cwd, ledger);
  if (v.state === "absent") return null;
  if (v.state === "invalid") return { name: "model layer", ok: false, detail: `models.json is not usable, so the layer is OFF: ${v.problems[0]}${v.problems.length > 1 ? ` (+${v.problems.length - 1} more)` : ""}`, fix: `opengate model list   (shows every problem; then edit ${v.path})` };
  const project = v.project ? `; project file ${v.project.off ? "switches it OFF here" : "narrows it"}${v.project.ignored.length ? ` (${v.project.ignored.length} line(s) ignored — opengate model list)` : ""}` : "";
  if (v.state === "off") return { name: "model layer", ok: true, detail: `switched off${project}` };
  const unusable = v.providers.filter((p) => !p.scope.length).map((p) => p.name);
  const remotes = v.providers.filter((p) => p.kind !== "local");
  const tail = `${v.aliases.length} alias(es); ${v.callsToday ?? "?"} of ${v.limits?.perDayCalls ?? "?"} calls today${unusable.length ? `; no scope, so usable nowhere: ${unusable.join(", ")}` : ""}${project}`;
  if (!remotes.length) return {
    name: "model layer", ok: true,
    detail: `on, local providers only — prompts stay on this machine's loopback and are not stored: ${v.providers.map((p) => `${p.name} ${p.origin}`).join(", ") || "no provider"}; ${tail.replace(" calls today", " calls today (a volume cap, not a money cap)")}`,
  };
  // A remote provider whose key is not there is a failing line: every call to it would be refused.
  const keyless = remotes.filter((p) => p.key === "store" && !listModelKeys(home).some((k) => k.provider === p.name)).map((p) => p.name);
  const stale = remotes.filter((p) => p.pricesStale).map((p) => p.name);
  const spend = v.usd ? `${v.spendToday ? money(v.spendToday.usd) : "?"} of ${money(v.usd.perDayUsd)} today, ≤ ${money(v.usd.perCallUsd)} a call` : "no money limit";
  return {
    name: "model layer", ok: keyless.length === 0,
    detail: `on — ${remotes.length} REMOTE provider(s): prompts sent to ${remotes.map((p) => `${p.name} (${(p.hosts ?? []).join(", ")})`).join(", ")} leave this machine and cost money (${spend}; worst case reserved before sending)${v.providers.length > remotes.length ? `; local: ${v.providers.filter((p) => p.kind === "local").map((p) => p.name).join(", ")}` : ""}; ${tail}${keyless.length ? `; NO KEY stored for ${keyless.join(", ")}` : ""}${stale.length ? `; prices over 60 days old for ${stale.join(", ")} (amounts shown with ~; update prices.asOf in models.json)` : ""}`,
    ...(keyless.length ? { fix: `opengate model key set ${keyless[0]}` } : {}),
  };
}
