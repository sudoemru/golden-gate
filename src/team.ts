/**
 * Team without a server (K3, operator decision #77).
 *
 * prior-art §4 said "no membership". The operator overruled it for ONE shape
 * only: local-first, serverless. There is no account, no seat, no service and
 * no network code in this file. A "team" is three things every member keeps on
 * their own machine:
 *
 *   1. IDENTITY — an ed25519 keypair (`node:crypto`) under
 *      `$OPENGATE_HOME/team/`, both files 0600, directory 0700. The public half
 *      is a one-line string a teammate pastes into their own roster.
 *   2. ROSTER — teammates' public keys + roles, as RECEIPTED LEDGER EVENTS
 *      (`TeamMemberAdded` / `TeamMemberRemoved` / `TeamRoleChanged`). The roster
 *      is a replay of those events, so every trust decision has a receipt and
 *      the hash chain makes a quietly edited roster tamper-evident.
 *   3. A SHARED FOLDER the team already has (a git repo, a synced directory).
 *      `push` writes signed bundles into it; `pull` reads them. Transport is
 *      the team's; integrity is ours: every bundle is signed, so the folder
 *      needs no transport security. Confidentiality of the folder is the
 *      team's (threat-model T-23).
 *
 * TRUST = THE ROSTER. A bundle's claimed signer name is informational; the
 * signer is identified by key fingerprint, the signature is verified with the
 * key the LOCAL roster holds for that fingerprint, and the role is the one the
 * LOCAL roster grants now (at pull time — a bundle's own `signedAt` is a claim,
 * never evidence). A stolen private key IS that member until the operator
 * removes it; revocation is `TeamMemberRemoved`.
 *
 * Bundles reuse bundle.ts wholesale (`exportBundle`/`importBundle`): same
 * redaction, same linkage check, same idempotent re-import. The HMAC key of
 * `opengate export` is not used here — the ed25519 envelope replaces it, and
 * the imported events are re-attributed to `team:<roster name>@<fp8>` so their
 * provenance comes from the roster, not from what the file says about itself.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_NAME } from "./agents.ts";
import { matchApproverScope } from "./approver.ts";
import { canonicalJson, exportBundle, importBundle, type Bundle } from "./bundle.ts";
import type { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { RuleStore } from "./rules.ts";

// ── roles ────────────────────────────────────────────────────────────────

/**
 * Small and fixed on purpose. Each role is a permission a LOCAL operator grants
 * a teammate's key; it says what this machine will ACCEPT from that key.
 */
export const ROLE_DOCS: ReadonlyArray<{ role: string; can: string }> = [
  { role: "viewer", can: "recognised teammate who may import (pull) shared facts on their own machine; nothing they sign is imported here" },
  { role: "contributor", can: "may share facts: their signed bundles are imported by `team pull` (facts, notes, tasks, goals, with receipts)" },
  { role: "approver:<scope>", can: "may answer gate asks for cwd under <scope>: a shared ApprovalDecision must be signed by a member holding it (local panel/telegram/smtp unchanged)" },
  { role: "curator", can: "may promote golden rules that are shared: golden flags in their bundles are applied on pull (implies contributor for sharing)" },
  { role: "device", can: "paired device trusted to exchange the operator's encrypted sync records" },
];

export type Role = "viewer" | "contributor" | "curator" | "device" | `approver:${string}`;

/** `approver:<scope>` needs an absolute scope; anything else must be one of the three fixed names. */
export function parseRole(raw: string): Role | null {
  const r = raw.trim();
  if (r === "viewer" || r === "contributor" || r === "curator" || r === "device") return r;
  if (r.startsWith("approver:")) {
    const scope = r.slice("approver:".length);
    if (scope.startsWith("/") && !/\s/.test(scope)) return `approver:${scope.length > 1 ? scope.replace(/\/+$/, "") : scope}`;
  }
  return null;
}

export const canShare = (roles: readonly string[]): boolean => roles.includes("contributor") || roles.includes("curator");
export const canCurate = (roles: readonly string[]): boolean => roles.includes("curator");

// ── identity ─────────────────────────────────────────────────────────────

export const teamDir = (home: string): string => join(home, "team");
const identityPath = (home: string): string => join(teamDir(home), "identity.json");
const privateKeyPath = (home: string): string => join(teamDir(home), "identity.key");

