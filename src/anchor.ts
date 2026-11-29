/**
 * Signed chain head + external anchor (ADR-018).
 *
 * The ledger's hash chain proves that rows were not edited ONE BY ONE; it cannot prove that the whole
 * chain was not rebuilt from some point with every hash recomputed (the key to do it is just the code).
 * An anchor closes that: the head hash at time T, signed with a device key, put somewhere the writer of
 * the ledger cannot also rewrite — a git tag pushed to a remote, a file on another host, an RFC 3161
 * timestamp over its digest. `verify --anchor` then checks that the chain STILL contains that head.
 *
 * Honest limits: an anchor kept only beside the ledger (the default copy) is evidence against a casual
 * edit, not against an attacker who holds the home directory; the value is in the copy you move out.
 * The signing key is a plain file (0600) next to the ledger, so the signature says "this device made it",
 * not "a hardware key did". An operation that rebased hashes on purpose would invalidate older anchors; none does today (re-sealing for encryption keeps the plaintext hash).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { canonicalJson } from "./canonical-json.ts";
import type { Ledger } from "./ledger.ts";

export type Anchor = {
  v: 1;
  kind: "opengate-chain-anchor";
  head: string;
  lastId: number;
  count: number;
  ts: string;
  keyId: string;
  /** base64 DER SPKI of the signing key. */
  publicKey: string;
  /** base64 Ed25519 signature over the canonical JSON of every other field. */
  sig: string;
};

const keyDir = (home: string): string => join(home, "anchor");
const keyPaths = (home: string): { key: string; pub: string } => ({ key: join(keyDir(home), "device-ed25519.key"), pub: join(keyDir(home), "device-ed25519.pub") });
export const keyIdOf = (publicKey: string): string => createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex").slice(0, 16);

export type SigningKey = { privateKey: KeyObject; publicKey: string; keyId: string };

/** This device's Ed25519 signing key, created (0600) on first use. */
export function deviceSigningKey(home: string): SigningKey {
  const p = keyPaths(home);
  if (existsSync(p.key) && existsSync(p.pub)) {
    const publicKey = readFileSync(p.pub, "utf8").trim();
    return { privateKey: createPrivateKey(readFileSync(p.key, "utf8")), publicKey, keyId: keyIdOf(publicKey) };
  }
  mkdirSync(keyDir(home), { recursive: true, mode: 0o700 });
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  writeFileSync(p.key, pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string, { mode: 0o600 });
  writeFileSync(p.pub, publicKey, { mode: 0o600 });
  chmodSync(p.key, 0o600);
  chmodSync(p.pub, 0o600);
  return { privateKey: pair.privateKey, publicKey, keyId: keyIdOf(publicKey) };
}

/** The public half of this device's key, or null when it never signed anything. */
export function readSigningPublicKey(home: string): string | null {
  const p = keyPaths(home);
  return existsSync(p.pub) ? readFileSync(p.pub, "utf8").trim() : null;
}

export function chainHead(ledger: Ledger): { lastId: number; count: number; hash: string } | null {
  const last = ledger.database.prepare("SELECT id, hash FROM events ORDER BY id DESC LIMIT 1").get() as { id: number; hash: string } | undefined;
  if (!last) return null;
  const { n } = ledger.database.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
  return { lastId: last.id, count: n, hash: last.hash };
}

const signedBody = (a: Omit<Anchor, "sig">): string => canonicalJson({ v: a.v, kind: a.kind, head: a.head, lastId: a.lastId, count: a.count, ts: a.ts, keyId: a.keyId, publicKey: a.publicKey });

export function makeAnchor(ledger: Ledger, home: string, now: Date = new Date()): Anchor {
  const head = chainHead(ledger);
  if (!head) throw new Error("the ledger is empty: nothing to anchor");
  const key = deviceSigningKey(home);
  const body: Omit<Anchor, "sig"> = { v: 1, kind: "opengate-chain-anchor", head: head.hash, lastId: head.lastId, count: head.count, ts: now.toISOString(), keyId: key.keyId, publicKey: key.publicKey };
  return { ...body, sig: sign(null, Buffer.from(signedBody(body)), key.privateKey).toString("base64") };
}

export function verifyAnchorSig(a: Anchor): boolean {
  try {
    if (a.v !== 1 || a.kind !== "opengate-chain-anchor" || keyIdOf(a.publicKey) !== a.keyId) return false;
    const pub = createPublicKey({ key: Buffer.from(a.publicKey, "base64"), format: "der", type: "spki" });
    return pub.asymmetricKeyType === "ed25519" && verify(null, Buffer.from(signedBody(a)), pub, Buffer.from(a.sig, "base64"));
  } catch { return false; }
}

