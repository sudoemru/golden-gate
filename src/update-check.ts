/**
 * Update notifier — "is a newer Golden Gate published?", asked rarely, answered from a cache.
 *
 * Rules, each one a decision rather than an accident:
 *  - The hot path (gate, hook, session-hint) only READS `$OPENGATE_HOME/update.json`
 *    (one small file, no network). Refreshing happens in interactive commands
 *    (`opengate update`, `doctor`) or in a detached child (`spawnRefresh`).
 *  - A refresh asks the npm registry at most once per 24 h (1 h after a failure),
 *    with a hard timeout, and NEVER throws. A 404 (not published yet) means
 *    "nothing to offer", silently.
 *  - A user on a prerelease is offered the newest of `latest` and `next`/`beta`;
 *    a user on a stable version only `latest` (channel beta|stable, overridable).
 *  - Sources: the npm registry, or GitHub releases of the pinned repository; by default npm
 *    first and GitHub when npm has nothing yet. Both are plain GETs, in the refresh only.
 *  - Versions coming back from the network are validated against a strict shape
 *    before they are cached, printed or handed to an installer.
 *  - Opt-out: env `OPENGATE_NO_UPDATE_CHECK=1` or `opengate update --check off`
 *    (stored in update.json).
 */
import { deadline } from "./deadline.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { REGISTRY_URL } from "./pkg-name.ts";
import { fileURLToPath } from "node:url";
import { opengateHome } from "./ledger.ts";

export const DEFAULT_REGISTRY = REGISTRY_URL;
export const REFRESH_MS = 24 * 3_600_000;
export const RETRY_MS = 3_600_000;
export const TIMEOUT_MS = 1_500;

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const isVersion = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && VERSION.test(v);

/** semver 2.0 precedence for the shapes we accept (no build metadata). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.split("-", 2) as [string, string | undefined];
    return { core: core.split(".").map(Number), pre: pre === undefined ? null : v.slice(core.length + 1).split(".") };
  };
  const x = split(a), y = split(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! < y.core[i]! ? -1 : 1;
  if (x.pre === null && y.pre === null) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn) return -1;
    if (qn) return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export const isPrerelease = (v: string): boolean => v.includes("-");

export type Channel = "beta" | "stable";
export type UpdateVia = "npm" | "github";

/** The channel a version belongs to when the user did not choose: prereleases follow beta. */
export const channelOf = (current: string): Channel => (isPrerelease(current) ? "beta" : "stable");

/** The newest version of a registry `dist-tags` map on `channel` (stable = `latest` only), or null. */
export function pickByChannel(tags: Record<string, unknown>, channel: Channel): { version: string; source: string } | null {
  const names = channel === "beta" ? ["latest", "next", "beta"] : ["latest"];
  let best: { version: string; source: string } | null = null;
  for (const name of names) {
    const v = tags[name];
    if (!isVersion(v)) continue;
    if (!best || compareVersions(v, best.version) > 0) best = { version: v, source: name };
  }
  return best;
}

/** The newest version worth offering to `current` from a registry `dist-tags` map, or null. */
export function pickOffer(current: string, tags: Record<string, unknown>, channel: Channel = channelOf(current)): { version: string; source: string } | null {
  const best = pickByChannel(tags, channel);
  return best && compareVersions(best.version, current) > 0 ? best : null;
}

export type GithubRelease = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; body?: unknown; assets?: unknown };

/** The newest published release on `channel` from a GitHub `releases` list (drafts never; stable = no prerelease). */
export function pickGithubRelease(list: unknown, channel: Channel): { version: string; release: GithubRelease } | null {
  if (!Array.isArray(list)) return null;
  let best: { version: string; release: GithubRelease } | null = null;
  for (const r of list as GithubRelease[]) {
    if (!r || typeof r !== "object" || r.draft === true) continue;
    const tag = typeof r.tag_name === "string" ? r.tag_name.replace(/^v/, "") : "";
    if (!isVersion(tag)) continue;
    if (channel === "stable" && (r.prerelease === true || isPrerelease(tag))) continue;
    if (!best || compareVersions(tag, best.version) > 0) best = { version: tag, release: r };
  }
  return best;
}

export const DEFAULT_GITHUB_API = "https://api.github.com/repos/sudoemru/opengate";

export type UpdateState = {
  checkedAt?: string;
  /** Newest version offered at the last check, or null when there was nothing to offer. */
  latest?: string | null;
  source?: string;
  /** Which distribution answered: the npm registry or GitHub releases. */
  via?: UpdateVia;
  /** The last check failed (network, timeout, bad answer): retry sooner. */
  error?: boolean;
  /** User switch: "off" silences the notifier. */
  check?: "on" | "off";
  /** `opengate update --auto on` was scheduled. */
  auto?: boolean;
};

