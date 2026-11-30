/**
 * `opengate update` engine — find a release, download it, VERIFY it, install it into the
 * prefix this binary already lives in, prove the new binary runs, and put the old one back
 * if it does not. Nothing here runs by itself: a person types the command (docs/architecture.md, ADR-012).
 *
 * Trust model (honest version):
 *  - Transport is HTTPS (plain http only to loopback, for tests). The GitHub repository is pinned
 *    in code; only an env var for tests moves it.
 *  - GitHub source: the tarball must match its line in the release's `SHA256SUMS` (and the asset's
 *    own `digest`, when the API gives one). Both files come from the same release, so this catches
 *    corruption, truncation and a swapped asset — NOT a release published by someone who controls
 *    the repository.
 *  - npm source: the tarball must match the registry's `dist.integrity` (sha512). When the version
 *    carries a provenance attestation (`dist.attestations`) the in-toto subject digest must equal the
 *    tarball's sha512, which binds the file to the build that signed it. The Sigstore signature chain
 *    itself is NOT checked here (no dependency for it); `npm audit signatures` does that.
 *  - A release can still be wrong. That is why the version change is recorded (GateUpdated) and why a
 *    failing self-test restores the previous version.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, sep } from "node:path";
import { deadline } from "./deadline.ts";
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME, TARBALL_PREFIX } from "./pkg-name.ts";
import {
  DEFAULT_GITHUB_API, DEFAULT_REGISTRY, compareVersions, isVersion, pickByChannel, pickGithubRelease,
  type Channel, type GithubRelease, type UpdateEnv, type UpdateVia,
} from "./update-check.ts";

export class UpdateError extends Error {
  /** The HTTP status behind this error, when there was one. */
  status?: number;
}

export type Release = {
  version: string;
  source: UpdateVia;
  fileName: string;
  tarballUrl: string;
  headers: Record<string, string>;
  /** The release notes, when the source has them (GitHub). */
  notes: string;
  /** npm: `sha512-<base64>`. */
  integrity?: string;
  /** npm: URL of the provenance attestations document. */
  attestationsUrl?: string;
  /** github: URL of SHA256SUMS and the asset's own `sha256:<hex>` digest. */
  sumsUrl?: string;
  sumsHeaders?: Record<string, string>;
  assetDigest?: string;
};

export type Net = { fetch?: typeof fetch; env: UpdateEnv; timeoutMs?: number };

const MAX_TARBALL = 128 * 1024 * 1024;
const MAX_JSON = 8 * 1024 * 1024;
const NET_TIMEOUT_MS = 30_000;

/** HTTPS only; plain http is allowed for loopback so a test can run a local server. */
export function safeUrl(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new UpdateError(`not a URL: ${url.slice(0, 80)}`); }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u.toString();
  throw new UpdateError(`refusing non-HTTPS URL ${u.protocol}//${u.hostname}`);
}