export const PUBKEY_PREFIX = "opengate-team-ed25519";

export type Identity = { name: string; publicKey: string; fingerprint: string; createdAt: string; privateKey: KeyObject };

/** First 16 bytes of sha256(SPKI DER), colon-grouped — short enough to read aloud, long enough to compare. */
export function fingerprintOf(publicKeyB64: string): string {
  const hex = createHash("sha256").update(Buffer.from(publicKeyB64, "base64")).digest("hex").slice(0, 32);
  return hex.match(/.{4}/g)!.join(":");
}

/** The line a teammate pastes into `team add --pubkey`. Public by design. */
export function publicKeyLine(id: { name: string; publicKey: string }): string {
  return `${PUBKEY_PREFIX} ${id.publicKey} ${id.name}`;
}

/**
 * Accepts the one-line form above, a PEM block, or bare base64 SPKI. Anything
 * that does not parse as an ed25519 public key is refused — a roster entry
 * that cannot verify is worse than none.
 */
export function parsePublicKey(text: string): string {
  const t = text.trim();
  let key: KeyObject;
  try {
    if (t.includes("BEGIN PUBLIC KEY")) key = createPublicKey(t);
    else {
      const parts = t.split(/\s+/);
      const b64 = parts[0] === PUBKEY_PREFIX ? parts[1] ?? "" : parts[0] ?? "";
      key = createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
    }
  } catch {
    throw new Error("not an ed25519 public key");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`not an ed25519 public key (${key.asymmetricKeyType ?? "unknown"})`);
  return key.export({ type: "spki", format: "der" }).toString("base64");
}

export function loadIdentity(home: string): Identity | null {
  if (!existsSync(identityPath(home)) || !existsSync(privateKeyPath(home))) return null;
  const meta = JSON.parse(readFileSync(identityPath(home), "utf8")) as Omit<Identity, "privateKey">;
  const privateKey = createPrivateKey(readFileSync(privateKeyPath(home), "utf8"));
  return { ...meta, privateKey };
}

/**
 * Create this operator's keypair and put them in their own roster (as
 * contributor + curator — you trust what you yourself sign). Refuses to
 * overwrite an existing identity: a replaced key silently orphans every
 * teammate's roster entry for you.
 */
export function initIdentity(home: string, ledger: Ledger, name: string, sessionId = "manual", opts: { roster?: boolean } = {}): Identity {
  if (!AGENT_NAME.test(name)) throw new Error(`invalid name '${name}' — lowercase letters, numbers, dots, underscores, dashes (max 40)`);
  if (loadIdentity(home)) throw new Error("a team identity already exists here — refusing to replace it (teammates' rosters point at its key)");
  const dir = teamDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const meta = { name, publicKey: pub, fingerprint: fingerprintOf(pub), createdAt: new Date().toISOString() };
  writeFileSync(privateKeyPath(home), privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  chmodSync(privateKeyPath(home), 0o600);
  writeFileSync(identityPath(home), JSON.stringify(meta, null, 2), { mode: 0o600 });
  chmodSync(identityPath(home), 0o600);
  ledger.append({ agent: "opengate", sessionId, eventType: "TeamIdentityCreated", payload: { name, fingerprint: meta.fingerprint } });
  // A named team hub's identity (several hubs in one home) is not a member of the memory-trust roster: the roster is keyed by name, so a second key under the same name would be refused.
  if (opts.roster !== false) addMember(ledger, { name, publicKey: pub, roles: ["contributor", "curator"] }, sessionId);
  return { ...meta, privateKey };
}

// ── roster (event-sourced) ───────────────────────────────────────────────

export type Member = { name: string; fingerprint: string; publicKey: string; roles: Role[]; addedAt: string };
export type Roster = { members: Member[]; revoked: Array<{ name: string; fingerprint: string; removedAt: string }> };

const ROSTER_EVENTS = ["TeamMemberAdded", "TeamMemberRemoved", "TeamRoleChanged"] as const;

function eventsOfType(ledger: Ledger, types: readonly string[], localOnly = false): Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }> {
  const marks = types.map(() => "?").join(",");
  const local = localOnly ? " AND source_uuid IS NULL" : "";
  const ids = (ledger.database.prepare(`SELECT id FROM events WHERE event_type IN (${marks})${local} ORDER BY id`).all(...types) as Array<{ id: number }>).map((r) => r.id);
  const out: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }> = [];
  for (const e of ledger.getMany(ids)) {
    if (!e.payload) continue; // sealed and unopenable: cannot be trusted, so it grants nothing
    try {
      out.push({ id: e.id, ts: e.ts, eventType: e.eventType, payload: JSON.parse(e.payload) as Record<string, unknown> });
    } catch { /* a truncated/garbled row grants nothing */ }
  }
  return out;
}

