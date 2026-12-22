import { execFile } from "node:child_process";
import { link, lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { opengateHome } from "./ledger.ts";
import { GitHub } from "./sync-hub-git.ts";
import { S3Hub } from "./sync-hub-s3.ts";
import { WebDavHub } from "./sync-hub-webdav.ts";
import { HttpHub } from "./sync-hub-http.ts";
import { MAX_BLOB_BYTES } from "./sync-limits.ts";
import type { Signer } from "./sync-hub-auth.ts";
export { MAX_BLOB_BYTES } from "./sync-limits.ts";

export type HubRecord = { seq: number; blob: Buffer };
export interface SyncHub {
  readonly address: string;
  put(device: string, seq: number, blob: Buffer): Promise<void>;
  heads(): Promise<Record<string, number>>;
  get(device: string, afterSeq: number): Promise<HubRecord[]>;
  /** Every sequence number the hub holds for one device, ascending: heads() alone cannot show a hole (30.09 review 3, hub 2). */
  list(device: string): Promise<number[]>;
  pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void>;
  pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null>;
  /**
   * Deletes every record of one device directory. Optional, and never called by sync (a sync hub is
   * append-only): only backup retention uses it, on directories it made itself.
   */
  purge?(device: string): Promise<void>;
  /** Removes a finished pairing mailbox. Optional: a mailbox holds only sealed bytes. */
  pairClear?(mailbox: string): Promise<void>;
  /**
   * Long-poll (server hub only): resolves as soon as any head moves, or after
   * `timeoutMs`. A null or stale cursor resolves at once with `changed: true`.
   * Other transports leave it out and are polled.
   */
  watch?(cursor: string | null, timeoutMs: number): Promise<{ cursor: string; changed: boolean }>;
  /** Admits a newly paired device to a hub that checks who calls it (server hub only). */
  authorize?(publicKey: string, name: string): Promise<void>;
  /** Server hub only: the same hub, signing with another key (an invite's one-time key admitting a joiner's device). */
  withIdentity?(signer: Signer): SyncHub;
}

export function validMailbox(token: string, name: string): void {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid pairing token");
  if (!/^(offer|request|response)$/.test(name)) throw new Error("invalid pairing message");
}

// Whoever can write the shared folder must not steer our writes elsewhere
// through a symlinked device or mailbox directory (review, 29.09).
async function refuseLink(path: string): Promise<void> {
  const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (stat?.isSymbolicLink()) throw new Error("sync hub path is a symbolic link; refusing to write through it");
}

// A blob larger than this is never read from a hub: a hostile or broken hub must
// not make us buffer arbitrary bytes (30.09 review 3, hub 6).
export function refuseOversizedBlob(blob: Buffer): void {
  if (blob.length > MAX_BLOB_BYTES) throw new Error("record is larger than the hub limit");
}

export function validDevice(device: string): void {
  if (!/^[a-f0-9]{8}$/.test(device)) throw new Error("invalid device fingerprint");
}

export function validSeq(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("invalid record sequence");
}

/** What a filesystem without hard links answers (Google Drive / OneDrive / Dropbox mounts, exFAT, some shares). */
const NO_HARDLINK = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EINVAL", "ENOSYS", "EMLINK"]);

/**
 * Publish a complete temp file at `target`, never replacing an existing one: a
 * hard link where the filesystem has them; otherwise an existence check and a
 * rename. The fallback can only race a second writer of the same name, and
 * there is none: a device writes only its own log, under the sync lock, and
 * each pairing slot is written once by one side.
 */
export async function publishNew(tmp: string, target: string, linker: (from: string, to: string) => Promise<void> = link): Promise<void> {
  try {
    await linker(tmp, target);
    await unlink(tmp);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST" || !NO_HARDLINK.has(code)) throw err;
  }
  if (await lstat(target).then(() => true, () => false)) throw Object.assign(new Error(`${target} already exists`), { code: "EEXIST" });
  await rename(tmp, target);
}

// Node's mkdir({recursive}) never returns on a parent that reports ENOENT for
// every create (e.g. /proc/no-such/hub: the kernel refuses new entries there).
// Walk up ourselves, one level at a time, so a dead path is a plain error.
async function ensureDir(dir: string): Promise<void> {
  try { await ensureDirWalk(dir, 0); } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw Object.assign(new Error(`hub folder ${dir} is not usable: ${e.code ?? "error"} ${e.message.replace(/^[A-Z]+: /, "")}`), { code: e.code });
  }
}
async function ensureDirWalk(dir: string, depth: number): Promise<void> {
  try { await mkdir(dir, { mode: 0o700 }); return; } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return;
    if (code !== "ENOENT") throw err;
  }
  const parent = dirname(dir);
  if (parent === dir || depth > 64) throw Object.assign(new Error(`hub folder ${dir} cannot be created`), { code: "ENOENT" });
  await ensureDirWalk(parent, depth + 1);
  try { await mkdir(dir, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
}

export class FolderHub implements SyncHub {
  readonly address: string;
  readonly root: string;

  constructor(path: string) {
    this.root = resolve(path);
    this.address = `folder:${this.root}`;
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    refuseOversizedBlob(blob);
    const target = join(this.root, device, `${seq}.ogr`);
    await refuseLink(dirname(target));
    await ensureDir(dirname(target));
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await writeFile(tmp, blob, { flag: "wx", mode: 0o600 });
      // A hard link publishes the complete temp file without replacing an
      // existing sequence. A killed writer leaves either temp-only or complete.
      await publishNew(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new Error(`record ${device}/${seq} already exists`);
      throw err;
    }
  }

  async heads(): Promise<Record<string, number>> {
    const heads: Record<string, number> = {};
    const dirs = await readdir(this.root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    for (const dir of dirs) {
      if (!dir.isDirectory() || !/^[a-f0-9]{8}$/.test(dir.name)) continue;
      const files = await readdir(join(this.root, dir.name), { withFileTypes: true });
      // Only real files count; a symlinked N.ogr is skipped (30.09 review 3, hub 3).
      const seqs = files.filter((f) => f.isFile()).map((f) => /^(\d+)\.ogr$/.exec(f.name)?.[1]).filter((v): v is string => v !== undefined).map(Number);
      if (seqs.length) heads[dir.name] = Math.max(...seqs);
    }
    return heads;
  }

  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    validDevice(device);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("invalid record cursor");
    const dir = join(this.root, device);
    // A symlinked device directory is never followed (30.09 review 3, hub 3).
    const stat = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!stat?.isDirectory()) return [];
    const files = await readdir(dir, { withFileTypes: true });
    const seqs = files.filter((f) => f.isFile()).map((f) => /^(\d+)\.ogr$/.exec(f.name)?.[1]).filter((v): v is string => v !== undefined)
      .map(Number).filter((seq) => seq > afterSeq).sort((a, b) => a - b);
    const out: HubRecord[] = [];
    for (const seq of seqs) {
      const path = join(dir, `${seq}.ogr`);
      const one = await lstat(path).catch(() => null);
      if (!one?.isFile() || one.size > MAX_BLOB_BYTES) continue; // link, vanished, or oversized (hub 3, 6)
      out.push({ seq, blob: await readFile(path) });
    }
    return out;
  }

  async list(device: string): Promise<number[]> {
    validDevice(device);
    // withFileTypes + isFile: a symlinked or directory entry named N.ogr is not a record.
    const entries = await readdir(join(this.root, device), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    return entries.filter((e) => e.isFile()).map((e) => /^(\d+)\.ogr$/.exec(e.name)?.[1]).filter((v): v is string => v !== undefined)
      .map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  }

  async purge(device: string): Promise<void> {
    validDevice(device);
    const dir = join(this.root, device);
    await refuseLink(dir);
    const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    // Only this hub's own file kinds; anything else in the directory is not ours to remove.
    for (const e of entries) if (e.isFile() && /^\d+\.ogr(\.tmp-.*)?$/.test(e.name)) await unlink(join(dir, e.name));
    await rmdir(dir).catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err; });
  }

  async pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> {
    validMailbox(token, name);
    const target = join(this.root, ".pair", token, `${name}.json`);
    await refuseLink(join(this.root, ".pair"));
    await refuseLink(dirname(target));
    await ensureDir(dirname(target));
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await writeFile(tmp, blob, { flag: "wx", mode: 0o600 });
      // Same publication as put(): the peer polls this path and stops at the
      // first read, so it must never see a half-written message (02.10 flake).
      await publishNew(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`pairing ${name} already exists`);
      throw err;
    }
  }

  async pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> {
    validMailbox(token, name);
    return readFile(join(this.root, ".pair", token, `${name}.json`)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox, "offer");
    const dir = join(this.root, ".pair", mailbox);
    await refuseLink(dir);
    for (const name of ["offer", "request", "response"]) {
      await unlink(join(dir, `${name}.json`)).catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; });
    }
    await rmdir(dir).catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; });
  }
}

