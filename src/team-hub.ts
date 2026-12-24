/**
 * Team hub (ADR-028): a small team (2-10 people) shares ONE dumb hub (folder, ssh, git, S3, WebDAV:
 * any `SyncHub`) that only ever holds ciphertext and public keys. No server, no account, no plaintext.
 *
 *   MEMBERSHIP   the owner is the root of trust: an invite code pins the owner's ed25519 key into every
 *                joiner. The owner's signed, append-only op log (genesis/add/revoke/role) IS the roster;
 *                every member replays it, so the hub cannot add or hide a member (it can only withhold
 *                a suffix, which a seq gap exposes).
 *   KEYS         one random 32-byte team key per epoch, wrapped per member with the sync X25519 wraps
 *                (`wrapSyncKey`). Revocation = new epoch, wrapped to the remaining members only, plus a
 *                per-author cutoff (`upTo`) so a revoked key's later records are refused.
 *   RECORDS      one directory per member (fp8), append-only `<seq>.ogr`: ed25519-signed envelope,
 *                body AES-256-GCM sealed (`seal`) with the epoch key, AAD binding team|author|seq|kind|epoch.
 *   POLICY       owner-signed versioned policy; members verify, keep the signed copy, and `loadPolicy`
 *                re-verifies it as a floor above home+project (team-policy-layer.ts).
 *   APPROVALS    ask -> approvals (signed by approver/owner members, bound to the ask hash) -> resolve,
 *                quorum from the owner's policy. Each member computes the verdict itself.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_NAME } from "./agents.ts";
import type { Approval, Approver } from "./approver.ts";
import { can } from "./team-roles.ts";
import { canonicalJson } from "./canonical-json.ts";
import type { Ledger } from "./ledger.ts";
import { parsePolicyText } from "./policy.ts";
import { redact } from "./redact.ts";
import { fp8Of } from "./sync-members.ts";
import { deviceX25519, keyCheck, unwrapSyncKey, wrapSyncKey, type Wrap, type X25519Identity } from "./sync-keys.ts";
import { hubFromAddress, type SyncHub } from "./sync-hub.ts";
import { EMPTY_PROJECTION, policyChanges, projectionOfText, writeFileAtomic, type PolicyProjection } from "./sync-policy.ts";
import { seal, unseal } from "./crypto.ts";
import { fingerprintOf, initIdentity, loadIdentity, type Identity } from "./team.ts";
import { teamConfigFile, teamHubDir, teamPolicyFile, verifyOwnerSig, type SignedTeamPolicy, type TeamPolicyBody, type TeamRoute } from "./team-policy-layer.ts";
import {
  applyToFile, inspectFile, projectDir, readRulesState, rulesBodyProblem, rulesSkipped, setRulesSkipFlag, ownerAppliesRules, setOwnerApplyFlag, targetsOf, teamRulesFile, teamRulesStateFile,
  type FileOutcome, type FileState, type RulesLang, type RulesPrecedence, type RulesSpec, type RulesState, type RulesTarget, type SignedTeamRules, type TeamRulesBody,
} from "./team-rules.ts";
import { homedir } from "node:os";

/** `approver` is the pre-r6 name for `admin` (team-roles.ts): old op logs replay unchanged. */
export type TeamRole = "owner" | "admin" | "approver" | "member" | "viewer";
export const TEAM_ROLES: readonly TeamRole[] = ["owner", "admin", "approver", "member", "viewer"];
const SESSION = "team-hub";
const MAX_QUORUM = 10;

// ── files ────────────────────────────────────────────────────────────────────

/** `ownerFp/Pub` = the owner this device last verified; `rootFp/Pub` = the founding owner (the replay starts there); `ownerHistory` = earlier owners' keys (their signed policy copy stays valid until replaced). */
export type TeamConfig = { v: 1; teamId: string; ownerFp: string; ownerPub: string; ownerName: string; hub: string; createdAt: string; self: { name: string; device: string }; rootFp?: string; rootPub?: string; ownerHistory?: string[] };
export const rootOf = (cfg: TeamConfig): { fp: string; pub: string } => ({ fp: cfg.rootFp ?? cfg.ownerFp, pub: cfg.rootPub ?? cfg.ownerPub });
const keysFile = (home: string): string => join(teamHubDir(home), "keys.json");
const invitesFile = (home: string): string => join(teamHubDir(home), "invites.json");
const cursorFile = (home: string): string => join(teamHubDir(home), "cursor.json");
export const viewFile = (home: string): string => join(teamHubDir(home), "view.json");

function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; }
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, JSON.stringify(value, null, 2), 0o600);
}
export function loadConfig(home: string): TeamConfig | null {
  const c = readJson<TeamConfig | null>(teamConfigFile(home), null);
  return c && c.v === 1 && c.teamId && c.ownerPub ? c : null;
}
const loadKeys = (home: string): Map<number, Buffer> => new Map(Object.entries(readJson<Record<string, string>>(keysFile(home), {})).map(([e, k]) => [Number(e), Buffer.from(k, "base64")]));
function saveKeys(home: string, keys: Map<number, Buffer>): void {
  writeJson(keysFile(home), Object.fromEntries([...keys].map(([e, k]) => [String(e), k.toString("base64")])));
}

// ── context ──────────────────────────────────────────────────────────────────

export type Ctx = { home: string; ledger: Ledger; hub: SyncHub; cfg: TeamConfig; id: Identity; x: X25519Identity; now: () => Date };

/** Opens the team this home belongs to. `hub` overrides the address in the config (tests, moved hub). */
export function openTeam(home: string, ledger: Ledger, opts: { hub?: SyncHub; now?: () => Date } = {}): Ctx {
  const cfg = loadConfig(home);
  if (!cfg) throw new Error("this home is not in a team — `opengate team hub create` or `join <invite>`");
  const id = loadIdentity(home);
  if (!id) throw new Error("no team identity");
  return { home, ledger, hub: opts.hub ?? hubFromAddress(cfg.hub, undefined, { home }), cfg, id, x: deviceX25519(home, ledger), now: opts.now ?? (() => new Date()) };
}
/** The id a team ask carries in the LOCAL approval ledger (and in Telegram's signed buttons): 24 hex, derived, so mirroring is idempotent. */
export const teamNonce = (teamId: string, requestId: string): string => createHash("sha256").update(`og-team\0${teamId}\0${requestId}`).digest("hex").slice(0, 24);
export const isOwner = (c: Ctx): boolean => c.id.fingerprint === c.cfg.ownerFp;

function receipt(c: { ledger: Ledger }, eventType: string, payload: Record<string, unknown>): void {
  c.ledger.append({ agent: "opengate", sessionId: SESSION, eventType, payload });
}

// ── envelopes ────────────────────────────────────────────────────────────────

type Kind = "op" | "policy" | "join" | "ask" | "appr" | "stats" | "ack";
type Rec = { v: 1; team: string; author: string; seq: number; ts: string; kind: Kind; epoch?: number; hdr?: Record<string, unknown>; sealed?: string; sig: string };
type WrapEntry = { epoch: number; to: string; wrap: Wrap; check: string };
const KINDS: ReadonlySet<string> = new Set(["op", "policy", "join", "ask", "appr", "stats", "ack"]);

const keyId = (team: string, epoch: number): string => `team:${team}:${epoch}`;
const aadOf = (r: Pick<Rec, "team" | "author" | "seq" | "kind" | "epoch">): string => `${r.team}|${r.author}|${r.seq}|${r.kind}|${r.epoch ?? 0}`;
const devOf = (fp: string): string => fp8Of(fp);
const payloadOf = (r: Rec): Buffer => Buffer.from(canonicalJson({ ...r, sig: undefined }), "utf8");
const pubKey = (b64: string) => createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });

function sigOk(pub: string, r: Rec): boolean {
  try { return verify(null, payloadOf(r), pubKey(pub), Buffer.from(r.sig, "base64")); } catch { return false; }
}

async function publish(c: Ctx, kind: Kind, body: unknown | null, extra: { epoch?: number; hdr?: Record<string, unknown>; key?: Buffer } = {}): Promise<Rec> {
  const dev = devOf(c.id.fingerprint);
  const seq = ((await c.hub.heads())[dev] ?? 0) + 1;
  const rec: Rec = { v: 1, team: c.cfg.teamId, author: c.id.fingerprint, seq, ts: c.now().toISOString(), kind, ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}), ...(extra.hdr ? { hdr: extra.hdr } : {}), sig: "" };
  if (body !== null) {
    const key = extra.key ?? loadKeys(c.home).get(extra.epoch ?? -1);
    if (!key) throw new Error("this device holds no key for that epoch — run `team hub sync` first");
    rec.sealed = seal(key, JSON.stringify(body), aadOf(rec));
  }
  rec.sig = sign(null, payloadOf(rec), c.id.privateKey).toString("base64");
  await c.hub.put(dev, seq, Buffer.from(JSON.stringify(rec)));
  return rec;
}

// ── create / invite / join ───────────────────────────────────────────────────

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
function ensureIdentity(home: string, ledger: Ledger, name: string, roster?: boolean): Identity {
  if (!AGENT_NAME.test(name)) throw new Error(`invalid name '${name}'`);
  return loadIdentity(home) ?? initIdentity(home, ledger, name, SESSION, roster === false ? { roster: false } : {});
}

export async function createTeam(home: string, ledger: Ledger, input: { hub: string; name: string; device?: string; hubImpl?: SyncHub; now?: () => Date; roster?: boolean }): Promise<Ctx> {
  if (loadConfig(home)) throw new Error("this home is already in a team");
  const id = ensureIdentity(home, ledger, input.name, input.roster);
  const x = deviceX25519(home, ledger);
  const teamId = randomBytes(8).toString("hex");
  const device = input.device ?? "main";
  const cfg: TeamConfig = { v: 1, teamId, ownerFp: id.fingerprint, ownerPub: id.publicKey, ownerName: input.name, hub: input.hub, createdAt: new Date().toISOString(), self: { name: input.name, device } };
  writeJson(teamConfigFile(home), cfg);
  const key = randomBytes(32);
  saveKeys(home, new Map([[1, key]]));
  const c: Ctx = { home, ledger, hub: input.hubImpl ?? hubFromAddress(input.hub, undefined, { home }), cfg, id, x, now: input.now ?? (() => new Date()) };
  try {
    await publish(c, "op", { op: "genesis", team: teamId, owner: { name: input.name, device, edPub: id.publicKey, xPub: x.publicKey } }, { epoch: 1 });
  } catch (err) {
    // A hub that refuses this device (a server hub it is not authorized on yet) must not leave a team behind that blocks the retry.
    rmSync(teamConfigFile(home), { force: true }); rmSync(keysFile(home), { force: true });
    throw err;
  }
  receipt(c, "TeamCreated", { teamId, owner: input.name, ownerFp: id.fingerprint, hub: redact(input.hub) });
  return c;
}