/**
 * Replay the roster events, oldest first. Fail-closed: a row that does not parse grants nothing.
 * Only rows this machine wrote count (`addMember`/`removeMember` never set a
 * `source_uuid`); an imported row — sync record, team bundle, transcript
 * import — carries one and can neither grant nor revoke (29.09 review, finding 2).
 */
export function roster(ledger: Ledger): Roster {
  const active = new Map<string, Member>();
  const revoked = new Map<string, { name: string; fingerprint: string; removedAt: string }>();
  for (const e of eventsOfType(ledger, ROSTER_EVENTS, true)) {
    const fp = String(e.payload.fingerprint ?? "");
    if (!fp) continue;
    if (e.eventType === "TeamMemberAdded") {
      const pub = String(e.payload.publicKey ?? "");
      if (fingerprintOf(pub) !== fp) continue; // a key that does not match its own fingerprint grants nothing
      active.set(fp, { name: String(e.payload.name), fingerprint: fp, publicKey: pub, roles: (e.payload.roles as Role[]) ?? [], addedAt: e.ts });
      revoked.delete(fp);
    } else if (e.eventType === "TeamRoleChanged") {
      const m = active.get(fp);
      if (m) m.roles = (e.payload.to as Role[]) ?? [];
    } else if (e.eventType === "TeamMemberRemoved") {
      const m = active.get(fp);
      if (m) {
        active.delete(fp);
        revoked.set(fp, { name: m.name, fingerprint: fp, removedAt: e.ts });
      }
    }
  }
  return { members: [...active.values()].sort((a, b) => a.name.localeCompare(b.name)), revoked: [...revoked.values()] };
}

export type AddResult = { action: "added" | "role-changed" | "unchanged"; member: Member };

/**
 * Add a teammate, or change the roles of one already there (same key). A name
 * already bound to a DIFFERENT key is refused — swapping a key under a known
 * name is exactly what an attacker would want to look routine; remove first.
 */
export function addMember(ledger: Ledger, input: { name: string; publicKey: string; roles: readonly string[] }, sessionId = "manual"): AddResult {
  if (!AGENT_NAME.test(input.name)) throw new Error(`invalid name '${input.name}'`);
  const roles: Role[] = [];
  for (const raw of input.roles.length ? input.roles : ["viewer"]) {
    const r = parseRole(raw);
    if (!r) throw new Error(`unknown role '${raw}' — see \`opengate team roles\``);
    if (!roles.includes(r)) roles.push(r);
  }
  roles.sort();
  const pub = parsePublicKey(input.publicKey);
  const fp = fingerprintOf(pub);
  const r = roster(ledger);
  const byName = r.members.find((m) => m.name === input.name);
  const byFp = r.members.find((m) => m.fingerprint === fp);
  if (byName && byName.fingerprint !== fp) throw new Error(`'${input.name}' is already in the roster with a different key (${byName.fingerprint}) — remove them first`);
  if (byFp && byFp.name !== input.name) throw new Error(`that key already belongs to '${byFp.name}'`);
  if (byFp) {
    if (canonicalJson(byFp.roles) === canonicalJson(roles)) return { action: "unchanged", member: byFp };
    ledger.append({ agent: "opengate", sessionId, eventType: "TeamRoleChanged", payload: { name: input.name, fingerprint: fp, from: byFp.roles, to: roles } });
    return { action: "role-changed", member: { ...byFp, roles } };
  }
  const ev = ledger.append({ agent: "opengate", sessionId, eventType: "TeamMemberAdded", payload: { name: input.name, fingerprint: fp, publicKey: pub, roles } });
  return { action: "added", member: { name: input.name, fingerprint: fp, publicKey: pub, roles, addedAt: ev.ts } };
}