async function getBytes(net: Net, url: string, headers: Record<string, string>, max: number): Promise<Buffer> {
  const f = net.fetch ?? fetch;
  const clock = deadline(net.timeoutMs ?? NET_TIMEOUT_MS);
  try {
    const res = await f(safeUrl(url), { headers, signal: clock.signal });
    if (!res.ok) {
      const err = new UpdateError(`${new URL(url).host}${new URL(url).pathname} answered ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > max) throw new UpdateError(`download larger than ${max} bytes`);
    return buf;
  } catch (e) {
    if (e instanceof UpdateError) throw e;
    throw new UpdateError(`could not download ${url.slice(0, 120)}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clock.done();
  }
}

async function getJson(net: Net, url: string, headers: Record<string, string>): Promise<unknown> {
  const buf = await getBytes(net, url, headers, MAX_JSON);
  try { return JSON.parse(buf.toString("utf8")); } catch { throw new UpdateError(`${url.slice(0, 120)} did not return JSON`); }
}

const tokenOf = (env: UpdateEnv): string | undefined => env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
export const tarballName = (v: string): string => `${TARBALL_PREFIX}-${v}.tgz`;

export type Want = { source: UpdateVia | "auto"; channel: Channel; to?: string };

/** Resolve the release to install. `null` = the source has nothing on this channel. */
export async function findRelease(want: Want, net: Net): Promise<Release | null> {
  const order: UpdateVia[] = want.source === "auto" ? ["npm", "github"] : [want.source];
  let lastError: UpdateError | null = null;
  let githubDenied: number | null = null;
  for (const via of order) {
    try {
      const r = via === "npm" ? await findNpm(want, net) : await findGithub(want, net);
      if (r) return r;
    } catch (e) {
      if (!(e instanceof UpdateError)) throw e;
      lastError = e;
      if (via === "github" && (e.status === 401 || e.status === 403 || e.status === 404)) githubDenied = e.status;
    }
  }
  // GitHub answers 404 (not 401) to an anonymous request for a private repository's releases: without a token
  // that looks exactly like "no such release", and the user was left guessing (v0.9.0-beta.12 field report).
  if (githubDenied !== null) {
    throw new UpdateError(privateRepoHint(githubDenied, tokenOf(net.env) !== undefined, want));
  }
  if (lastError && want.source !== "auto") throw lastError;
  if (lastError && !want.to) throw lastError;
  return null;
}

/** What to tell someone whose GitHub release lookup was refused. Names the variables, never a value. */
export function privateRepoHint(status: number, hadToken: boolean, want: Pick<Want, "to">): string {
  const what = want.to ? `release v${want.to}` : "a release";
  if (hadToken) {
    return `GitHub answered ${status} for ${what} although GH_TOKEN/GITHUB_TOKEN is set: the token cannot read this repository's releases (it needs read access to the repository's contents — for a fine-grained token "Contents: read"), or the release does not exist.`;
  }
  return `no downloadable ${what} found: GitHub answered ${status} without a token. If the repository is private, set GH_TOKEN or GITHUB_TOKEN to a token that can read its releases and run again `
    + `(for example \`GH_TOKEN=$(gh auth token) opengate update\`; the gate asks before that runs, because it replaces the gate itself). If it is public, the version does not exist.`;
}

/** Does `gh auth token` print a token? Only the fact is kept: the value is dropped at once and never shown. */
export function ghAuthWorks(): boolean {
  try {
    const r = spawnSync("gh", ["auth", "token"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000, encoding: "utf8" });
    return r.status === 0 && typeof r.stdout === "string" && r.stdout.trim().length > 0;
  } catch { return false; }
}

/**
 * The one line an operator can run for a private repository: their own GitHub login lends the token for this one run.
 * Printed, never run. Arguments are repeated only when they are plainly safe words.
 */
export function ghRetryLine(args: readonly string[]): string {
  const keep = args.filter((a) => /^[\w.@:=-]{1,60}$/.test(a));
  return `GH_TOKEN=$(gh auth token) opengate update${keep.length ? ` ${keep.join(" ")}` : ""}`;
}

async function findNpm(want: Want, net: Net): Promise<Release | null> {
  const base = (net.env.OPENGATE_UPDATE_REGISTRY ?? DEFAULT_REGISTRY).replace(/\/+$/, "");
  let version = want.to;
  if (!version) {
    const doc = (await getJson(net, base, { accept: "application/vnd.npm.install-v1+json" })) as { "dist-tags"?: Record<string, unknown> };
    const pick = doc && typeof doc === "object" && doc["dist-tags"] ? pickByChannel(doc["dist-tags"], want.channel) : null;
    if (!pick) return null;
    version = pick.version;
  }
  if (!isVersion(version)) throw new UpdateError(`not a version: ${String(version).slice(0, 40)}`);
  const meta = (await getJson(net, `${base}/${version}`, { accept: "application/json" })) as {
    version?: string; dist?: { tarball?: string; integrity?: string; attestations?: { url?: string } };
  };
  const dist = meta?.dist;
  if (meta?.version !== version || !dist?.tarball) throw new UpdateError(`the registry's answer for ${version} is incomplete`);
  return {
    version, source: "npm", fileName: tarballName(version), tarballUrl: dist.tarball, headers: {}, notes: "",
    ...(dist.integrity ? { integrity: dist.integrity } : {}),
    ...(dist.attestations?.url ? { attestationsUrl: dist.attestations.url } : {}),
  };
}

type Asset = { name?: unknown; url?: unknown; browser_download_url?: unknown; digest?: unknown };

async function findGithub(want: Want, net: Net): Promise<Release | null> {
  const api = (net.env.OPENGATE_UPDATE_GITHUB_API ?? DEFAULT_GITHUB_API).replace(/\/+$/, "");
  const token = tokenOf(net.env);
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const json = { accept: "application/vnd.github+json", ...auth };
  let version: string;
  let release: GithubRelease;
  if (want.to) {
    if (!isVersion(want.to)) throw new UpdateError(`not a version: ${String(want.to).slice(0, 40)}`);
    version = want.to;
    release = (await getJson(net, `${api}/releases/tags/v${version}`, json)) as GithubRelease;
  } else {
    const pick = pickGithubRelease(await getJson(net, `${api}/releases?per_page=30`, json), want.channel);
    if (!pick) return null;
    ({ version, release } = pick);
  }
  const assets = Array.isArray(release?.assets) ? (release.assets as Asset[]) : [];
  const file = tarballName(version);
  const tgz = assets.find((a) => a.name === file);
  const sums = assets.find((a) => a.name === "SHA256SUMS");
  if (!tgz) throw new UpdateError(`release v${version} has no ${file}`);
  if (!sums) throw new UpdateError(`release v${version} has no SHA256SUMS; refusing to install an unverifiable tarball`);
  // With a token (private repository) the API asset URL is the one that works; without, the public URL.
  const pick = (a: Asset): string => String((token && a.url) || a.browser_download_url || a.url || "");
  const dl: Record<string, string> = token ? { accept: "application/octet-stream", ...auth } : { accept: "application/octet-stream" };
  return {
    version, source: "github", fileName: file, tarballUrl: pick(tgz), headers: dl,
    notes: typeof release.body === "string" ? release.body : "",
    sumsUrl: pick(sums), sumsHeaders: dl,
    ...(typeof tgz.digest === "string" ? { assetDigest: tgz.digest } : {}),
  };
}

/** The first `max` lines of release notes under a heading-free excerpt. */
export function excerpt(notes: string, max = 12): string {
  const lines = notes.replace(/\r/g, "").split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  const cut = lines.slice(0, max);
  return cut.join("\n") + (lines.length > max ? "\n…" : "");
}

/** `SHA256SUMS` lines: `<64 hex>  <name>` (a `*` before the name marks binary mode). */
export function parseSums(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const hit = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line);
    if (hit) m.set(hit[2]!, hit[1]!.toLowerCase());
  }
  return m;
}