export type InviteCode = { v: 1; t: string; o: string; on: string; h: string; i: string; p: string; k: string; r: TeamRole; x: string; s: string; rp?: string };

/**
 * Owner only: `createInvite`, and on a server hub (`opengate hub serve`) first admit the invite's own one-time key there, so the
 * joiner needs nothing but the hub URL and this code: no shell on the hub host and no round trip with the operator (joinTeam uses
 * that key once to admit the joiner's device; the server refuses a second admission by the same invite key).
 */
export async function createInviteOnHub(c: Ctx, opts: { role?: TeamRole; ttlHours?: number } = {}): Promise<string> {
  const text = createInvite(c, opts);
  if (c.hub.authorize) {
    const code = parseInvite(text);
    try { await c.hub.authorize(code.p, `invite-${code.i}`); } catch (err) { throw new Error(`the invite was issued but the hub did not admit its key, so a joiner could not reach the hub: ${(err as Error).message}`); }
  }
  return text;
}

/** Owner only. The code carries a one-time ed25519 key: whoever holds it can ask ONCE, as the stated role, until it expires. */
export function createInvite(c: Ctx, opts: { role?: TeamRole; ttlHours?: number } = {}): string {
  if (!isOwner(c)) throw new Error("only the owner can invite");
  const role = opts.role ?? "member";
  if (role === "owner" || !TEAM_ROLES.includes(role)) throw new Error("invite role must be admin, member or viewer (approver = admin)");
  const pair = generateKeyPairSync("ed25519");
  const inviteId = randomBytes(8).toString("hex");
  const exp = new Date(c.now().getTime() + (opts.ttlHours ?? 48) * 3_600_000).toISOString();
  const pub = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const body = { v: 1 as const, t: c.cfg.teamId, o: c.cfg.ownerPub, on: c.cfg.ownerName, h: c.cfg.hub, i: inviteId, p: pub, k: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), r: role, x: exp, ...(rootOf(c.cfg).pub !== c.cfg.ownerPub ? { rp: rootOf(c.cfg).pub } : {}) };
  const code: InviteCode = { ...body, s: sign(null, Buffer.from(canonicalJson(body), "utf8"), c.id.privateKey).toString("base64") };
  const invites = readJson<Record<string, { pub: string; role: TeamRole; exp: string; usedBy?: string }>>(invitesFile(c.home), {});
  invites[inviteId] = { pub, role, exp };
  writeJson(invitesFile(c.home), invites);
  receipt(c, "TeamInviteIssued", { inviteId, role, expires: exp });
  return `ogt1.${Buffer.from(JSON.stringify(code)).toString("base64url")}`;
}