export type UpdateEnv = Record<string, string | undefined>;
export type UpdateOpts = { home?: string; env?: UpdateEnv };

export const updatePath = (home?: string): string => join(home ?? opengateHome(), "update.json");

/** Never throws; a missing or unreadable file is an empty state. */
export function readUpdateState(home?: string): UpdateState {
  try {
    const raw = JSON.parse(readFileSync(updatePath(home), "utf8")) as Record<string, unknown>;
    const s: UpdateState = {};
    if (typeof raw.checkedAt === "string") s.checkedAt = raw.checkedAt;
    if (raw.latest === null || isVersion(raw.latest)) s.latest = raw.latest as string | null;
    if (typeof raw.source === "string") s.source = raw.source.slice(0, 32);
    if (raw.via === "npm" || raw.via === "github") s.via = raw.via;
    if (raw.error === true) s.error = true;
    if (raw.check === "on" || raw.check === "off") s.check = raw.check;
    if (raw.auto === true) s.auto = true;
    return s;
  } catch {
    return {};
  }
}

export function writeUpdateState(state: UpdateState, home?: string): boolean {
  try {
    const path = updatePath(home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/** Env wins; otherwise the stored switch. */
export function checkEnabled(opts: UpdateOpts = {}): boolean {
  const env = opts.env ?? process.env;
  if (env.OPENGATE_NO_UPDATE_CHECK && env.OPENGATE_NO_UPDATE_CHECK !== "0") return false;
  return readUpdateState(opts.home).check !== "off";
}

/** The version this package declares; "0.0.0" when unreadable. */
export function currentVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const v = (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string }).version;
    return isVersion(v) ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type Offer = { current: string; latest: string };

/** Hot-path read: the cached newer version, or null. No network, no throw. */
export function cachedOffer(current: string, opts: UpdateOpts = {}): Offer | null {
  try {
    if (!checkEnabled(opts)) return null;
    const { latest } = readUpdateState(opts.home);
    return latest && compareVersions(latest, current) > 0 ? { current, latest } : null;
  } catch {
    return null;
  }
}

export const updateLine = (o: Offer): string =>
  `Golden Gate ${o.latest} is available (you have ${o.current}) — run: opengate update`;

export function isStale(state: UpdateState, now: number): boolean {
  const at = state.checkedAt ? Date.parse(state.checkedAt) : NaN;
  if (!Number.isFinite(at)) return true;
  return now - at >= (state.error ? RETRY_MS : REFRESH_MS) || at > now + 3_600_000;
}

export type RefreshOpts = UpdateOpts & {
  fetch?: typeof fetch;
  now?: () => number;
  registry?: string;
  timeoutMs?: number;
  /** Ignore the 24 h gate (explicit `opengate update`). */
  force?: boolean;
  /** Ask even when the notifier is switched off (the user typed `opengate update`). */
  ignoreSwitch?: boolean;
  /** Where to ask: npm, GitHub releases, or (default) npm first and GitHub when npm has nothing. */
  via?: UpdateVia | "auto";
  channel?: Channel;
  /** GitHub API base of the pinned repository (env OPENGATE_UPDATE_GITHUB_API overrides, for tests). */
  githubApi?: string;
};

export type RefreshResult = {
  /** "skipped" = disabled or still fresh; "fetched" = asked the registry; "failed" = could not. */
  status: "skipped" | "fetched" | "failed";
  offer: Offer | null;
  /** The offered version changed compared to the previous cache (for the UpdateChecked receipt). */
  changed: boolean;
};


type Asked = { version: string; source: string } | null | "failed";

/** npm dist-tags: a newer version, null (not published / nothing on this channel), or "failed". */
async function askNpm(f: typeof fetch, url: string, channel: Channel, signal: AbortSignal): Promise<Asked> {
  const res = await f(url, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal });
  if (res.status === 404) return null;
  if (!res.ok) return "failed";
  const body = (await res.json()) as { "dist-tags"?: Record<string, unknown> };
  const tags = body && typeof body === "object" && body["dist-tags"] && typeof body["dist-tags"] === "object" ? body["dist-tags"] : null;
  if (!tags) return "failed";
  return pickByChannel(tags, channel);
}

/** GitHub releases of the pinned repository (a token is optional and only needed while it is private). */
async function askGithub(f: typeof fetch, api: string, channel: Channel, signal: AbortSignal, env: UpdateEnv): Promise<Asked> {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const res = await f(`${api}/releases?per_page=30`, {
    headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal,
  });
  if (res.status === 404) return null;
  if (!res.ok) return "failed";
  const pick = pickGithubRelease(await res.json(), channel);
  return pick ? { version: pick.version, source: channel === "stable" ? "release" : "prerelease" } : null;
}

/** Ask the registry (rarely), cache the answer. Never throws. */
export async function refreshUpdate(current: string, opts: RefreshOpts = {}): Promise<RefreshResult> {
  const prev = readUpdateState(opts.home);
  try {
    const env = opts.env ?? process.env;
    const now = (opts.now ?? Date.now)();
    if (!opts.ignoreSwitch && !checkEnabled(opts)) return { status: "skipped", offer: null, changed: false };
    if (!opts.force && !isStale(prev, now)) return { status: "skipped", offer: cachedOffer(current, opts), changed: false };
    const url = opts.registry ?? env.OPENGATE_UPDATE_REGISTRY ?? DEFAULT_REGISTRY;
    const api = opts.githubApi ?? env.OPENGATE_UPDATE_GITHUB_API ?? DEFAULT_GITHUB_API;
    const f = opts.fetch ?? fetch;
    const channel = opts.channel ?? channelOf(current);
    const wanted = opts.via ?? (env.OPENGATE_UPDATE_SOURCE === "npm" || env.OPENGATE_UPDATE_SOURCE === "github" ? env.OPENGATE_UPDATE_SOURCE : "auto");
    const order: UpdateVia[] = wanted === "auto" ? ["npm", "github"] : [wanted];
    let latest: string | null = prev.latest ?? null;
    let source = prev.source;
    let via = prev.via;
    let error = false;
    let answered = false;
    for (const v of order) {
      const clock = deadline(opts.timeoutMs ?? TIMEOUT_MS);
      try {
        const r = v === "npm"
          ? await askNpm(f, url, channel, clock.signal)
          : await askGithub(f, api, channel, clock.signal, env);
        if (r === "failed") { error = true; continue; }
        if (!answered || r) { // a real answer from the first source wins; a later one only fills a gap
          latest = r?.version ?? null; source = r?.source; via = r ? v : undefined; answered = true;
        }
        if (r) break;
      } catch {
        error = true;
      } finally {
        clock.done();
      }
    }
    if (answered && latest) error = false; // one source answered; a flaky second is not an error
    const next: UpdateState = { checkedAt: new Date(now).toISOString(), latest, ...(source ? { source } : {}), ...(via && latest ? { via } : {}), ...(error ? { error: true } : {}) };
    if (prev.check) next.check = prev.check;
    if (prev.auto) next.auto = true;
    writeUpdateState(next, opts.home);
    const offer = latest && compareVersions(latest, current) > 0 ? { current, latest } : null;
    return { status: error && !answered ? "failed" : "fetched", offer, changed: !(error && !answered) && (prev.latest ?? null) !== latest };
  } catch {
    return { status: "failed", offer: null, changed: false };
  }
}

/** False under the test runner unless a registry is named, so no test reaches the real npm registry. */
export const networkAllowed = (env: UpdateEnv = process.env): boolean => !(env.NODE_TEST_CONTEXT && !env.OPENGATE_UPDATE_REGISTRY);

/**
 * Refresh without making the caller wait: a detached `opengate update --refresh`.
 * Used by commands on the hot path, which may only read. Skipped under the test
 * runner (NODE_TEST_CONTEXT is inherited by spawned children) unless a registry
 * is named explicitly, so no test ever reaches the real npm registry.
 */
export function spawnRefresh(opts: UpdateOpts & { entry?: string; spawner?: typeof spawn; now?: () => number } = {}): boolean {
  try {
    const env = opts.env ?? process.env;
    if (!networkAllowed(env)) return false;
    if (!checkEnabled(opts)) return false;
    if (!isStale(readUpdateState(opts.home), (opts.now ?? Date.now)())) return false;
    const entry = opts.entry ?? process.argv[1];
    if (!entry) return false;
    const child = (opts.spawner ?? spawn)(process.execPath, [entry, "update", "--refresh"], { detached: true, stdio: "ignore", env: { ...env } as NodeJS.ProcessEnv });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Commands that talk to machines or must stay byte-exact: never decorated. */
export const MACHINE_COMMANDS = new Set([
  "hook", "gate", "mcp", "permission", "session-hint", "hint", "closeout", "mcp-proxy", "acp-proxy", "serve",
  "update", "version", "--version", "-v", "help", "--help", "-h", "panel", "path", "scan",
]);

/** The one-line stderr notice after an interactive command, or null. */
export function cliNotice(cmd: string, args: string[], o: { isTTY: boolean; current: string } & UpdateOpts): string | null {
  if (!o.isTTY || MACHINE_COMMANDS.has(cmd) || args.includes("--json")) return null;
  if (cmd === "telegram" && args[1] === "chat") return null;
  const offer = cachedOffer(o.current, o);
  return offer ? updateLine(offer) : null;
}