export type Verified = { path: string; sha256: string; checks: string[] };

/** Download the tarball into `dir` and verify it; throws UpdateError and leaves nothing behind on a mismatch. */
export async function downloadVerified(rel: Release, dir: string, net: Net): Promise<Verified> {
  if (rel.fileName !== tarballName(rel.version)) throw new UpdateError("unexpected tarball name");
  const bytes = await getBytes(net, rel.tarballUrl, rel.headers, MAX_TARBALL);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const checks: string[] = [];

  if (rel.source === "github") {
    const sums = parseSums((await getBytes(net, rel.sumsUrl ?? "", rel.sumsHeaders ?? {}, MAX_JSON)).toString("utf8"));
    const want = sums.get(rel.fileName);
    if (!want) throw new UpdateError(`SHA256SUMS has no entry for ${rel.fileName}; refusing to install`);
    if (want !== sha256) throw new UpdateError(`checksum mismatch for ${rel.fileName}: SHA256SUMS says ${want}, the download is ${sha256}. Nothing was installed.`);
    checks.push("sha256 matches SHA256SUMS");
    if (rel.assetDigest) {
      if (rel.assetDigest.toLowerCase() !== `sha256:${sha256}`) throw new UpdateError(`the asset's own digest (${rel.assetDigest}) differs from the download (${sha256}). Nothing was installed.`);
      checks.push("sha256 matches the GitHub asset digest");
    }
  } else {
    const m = /^sha512-([A-Za-z0-9+/]+=*)$/.exec(rel.integrity ?? "");
    if (!m) throw new UpdateError("the registry gave no sha512 integrity for this version; refusing to install");
    const sha512 = createHash("sha512").update(bytes).digest("base64");
    if (m[1] !== sha512) throw new UpdateError(`integrity mismatch for ${rel.fileName}: the registry's sha512 does not match the download. Nothing was installed.`);
    checks.push("sha512 matches the registry's integrity");
    checks.push(await checkProvenance(rel, createHash("sha512").update(bytes).digest("hex"), net));
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, rel.fileName);
  writeFileSync(path, bytes, { mode: 0o600 });
  return { path, sha256, checks };
}