export function parseAnchor(text: string): Anchor {
  const a = JSON.parse(text) as Anchor;
  if (!a || a.v !== 1 || a.kind !== "opengate-chain-anchor" || typeof a.head !== "string" || !Number.isSafeInteger(a.lastId) || typeof a.sig !== "string") throw new Error("not an opengate chain anchor");
  return a;
}

/** `<file>` plus `<file>.sha256`: the digest `openssl ts -query -digest … -sha256` stamps (RFC 3161) when you want a third party's clock. */
export function writeAnchorFile(a: Anchor, file: string): { file: string; digestFile: string } {
  mkdirSync(dirname(file), { recursive: true });
  const text = `${JSON.stringify(a, null, 2)}\n`;
  writeFileSync(file, text);
  const digestFile = `${file}.sha256`;
  writeFileSync(digestFile, `${createHash("sha256").update(text).digest("hex")}\n`);
  return { file, digestFile };
}

/** The home copy: `<home>/anchor/heads/anchor-<lastId>.json`. */
export function homeAnchorFile(home: string, a: Anchor): string {
  return join(keyDir(home), "heads", `anchor-${a.lastId}.json`);
}

export function latestHomeAnchor(home: string): string | null {
  const dir = join(keyDir(home), "heads");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).map((n) => /^anchor-(\d+)\.json$/.exec(n)).filter((m): m is RegExpExecArray => !!m).sort((x, y) => Number(y[1]) - Number(x[1]));
  return files[0] ? join(dir, files[0][0]) : null;
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? String(err);
    if (/not a git repository/i.test(stderr)) throw new Error("not a git repository");
    throw new Error(stderr.trim() || "git failed");
  }
}

/** An annotated tag whose message is the anchor JSON. Push it yourself (`git push origin <tag>`): that is the external copy. */
export function writeGitTagAnchor(a: Anchor, cwd: string, name?: string, ident?: { name: string; email: string }): string {
  const tag = name ?? `og-anchor-${a.lastId}`;
  if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(tag) || tag.startsWith("-")) throw new Error("unsafe tag name");
  git(cwd, ["rev-parse", "--git-dir"]);
  if (git(cwd, ["tag", "-l", tag]).trim()) throw new Error(`tag ${tag} already exists`);
  const env: Record<string, string> = ident ? { GIT_COMMITTER_NAME: ident.name, GIT_COMMITTER_EMAIL: ident.email, GIT_AUTHOR_NAME: ident.name, GIT_AUTHOR_EMAIL: ident.email } : {};
  git(cwd, ["tag", "-a", tag, "-m", JSON.stringify(a)], env);
  return tag;
}

export function readGitTagAnchor(cwd: string, tag: string): Anchor {
  if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(tag) || tag.startsWith("-")) throw new Error("unsafe tag name");
  const body = git(cwd, ["for-each-ref", `refs/tags/${tag}`, "--format=%(contents)"]).trim();
  if (!body) throw new Error(`no tag ${tag} here`);
  return parseAnchor(body);
}

/** Default freshness limit for an external anchor, in days (doctor warns beyond it). `OPENGATE_ANCHOR_MAX_AGE_DAYS` overrides. */
export const ANCHOR_MAX_AGE_DAYS = 14;

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** `90m`, `12h`, `30d`, `2w` — one positive integer and one unit. Anything else throws: a limit that silently parsed to 0 or NaN would pass every anchor. */
export function parseDuration(text: string): number {
  const m = /^([1-9][0-9]{0,6})([smhdw])$/.exec(text.trim());
  if (!m) throw new Error(`invalid duration '${text}' (use e.g. 90m, 12h, 30d, 2w)`);
  return Number(m[1]) * UNIT_MS[m[2]!]!;
}

/** The configured freshness limit in days: `OPENGATE_ANCHOR_MAX_AGE_DAYS` when it is a positive integer, else the default. */
export function anchorMaxAgeDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.OPENGATE_ANCHOR_MAX_AGE_DAYS;
  if (raw && /^[1-9][0-9]{0,4}$/.test(raw.trim())) return Number(raw.trim());
  return ANCHOR_MAX_AGE_DAYS;
}