/** Revocation. Everything this key signs from now on is refused as `revoked`. */
export function removeMember(ledger: Ledger, name: string, sessionId = "manual"): Member {
  const m = roster(ledger).members.find((x) => x.name === name);
  if (!m) throw new Error(`no member named '${name}'`);
  ledger.append({ agent: "opengate", sessionId, eventType: "TeamMemberRemoved", payload: { name, fingerprint: m.fingerprint } });
  return m;
}

// ── signed envelope ──────────────────────────────────────────────────────

export const TEAM_FORMAT = "opengate-team" as const;
export const BUNDLE_SUFFIX = ".ogteam.json";

export type TeamEnvelope = {
  format: typeof TEAM_FORMAT;
  v: 1;
  /** Claimed; only `fingerprint` is used to look the signer up. */
  signer: { name: string; fingerprint: string };
  signedAt: string;
  scope: string;
  /** Bundle-local memory ids the signer holds as golden rules. Applied on pull only for a curator. */
  golden: Array<{ memoryId: number; note: string | null }>;
  bundle: Bundle;
  /** base64 ed25519 over canonicalJson(envelope without `sig`). */
  sig: string;
};

function signedMaterial(env: Omit<TeamEnvelope, "sig"> | TeamEnvelope): Buffer {
  const { sig: _drop, ...rest } = env as TeamEnvelope;
  return Buffer.from(canonicalJson(rest), "utf8");
}

export function signEnvelope(id: Identity, body: Omit<TeamEnvelope, "sig" | "format" | "v" | "signer">): TeamEnvelope {
  const unsigned = { format: TEAM_FORMAT, v: 1 as const, signer: { name: id.name, fingerprint: id.fingerprint }, ...body };
  return { ...unsigned, sig: sign(null, signedMaterial(unsigned), id.privateKey).toString("base64") };
}