/** Provenance: bind the tarball to the attested subject. Signature verification is `npm audit signatures`. */
async function checkProvenance(rel: Release, sha512Hex: string, net: Net): Promise<string> {
  if (!rel.attestationsUrl) return "no provenance attestation published for this version";
  let doc: unknown;
  try { doc = await getJson(net, rel.attestationsUrl, { accept: "application/json" }); } catch {
    return "provenance attestation could not be fetched (not checked)";
  }
  const list = (doc as { attestations?: Array<{ predicateType?: string; bundle?: { dsseEnvelope?: { payload?: string } } }> })?.attestations;
  if (!Array.isArray(list)) return "provenance attestation unreadable (not checked)";
  let seen = 0;
  for (const a of list) {
    const payload = a?.bundle?.dsseEnvelope?.payload;
    if (typeof payload !== "string") continue;
    let st: { subject?: Array<{ digest?: { sha512?: string } }> };
    try { st = JSON.parse(Buffer.from(payload, "base64").toString("utf8")); } catch { continue; }
    for (const s of st.subject ?? []) {
      if (!s.digest?.sha512) continue;
      seen++;
      if (s.digest.sha512.toLowerCase() === sha512Hex) return "provenance attestation subject matches the tarball (Sigstore signature not verified here; run `npm audit signatures`)";
    }
  }
  if (seen) throw new UpdateError("the provenance attestation names a different tarball than the download. Nothing was installed.");
  return "provenance attestation carries no sha512 subject (not checked)";
}

// ---------------------------------------------------------------------------------------------
// Where this copy lives, and whether we may write there.

export type Layout = { prefix: string; pkgDir: string };

/**
 * `<prefix>/lib/node_modules/@sudoemru/open-gate` (unix) or `<prefix>/node_modules/@sudoemru/open-gate` (Windows) from the
 * entry file. A copy installed under the old unscoped name (`…/node_modules/open-gate`, up to beta.30) is still ours.
 */
export function layoutOf(entry: string): Layout | null {
  const parts = entry.split(sep);
  const i = parts.lastIndexOf("node_modules");
  if (i < 1) return null;
  const depth = parts[i + 1] === "@sudoemru" && parts[i + 2] === "open-gate" ? 3 : parts[i + 1] === LEGACY_PACKAGE_NAME ? 2 : 0;
  if (!depth) return null;
  const pkgDir = parts.slice(0, i + depth).join(sep) || sep;
  const above = parts.slice(0, i);
  if (above[above.length - 1] === "lib" && above.length > 1) above.pop();
  const prefix = above.join(sep) || sep;
  return { prefix, pkgDir };
}

/** Null when we may install there; otherwise the reason, in plain words. */
export function writableProblem(l: Layout): string | null {
  const parent = dirname(l.pkgDir);
  const scoped = basename(parent).startsWith("@"); // …/node_modules/@sudoemru/open-gate: npm writes the scope dir and node_modules both
  const nodeModules = scoped ? dirname(parent) : parent;
  for (const p of [l.prefix, nodeModules, ...(scoped ? [parent] : []), l.pkgDir, join(l.prefix, "bin")]) {
    if (!existsSync(p)) { if (p === join(l.prefix, "bin")) continue; return `${p} does not exist`; }
    try { accessSync(p, constants.W_OK); } catch {
      return `${p} is not writable by this user. opengate update never uses sudo: reinstall into a prefix you own (scripts/install.sh --prefix ~/.local) or fix the permissions yourself.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Installer (injectable: tests use fakes, the CLI uses npm).

export type StepResult = { ok: boolean; detail: string };
export type Installer = {
  install(tgz: string, prefix: string): StepResult;
  /** A tarball of the CURRENTLY installed package, kept as the way back. Null = could not. */
  packCurrent(pkgDir: string, destDir: string): string | null;
  /** Run the new binary and check that it reports `expected`. */
  selfTest(layout: Layout, expected: string): StepResult;
};

const npmBin = (): string => (process.platform === "win32" ? "npm.cmd" : "npm");
const run = (file: string, args: string[], env: NodeJS.ProcessEnv, timeout = 180_000) =>
  spawnSync(file, args, { encoding: "utf8", env, timeout, shell: process.platform === "win32" && file.endsWith(".cmd") });

export function npmInstaller(env: NodeJS.ProcessEnv = process.env): Installer {
  return {
    install(tgz, prefix) {
      // The package changed its name in beta.31: both names own the `opengate` bin link, so the other one goes first.
      const scoped = basename(tgz).startsWith(`${TARBALL_PREFIX}-`);
      const other = scoped ? LEGACY_PACKAGE_NAME : PACKAGE_NAME;
      const nm = process.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
      if (existsSync(join(nm, ...other.split("/")))) run(npmBin(), ["uninstall", "-g", "--prefix", prefix, other], env);
      const r = run(npmBin(), ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", tgz], env);
      return { ok: r.status === 0, detail: ((r.stderr || r.stdout || r.error?.message) ?? "").trim().split("\n").slice(-3).join(" | ") };
    },
    packCurrent(pkgDir, destDir) {
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const r = run(npmBin(), ["pack", pkgDir, "--pack-destination", destDir, "--silent"], env);
      if (r.status !== 0) return null;
      const name = (r.stdout ?? "").trim().split("\n").pop()?.trim();
      const path = name ? join(destDir, name) : "";
      return path && existsSync(path) ? path : null;
    },
    selfTest(layout, expected) {
      // The temp OPENGATE_HOME keeps the probe away from the real ledger; no update check, no network.
      const home = join(layout.prefix, ".og-selftest-home");
      const probeEnv = { ...env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
      const bin = process.platform === "win32" ? join(layout.prefix, "opengate.cmd") : join(layout.prefix, "bin", "opengate");
      const v = run(bin, ["--version"], probeEnv, 30_000);
      if (v.status !== 0) return { ok: false, detail: `\`opengate --version\` exited ${v.status}: ${(v.stderr || v.error?.message || "").trim().slice(0, 200)}` };
      if (v.stdout.trim() !== expected) return { ok: false, detail: `the new binary reports ${v.stdout.trim().slice(0, 40)}, expected ${expected}` };
      const h = run(bin, ["help"], probeEnv, 30_000);
      if (h.status !== 0) return { ok: false, detail: `\`opengate help\` exited ${h.status}` };
      return { ok: true, detail: `opengate --version = ${expected}; help runs` };
    },
  };
}