export function parseInvite(text: string): InviteCode {
  const m = /^ogt1\.([A-Za-z0-9_-]+)$/.exec(text.trim());
  if (!m) throw new Error("not a team invite code");
  let code: InviteCode;
  try { code = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")) as InviteCode; } catch { throw new Error("invite code is garbled"); }
  const { s, ...body } = code;
  if (code.v !== 1 || !code.t || !code.o || !code.i || !code.p || !code.k || !TEAM_ROLES.includes(code.r)) throw new Error("invite code is incomplete");
  if (!verifyOwnerSig(code.o, body, s)) throw new Error("invite code signature does not verify");
  return code;
}

/** Joiner side: writes a signed join request (public keys only) into the joiner's own hub directory. */
export async function joinTeam(home: string, ledger: Ledger, inviteText: string, input: { name: string; device?: string; hub?: string; hubImpl?: SyncHub; now?: () => Date; roster?: boolean }): Promise<Ctx> {
  if (loadConfig(home)) throw new Error("this home is already in a team");
  const code = parseInvite(inviteText);
  const now = input.now ?? (() => new Date());
  if (Date.parse(code.x) < now().getTime()) throw new Error("invite code has expired");
  const id = ensureIdentity(home, ledger, input.name, input.roster);
  const x = deviceX25519(home, ledger);
  const device = input.device ?? "main";
  const cfg: TeamConfig = { v: 1, teamId: code.t, ownerFp: fingerprintOf(code.o), ownerPub: code.o, ownerName: code.on, hub: input.hub ?? code.h, createdAt: now().toISOString(), self: { name: input.name, device }, ...(code.rp ? { rootFp: fingerprintOf(code.rp), rootPub: code.rp } : {}) };
  writeJson(teamConfigFile(home), cfg);
  const c: Ctx = { home, ledger, hub: input.hubImpl ?? hubFromAddress(cfg.hub, undefined, { home }), cfg, id, x, now };
  const fields = { team: code.t, inviteId: code.i, edPub: id.publicKey, xPub: x.publicKey, name: input.name, device };
  const inviteKey = createPrivateKey({ key: Buffer.from(code.k, "base64"), format: "der", type: "pkcs8" });
  const proof = sign(null, Buffer.from(canonicalJson(fields), "utf8"), inviteKey).toString("base64");
  try {
    try { await publish(c, "join", null, { hdr: { ...fields, proof } }); } catch (err) {
      // A server hub that has not seen this device: the invite's own key (admitted by the owner's `createInviteOnHub`) admits it, once.
      const asInvite = c.hub.withIdentity?.({ publicKey: code.p, privateKey: inviteKey });
      if (!asInvite?.authorize || !/refused this device/.test((err as Error).message)) throw err;
      await asInvite.authorize(id.publicKey, input.name);
      await publish(c, "join", null, { hdr: { ...fields, proof } });
    }
  } catch (err) {
    rmSync(teamConfigFile(home), { force: true }); // a refused join leaves nothing that blocks the retry
    throw err;
  }
  receipt(c, "TeamJoinRequested", { teamId: code.t, inviteId: code.i, owner: code.on, ownerFp: cfg.ownerFp });
  return c;
}

// ── state: fetch, verify, decrypt, replay ────────────────────────────────────

export type MemberInfo = { name: string; device: string; fp: string; edPub: string; xPub: string; role: TeamRole; addedAt: string };
export type RevokedInfo = { name: string; device: string; fp: string; upTo: number; at: string; epoch: number; role: TeamRole };
export type AskInfo = { requestId: string; requester: { name: string; fp: string }; toolName: string; summary: string; cwd: string; ruleId: string; ts: string; ttlSec: number; hash: string };
export type ApprInfo = { requestId: string; askHash: string; approved: boolean; ts: string; by: MemberInfo };
export type Refusal = { reason: string; kind: string; author: string; seq: number };
export type PolicyInfo = { version: number; hash: string; body: TeamPolicyBody; sig: string; ts: string };
/** Owner-signed team rules (team-rules.ts). Carried in a `policy`-kind record whose sealed body is `{ rules }`, so a client that predates them refuses it as a bad policy and keeps reading the owner log. */
export type RulesInfo = { version: number; sha256: string; body: TeamRulesBody; sig: string; ts: string };

export type TeamState = {
  members: MemberInfo[];
  revoked: RevokedInfo[];
  epoch: number;
  policy: PolicyInfo | null;
  rules: RulesInfo | null;
  asks: AskInfo[];
  apprs: ApprInfo[];
  acks: Array<{ fp: string; name: string; version: number; ts: string }>;
  /** Member-signed high-water receipts (clear header: readable even without the newest epoch key). */
  receipts: Array<{ fp: string; name: string; owner: { fp: string; seq: number; hash: string } }>;
  /** Contiguous length + head hash of each owner's log as the hub shows it now (monotonic: it must never shrink). */
  ownerHeads: Record<string, { seq: number; hash: string }>;
  owner: { fp: string; pub: string; name: string };
  transfers: Array<{ from: string; to: string; at: string; seq: number }>;
  stats: Map<string, { ts: string; days: number; events: number; byType: Record<string, number> }>;
  lastSeen: Map<string, string>;
  pendingJoins: Array<{ fp: string; hdr: Record<string, unknown> }>;
  refused: Refusal[];
  gaps: string[];
  haveKey: boolean;
};

type Fetched = Array<{ dev: string; recs: Array<{ rec: Rec; seq: number }>; seqs: number[] }>;

async function fetchAll(c: Ctx): Promise<Fetched> {
  const out: Fetched = [];
  const heads = await c.hub.heads();
  for (const dev of Object.keys(heads).sort()) {
    const seqs = await c.hub.list(dev);
    const recs: Array<{ rec: Rec; seq: number }> = [];
    for (const r of await c.hub.get(dev, 0)) {
      try {
        const rec = JSON.parse(r.blob.toString("utf8")) as Rec;
        if (rec && rec.v === 1 && rec.team === c.cfg.teamId && KINDS.has(rec.kind) && rec.seq === r.seq && typeof rec.author === "string" && devOf(rec.author) === dev && typeof rec.sig === "string") recs.push({ rec, seq: r.seq });
      } catch { /* garbage in the hub is skipped, never trusted */ }
    }
    out.push({ dev, recs, seqs });
  }
  return out;
}

const isRole = (v: unknown): v is TeamRole => typeof v === "string" && (TEAM_ROLES as readonly string[]).includes(v);
const str = (v: unknown, max = 400): string => (typeof v === "string" ? v.slice(0, max) : "");

function openBody(rec: Rec, key: Buffer | undefined): Record<string, unknown> | null {
  if (!key || !rec.sealed) return null;
  try {
    const v = JSON.parse(unseal(key, rec.sealed, aadOf(rec))) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

export async function loadState(c: Ctx): Promise<TeamState> {
  const fetched = await fetchAll(c);
  const st: TeamState = { members: [], revoked: [], epoch: 0, policy: null, rules: null, asks: [], apprs: [], acks: [], receipts: [], ownerHeads: {}, owner: { fp: c.cfg.ownerFp, pub: c.cfg.ownerPub, name: c.cfg.ownerName }, transfers: [], stats: new Map(), lastSeen: new Map(), pendingJoins: [], refused: [], gaps: [], haveKey: false };
  const myFp = c.id.fingerprint;
  const keys = loadKeys(c.home);
  const refuse = (reason: string, rec: Rec): void => { st.refused.push({ reason, kind: rec.kind, author: rec.author, seq: rec.seq }); };

  // 1+2. the owner log, era by era. The pinned ROOT owner signs era 1; a signed, co-signed `transfer` op hands the
  // log to the next owner, whose own directory carries era 2, and so on. Every device replays the same chain.
  const root = rootOf(c.cfg);
  type Era = { fp: string; pub: string; floor: number };
  let era: Era | null = { fp: root.fp, pub: root.pub, floor: 0 };
  const chain: string[] = [];
  const handled = new Set<Rec>();
  const ownerAuthors = new Set<string>([root.fp]);
  const allOwnerOk: Rec[] = [];
  const members = new Map<string, MemberInfo>();
  const revoked = new Map<string, RevokedInfo>();
  let lastVersion = 0;
  let lastRulesVersion = 0;
  let learned = false;
  const hw = readJson<{ hw?: Record<string, { seq: number; hash: string }> }>(cursorFile(c.home), {}).hw ?? {};
  // Phase A (no decryption needed): who are the owners, in order? A handover record carries the signed acceptance in its
  // clear header, so a device that cannot yet read epoch-1 can still walk the chain and learn the keys it was wrapped.
  type EraRecs = { era: Era; recs: Rec[]; ok: Rec[] };
  const eraRecs: EraRecs[] = [];
  for (let guard = 0; era && guard < 16; guard++) {
    const cur: Era = era;
    const dir = fetched.find((f) => f.dev === devOf(cur.fp));
    const recs: Rec[] = [];
    if (dir) {
      const byseq = new Map(dir.recs.map((r) => [r.seq, r.rec]));
      for (let q = 1; byseq.has(q); q++) recs.push(byseq.get(q)!);
      const top = Math.max(0, ...dir.seqs);
      if (recs.length < top) st.gaps.push(`owner log has a hole after seq ${recs.length} (hub holds up to ${top})`);
    }
    const last = recs.at(-1);
    st.ownerHeads[cur.fp] = { seq: recs.length, hash: last ? createHash("sha256").update(last.sig).digest("hex").slice(0, 32) : "" };
    const mark = hw[cur.fp];
    if (mark && mark.seq > recs.length) st.gaps.push(`owner log is SHORTER than this device saw before (seen ${mark.seq}, hub shows ${recs.length}): the hub withheld or rolled back records`);
    else if (mark && mark.seq === recs.length && mark.hash && mark.hash !== st.ownerHeads[cur.fp]!.hash) st.gaps.push(`owner log forked at seq ${mark.seq}: the hub shows different bytes than this device saw before`);
    const ok = recs.filter((r) => r.author === cur.fp && (r.kind === "op" || r.kind === "policy") && r.seq > cur.floor && sigOk(cur.pub, r));
    for (const r of recs) if (r.author === cur.fp && (r.kind === "op" || r.kind === "policy") && !ok.includes(r)) refuse(r.seq <= cur.floor ? "pre-handover-owner-record" : "bad-owner-record", r);
    eraRecs.push({ era: cur, recs, ok });
    const ho = ok.map((r) => ({ r, h: handoverOf(r) })).find((x) => x.h);
    era = ho ? { fp: ho.h!.fp, pub: ho.h!.pub, floor: ho.h!.floor } : null;
    for (const r of ok) {
      const wraps = Array.isArray(r.hdr?.wraps) ? r.hdr!.wraps as WrapEntry[] : [];
      for (const w of wraps) {
        if (w?.to !== myFp || keys.has(w.epoch) || !Number.isSafeInteger(w.epoch)) continue;
        const key = unwrapSyncKey(w.wrap, keyId(c.cfg.teamId, w.epoch), cur.fp, myFp, c.x);
        if (key && typeof w.check === "string" && keyCheck(key, keyId(c.cfg.teamId, w.epoch)) === w.check) { keys.set(w.epoch, key); learned = true; }
      }
    }
  }
  if (learned) saveKeys(c.home, keys);
  st.haveKey = keys.size > 0;
  // Phase B: replay each era's records in order.
  chain.length = 0;
  for (const { era: cur, ok } of eraRecs) {
    chain.push(cur.fp);
    let next: Era | null = null;
    ownerAuthors.add(cur.fp);
    for (const r of ok) {
      if (next) { refuse("post-handover-owner-record", r); continue; }
      handled.add(r);
      allOwnerOk.push(r);
      const body = openBody(r, keys.get(r.epoch ?? -1));
      if (!body) { refuse("undecryptable", r); continue; }
      if (r.kind === "policy" && body.rules !== undefined) {
        const rb = body.rules as SignedTeamRules | undefined;
        const bad = !rb?.body || typeof rb.sig !== "string" || rb.body.teamId !== c.cfg.teamId || !Number.isSafeInteger(rb.body.version) || rb.body.version <= lastRulesVersion
          || rulesBodyProblem(rb.body) !== null || !verifyOwnerSig(cur.pub, rb.body, rb.sig);
        if (bad) { refuse("bad-rules", r); continue; }
        lastRulesVersion = rb!.body.version;
        st.rules = { version: rb!.body.version, sha256: createHash("sha256").update(rb!.body.text).digest("hex"), body: rb!.body, sig: rb!.sig, ts: r.ts };
        continue;
      }
      if (r.kind === "policy") {
        const b = body as unknown as SignedTeamPolicy;
        const pb = b.body;
        if (!pb || pb.teamId !== c.cfg.teamId || !Number.isSafeInteger(pb.version) || pb.version <= lastVersion || !verifyOwnerSig(cur.pub, pb, b.sig) || !parsePolicyText(JSON.stringify(pb.policy))) { refuse("bad-policy", r); continue; }
        lastVersion = pb.version;
        st.policy = { version: pb.version, hash: createHash("sha256").update(canonicalJson(pb.policy)).digest("hex"), body: pb, sig: b.sig, ts: r.ts };
        continue;
      }
      st.epoch = Math.max(st.epoch, r.epoch ?? 0);
      const op = str(body.op, 20);
      if (op === "genesis") {
        const o = body.owner as Record<string, unknown> | undefined;
        if (members.size || !o || str(o.edPub, 200) !== root.pub) { refuse("bad-genesis", r); continue; }
        members.set(root.fp, { name: str(o.name, 40), device: str(o.device, 40), fp: root.fp, edPub: root.pub, xPub: str(o.xPub, 200), role: "owner", addedAt: r.ts });
      } else if (op === "add") {
        const m = body.member as Record<string, unknown> | undefined;
        const edPub = str(m?.edPub, 200);
        let fp: string;
        try { fp = fingerprintOf(edPub); pubKey(edPub); } catch { refuse("bad-member", r); continue; }
        if (!m || !isRole(m.role) || m.role === "owner" || !ID_RE.test(str(m.name, 40)) || members.has(fp) || revoked.has(fp)) { refuse("bad-member", r); continue; }
        members.set(fp, { name: str(m.name, 40), device: str(m.device, 40) || "main", fp, edPub, xPub: str(m.xPub, 200), role: m.role, addedAt: r.ts });
      } else if (op === "revoke") {
        const fp = str(body.fp, 80);
        const m = members.get(fp);
        if (!m || m.role === "owner") { refuse("bad-revoke", r); continue; }
        members.delete(fp);
        revoked.set(fp, { name: m.name, device: m.device, fp, upTo: Number(body.upTo) || 0, at: r.ts, epoch: r.epoch ?? 0, role: m.role });
      } else if (op === "role") {
        const m = members.get(str(body.fp, 80));
        if (m && m.role !== "owner" && isRole(m.role) && isRole(body.role) && body.role !== "owner") m.role = body.role; else refuse("bad-role", r);
      } else if (op === "transfer") {
        const t = checkTransfer(body, c.cfg.teamId, r.ts, members, cur.fp);
        if (!t || canonicalJson(body.accept) !== canonicalJson(handoverOf(r)?.accept)) { refuse("bad-transfer", r); continue; }
        members.get(cur.fp)!.role = t.demoteTo;
        members.get(t.fp)!.role = "owner";
        next = { fp: t.fp, pub: t.pub, floor: t.floor };
        st.transfers.push({ from: members.get(cur.fp)!.name, to: members.get(t.fp)!.name, at: r.ts, seq: r.seq });
      } else refuse("unknown-op", r);
    }
    if (!next) break; // no (valid) handover: this era is the last
  }
  const tail = chain.at(-1)!;
  st.owner = { fp: tail, pub: tail === root.fp ? root.pub : members.get(tail)?.edPub ?? "", name: members.get(tail)?.name ?? c.cfg.ownerName };
  // the owner this device pinned must sit on the chain from the root, or the chain is not the one it was invited to
  if (!chain.includes(c.cfg.ownerFp)) { st.gaps.push(`the pinned owner is not on the owner chain from the team root: roster NOT trusted`); members.clear(); st.policy = null; st.rules = null; }
  st.members = [...members.values()];
  st.revoked = [...revoked.values()];

  // 3. everyone else's records, judged against the replayed roster.
  const byFp = new Map([...members, ...[...revoked].map(([fp, r]): [string, MemberInfo] => [fp, { name: r.name, device: r.device, fp, edPub: "", xPub: "", role: "member", addedAt: r.at }])]);
  const keyPub = new Map<string, string>(st.members.map((m) => [m.fp, m.edPub]));
  // the revoked member's pub is needed to tell "revoked" from "forged": take it from the add op's member list we dropped
  for (const r of allOwnerOk) {
    const body = r.kind === "op" ? openBody(r, keys.get(r.epoch ?? -1)) : null;
    const m = body?.op === "add" ? body.member as Record<string, unknown> : null;
    if (m && typeof m.edPub === "string") { try { const fp = fingerprintOf(m.edPub); if (revoked.has(fp)) keyPub.set(fp, m.edPub); } catch { /* skipped above */ } }
  }
  const asks = new Map<string, AskInfo>();
  const pendingApprs: Array<{ rec: Rec; body: Record<string, unknown> }> = [];
  for (const f of fetched) {
    for (const { rec } of f.recs) {
      if (ownerAuthors.has(rec.author) && (rec.kind === "op" || rec.kind === "policy")) {
        if (!st.lastSeen.has(rec.author) || rec.ts > st.lastSeen.get(rec.author)!) st.lastSeen.set(rec.author, rec.ts);
        continue; // judged (and, if bad, refused) in the owner replay above
      }
      if (rec.kind === "join") {
        const h = rec.hdr ?? {};
        let ok = false;
        try { ok = fingerprintOf(str(h.edPub, 200)) === rec.author && sigOk(str(h.edPub, 200), rec); } catch { ok = false; }
        if (!ok) { refuse("bad-join", rec); continue; }
        if (!members.has(rec.author) && !revoked.has(rec.author)) st.pendingJoins.push({ fp: rec.author, hdr: h });
        continue;
      }
      if (rec.kind === "op" || rec.kind === "policy") { refuse("not-owner", rec); continue; }
      const pub = keyPub.get(rec.author);
      if (!pub || !byFp.has(rec.author)) { refuse("unknown-author", rec); continue; }
      if (!sigOk(pub, rec)) { refuse("bad-signature", rec); continue; }
      const rv = revoked.get(rec.author);
      if (rv && rec.seq > rv.upTo) { refuse("revoked", rec); continue; }
      const author = byFp.get(rec.author)!;
      if (!st.lastSeen.has(rec.author) || rec.ts > st.lastSeen.get(rec.author)!) st.lastSeen.set(rec.author, rec.ts);
      if (rec.kind === "ack" && rec.hdr?.hw && typeof rec.hdr.hw === "object") {
        const h = rec.hdr.hw as Record<string, unknown>;
        if (typeof h.fp === "string" && Number.isSafeInteger(h.seq) && (h.seq as number) >= 0) st.receipts.push({ fp: rec.author, name: author.name, owner: { fp: str(h.fp, 80), seq: Number(h.seq), hash: str(h.hash, 64) } });
      }
      const body = openBody(rec, keys.get(rec.epoch ?? -1));
      if (!body) { if (rec.kind !== "ack" || !rec.hdr?.hw) refuse("undecryptable", rec); continue; }
      if (rec.kind === "ask") {
        const requestId = str(body.requestId, 80);
        if (!can(author.role, "ask")) { refuse("role-cannot-ask", rec); continue; }
        if (!requestId || asks.has(requestId)) { if (requestId && asks.has(requestId)) refuse("duplicate-request", rec); continue; }
        const a = { requestId, requester: { name: author.name, fp: rec.author }, toolName: str(body.toolName, 120), summary: str(body.summary, 2000), cwd: str(body.cwd, 400), ruleId: str(body.ruleId, 120), ts: str(body.ts, 40) || rec.ts, ttlSec: Math.min(86_400, Math.max(10, Number(body.ttlSec) || 900)) };
        asks.set(requestId, { ...a, hash: createHash("sha256").update(canonicalJson(a)).digest("hex") });
      } else if (rec.kind === "appr") pendingApprs.push({ rec, body });
      else if (rec.kind === "stats") st.stats.set(rec.author, { ts: rec.ts, days: Number(body.days) || 0, events: Number(body.events) || 0, byType: (body.byType && typeof body.byType === "object" ? body.byType : {}) as Record<string, number> });
      else if (rec.kind === "ack") st.acks.push({ fp: rec.author, name: author.name, version: Number(body.version) || 0, ts: rec.ts });
    }
  }
  st.asks = [...asks.values()];
  // approvals: only from owner/approver roles, never the requester, only bound to the exact ask text.
  const seenAppr = new Set<string>();
  for (const { rec, body } of pendingApprs) {
    // A record from a since-revoked key counts only up to the owner's cutoff (checked above): it was valid when written.
    const rvk = revoked.get(rec.author);
    const m = members.get(rec.author) ?? (rvk ? { name: rvk.name, device: rvk.device, fp: rvk.fp, edPub: "", xPub: "", role: rvk.role, addedAt: rvk.at } : undefined);
    const requestId = str(body.requestId, 80);
    const ask = asks.get(requestId);
    if (!m) { refuse("revoked-approver", rec); continue; }
    if (!can(m.role, "approve")) { refuse("not-approver", rec); continue; }
    if (!ask) { refuse("unknown-request", rec); continue; }
    if (str(body.askHash, 100) !== ask.hash) { refuse("ask-mismatch", rec); continue; }
    if (ask.requester.fp === rec.author || ask.requester.name === m.name) { refuse("self-approval", rec); continue; }
    const dupKey = `${requestId}:${rec.author}`;
    if (seenAppr.has(dupKey)) continue;
    seenAppr.add(dupKey);
    st.apprs.push({ requestId, askHash: ask.hash, approved: body.approved === true, ts: str(body.ts, 40) || rec.ts, by: m });
  }
  // Member-side high-water receipts: a teammate says "I saw owner seq K with this head". A hub (or anyone) that now shows a
  // shorter or different owner log than a member's signed receipt is withholding or rewriting — reported, never silent.
  const latest = new Map<string, TeamState["receipts"][number]>();
  for (const a of st.receipts) if (!latest.has(`${a.fp}:${a.owner.fp}`) || a.owner.seq >= latest.get(`${a.fp}:${a.owner.fp}`)!.owner.seq) latest.set(`${a.fp}:${a.owner.fp}`, a);
  for (const a of latest.values()) {
    const head = st.ownerHeads[a.owner.fp];
    if (!head) continue;
    if (a.owner.seq > head.seq) st.gaps.push(`${a.name} saw owner log seq ${a.owner.seq}, the hub shows only ${head.seq}: records were withheld or rolled back`);
    else if (a.owner.seq === head.seq && a.owner.hash && head.hash && a.owner.hash !== head.hash) st.gaps.push(`${a.name} saw a different owner log head at seq ${head.seq}: the hub forked the log`);
  }
  return st;
}

// ── membership ops (owner) ───────────────────────────────────────────────────

const checkOf = (team: string, epoch: number, key: Buffer): string => keyCheck(key, keyId(team, epoch));
function wrapsFor(c: Ctx, m: { fp: string; xPub: string }, epochs: number[]): WrapEntry[] {
  const keys = loadKeys(c.home);
  return epochs.filter((e) => keys.has(e)).map((epoch) => ({ epoch, to: m.fp, wrap: wrapSyncKey(keys.get(epoch)!, keyId(c.cfg.teamId, epoch), c.id.fingerprint, m.fp, m.xPub), check: checkOf(c.cfg.teamId, epoch, keys.get(epoch)!) }));
}

export type SyncResult = {
  admitted: string[]; joinsRefused: number; keysHeld: number[]; epoch: number; members: number;
  policyApplied: { version: number; loosened: string[]; tightened: string[] } | null; rules: RulesSyncResult | null; refused: Record<string, number>; gaps: string[]; pendingJoin: boolean;
};

async function admitJoins(c: Ctx, st: TeamState): Promise<{ admitted: string[]; refused: number }> {
  const admitted: string[] = [];
  let refused = 0;
  const invites = readJson<Record<string, { pub: string; role: TeamRole; exp: string; usedBy?: string }>>(invitesFile(c.home), {});
  for (const j of st.pendingJoins) {
    const h = j.hdr;
    const inv = invites[str(h.inviteId, 40)];
    const { proof, ...fields } = h as Record<string, unknown>;
    let ok = false;
    try {
      ok = !!inv && !inv.usedBy && Date.parse(inv.exp) >= c.now().getTime() && fields.team === c.cfg.teamId
        && verify(null, Buffer.from(canonicalJson(fields), "utf8"), pubKey(inv.pub), Buffer.from(str(proof, 200), "base64"))
        && ID_RE.test(str(h.name, 40)) && isX25519(str(h.xPub, 200)) && !st.members.some((m) => m.name === h.name && m.device === (str(h.device, 40) || "main"));
    } catch { ok = false; }
    if (!ok || !inv) { refused++; continue; }
    const m = { name: str(h.name, 40), device: str(h.device, 40) || "main", edPub: str(h.edPub, 200), xPub: str(h.xPub, 200), role: inv.role };
    const epochs = [...loadKeys(c.home).keys()];
    await publish(c, "op", { op: "add", member: m, inviteId: str(h.inviteId, 40) }, { epoch: st.epoch, hdr: { wraps: wrapsFor(c, { fp: j.fp, xPub: m.xPub }, epochs) } });
    inv.usedBy = j.fp;
    writeJson(invitesFile(c.home), invites);
    receipt(c, "TeamMemberJoined", { name: m.name, device: m.device, fingerprint: j.fp, role: m.role, inviteId: str(h.inviteId, 40) });
    admitted.push(m.name);
    st.epoch = Math.max(st.epoch, 1);
  }
  return { admitted, refused };
}
function isX25519(b64: string): boolean {
  try { return createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" }).asymmetricKeyType === "x25519"; } catch { return false; }
}

/** Owner: removes a member and re-keys. The new epoch key is wrapped only to the remaining members. */
export async function revokeMember(c: Ctx, nameOrFp: string, device?: string): Promise<RevokedInfo> {
  if (!isOwner(c)) throw new Error("only the owner can revoke");
  const st = await loadState(c);
  const target = st.members.find((m) => (m.fp === nameOrFp || (m.name === nameOrFp && (!device || m.device === device))));
  if (!target) throw new Error(`no member '${nameOrFp}'`);
  if (target.role === "owner") throw new Error("the owner cannot be revoked");
  const sameName = st.members.filter((m) => m.name === target.name);
  if (sameName.length > 1 && !device && target.name === nameOrFp) throw new Error(`'${target.name}' has ${sameName.length} devices — pass a device or the fingerprint`);
  const epoch = st.epoch + 1;
  const key = randomBytes(32);
  const keys = loadKeys(c.home);
  keys.set(epoch, key);
  saveKeys(c.home, keys);
  const rest = st.members.filter((m) => m.fp !== target.fp && m.fp !== c.id.fingerprint);
  const wraps: WrapEntry[] = rest.map((m) => ({ epoch, to: m.fp, wrap: wrapSyncKey(key, keyId(c.cfg.teamId, epoch), c.id.fingerprint, m.fp, m.xPub), check: checkOf(c.cfg.teamId, epoch, key) }));
  const upTo = (await c.hub.heads())[devOf(target.fp)] ?? 0;
  await publish(c, "op", { op: "revoke", fp: target.fp, name: target.name, upTo }, { epoch, hdr: { wraps }, key });
  receipt(c, "TeamMemberRevoked", { name: target.name, device: target.device, fingerprint: target.fp, upTo, newEpoch: epoch, rekeyedFor: rest.length + 1 });
  receipt(c, "TeamKeyRotated", { epoch, wrappedTo: rest.length });
  return { name: target.name, device: target.device, fp: target.fp, upTo, at: c.now().toISOString(), epoch, role: target.role };
}

export async function setRole(c: Ctx, nameOrFp: string, role: TeamRole): Promise<void> {
  if (!isOwner(c)) throw new Error("only the owner can change roles");
  if (role === "owner") throw new Error("ownership does not move (MVP)");
  if (!TEAM_ROLES.includes(role)) throw new Error(`role must be one of ${TEAM_ROLES.filter((r) => r !== "owner").join(", ")}`);
  const st = await loadState(c);
  const m = st.members.find((x) => x.fp === nameOrFp || x.name === nameOrFp);
  if (!m || m.role === "owner") throw new Error(`no changeable member '${nameOrFp}'`);
  await publish(c, "op", { op: "role", fp: m.fp, role }, { epoch: st.epoch });
  receipt(c, "TeamRoleSet", { name: m.name, from: m.role, to: role });
}

// ── owner transfer (signed handover) ────────────────────────────────────────

/** Written by the NEW owner and handed to the current one over a trusted channel: "I accept ownership, my own log is at `floor`". */
export type AcceptBody = { v: 1; team: string; fp: string; edPub: string; name: string; device: string; floor: number; exp: string };
export type SignedAccept = { body: AcceptBody; sig: string };
const ACCEPT_RE = /^ogx1\.([A-Za-z0-9_-]+)$/;

/** The successor: a member of this team says, with their own key, that they will take the owner role. */
export async function createAcceptToken(c: Ctx, opts: { ttlHours?: number } = {}): Promise<string> {
  const st = await loadState(c);
  const me = st.members.find((m) => m.fp === c.id.fingerprint);
  if (!me) throw new Error("you are not an active member of this team");
  if (me.role === "owner") throw new Error("you already are the owner");
  const floor = (await c.hub.heads())[devOf(c.id.fingerprint)] ?? 0;
  const body: AcceptBody = { v: 1, team: c.cfg.teamId, fp: c.id.fingerprint, edPub: c.id.publicKey, name: me.name, device: me.device, floor, exp: new Date(c.now().getTime() + (opts.ttlHours ?? 48) * 3_600_000).toISOString() };
  const acc: SignedAccept = { body, sig: sign(null, Buffer.from(canonicalJson(body), "utf8"), c.id.privateKey).toString("base64") };
  return `ogx1.${Buffer.from(JSON.stringify(acc)).toString("base64url")}`;
}

function parseAccept(text: string): SignedAccept {
  const m = ACCEPT_RE.exec(text.trim());
  if (!m) throw new Error("not an ownership acceptance code");
  try { return JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")) as SignedAccept; } catch { throw new Error("acceptance code is garbled"); }
}

/** The successor named in a handover record's CLEAR header (public keys + signatures only), or null. Lets a device walk the owner chain before it can decrypt anything. */
function handoverOf(r: Rec): { fp: string; pub: string; floor: number; accept: SignedAccept } | null {
  const ho = r.hdr?.handover as { accept?: SignedAccept } | undefined;
  const b = ho?.accept?.body;
  if (!b || b.v !== 1 || typeof b.edPub !== "string" || !Number.isSafeInteger(b.floor) || b.floor < 0) return null;
  try { if (fingerprintOf(b.edPub) !== b.fp || !verifyOwnerSig(b.edPub, b, ho!.accept!.sig)) return null; } catch { return null; }
  return { fp: b.fp, pub: b.edPub, floor: b.floor, accept: ho!.accept! };
}

/** Replay-side check, shared by every device. The new owner's own signature must verify, and they must already be a member. */
function checkTransfer(body: Record<string, unknown>, team: string, at: string, members: Map<string, MemberInfo>, fromFp: string): { fp: string; pub: string; floor: number; demoteTo: TeamRole } | null {
  const a = body.accept as SignedAccept | undefined;
  const b = a?.body;
  const demoteTo = body.demoteTo;
  if (!a || !b || b.v !== 1 || b.team !== team || !isRole(demoteTo) || demoteTo === "owner") return null;
  try {
    if (fingerprintOf(b.edPub) !== b.fp || !verifyOwnerSig(b.edPub, b, a.sig)) return null;
  } catch { return null; }
  const target = members.get(b.fp);
  if (!target || target.role === "owner" || b.fp === fromFp || target.edPub !== b.edPub) return null;
  if (!Number.isSafeInteger(b.floor) || b.floor < 0 || !(Date.parse(b.exp) >= Date.parse(at))) return null;
  if (!members.has(fromFp)) return null;
  return { fp: b.fp, pub: b.edPub, floor: b.floor, demoteTo };
}

/** Current owner: publishes the handover. After this record the old owner's log is frozen for ops and policy. */
export async function transferOwnership(c: Ctx, acceptCode: string, opts: { demoteTo?: TeamRole } = {}): Promise<{ to: string; seq: number }> {
  if (!isOwner(c)) throw new Error("only the owner can hand over ownership");
  const acc = parseAccept(acceptCode);
  const demoteTo = opts.demoteTo ?? "approver";
  if (demoteTo === "owner") throw new Error("demote to approver or member");
  const st = await loadState(c);
  if (st.gaps.length) throw new Error(`the hub looks inconsistent (${st.gaps[0]}); not handing over`);
  if (!checkTransfer({ accept: acc, demoteTo }, c.cfg.teamId, c.now().toISOString(), new Map(st.members.map((m) => [m.fp, m])), c.id.fingerprint)) throw new Error("the acceptance code is invalid, expired, for another team, or from a non-member");
  const to = st.members.find((m) => m.fp === acc.body.fp)!;
  const rec = await publish(c, "op", { op: "transfer", accept: acc, demoteTo, ts: c.now().toISOString() }, { epoch: st.epoch, hdr: { handover: { accept: acc } } });
  receipt(c, "TeamOwnershipTransferred", { from: c.cfg.self.name, to: to.name, toFp: to.fp, seq: rec.seq, demotedTo: demoteTo });
  await sync(c);
  return { to: to.name, seq: rec.seq };
}

// ── policy ───────────────────────────────────────────────────────────────────

export type QuorumConfig = { default?: number; rules?: Record<string, number> };
function cleanQuorum(q: QuorumConfig | undefined): QuorumConfig | undefined {
  if (!q) return undefined;
  const ok = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= MAX_QUORUM;
  const out: QuorumConfig = {};
  if (q.default !== undefined) { if (!ok(q.default)) throw new Error(`quorum.default must be 1..${MAX_QUORUM}`); out.default = q.default; }
  if (q.rules) {
    out.rules = {};
    for (const [rule, n] of Object.entries(q.rules)) { if (!ok(n)) throw new Error(`quorum for '${rule}' must be 1..${MAX_QUORUM}`); out.rules[rule] = n; }
  }
  return out;
}

/** Owner: signs and publishes the next policy version. Loosening is allowed for the owner but named in the receipt. */
export function cleanRoute(r: TeamRoute | undefined): TeamRoute | undefined {
  if (!r) return undefined;
  const list = (v: unknown, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== "string" || !x || x.length > 200)) throw new Error(`route.${what} must be up to 100 short strings`);
    return v as string[];
  };
  const out: TeamRoute = {};
  if (r.all === true) out.all = true;
  const rules = list(r.rules, "rules"), tools = list(r.tools, "tools");
  if (rules.length) out.rules = rules;
  if (tools.length) out.tools = tools;
  if (!out.all && !out.rules && !out.tools) throw new Error("route needs all, rules or tools");
  if (r.local === true) out.local = true;
  if (r.unreachable !== undefined) { if (r.unreachable !== "deny" && r.unreachable !== "local") throw new Error("route.unreachable is deny or local"); out.unreachable = r.unreachable; }
  return out;
}

export async function publishPolicy(c: Ctx, policyText: string, quorum?: QuorumConfig, route?: TeamRoute): Promise<{ version: number; loosened: string[]; tightened: string[] }> {
  if (!isOwner(c)) throw new Error("only the owner can publish the team policy");
  const projection = projectionOfText(policyText);
  const parsed = parsePolicyText(policyText);
  if (!projection || !parsed) throw new Error("the gate cannot read this policy (it would fall back to the built-in default)");
  const st = await loadState(c);
  const before = st.policy ? projectionOfText(JSON.stringify(st.policy.body.policy)) ?? EMPTY_PROJECTION : EMPTY_PROJECTION;
  const version = (st.policy?.version ?? 0) + 1;
  const body: TeamPolicyBody = { teamId: c.cfg.teamId, version, policy: JSON.parse(policyText) as Record<string, unknown>, ...(cleanQuorum(quorum) ? { quorum: cleanQuorum(quorum) } : {}), ...(cleanRoute(route) ? { route: cleanRoute(route) } : {}), ts: c.now().toISOString() };
  const sig = sign(null, Buffer.from(canonicalJson(body), "utf8"), c.id.privateKey).toString("base64");
  await publish(c, "policy", { body, sig }, { epoch: st.epoch });
  const changes = policyChanges(before as PolicyProjection, projection);
  receipt(c, "TeamPolicyPublished", { version, loosened: changes.loosened, tightened: changes.tightened });
  return { version, loosened: changes.loosened, tightened: changes.tightened };
}

function applyPolicy(c: Ctx, st: TeamState): SyncResult["policyApplied"] {
  const p = st.policy;
  if (!p) return null;
  const current = readJson<SignedTeamPolicy | null>(teamPolicyFile(c.home), null);
  const have = current?.body?.teamId === c.cfg.teamId && [c.cfg.ownerPub, ...(c.cfg.ownerHistory ?? [])].some((k) => verifyOwnerSig(k, current.body, current.sig)) ? current.body.version : 0;
  if (p.version <= have) return null; // rollback or replay: never go back
  const beforeProj = current && have ? projectionOfText(JSON.stringify(current.body.policy)) ?? EMPTY_PROJECTION : EMPTY_PROJECTION;
  const afterProj = projectionOfText(JSON.stringify(p.body.policy)) ?? EMPTY_PROJECTION;
  const changes = policyChanges(beforeProj as PolicyProjection, afterProj);
  writeFileAtomic(teamPolicyFile(c.home), JSON.stringify({ body: p.body, sig: p.sig } satisfies SignedTeamPolicy), 0o600);
  c.ledger.append({
    agent: "opengate", sessionId: SESSION, eventType: "PolicyChanged", cwd: null,
    payload: {
      path: teamPolicyFile(c.home), scope: "team", via: "team-hub", actor: c.cfg.ownerName, team: c.cfg.teamId, version: p.version,
      from: have ? String(have) : null, to: p.hash.slice(0, 12), after_sha256: p.hash, changedAt: p.ts, first: have === 0,
      loosened: changes.loosened, tightened: changes.tightened, other: changes.other,
    },
  });
  return { version: p.version, loosened: changes.loosened, tightened: changes.tightened };
}

// ── team rules (owner-signed CLAUDE.md / AGENTS.md block; the file side is team-rules.ts) ──────────────────────────────

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

async function signAndPublishRules(c: Ctx, build: (version: number) => TeamRulesBody): Promise<{ version: number; body: TeamRulesBody }> {
  const st = await loadState(c);
  const body = build((st.rules?.version ?? 0) + 1);
  const problem = rulesBodyProblem(body);
  if (problem) throw new Error(problem);
  const sig = sign(null, Buffer.from(canonicalJson(body), "utf8"), c.id.privateKey).toString("base64");
  await publish(c, "policy", { rules: { body, sig } satisfies SignedTeamRules }, { epoch: st.epoch });
  return { version: body.version, body };
}

/** Owner only. Signs the next rules version and puts it on the hub sealed to the members, like `publishPolicy`. */
export async function publishRules(c: Ctx, input: { text: string; target?: RulesTarget; precedence?: RulesPrecedence; lang?: RulesLang }): Promise<{ version: number; sha256: string; bytes: number }> {
  if (!isOwner(c)) throw new Error("only the owner can publish team rules");
  const { version, body } = await signAndPublishRules(c, (v) => ({ teamId: c.cfg.teamId, version: v, text: input.text, target: input.target ?? "user", precedence: input.precedence ?? "below-repo", lang: input.lang ?? "en", ts: c.now().toISOString() }));
  const sha256 = sha256Hex(body.text);
  receipt(c, "RulesPublished", { version, sha256, bytes: Buffer.byteLength(body.text, "utf8"), target: body.target, precedence: body.precedence, lang: body.lang });
  return { version, sha256, bytes: Buffer.byteLength(body.text, "utf8") };
}

/** Owner only. A signed, empty "withdrawn" object: members take the block out on their next sync. */
export async function withdrawRules(c: Ctx): Promise<{ version: number }> {
  if (!isOwner(c)) throw new Error("only the owner can remove team rules");
  const cur = (await loadState(c)).rules;
  if (!cur || cur.body.withdrawn) throw new Error("there are no team rules to remove");
  const { version } = await signAndPublishRules(c, (v) => ({ teamId: c.cfg.teamId, version: v, text: "", target: cur.body.target, precedence: cur.body.precedence, lang: cur.body.lang, withdrawn: true, ts: c.now().toISOString() }));
  receipt(c, "RulesWithdrawn", { version, previous: cur.version });
  return { version };
}

export type RulesShown = { version: number; signer: string; signedAt: string; sha256: string; text: string; target: RulesTarget; precedence: RulesPrecedence; lang: RulesLang; withdrawn: boolean };
export async function showRules(c: Ctx): Promise<RulesShown | null> {
  const st = await loadState(c);
  const r = st.rules;
  if (!r) return null;
  return { version: r.version, signer: st.owner.name, signedAt: r.body.ts, sha256: r.sha256, text: r.body.text, target: r.body.target, precedence: r.body.precedence, lang: r.body.lang, withdrawn: r.body.withdrawn === true };
}

const ownerKeysOf = (c: Ctx): string[] => [c.cfg.ownerPub, rootOf(c.cfg).pub, ...(c.cfg.ownerHistory ?? [])];
/** The signed copy this device keeps, re-verified on every read (like policy.signed.json): an edited copy is no copy. */
function localRules(c: Ctx): SignedTeamRules | null {
  const cur = readJson<SignedTeamRules | null>(teamRulesFile(c.home), null);
  if (!cur?.body || typeof cur.sig !== "string" || cur.body.teamId !== c.cfg.teamId || rulesBodyProblem(cur.body) !== null) return null;
  return ownerKeysOf(c).some((k) => verifyOwnerSig(k, cur.body, cur.sig)) ? cur : null;
}
const specOf = (c: Ctx, b: TeamRulesBody): RulesSpec => ({ v: b.version, hub: c.cfg.teamId, text: b.text, lang: b.lang, precedence: b.precedence });

export type RulesSyncOpts = { userHome?: string; dir?: string };
export type RulesSyncResult = { version: number; withdrawn: boolean; files: FileOutcome[]; pendingProject: boolean; refused: string | null };

/** Member side of `sync`: verify (done at replay), never go back a version, then bring the target files in line. Never throws into sync. */
function applyRules(c: Ctx, st: TeamState, opts: RulesSyncOpts): RulesSyncResult | null {
  const local = localRules(c);
  const state = readRulesState(c.home, c.cfg.teamId);
  const have = Math.max(local?.body.version ?? 0, state?.version ?? 0);
  let eff = local;
  let refused: string | null = null;
  const stateBase = (): RulesState => state ?? { v: 1, teamId: c.cfg.teamId, version: 0, sha256: "", withdrawn: false, target: "user", precedence: "below-repo", projects: [], files: {} };
  if (st.rules) {
    if (st.rules.version < have) {
      refused = "rollback";
      const key = `${st.rules.version}<${have}`;
      if (state?.refusedAt !== key) {
        receipt(c, "RulesRefused", { reason: "rollback", hubVersion: st.rules.version, haveVersion: have });
        writeJson(teamRulesStateFile(c.home), { ...stateBase(), refusedAt: key });
      }
    } else if (st.rules.version > (local?.body.version ?? 0) || !local) {
      writeFileAtomic(teamRulesFile(c.home), JSON.stringify({ body: st.rules.body, sig: st.rules.sig } satisfies SignedTeamRules), 0o600);
      eff = { body: st.rules.body, sig: st.rules.sig };
    }
  }
  if (!eff) return refused ? { version: 0, withdrawn: false, files: [], pendingProject: false, refused } : null;
  const b = eff.body;
  let projects = [...(state?.projects ?? [])];
  if (opts.dir) {
    try { const d = projectDir(opts.dir); if (!projects.includes(d)) projects.push(d); } catch (e) { receipt(c, "RulesApplyFailed", { dir: opts.dir, detail: (e as Error).message.slice(0, 200) }); refused = refused ?? "bad-dir"; }
  }
  const userHome = opts.userHome ?? process.env.HOME ?? homedir();
  const files: Record<string, FileState> = { ...(state?.files ?? {}) };
  const outcomes: FileOutcome[] = [];
  const sha = b.withdrawn ? "" : sha256Hex(b.text);
  const spec = b.withdrawn ? null : specOf(c, b);
  // This device opted out (`rules skip on`): nothing is written, and blocks written earlier come out like a withdrawal.
  const skipReason = rulesSkipReason(c);
  const skipped = skipReason !== null;
  const want = b.withdrawn || skipped ? [] : targetsOf(b.target, userHome, projects);
  for (const t of want) {
    const o = applyToFile(t.file, spec, t.create, files[t.file], sha);
    if (o.state) files[t.file] = o.state; else if (o.action === "absent") delete files[t.file];
    outcomes.push(o);
  }
  for (const [file, prior] of Object.entries(files)) {
    if (want.some((t) => t.file === file)) continue;
    const o = applyToFile(file, null, false, prior, "");
    if (o.action !== "failed") delete files[file];
    outcomes.push(o);
  }
  for (const o of outcomes) {
    if (o.action === "added" || o.action === "updated") receipt(c, "RulesApplied", { version: b.version, sha256: sha, file: o.file, action: o.action, target: b.target, precedence: b.precedence });
    else if (o.action === "restored") receipt(c, "RulesRestored", { version: b.version, sha256: sha, file: o.file, reason: "local-edit" });
    else if (o.action === "removed") receipt(c, "RulesRemoved", { version: b.version, file: o.file });
    else if (o.action === "failed") receipt(c, "RulesApplyFailed", { version: b.version, file: o.file, detail: o.detail ?? "" });
  }
  if (b.withdrawn) projects = [];
  const next: RulesState = { v: 1, teamId: c.cfg.teamId, version: b.version, sha256: sha, withdrawn: b.withdrawn === true, target: b.target, precedence: b.precedence, projects, files };
  if (JSON.stringify(next) !== JSON.stringify({ ...state, refusedAt: undefined })) writeJson(teamRulesStateFile(c.home), next);
  return { version: b.version, withdrawn: b.withdrawn === true, files: outcomes, pendingProject: !b.withdrawn && !skipped && b.target === "project" && projects.length === 0, refused };
}

/** Why this device takes no team rules: its own `rules skip on` ("device"), or it is the OWNER's device and he has not opted in with `rules owner-apply on` ("owner-default", todo 366). null = it takes them. */
export function rulesSkipReason(c: Ctx): "device" | "owner-default" | null {
  if (rulesSkipped(c.home)) return "device";
  if (isOwner(c) && !ownerAppliesRules(c.home)) return "owner-default";
  return null;
}

/** The owner's opt-in to team rules on his own device (default: skipped). Receipted; changes no file until the next sync. */
export function setOwnerApply(c: Ctx, on: boolean): { changed: boolean; ownerApplies: boolean } {
  if (!isOwner(c)) throw new Error("only the owner can opt in: members take team rules by default");
  const changed = setOwnerApplyFlag(c.home, on);
  if (changed) receipt(c, on ? "RulesOwnerApplyOn" : "RulesOwnerApplyOff", { teamId: c.cfg.teamId });
  return { changed, ownerApplies: ownerAppliesRules(c.home) };
}

/** Device-local opt-out of team rules (todo 320: the owner's own ~/.claude/CLAUDE.md was being rewritten by his own publish). Receipted; changes no file until the next sync. */
export function setRulesSkip(c: Ctx, on: boolean): { changed: boolean; skipped: boolean } {
  const changed = setRulesSkipFlag(c.home, on);
  if (changed) receipt(c, on ? "RulesSkipOn" : "RulesSkipOff", { teamId: c.cfg.teamId });
  return { changed, skipped: rulesSkipped(c.home) };
}

export type RulesStatus = {
  teamId: string; hubVersion: number; version: number; appliedVersion: number; sha256: string; withdrawn: boolean; target: RulesTarget | null; precedence: RulesPrecedence | null; signer: string;
  pendingProject: boolean; skipped?: boolean; skipReason?: "device" | "owner-default"; files: Array<{ file: string; exists: boolean; appliedVersion: number | null; inSync: boolean }>;
};
/** Read-only. What this device should carry (its verified signed copy, else what the hub shows) against what the files hold now. `offline`: never fetch the hub (hubVersion stays 0, signer is the pinned owner name). */
export async function rulesStatus(c: Ctx, opts: RulesSyncOpts & { offline?: boolean } = {}): Promise<RulesStatus> {
  const st = opts.offline ? null : await loadState(c);
  const local = localRules(c);
  const state = readRulesState(c.home, c.cfg.teamId);
  const eff = local ?? (st?.rules ? { body: st.rules.body, sig: st.rules.sig } : null);
  const out: RulesStatus = { teamId: c.cfg.teamId, hubVersion: st?.rules?.version ?? 0, version: eff?.body.version ?? 0, appliedVersion: state?.version ?? 0, sha256: eff && !eff.body.withdrawn ? sha256Hex(eff.body.text) : "", withdrawn: eff?.body.withdrawn === true, target: eff?.body.target ?? null, precedence: eff?.body.precedence ?? null, signer: st?.owner.name ?? c.cfg.ownerName, pendingProject: false, files: [] };
  if (!eff) return out;
  const projects = [...(state?.projects ?? [])];
  if (opts.dir) { try { const d = projectDir(opts.dir); if (!projects.includes(d)) projects.push(d); } catch { /* reported by sync */ } }
  const spec = eff.body.withdrawn ? null : specOf(c, eff.body);
  const skipReason = rulesSkipReason(c);
  const skipped = skipReason !== null;
  if (skipped) { out.skipped = true; out.skipReason = skipReason; }
  const want = spec && !skipped ? targetsOf(eff.body.target, opts.userHome ?? process.env.HOME ?? homedir(), projects) : [];
  out.pendingProject = !!spec && !skipped && eff.body.target === "project" && projects.length === 0;
  const seen = new Set<string>();
  for (const t of want) {
    const i = inspectFile(t.file, spec);
    if (!i.exists && !t.create && !state?.files[t.file]) continue;
    seen.add(t.file);
    out.files.push({ file: t.file, ...i });
  }
  for (const file of Object.keys(state?.files ?? {})) if (!seen.has(file)) out.files.push({ file, ...inspectFile(file, null) });
  return out;
}

// ── approvals ────────────────────────────────────────────────────────────────

export type Resolution = {
  requestId: string; state: "pending" | "approved" | "denied" | "expired" | "unsatisfiable"; needed: number; eligible: number;
  approvals: string[]; deniedBy: string | null; latencyMs: number | null;
};

export function neededFor(st: TeamState, ask: AskInfo): number {
  const q = st.policy?.body.quorum;
  return Math.max(1, Math.min(MAX_QUORUM, q?.rules?.[ask.ruleId] ?? q?.default ?? 1));
}

export function resolve(st: TeamState, requestId: string, nowMs: number): Resolution | null {
  const ask = st.asks.find((a) => a.requestId === requestId);
  if (!ask) return null;
  const needed = neededFor(st, ask);
  const eligible = new Set(st.members.filter((m) => can(m.role, "approve") && m.name !== ask.requester.name).map((m) => m.name)).size;
  const mine = st.apprs.filter((a) => a.requestId === requestId).sort((a, b) => a.ts.localeCompare(b.ts));
  const lat = (ts: string): number => Math.max(0, Date.parse(ts) - Date.parse(ask.ts)) || 0;
  const denial = mine.find((a) => !a.approved);
  // An answer signed after the ask's own deadline is no approval of it (a late click on a stale ask; audit round 2).
  const deadline = Date.parse(ask.ts) + ask.ttlSec * 1000;
  const inTime = (ts: string): boolean => { const t = Date.parse(ts); return Number.isFinite(t) && t <= deadline; };
  const yes = [...new Map(mine.filter((a) => a.approved && inTime(a.ts)).map((a) => [a.by.name, a])).values()];
  const base = { requestId, needed, eligible, approvals: yes.map((a) => a.by.name) };
  if (denial) return { ...base, state: "denied", deniedBy: denial.by.name, latencyMs: lat(denial.ts) };
  if (yes.length >= needed) return { ...base, state: "approved", deniedBy: null, latencyMs: lat(yes[needed - 1]!.ts) };
  if (nowMs > Date.parse(ask.ts) + ask.ttlSec * 1000) return { ...base, state: "expired", deniedBy: null, latencyMs: null };
  if (needed > eligible) return { ...base, state: "unsatisfiable", deniedBy: null, latencyMs: null };
  return { ...base, state: "pending", deniedBy: null, latencyMs: null };
}

export async function requestApproval(c: Ctx, input: { toolName: string; summary: string; cwd?: string; ruleId?: string; ttlSec?: number }): Promise<{ requestId: string; needed: number }> {
  const st = await loadState(c);
  const self = st.members.find((m) => m.fp === c.id.fingerprint);
  if (!self) throw new Error("you are not an active member of this team");
  if (!can(self.role, "ask")) throw new Error(`the ${self.role} role cannot ask the team for approvals`);
  const requestId = randomUUID();
  const ask = { requestId, toolName: input.toolName.slice(0, 120), summary: redact(input.summary).slice(0, 2000), cwd: input.cwd ?? "", ruleId: input.ruleId ?? "", ts: c.now().toISOString(), ttlSec: input.ttlSec ?? 900 };
  await publish(c, "ask", ask, { epoch: st.epoch });
  const needed = neededFor(st, { ...ask, requester: { name: c.cfg.self.name, fp: c.id.fingerprint }, hash: "" });
  receipt(c, "TeamApprovalRequested", { requestId, toolName: ask.toolName, ruleId: ask.ruleId, needed });
  return { requestId, needed };
}

export type PendingAsk = AskInfo & { needed: number; have: number; ageSec: number; mine: boolean; answered: boolean };
export function pendingAsks(st: TeamState, me: string, nowMs: number): PendingAsk[] {
  const out: PendingAsk[] = [];
  for (const ask of st.asks) {
    const r = resolve(st, ask.requestId, nowMs);
    if (!r || r.state !== "pending") continue;
    out.push({ ...ask, needed: r.needed, have: r.approvals.length, ageSec: Math.max(0, Math.round((nowMs - Date.parse(ask.ts)) / 1000)), mine: ask.requester.fp === me, answered: st.apprs.some((a) => a.requestId === ask.requestId && a.by.fp === me) });
  }
  return out;
}

/** An approver (or owner) answers an ask from the team. Refuses what the roster would not count anyway. */
export async function answerApproval(c: Ctx, requestId: string, approved: boolean): Promise<Resolution> {
  const st = await loadState(c);
  const me = st.members.find((m) => m.fp === c.id.fingerprint);
  if (!me || !can(me.role, "approve")) throw new Error("you do not hold the approver role (admin or owner) in this team");
  const ask = st.asks.find((a) => a.requestId === requestId);
  if (!ask) throw new Error("no such ask (sync first?)");
  if (ask.requester.name === me.name) throw new Error("you cannot approve your own ask");
  await publish(c, "appr", { requestId, askHash: ask.hash, approved, ts: c.now().toISOString() }, { epoch: st.epoch });
  receipt(c, "TeamApprovalSigned", { requestId, approved, toolName: ask.toolName, requester: ask.requester.name, ruleId: ask.ruleId });
  return resolve(await loadState(c), requestId, c.now().getTime())!;
}

export async function waitForApproval(c: Ctx, requestId: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<Resolution> {
  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  for (;;) {
    const r = resolve(await loadState(c), requestId, c.now().getTime());
    if (!r) throw new Error("ask vanished from the hub");
    if (r.state !== "pending" || Date.now() >= deadline) {
      if (r.state !== "pending") receipt(c, "TeamApprovalResolved", { requestId, state: r.state, approvals: r.approvals, needed: r.needed, latencyMs: r.latencyMs });
      return r;
    }
    await new Promise((res) => setTimeout(res, opts.pollMs ?? 1500));
  }
}

/**
 * The gate's `Approver` interface over the team: an ask from this device is answered by teammates' own GG.
 * Fail-closed with a name: anything that stops the ask from reaching the team (hub down, not a member, a hub whose
 * owner log looks withheld or forked) answers `via: "team-unreachable"` and is NEVER an approval; the gate then applies
 * the owner's `route.unreachable` (deny by default).
 */
export function teamApprover(c: Ctx, opts: { timeoutMs?: number; pollMs?: number; ruleId?: string; ttlSec?: number } = {}): Approver {
  const unreachable = (detail: string): Approval => ({ approved: false, via: "team-unreachable", detail });
  return {
    available: () => existsSync(teamConfigFile(c.home)),
    ask: async (q) => {
      try {
        const st = await loadState(c);
        if (st.gaps.length) return unreachable(`team hub looks inconsistent: ${st.gaps[0]}`);
        if (!st.members.some((m) => m.fp === c.id.fingerprint)) return unreachable("this device is not an active member of the team");
        const { requestId } = await requestApproval(c, { toolName: q.toolName, summary: q.summary, ruleId: opts.ruleId ?? "", ...(opts.ttlSec ? { ttlSec: opts.ttlSec } : {}) });
        const r = await waitForApproval(c, requestId, opts);
        const ok = r.state === "approved";
        return { approved: ok, via: "team-hub", detail: ok ? `approved by ${r.approvals.join(", ")}` : r.state === "denied" ? `denied by ${r.deniedBy}` : `no decision (${r.state}, ${r.approvals.length}/${r.needed})` };
      } catch (e) {
        return unreachable(redact(e instanceof Error ? e.message : String(e)).slice(0, 200));
      }
    },
  };
}

// ── stats, view, sync ────────────────────────────────────────────────────────

export async function publishStats(c: Ctx, days = 7): Promise<void> {
  const st = await loadState(c);
  const since = new Date(c.now().getTime() - days * 86_400_000).toISOString();
  const rows = c.ledger.database.prepare("SELECT event_type AS t, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY event_type ORDER BY n DESC LIMIT 25").all(since) as Array<{ t: string; n: number }>;
  await publish(c, "stats", { days, events: rows.reduce((a, r) => a + r.n, 0), byType: Object.fromEntries(rows.map((r) => [r.t, r.n])) }, { epoch: st.epoch });
}

export type Latency = { n: number; p50Ms: number | null; p90Ms: number | null };
const pct = (xs: number[], p: number): number | null => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : null);

export function buildView(c: Ctx, st: TeamState): Record<string, unknown> {
  const nowMs = c.now().getTime();
  const resolutions = st.asks.map((a) => resolve(st, a.requestId, nowMs)!);
  const decided = resolutions.filter((r) => r.latencyMs !== null);
  const latency: Latency = { n: decided.length, p50Ms: pct(decided.map((r) => r.latencyMs!), 0.5), p90Ms: pct(decided.map((r) => r.latencyMs!), 0.9) };
  const policyVersion = st.policy?.version ?? 0;
  const byType: Record<string, number> = {};
  let events = 0;
  for (const [fp, s] of st.stats) { if (!st.members.some((m) => m.fp === fp)) continue; events += s.events; for (const [k, n] of Object.entries(s.byType)) byType[k] = (byType[k] ?? 0) + (Number(n) || 0); }
  return {
    team: { id: c.cfg.teamId, owner: c.cfg.ownerName, hub: redact(c.cfg.hub), epoch: st.epoch },
    me: { name: c.cfg.self.name, device: c.cfg.self.device, fingerprint: c.id.fingerprint, role: st.members.find((m) => m.fp === c.id.fingerprint)?.role ?? "pending" },
    members: st.members.map((m) => ({
      name: m.name, device: m.device, fingerprint: m.fp, role: m.role, me: m.fp === c.id.fingerprint, lastSeen: st.lastSeen.get(m.fp) ?? null,
      policyVersion: Math.max(0, ...st.acks.filter((a) => a.fp === m.fp).map((a) => a.version)), events7d: st.stats.get(m.fp)?.events ?? null,
    })),
    revoked: st.revoked.map((r) => ({ name: r.name, device: r.device, fingerprint: r.fp, at: r.at })),
    rules: { version: st.rules?.version ?? 0, withdrawn: st.rules?.body.withdrawn === true, sha256: st.rules?.sha256.slice(0, 12) ?? null },
    policy: { version: policyVersion, hash: st.policy?.hash.slice(0, 12) ?? null, quorum: st.policy?.body.quorum ?? null, appliedBy: st.acks.filter((a) => policyVersion > 0 && a.version === policyVersion).map((a) => a.name) },
    pending: pendingAsks(st, c.id.fingerprint, nowMs).map((a) => ({ requestId: a.requestId, nonce: teamNonce(c.cfg.teamId, a.requestId), canAnswer: can(st.members.find((m) => m.fp === c.id.fingerprint)?.role, "approve") && !a.mine && !a.answered, requester: a.requester.name, toolName: a.toolName, summary: redact(a.summary), ageSec: a.ageSec, needed: a.needed, have: a.have, mine: a.mine, answered: a.answered, ts: a.ts, ttlSec: a.ttlSec })),
    approvals: { total: resolutions.length, approved: resolutions.filter((r) => r.state === "approved").length, denied: resolutions.filter((r) => r.state === "denied").length, expired: resolutions.filter((r) => r.state === "expired").length, latency },
    totals: { events7d: events, byType },
    refused: st.refused.reduce<Record<string, number>>((o, r) => { o[r.reason] = (o[r.reason] ?? 0) + 1; return o; }, {}),
    gaps: st.gaps,
    transfers: st.transfers,
    syncedAt: nowMs ? new Date(nowMs).toISOString() : null,
  };
}

/** What the panel shows: the cache the last sync wrote. The panel itself never touches the hub. */
export function readView(home: string): Record<string, unknown> | null {
  return readJson<Record<string, unknown> | null>(viewFile(home), null);
}

export async function sync(c: Ctx, opts: { stats?: boolean } & RulesSyncOpts = {}): Promise<SyncResult> {
  let st = await loadState(c);
  let admitted: string[] = [];
  let joinsRefused = 0;
  if (isOwner(c) && st.pendingJoins.length) {
    const r = await admitJoins(c, st);
    admitted = r.admitted;
    joinsRefused = r.refused;
    if (admitted.length) st = await loadState(c);
  }
  adoptOwner(c, st);
  const policyApplied = st.members.some((m) => m.fp === c.id.fingerprint) ? applyPolicy(c, st) : null;
  let rules: RulesSyncResult | null = null;
  if (st.members.some((m) => m.fp === c.id.fingerprint)) {
    try { rules = applyRules(c, st, { ...(opts.userHome ? { userHome: opts.userHome } : {}), ...(opts.dir ? { dir: opts.dir } : {}) }); } catch (e) { receipt(c, "RulesApplyFailed", { detail: redact((e as Error).message).slice(0, 200) }); }
  }
  const cursor = readJson<{ refused: string[]; acked: number; statsAt: string; hw?: Record<string, { seq: number; hash: string }>; hwPublished?: string; gapsSeen?: string[] }>(cursorFile(c.home), { refused: [], acked: 0, statsAt: "" });
  // The version this device now runs is told to the team (the owner sees who has applied what).
  const running = (() => { const cur = readJson<SignedTeamPolicy | null>(teamPolicyFile(c.home), null); return cur?.body?.teamId === c.cfg.teamId ? cur.body.version : 0; })();
  // High-water receipt (TH-3): the owner-log head this device saw, signed into an ack so teammates can catch a hub that later shows less.
  const head = st.ownerHeads[st.owner.fp];
  const headKey = head ? `${st.owner.fp}:${head.seq}:${head.hash}` : "";
  const gapFree = st.gaps.length === 0;
  const needHw = !!head && head.seq > 0 && gapFree && st.owner.fp !== c.id.fingerprint && headKey !== (cursor.hwPublished ?? "");
  if ((running > cursor.acked || needHw) && st.epoch > 0 && st.members.some((m) => m.fp === c.id.fingerprint)) {
    await publish(c, "ack", { version: running, ts: c.now().toISOString() }, { epoch: st.epoch, ...(needHw && head ? { hdr: { hw: { fp: st.owner.fp, seq: head.seq, hash: head.hash } } } : {}) });
    cursor.acked = running;
    if (needHw) cursor.hwPublished = headKey;
  }
  // The local mark only moves forward, and only over a log with no hole: a hub cannot talk it down.
  if (gapFree) { cursor.hw = { ...(cursor.hw ?? {}) }; for (const [fp, h] of Object.entries(st.ownerHeads)) if (h.seq >= (cursor.hw[fp]?.seq ?? 0)) cursor.hw[fp] = h; }
  const freshGaps = st.gaps.filter((g) => !(cursor.gapsSeen ?? []).includes(g));
  if (freshGaps.length) { receipt(c, "TeamOwnerLogGap", { gaps: freshGaps.map((g) => redact(g)) }); cursor.gapsSeen = [...(cursor.gapsSeen ?? []), ...freshGaps].slice(-50); }
  if (opts.stats && st.members.some((m) => m.fp === c.id.fingerprint)) { await publishStats(c); cursor.statsAt = c.now().toISOString(); }
  const fresh = st.refused.filter((r) => !cursor.refused.includes(`${r.author}:${r.seq}`));
  if (fresh.length) {
    receipt(c, "TeamRecordRefused", { count: fresh.length, reasons: fresh.reduce<Record<string, number>>((o, r) => { o[r.reason] = (o[r.reason] ?? 0) + 1; return o; }, {}) });
    const badRules = fresh.filter((r) => r.reason === "bad-rules").length;
    if (badRules) receipt(c, "RulesRefused", { reason: "invalid-signature-or-version", count: badRules });
    cursor.refused.push(...fresh.map((r) => `${r.author}:${r.seq}`));
  }
  writeJson(cursorFile(c.home), cursor);
  if (admitted.length || opts.stats || running > 0 || cursor.hwPublished) st = await loadState(c);
  writeJson(viewFile(c.home), buildView(c, st));
  receipt(c, "TeamSynced", { members: st.members.length, epoch: st.epoch, admitted: admitted.length });
  return {
    admitted, joinsRefused, keysHeld: [...loadKeys(c.home).keys()].sort((a, b) => a - b), epoch: st.epoch, members: st.members.length, policyApplied, rules,
    refused: st.refused.reduce<Record<string, number>>((o, r) => { o[r.reason] = (o[r.reason] ?? 0) + 1; return o; }, {}), gaps: st.gaps,
    pendingJoin: !st.members.some((m) => m.fp === c.id.fingerprint),
  };
}

/** After a verified handover this device's pinned owner moves to the new owner; the old key stays valid only for the policy copy already on disk. */
function adoptOwner(c: Ctx, st: TeamState): void {
  if (!st.owner.pub || st.owner.fp === c.cfg.ownerFp || !st.members.length) return;
  const old = c.cfg;
  const cfg: TeamConfig = { ...old, rootFp: rootOf(old).fp, rootPub: rootOf(old).pub, ownerFp: st.owner.fp, ownerPub: st.owner.pub, ownerName: st.owner.name, ownerHistory: [...new Set([...(old.ownerHistory ?? []), old.ownerPub])] };
  writeJson(teamConfigFile(c.home), cfg);
  c.cfg = cfg;
  receipt(c, "TeamOwnerAdopted", { from: old.ownerName, to: cfg.ownerName, ownerFp: cfg.ownerFp });
}

export { loadKeys as _loadKeysForTests, publish as _publishForTests };