export function verifyWith(publicKeyB64: string, material: Buffer, sigB64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return verify(null, material, key, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

// ── push ─────────────────────────────────────────────────────────────────

export type PushResult = { files: Array<{ scope: string; file: string; events: number; facts: number; golden: number }>; empty: string[] };

/**
 * One signed bundle per scope into `<dir>/<my name>/`. A scope with nothing in
 * it writes nothing. The shared folder is the team's; this only writes files.
 */
export function teamPush(ledger: Ledger, home: string, dir: string, scopes: readonly string[], sessionId = "manual"): PushResult {
  const id = loadIdentity(home);
  if (!id) throw new Error("no team identity — run `opengate team init --name <me>` first");
  const outDir = join(dir, id.name);
  mkdirSync(outDir, { recursive: true });
  const rules = new RuleStore(ledger);
  const result: PushResult = { files: [], empty: [] };
  for (const scope of scopes) {
    const { bundle, counts } = exportBundle(ledger, { scope });
    if (!bundle.events.length && !bundle.memories.length) {
      result.empty.push(scope);
      continue;
    }
    const inBundle = new Set(bundle.memories.map((m) => m.id));
    const golden = rules.all(scope).filter((g) => inBundle.has(g.memory.id)).map((g) => ({ memoryId: g.memory.id, note: g.note }));
    const env = signEnvelope(id, { signedAt: new Date().toISOString(), scope, golden, bundle });
    const text = JSON.stringify(env);
    const sha = createHash("sha256").update(text).digest("hex");
    const file = join(outDir, `${env.signedAt.replace(/[:.]/g, "-")}-${sha.slice(0, 12)}${BUNDLE_SUFFIX}`);
    writeFileSync(file, text, "utf8");
    result.files.push({ scope, file, events: counts.events, facts: counts.facts, golden: golden.length });
  }
  ledger.append({
    agent: "opengate", sessionId, eventType: "TeamPushed",
    payload: { dir, signer: id.fingerprint, files: result.files.map((f) => ({ ...f, file: basename(f.file) })), empty: result.empty },
  });
  return result;
}

// ── pull ─────────────────────────────────────────────────────────────────

export type RefusalReason = "unknown-signer" | "revoked-signer" | "role" | "bad-signature" | "malformed" | "invalid-bundle";

export type PullResult = {
  files: number;
  imported: Array<{ file: string; signer: string; fingerprint: string; events: number; facts: number; golden: number; goldenRefused: number }>;
  own: number;
  seen: number;
  refused: Array<{ file: string; reason: RefusalReason; fingerprint: string | null; detail?: string }>;
  refusedBy: Record<RefusalReason, number>;
};

function bundleFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(d).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".")) continue; // .git and friends
      const p = join(d, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (st.isFile() && n.endsWith(BUNDLE_SUFFIX)) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

/** File hashes already imported here — a pull re-reads the whole folder but imports each file once. */
function importedShas(ledger: Ledger): Set<string> {
  return new Set(eventsOfType(ledger, ["TeamBundleImported"]).map((e) => String(e.payload.sha256 ?? "")));
}

/**
 * Verify every bundle in the folder against the LOCAL roster and import only
 * what the signer's CURRENT role allows. Refusals are counted and receipted,
 * never imported, never fatal. Not marked seen — if the operator later adds
 * the signer, the next pull imports it.
 */
export function teamPull(ledger: Ledger, home: string, dir: string, sessionId = "manual"): PullResult {
  const me = loadIdentity(home);
  const r = roster(ledger);
  const byFp = new Map(r.members.map((m) => [m.fingerprint, m]));
  const revoked = new Set(r.revoked.map((x) => x.fingerprint));
  const seenShas = importedShas(ledger);
  const refusedBy: Record<RefusalReason, number> = { "unknown-signer": 0, "revoked-signer": 0, role: 0, "bad-signature": 0, malformed: 0, "invalid-bundle": 0 };
  const result: PullResult = { files: 0, imported: [], own: 0, seen: 0, refused: [], refusedBy };
  const refuse = (file: string, reason: RefusalReason, fingerprint: string | null, detail?: string): void => {
    refusedBy[reason]++;
    result.refused.push({ file: basename(file), reason, fingerprint, ...(detail ? { detail } : {}) });
  };
  const memories = new MemoryStore(ledger);
  const rules = new RuleStore(ledger);

  for (const file of bundleFiles(dir)) {
    result.files++;
    let raw: string;
    let env: TeamEnvelope;
    try {
      raw = readFileSync(file, "utf8");
      env = JSON.parse(raw) as TeamEnvelope;
      if (env.format !== TEAM_FORMAT || env.v !== 1 || typeof env.sig !== "string" || !env.signer?.fingerprint || !env.bundle) throw new Error("not a team bundle");
    } catch {
      refuse(file, "malformed", null);
      continue;
    }
    const fp = String(env.signer.fingerprint);
    if (me && fp === me.fingerprint) { result.own++; continue; }
    const sha = createHash("sha256").update(raw).digest("hex");
    if (seenShas.has(sha)) { result.seen++; continue; }
    const member = byFp.get(fp);
    if (!member) { refuse(file, revoked.has(fp) ? "revoked-signer" : "unknown-signer", fp); continue; }
    if (!verifyWith(member.publicKey, signedMaterial(env), env.sig)) { refuse(file, "bad-signature", fp); continue; }
    if (!canShare(member.roles)) { refuse(file, "role", fp, `${member.name} holds ${member.roles.join(",") || "no role"}`); continue; }

    // Provenance from the roster, not from the file: the imported events are
    // attributed to `team:<roster name>@<fp8>`, whatever `source` claimed.
    const bundle: Bundle = { ...env.bundle, source: { ...env.bundle.source, agent: `team:${member.name}`, host: fp.replace(/:/g, "").slice(0, 8) } };
    let imp;
    try {
      imp = importBundle(ledger, bundle);
    } catch (err) {
      refuse(file, "invalid-bundle", fp, err instanceof Error ? err.message : String(err));
      continue;
    }
    let golden = 0;
    let goldenRefused = 0;
    for (const g of env.golden ?? []) {
      if (!canCurate(member.roles)) { goldenRefused++; continue; }
      const m = env.bundle.memories.find((x) => x.id === g.memoryId);
      const local = m ? memories.current(m.scope).find((x) => x.kind === m.kind && x.content === m.content) : undefined;
      if (!local) continue;
      rules.promote(local.id, g.note ?? `shared by ${member.name}`);
      golden++;
    }
    ledger.append({
      agent: "opengate", sessionId, eventType: "TeamBundleImported", cwd: env.scope,
      payload: { sha256: sha, file: basename(file), signer: member.name, fingerprint: fp, roles: member.roles, events: imp.events, facts: imp.facts, skippedFacts: imp.skippedFacts, golden, goldenRefused },
    });
    seenShas.add(sha);
    result.imported.push({ file: basename(file), signer: member.name, fingerprint: fp, events: imp.events, facts: imp.facts, golden, goldenRefused });
  }

  ledger.append({
    agent: "opengate", sessionId, eventType: "TeamPulled",
    payload: { dir, files: result.files, imported: result.imported.length, own: result.own, seen: result.seen, refused: result.refused.length, refusedBy, refusals: result.refused },
  });
  return result;
}

// ── shared approvals (approver:<scope>) ──────────────────────────────────

/**
 * An answer to a gate `ask` that arrived through a SHARED channel (a file in
 * the team folder, a relayed message) rather than a local one. There is no
 * such channel wired into the gate today — the local panel, Telegram and SMTP
 * paths are unchanged and do not consult this. It is the additional check any
 * future shared channel must pass: signed by a roster member who holds
 * `approver:<scope>` for a scope that covers the ask's cwd.
 */
export type ApprovalDecision = { requestId: string; cwd: string; toolName: string; approved: boolean; ts: string };
export type SignedApproval = ApprovalDecision & { signer: { name: string; fingerprint: string }; sig: string };

export function signApproval(id: Identity, d: ApprovalDecision): SignedApproval {
  const unsigned = { ...d, signer: { name: id.name, fingerprint: id.fingerprint } };
  return { ...unsigned, sig: sign(null, Buffer.from(canonicalJson(unsigned), "utf8"), id.privateKey).toString("base64") };
}

export type ApprovalCheck = { ok: true; member: string; scope: string } | { ok: false; reason: "unknown-signer" | "bad-signature" | "cwd-mismatch" | "no-approver-role" };

/** Fail-closed: anything but a fully verified, in-role, same-cwd signature is `ok:false` (= deny). */
export function verifyTeamApproval(ledger: Ledger, a: SignedApproval, askCwd: string, requestId: string): ApprovalCheck {
  const member = roster(ledger).members.find((m) => m.fingerprint === a.signer?.fingerprint);
  if (!member) return { ok: false, reason: "unknown-signer" };
  const { sig, ...unsigned } = a;
  if (!verifyWith(member.publicKey, Buffer.from(canonicalJson(unsigned), "utf8"), sig)) return { ok: false, reason: "bad-signature" };
  if (a.cwd !== askCwd || a.requestId !== requestId) return { ok: false, reason: "cwd-mismatch" };
  const scopes = member.roles.filter((r) => r.startsWith("approver:")).map((r) => ({ scope: r.slice("approver:".length), via: "none" as const }));
  const hit = matchApproverScope(scopes, askCwd);
  if (!hit) return { ok: false, reason: "no-approver-role" };
  return { ok: true, member: member.name, scope: hit.scope };
}

// ── status (CLI + panel) ─────────────────────────────────────────────────

export type TeamStatus = {
  me: { name: string; fingerprint: string } | null;
  members: Array<{ name: string; fingerprint: string; roles: Role[]; me: boolean }>;
  revoked: number;
  lastPush: { ts: string; files: number } | null;
  lastPull: { ts: string; imported: number; refused: number; refusedBy: Record<string, number> } | null;
};

export function teamStatus(ledger: Ledger, home: string): TeamStatus {
  let me: Identity | null = null;
  try { me = loadIdentity(home); } catch { me = null; }
  const r = roster(ledger);
  const last = (type: string) => eventsOfType(ledger, [type]).at(-1) ?? null;
  const push = last("TeamPushed");
  const pull = last("TeamPulled");
  return {
    me: me ? { name: me.name, fingerprint: me.fingerprint } : null,
    members: r.members.map((m) => ({ name: m.name, fingerprint: m.fingerprint, roles: m.roles, me: m.fingerprint === me?.fingerprint })),
    revoked: r.revoked.length,
    lastPush: push ? { ts: push.ts, files: Array.isArray(push.payload.files) ? push.payload.files.length : 0 } : null,
    lastPull: pull ? { ts: pull.ts, imported: Number(pull.payload.imported ?? 0), refused: Number(pull.payload.refused ?? 0), refusedBy: (pull.payload.refusedBy as Record<string, number>) ?? {} } : null,
  };
}