/** The tarballs kept for the way back; only the newest `keep` survive. */
export function pruneCache(dir: string, keep = 3): void {
  try {
    const files = readdirSync(dir).filter((n) => /^(?:sudoemru-)?open-gate-.*\.tgz$/.test(n)).map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs }));
    files.sort((a, b) => b.t - a.t);
    for (const f of files.slice(keep)) unlinkSync(join(dir, f.n));
  } catch { /* best effort */ }
}

export type ApplyInput = {
  from: string;
  release: Release;
  layout: Layout;
  cacheDir: string;
  installer: Installer;
  net: Net;
  /** After download+verify and before touching the prefix; false = stop with no change. */
  proceed?: () => Promise<boolean>;
};
export type ApplyResult =
  | { status: "updated"; sha256: string; checks: string[]; rollbackTgz: string }
  | { status: "declined" }
  | { status: "rolled-back"; reason: string; restoredOk: boolean; rollbackTgz: string; sha256: string }
  | { status: "refused"; reason: string };

/** Verify → keep the way back → install → self-test → roll back on failure. Never throws UpdateError. */
export async function applyUpdate(a: ApplyInput): Promise<ApplyResult> {
  const problem = writableProblem(a.layout);
  if (problem) return { status: "refused", reason: problem };
  let verified: Verified;
  try { verified = await downloadVerified(a.release, a.cacheDir, a.net); } catch (e) {
    if (e instanceof UpdateError) return { status: "refused", reason: e.message };
    throw e;
  }
  if (a.proceed && !(await a.proceed())) return { status: "declined" };
  // Without a way back there is no update: pack what is installed before replacing it.
  const rollbackTgz = a.installer.packCurrent(a.layout.pkgDir, join(a.cacheDir, "previous"));
  if (!rollbackTgz) return { status: "refused", reason: "could not save the currently installed version for rollback; nothing was changed" };
  const inst = a.installer.install(verified.path, a.layout.prefix);
  let failure = inst.ok ? "" : `npm install failed: ${inst.detail}`;
  if (!failure) {
    const t = a.installer.selfTest(a.layout, a.release.version);
    if (!t.ok) failure = `self-test failed: ${t.detail}`;
  }
  if (!failure) {
    pruneCache(a.cacheDir);
    pruneCache(join(a.cacheDir, "previous"));
    return { status: "updated", sha256: verified.sha256, checks: verified.checks, rollbackTgz };
  }
  const back = a.installer.install(rollbackTgz, a.layout.prefix);
  const again = back.ok ? a.installer.selfTest(a.layout, a.from) : { ok: false, detail: back.detail };
  return { status: "rolled-back", reason: failure, restoredOk: back.ok && again.ok, rollbackTgz, sha256: verified.sha256 };
}

/** Real path of the running entry file, or the argument itself. */
export function realEntry(entry: string): string {
  try { return realpathSync(entry); } catch { return entry; }
}