export type SshExecutor = (argv: string[], input?: Buffer) => Promise<{ code: number; stdout: Buffer; stderr?: Buffer }>;

const realSsh: SshExecutor = (argv, input) => new Promise((done, reject) => {
  const child = execFile(argv[0]!, argv.slice(1), { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err && typeof (err as { code?: unknown }).code !== "number") return reject(err);
    done({ code: typeof (err as { code?: unknown } | null)?.code === "number" ? (err as { code: number }).code : 0, stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0) });
  });
  if (input) child.stdin?.end(input); else child.stdin?.end();
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export class SshHub implements SyncHub {
  readonly address: string;
  private readonly base: string[];
  readonly host: string;
  readonly path: string;
  private readonly execute: SshExecutor;

  constructor(host: string, path: string, execute: SshExecutor = realSsh) {
    if (!/^[A-Za-z0-9._@:-]+$/.test(host) || host.startsWith("-")) throw new Error("invalid SSH host");
    if (!path.startsWith("/")) throw new Error("SSH hub path must be absolute");
    this.address = `ssh://${host}${path}`;
    this.host = host;
    this.path = path;
    this.execute = execute;
    this.base = ["ssh", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-a", "-x", "--", host];
    // Each remote command starts with a `: <name>;` label (a no-op the shell
    // ignores) so a test executor can tell commands apart. A bare `put;` ran as
    // a program: "command not found" on every call (live, 03.10), and a host
    // with such a program would hand it the record on stdin.
  }

  private async run(command: string, input?: Buffer): Promise<Buffer> {
    const result = await this.execute([...this.base, command], input);
    if (result.code !== 0) throw new Error(`SSH hub command failed (${result.code})`);
    return result.stdout;
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    refuseOversizedBlob(blob);
    const dir = `${this.path}/${device}`;
    const target = `${dir}/${seq}.ogr`;
    // Temp file + ln: a killed writer never leaves a torn final, and ln still
    // refuses an existing one (30.09 review 3, hub 4).
    const command = `: put; d=${shellQuote(dir)}; f=${shellQuote(target)}; umask 077; mkdir -p -- "$d" && (t="$f.tmp-$$"; trap 'rm -f -- "$t"' EXIT; cat > "$t" && ln -- "$t" "$f")`;
    try { await this.run(command, blob); } catch (err) { throw new Error(`record ${device}/${seq} already exists or SSH put failed`, { cause: err }); }
  }

  async heads(): Promise<Record<string, number>> {
    const root = shellQuote(this.path);
    const out = await this.run(`: heads; r=${root}; if [ ! -d "$r" ]; then printf '{}'; exit; fi; find "$r" -mindepth 2 -maxdepth 2 -type f -name '*.ogr' -print | awk -F/ '{d=$(NF-1); n=$NF; sub(/\\.ogr$/, "", n); if (n+0>h[d]) h[d]=n+0} END {printf "{"; s=""; for (d in h) {printf "%s\\\"%s\\\":%d",s,d,h[d];s=","} printf "}"}'`);
    const parsed = JSON.parse(out.toString("utf8") || "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter(([d, n]) => /^[a-f0-9]{8}$/.test(d) && Number.isSafeInteger(n) && Number(n) > 0).map(([d, n]) => [d, Number(n)]));
  }

  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    validDevice(device);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("invalid record cursor");
    const dir = `${this.path}/${device}`;
    // Oversized files are skipped remotely and dropped again after decoding (30.09 review 3, hub 6).
    const out = await this.run(`: get; d=${shellQuote(dir)}; a=${afterSeq}; if [ ! -d "$d" ]; then exit; fi; for f in "$d"/*.ogr; do [ -f "$f" ] || continue; n=\${f##*/}; n=\${n%.ogr}; [ "$n" -gt "$a" ] || continue; [ "$(wc -c < "$f")" -le ${MAX_BLOB_BYTES} ] || continue; printf '%s ' "$n"; base64 < "$f" | tr -d '\\n'; printf '\\n'; done`);
    return out.toString("utf8").split(/\r?\n/).filter(Boolean).map((line) => {
      const match = /^(\d+) ([A-Za-z0-9+/=]+)$/.exec(line);
      if (!match) throw new Error("malformed SSH hub response");
      return { seq: Number(match[1]), blob: Buffer.from(match[2]!, "base64") };
    }).filter((r) => r.seq > afterSeq && r.blob.length <= MAX_BLOB_BYTES).sort((a, b) => a.seq - b.seq);
  }

  async list(device: string): Promise<number[]> {
    validDevice(device);
    const dir = `${this.path}/${device}`;
    const out = await this.run(`: list; d=${shellQuote(dir)}; if [ ! -d "$d" ]; then exit; fi; for f in "$d"/*.ogr; do [ -f "$f" ] && [ ! -L "$f" ] || continue; printf '%s\\n' "\${f##*/}"; done`);
    return out.toString("utf8").split(/\r?\n/).map((line) => /^(\d+)\.ogr$/.exec(line)?.[1]).filter((v): v is string => v !== undefined)
      .map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  }

  async purge(device: string): Promise<void> {
    validDevice(device);
    const dir = shellQuote(`${this.path}/${device}`);
    await this.run(`: purge; d=${dir}; [ -d "$d" ] && [ ! -L "$d" ] || exit 0; rm -f -- "$d"/*.ogr; rmdir -- "$d" 2>/dev/null; exit 0`);
  }

  async pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> {
    validMailbox(token, name);
    const dir = `${this.path}/.pair/${token}`;
    const file = `${dir}/${name}.json`;
    await this.run(`: pair-put; d=${shellQuote(dir)}; f=${shellQuote(file)}; umask 077; mkdir -p -- "$d" && (t="$f.tmp-$$"; trap 'rm -f -- "$t"' EXIT; cat > "$t" && ln -- "$t" "$f")`, blob);
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox, "offer");
    const dir = `${this.path}/.pair/${mailbox}`;
    await this.run(`: pair-clear; d=${shellQuote(dir)}; rm -f -- "$d/offer.json" "$d/request.json" "$d/response.json"; rmdir -- "$d" 2>/dev/null; exit 0`);
  }

  async pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> {
    validMailbox(token, name);
    const file = `${this.path}/.pair/${token}/${name}.json`;
    const result = await this.execute([...this.base, `: pair-get; f=${shellQuote(file)}; [ -f "$f" ] || exit 44; cat -- "$f"`]);
    if (result.code === 44) return null;
    if (result.code !== 0) throw new Error(`SSH hub command failed (${result.code})`);
    return result.stdout;
  }
}

/** `options.home`: whose device identity signs requests to a server hub (default OPENGATE_HOME). */
export function hubFromAddress(address: string, sshExecutor?: SshExecutor, options: { home?: string } = {}): SyncHub {
  if (address.startsWith("folder:")) return new FolderHub(address.slice("folder:".length));
  if (address.startsWith("http://") || address.startsWith("https://")) return new HttpHub(address, { home: options.home });
  if (address.startsWith("ssh://")) {
    const url = new URL(address);
    if (url.username || url.password || url.port || url.search || url.hash) throw new Error("SSH hub address supports only ssh://host/absolute/path");
    return new SshHub(url.hostname, decodeURIComponent(url.pathname), sshExecutor);
  }
  if (address.startsWith("webdav://") || address.startsWith("webdavs://")) return new WebDavHub(address);
  if (address.startsWith("s3://")) return new S3Hub(address);
  if (address.startsWith("git:")) return new GitHub(address.slice("git:".length), options.home ?? opengateHome());
  throw new Error(`unsupported sync hub: ${address}`);
}
