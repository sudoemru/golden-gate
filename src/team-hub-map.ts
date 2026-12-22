/**
 * Several team hubs in one OPENGATE_HOME (one hub per client company).
 *
 * LAYOUT. The implicit DEFAULT hub is the layout that always existed: `$HOME/team-hub/…`, `$HOME/team/…`,
 * `$HOME/sync/…`. A NAMED hub lives in its own sub-home, `$HOME/hubs/<name>/`, which holds the same three
 * directories. Every team-hub.ts function already takes `home` as a parameter, so a named hub is simply
 * `hubHome(home, name)` passed as `home`: its team identity, X25519 device key, epoch keys, invites, cursor,
 * signed policy, bridge state and view cache are files of its own. Nothing is shared between hubs but the
 * ledger (receipts name the team id).
 *
 * MAP. `$HOME/team-hub-map.json` maps project directories to named hubs: `{ v: 1, maps: { "<realpath>": "<name>" } }`.
 * The gate (policy.ts `loadPolicy`) adds the mapped hub's signed policy as one more floor for a working directory
 * under a mapped directory. Deliberately free of policy.ts imports (policy.ts imports this file).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const DEFAULT_HUB = "default";
export const HUB_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function assertHubName(name: string): string {
  if (!HUB_NAME_RE.test(name)) throw new Error(`invalid hub name '${name}' — lowercase letters, digits, dash, underscore (max 32)`);
  return name;
}

/** The home a hub's state lives under. No name (or `default`) = `home` itself: the existing single-hub layout, unchanged. */
export function hubHome(home: string, name?: string): string {
  if (name === undefined || name === DEFAULT_HUB) return home;
  return join(home, "hubs", assertHubName(name));
}

/** Names of the named hubs that have a team config on disk, sorted. */
export function namedHubs(home: string): string[] {
  const dir = join(home, "hubs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && HUB_NAME_RE.test(e.name) && existsSync(join(dir, e.name, "team-hub", "config.json")))
    .map((e) => e.name)
    .sort();
}

export const hubMapFile = (home: string): string => join(home, "team-hub-map.json");

export type HubMap = { state: "none" } | { state: "ok"; maps: Record<string, string> } | { state: "corrupt" };

export function readHubMap(home: string): HubMap {
  const file = hubMapFile(home);
  if (!existsSync(file)) return { state: "none" };
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; maps?: unknown };
    if (j.v !== 1 || !j.maps || typeof j.maps !== "object" || Array.isArray(j.maps)) return { state: "corrupt" };
    const maps: Record<string, string> = {};
    for (const [dir, name] of Object.entries(j.maps as Record<string, unknown>)) {
      if (typeof name !== "string" || !HUB_NAME_RE.test(name) || name === DEFAULT_HUB) return { state: "corrupt" };
      maps[dir] = name;
    }
    return { state: "ok", maps };
  } catch { return { state: "corrupt" }; }
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

export type HubForDir = { state: "none" } | { state: "hub"; name: string; dir: string } | { state: "corrupt" };

/** Which named hub governs `dir`: the longest mapped directory that contains it. Unmapped = none (the default hub alone). */
export function hubForDir(home: string, dir: string): HubForDir {
  const m = readHubMap(home);
  if (m.state === "none") return { state: "none" };
  if (m.state === "corrupt") return { state: "corrupt" };
  const here = real(dir);
  let best: { name: string; dir: string } | null = null;
  for (const [d, name] of Object.entries(m.maps)) {
    if ((here === d || here.startsWith(d.endsWith(sep) ? d : d + sep)) && (!best || d.length > best.dir.length)) best = { name, dir: d };
  }
  return best ? { state: "hub", ...best } : { state: "none" };
}

function writeMap(home: string, maps: Record<string, string>): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${hubMapFile(home)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ v: 1, maps }, null, 2), { mode: 0o600 });
  renameSync(tmp, hubMapFile(home));
}

/** Maps `dir` to a named hub that exists in this home. Returns the stored (real) path. */
export function mapDir(home: string, dir: string, name: string): string {
  assertHubName(name);
  if (name === DEFAULT_HUB) throw new Error("map a directory to a NAMED hub; unmapped directories already use the default hub");
  if (!namedHubs(home).includes(name)) throw new Error(`no hub named '${name}' in this home — create it first: team hub create --hub-name ${name} …`);
  const d = real(dir);
  if (!existsSync(d)) throw new Error(`no such directory: ${dir}`);
  const cur = readHubMap(home);
  if (cur.state === "corrupt") throw new Error(`${hubMapFile(home)} is unreadable — fix or remove it first`);
  writeMap(home, { ...(cur.state === "ok" ? cur.maps : {}), [d]: name });
  return d;
}

export function unmapDir(home: string, dir: string): { dir: string; was: string } {
  const d = real(dir);
  const cur = readHubMap(home);
  if (cur.state !== "ok" || !cur.maps[d]) throw new Error(`${dir} is not mapped to a hub`);
  const { [d]: was, ...rest } = cur.maps;
  writeMap(home, rest);
  return { dir: d, was: was! };
}