const ageText = (ms: number): string => (ms < 86_400_000 ? `${Math.max(0, Math.round(ms / 3_600_000))} h` : `${Math.round(ms / 86_400_000)} d`);
export { ageText as anchorAgeText };

/**
 * When did this ledger last get anchored, and when was the last anchor placed OUTSIDE this machine? Read from the
 * `ChainAnchored` receipts (written by `opengate anchor`); "external" = more targets than the home copy.
 */
export function anchorFreshness(ledger: Ledger, _now: number = Date.now()): { anyTs: string | null; externalTs: string | null; externalCount: number } {
  let anyTs: string | null = null;
  let externalTs: string | null = null;
  let externalCount = 0;
  for (const e of ledger.ofTypeAfter("ChainAnchored", 0)) {
    if (anyTs === null || e.ts > anyTs) anyTs = e.ts;
    let targets = 0;
    try { const p = JSON.parse(e.payload ?? "null") as { targets?: unknown } | null; targets = Array.isArray(p?.targets) ? p.targets.length : 0; } catch { /* unreadable receipt counts as home-only */ }
    if (targets > 1) { externalCount++; if (externalTs === null || e.ts > externalTs) externalTs = e.ts; }
  }
  return { anyTs, externalTs, externalCount };
}

export type AnchorCheck = { ok: boolean; lines: string[]; problems: string[] };

/**
 * Is the anchored head still in this ledger, signed by the key we expect, with the chain intact?
 * `expectPublicKey` (base64 SPKI) names the signer when it is not this device's own key.
 */
export function checkAnchor(ledger: Ledger, a: Anchor, opts: { home: string; expectPublicKey?: string; maxAgeMs?: number; now?: number }): AnchorCheck {
  const lines: string[] = [];
  const problems: string[] = [];
  if (!verifyAnchorSig(a)) {
    problems.push("the anchor's signature does not verify (edited, or not signed by the key it names)");
    return { ok: false, lines, problems };
  }
  const expected = opts.expectPublicKey ?? readSigningPublicKey(opts.home);
  if (!expected) problems.push(`signer not confirmed: this machine has no device key to compare key ${a.keyId} with (pass --pubkey <file|base64> to name the expected signer)`);
  else if (expected !== a.publicKey) problems.push(`signed by a different key (${a.keyId}) than the expected one (${keyIdOf(expected)})`);
  else lines.push(`signature valid, key ${a.keyId} is ${opts.expectPublicKey ? "the one you named" : "this device's"}`);

  const head = chainHead(ledger);
  if (!head || head.lastId < a.lastId) {
    problems.push(`the ledger is shorter than the anchor: it ends at #${head?.lastId ?? 0}, the anchor was taken at #${a.lastId} (truncated or replaced)`);
  } else {
    const row = ledger.database.prepare("SELECT hash FROM events WHERE id = ?").get(a.lastId) as { hash: string } | undefined;
    if (!row) problems.push(`event #${a.lastId} is missing from the ledger`);
    else if (row.hash !== a.head) problems.push(`event #${a.lastId} has a different hash than the anchored head: history up to it was rewritten`);
    else lines.push(`anchored head #${a.lastId} (${a.head.slice(0, 12)}…) is still in the chain, taken ${a.ts}`);
    if (head.lastId > a.lastId) lines.push(`${head.lastId - a.lastId} event(s) written since`);
  }
  if (opts.maxAgeMs !== undefined) {
    // The anchor's own timestamp is inside the signature, so the age cannot be edited without breaking it.
    const taken = Date.parse(a.ts);
    const age = (opts.now ?? Date.now()) - taken;
    if (!Number.isFinite(taken)) problems.push("the anchor carries no valid timestamp, so its age cannot be judged");
    else if (age < -300_000) problems.push(`the anchor is dated in the future (${a.ts}): its age cannot be trusted`);
    else if (age > opts.maxAgeMs) problems.push(`the anchor is stale: taken ${ageText(age)} ago (${a.ts}), older than the limit of ${ageText(opts.maxAgeMs)}`);
    else lines.push(`anchor age ${ageText(age)} (limit ${ageText(opts.maxAgeMs)})`);
  }
  const chain = ledger.verify();
  if (chain.brokenAtId != null) problems.push(`the hash chain breaks at event #${chain.brokenAtId}`);
  else if (chain.unverifiable > 0) problems.push(`${chain.unverifiable} encrypted event(s) could not be verified (no key)`);
  else lines.push(`hash chain intact (${chain.count} events)`);
  return { ok: problems.length === 0, lines, problems };
}
