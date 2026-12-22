/**
 * Several team hubs from one OPENGATE_HOME: opening a named hub, recording how each hub's last sync went, and the
 * one-screen `opengate team hubs list|status [--json] [--refresh] [--summary]` view.
 *
 * Read-only by construction: `list`/`status` read the config, the view cache and the sync record of every hub
 * (files). `--refresh` additionally fetches each hub once (heads + records, no writes, no admits, no policy apply)
 * so a hub that cannot be reached shows its error while the others still report.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger, opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { hubFromAddress, type SyncHub } from "./sync-hub.ts";
import { writeFileAtomic } from "./sync-policy.ts";
import { buildView, loadConfig, loadState, openTeam, readView, rulesStatus, sync as syncHub, type Ctx } from "./team-hub.ts";
import { bridge, type BridgeResult, type MirrorNotice } from "./team-bridge.ts";
import { DEFAULT_HUB, hubHome, namedHubs, readHubMap } from "./team-hub-map.ts";
import { loadIdentity } from "./team.ts";

/** The hub `name` of this home (no name or `default` = the single-hub layout), opened with its own keys. */
export function openHub(home: string, name: string | undefined, ledger: Ledger, deps: { hub?: SyncHub; now?: () => Date } = {}): Ctx {
  if (name === undefined || name === DEFAULT_HUB) return openTeam(home, ledger, deps);
  const hh = hubHome(home, name);
  const cfg = loadConfig(hh);
  if (!cfg) throw new Error(`no hub named '${name}' in this home — \`opengate team hubs list\``);
  // A server hub signs requests with the identity this hub's records are written under (`hh`'s own: a named hub has its own
  // device key, so a key authorized on one client's hub means nothing on another's). Other transports keep the real home.
  return openTeam(hh, ledger, { hub: deps.hub ?? hubForNamed(cfg.hub, home, hh), ...(deps.now ? { now: deps.now } : {}) });
}

/** The hub object of a named hub: an http(s) hub signs as the hub's own identity (under `hh`); every other transport is built as before. */
export function hubForNamed(address: string, realHome: string, hh: string): SyncHub {
  return hubFromAddress(address, undefined, { home: /^https?:\/\//.test(address) ? hh : realHome });
}

// ── last sync record (one small file beside the home; the hubs' own state files are never touched) ──

export type SyncRecord = { at: string; ok: boolean; error?: string };
const syncFile = (home: string): string => join(home, "team-hubs-sync.json");
function readSyncRecords(home: string): Record<string, SyncRecord> {
  try { const j = JSON.parse(readFileSync(syncFile(home), "utf8")) as Record<string, SyncRecord>; return j && typeof j === "object" ? j : {}; } catch { return {}; }
}
export function recordSync(home: string, name: string, r: SyncRecord): void {
  const all = readSyncRecords(home);
  all[name] = { at: r.at, ok: r.ok, ...(r.ok ? {} : { error: redact(r.error ?? "sync failed").slice(0, 200) }) };
  writeFileAtomic(syncFile(home), JSON.stringify(all, null, 2), 0o600);
}

// ── asks of every hub ────────────────────────────────────────────────────────

const allNames = (home: string): string[] => [...(loadConfig(home) ? [DEFAULT_HUB] : []), ...namedHubs(home)];
const sumBridge = (a: BridgeResult, b: BridgeResult): BridgeResult => ({ mirrored: a.mirrored + b.mirrored, forwarded: a.forwarded + b.forwarded, closed: a.closed + b.closed, settled: a.settled + b.settled, notified: a.notified + b.notified, errors: [...a.errors, ...b.errors] });

/**
 * One bridge pass over EVERY hub this home belongs to: asks I may answer are mirrored into the local ledger (panel cards,
 * Telegram buttons, `opengate approve`), each named hub's asks labelled `[hub <name>]`; my local decisions go to the hub the
 * ask came from. A hub that fails does not stop the others (its error is returned, prefixed with its name).
 */
export async function bridgeAllHubs(home: string, ledger: Ledger, opts: { now?: () => Date; hub?: (name: string) => SyncHub | undefined; notify?: (n: MirrorNotice) => Promise<unknown>; sync?: boolean } = {}): Promise<BridgeResult> {
  let total: BridgeResult = { mirrored: 0, forwarded: 0, closed: 0, settled: 0, notified: 0, errors: [] };
  for (const name of allNames(home)) {
    try {
      const c = openHub(home, name, ledger, { ...(opts.hub?.(name) ? { hub: opts.hub(name)! } : {}), ...(opts.now ? { now: opts.now } : {}) });
      if (opts.sync) { await syncHub(c); recordSync(home, name, { ok: true, at: new Date().toISOString() }); }
      total = sumBridge(total, await bridge(c, { ...(name === DEFAULT_HUB ? {} : { hub: name }), ...(opts.notify ? { notify: opts.notify } : {}) }));
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : String(e)).slice(0, 200);
      if (opts.sync) recordSync(home, name, { ok: false, at: new Date().toISOString(), error: msg });
      total.errors.push(`${name}: ${msg}`);
    }
  }
  return total;
}

// ── status ───────────────────────────────────────────────────────────────────

export type HubKind = "folder" | "ssh" | "git" | "s3" | "webdav" | "http" | "unknown";
export const hubKind = (address: string): HubKind => {
  if (address.startsWith("folder:")) return "folder";
  if (address.startsWith("ssh://")) return "ssh";
  if (address.startsWith("git:")) return "git";
  if (address.startsWith("s3://")) return "s3";
  if (address.startsWith("webdav://") || address.startsWith("webdavs://")) return "webdav";
  if (address.startsWith("http://") || address.startsWith("https://")) return "http";
  return "unknown";
};

export type HubRow = {
  name: string;
  teamId: string | null;
  owner: string | null;
  kind: HubKind;
  role: string;
  members: number;
  devices: number;
  lastSeen: { oldest: string | null; oldestMember: string | null; neverSeen: number };
  policyVersion: number;
  pendingAsks: number;
  approvalLag: { p50Ms: number | null; p90Ms: number | null; oldestPendingSec: number | null };
  lastSync: { at: string | null; ok: boolean | null; error: string | null };
  error: string | null;
  synced: boolean;
  mappedDirs: string[];
  /** Team rules (team-rules.ts) of this hub as this device sees them: signed version, what the files carry, and whether they agree. */
  rules: { version: number; hubVersion: number | null; appliedVersion: number; inSync: boolean; withdrawn: boolean; files: number };
};

type ViewShape = {
  me?: { role?: string };
  members?: Array<{ name: string; lastSeen: string | null }>;
  policy?: { version?: number };
  pending?: Array<{ ageSec?: number }>;
  approvals?: { latency?: { p50Ms: number | null; p90Ms: number | null } };
};

async function probe(c: Ctx): Promise<void> {
  if (c.cfg.hub.startsWith("folder:") && !existsSync(c.cfg.hub.slice("folder:".length))) throw new Error("hub folder is not reachable");
  await c.hub.heads();
}

function rowOf(home: string, name: string, view: ViewShape | null, extra: { liveError: string | null; sync: SyncRecord | undefined; maps: string[]; synced: boolean; rules: HubRow["rules"] }): HubRow {
  const hh = hubHome(home, name);
  const cfg = loadConfig(hh)!;
  const id = loadIdentity(hh);
  const members = view?.members ?? [];
  const seen = members.filter((m) => m.lastSeen).sort((a, b) => a.lastSeen!.localeCompare(b.lastSeen!));
  const pending = view?.pending ?? [];
  const syncErr = extra.sync && !extra.sync.ok ? extra.sync.error ?? "sync failed" : null;
  return {
    name,
    teamId: cfg.teamId,
    owner: cfg.ownerName,
    kind: hubKind(cfg.hub),
    role: view?.me?.role ?? (id && id.fingerprint === cfg.ownerFp ? "owner" : "pending"),
    members: new Set(members.map((m) => m.name)).size,
    devices: members.length,
    lastSeen: { oldest: seen[0]?.lastSeen ?? null, oldestMember: seen[0]?.name ?? null, neverSeen: members.length - seen.length },
    policyVersion: view?.policy?.version ?? 0,
    pendingAsks: pending.length,
    approvalLag: { p50Ms: view?.approvals?.latency?.p50Ms ?? null, p90Ms: view?.approvals?.latency?.p90Ms ?? null, oldestPendingSec: pending.length ? Math.max(...pending.map((p) => p.ageSec ?? 0)) : null },
    lastSync: { at: extra.sync?.at ?? null, ok: extra.sync ? extra.sync.ok : null, error: syncErr },
    error: extra.liveError ?? syncErr,
    synced: extra.synced,
    mappedDirs: extra.maps,
    rules: extra.rules,
  };
}

/** A hub that can never be fetched from: `hubs status` without --refresh promises no network, so rules are read offline. */
const NO_NETWORK: SyncHub = new Proxy({ address: "offline:" } as SyncHub, { get: (t, k) => (k === "address" ? "offline:" : () => { throw new Error("offline: no hub access in this view"); }) });

async function rulesOf(home: string, name: string, ledger: Ledger, hubVersion: number | null, userHome: string | undefined): Promise<HubRow["rules"]> {
  try {
    const c = openHub(home, name, ledger, { hub: NO_NETWORK });
    const s = await rulesStatus(c, { offline: true, ...(userHome ? { userHome } : {}) });
    const behind = hubVersion !== null && hubVersion > s.version;
    return { version: s.version, hubVersion, appliedVersion: s.appliedVersion, inSync: !behind && !s.pendingProject && s.appliedVersion === s.version && s.files.every((f) => f.inSync), withdrawn: s.withdrawn, files: s.files.length };
  } catch { return { version: 0, hubVersion, appliedVersion: 0, inSync: false, withdrawn: false, files: 0 }; }
}

/** One row per hub: the default hub (if this home has one) first, then the named hubs by name. */
export async function collectHubStatus(home: string, ledger: Ledger, opts: { refresh?: boolean; now?: () => Date; hub?: (name: string) => SyncHub | undefined; userHome?: string } = {}): Promise<HubRow[]> {
  const names = [...(loadConfig(home) ? [DEFAULT_HUB] : []), ...namedHubs(home)];
  const records = readSyncRecords(home);
  const map = readHubMap(home);
  const rows: HubRow[] = [];
  for (const name of names) {
    const hh = hubHome(home, name);
    let view = readView(hh) as ViewShape | null;
    let liveError: string | null = null;
    let hubVersion: number | null = null;
    if (opts.refresh) {
      try {
        const c = openHub(home, name, ledger, { ...(opts.hub?.(name) ? { hub: opts.hub(name)! } : {}), ...(opts.now ? { now: opts.now } : {}) });
        await probe(c);
        const st = await loadState(c);
        hubVersion = st.rules?.version ?? 0;
        view = buildView(c, st) as ViewShape;
      } catch (e) { liveError = redact(e instanceof Error ? e.message : String(e)).slice(0, 200); }
    } else {
      // No network here, but a folder hub whose directory is gone is visible with one stat (FolderHub itself reads ENOENT as "empty").
      const addr = loadConfig(hh)?.hub ?? "";
      if (addr.startsWith("folder:") && !existsSync(addr.slice("folder:".length))) liveError = "hub folder is not reachable";
    }
    const maps = map.state === "ok" ? Object.entries(map.maps).filter(([, n]) => n === name).map(([d]) => d).sort() : [];
    rows.push(rowOf(home, name, view, { liveError, sync: records[name], maps, synced: view !== null, rules: await rulesOf(home, name, ledger, hubVersion, opts.userHome) }));
  }
  return rows;
}

// ── rendering ────────────────────────────────────────────────────────────────

const ago = (iso: string | null, nowMs: number): string => {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  return s < 90 ? `${s} sn önce` : s < 5400 ? `${Math.round(s / 60)} dk önce` : s < 129_600 ? `${Math.round(s / 3600)} sa önce` : `${Math.round(s / 86_400)} gün önce`;
};

/** One line for a Telegram message (Turkish). Counts and names only: no addresses, no raw error text. */
export function summaryTr(rows: HubRow[], nowMs: number): string {
  if (!rows.length) return "Takım hub'ı yok.";
  const bad = rows.filter((r) => r.error);
  const pend = rows.filter((r) => r.pendingAsks > 0);
  const parts = [`Takım hub'ları: ${rows.length} hub`];
  parts.push(bad.length ? `${bad.length} hata (${bad.map((r) => `${r.name}: ulaşılamıyor/senkron hatası`).join(", ")})` : "hepsi sorunsuz");
  parts.push(pend.length ? `${pend.reduce((n, r) => n + r.pendingAsks, 0)} bekleyen onay (${pend.map((r) => `${r.name} ${r.pendingAsks}`).join(", ")})` : "bekleyen onay yok");
  const old = rows.filter((r) => r.lastSeen.oldest).sort((a, b) => a.lastSeen.oldest!.localeCompare(b.lastSeen.oldest!))[0];
  if (old) parts.push(`en eski görülme: ${old.lastSeen.oldestMember}@${old.name} ${ago(old.lastSeen.oldest, nowMs)}`);
  return parts.join(" · ");
}

const secs = (ms: number | null): string => (ms === null ? "—" : ms < 90_000 ? `${Math.round(ms / 1000)} sn` : `${Math.round(ms / 60_000)} dk`);

function renderList(rows: HubRow[], nowMs: number): string {
  if (!rows.length) return "No team hubs in this home. Create one: opengate team hub create --hub <address> --name <me> --hub-name <client>";
  const head = ["HUB", "TYPE", "ROLE", "MEMBERS", "POLICY", "PENDING", "LAST SYNC", "STATE"];
  const body = rows.map((r) => [r.name, r.kind, r.role, `${r.members}/${r.devices}`, `v${r.policyVersion}`, String(r.pendingAsks), r.lastSync.at ? ago(r.lastSync.at, nowMs) : "never", r.error ? "ERROR" : r.synced ? "ok" : "not synced"]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  return [head, ...body].map((l) => l.map((c, i) => c.padEnd(w[i]!)).join("  ").trimEnd()).join("\n");
}

function renderStatus(rows: HubRow[], nowMs: number): string {
  const out = [renderList(rows, nowMs)];
  for (const r of rows) {
    out.push("", `${r.name} — team ${r.teamId} (owner ${r.owner}), ${r.kind} hub, you are ${r.role}`);
    out.push(`  members ${r.members} (${r.devices} devices); oldest last seen ${r.lastSeen.oldest ? `${r.lastSeen.oldestMember} ${ago(r.lastSeen.oldest, nowMs)}` : "—"}${r.lastSeen.neverSeen ? `; ${r.lastSeen.neverSeen} never seen` : ""}`);
    out.push(`  policy v${r.policyVersion}; pending asks ${r.pendingAsks}${r.approvalLag.oldestPendingSec !== null ? ` (oldest ${r.approvalLag.oldestPendingSec}s)` : ""}; approval latency p50 ${secs(r.approvalLag.p50Ms)}, p90 ${secs(r.approvalLag.p90Ms)}`);
    out.push(`  last sync ${r.lastSync.at ?? "never"}${r.lastSync.ok === false ? " — FAILED" : ""}${r.mappedDirs.length ? `; projects: ${r.mappedDirs.join(", ")}` : ""}`);
    if (r.rules.version > 0 || r.rules.hubVersion) out.push(`  team rules v${r.rules.version}${r.rules.hubVersion !== null ? ` (hub v${r.rules.hubVersion})` : ""}, applied v${r.rules.appliedVersion}: ${r.rules.inSync ? "in sync" : "NOT in sync — run team hub sync"}`);
    if (r.error) out.push(`  ERROR: ${r.error}`);
  }
  out.push("", `Telegram: ${summaryTr(rows, nowMs)}`);
  return out.join("\n");
}

export const TEAM_HUBS_USAGE = [
  "Usage: opengate team hubs <verb>   (read-only; every hub of this home on one screen)",
  "  list [--json]                                one row per hub: name, type, my role, members, policy, pending asks, last sync, state",
  "  status [--json] [--refresh] [--summary]      the same plus last-seen, approval lag and errors. --refresh fetches each hub once (read-only);",
  "                                               --summary prints only the one-line Turkish summary for a Telegram message",
  "A hub is selected on every `team hub` verb with --hub-name <name>; without it the implicit default hub is used.",
  "`team hub map <dir> --hub-name <name>` makes <dir> (and below) follow that hub's policy; `team hub unmap <dir>` undoes it.",
].join("\n");

export async function runTeamHubsCommand(args: string[]): Promise<number> {
  const verb = args[0];
  if (verb === "help" || verb === "--help") { console.log(TEAM_HUBS_USAGE); return 0; }
  if (verb !== "list" && verb !== "status") { console.log(TEAM_HUBS_USAGE); return 1; }
  const flag = (n: string): boolean => args.includes(`--${n}`);
  const home = opengateHome();
  const ledger = new Ledger();
  try {
    const nowMs = Date.now();
    const rows = await collectHubStatus(home, ledger, { refresh: verb === "status" && flag("refresh") });
    if (flag("json")) console.log(JSON.stringify({ generatedAt: new Date(nowMs).toISOString(), hubs: rows, summaryTr: summaryTr(rows, nowMs) }, null, 2));
    else if (verb === "status" && flag("summary")) console.log(summaryTr(rows, nowMs));
    else console.log(verb === "list" ? renderList(rows, nowMs) : renderStatus(rows, nowMs));
    return 0;
  } catch (err) {
    console.error(redact(`opengate team hubs: ${(err as Error).message}`));
    return 1;
  } finally {
    ledger.close();
  }
}
