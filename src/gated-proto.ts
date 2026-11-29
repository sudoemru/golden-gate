/**
 * Warm decision daemon — the part both sides share, and the whole CLIENT side (ADR-032, opt-in).
 *
 * This file is loaded by the thin entry (cli.ts) on EVERY gate/hook call, so it imports only node built-ins.
 * Contract, in one line: the daemon may only make a call FASTER; any doubt about it — no socket, wrong owner, wrong
 * mode, bad MAC, garbage, timeout, version or policy mismatch, a daemon that says "not me" — returns null here and the
 * caller runs the ordinary in-process path. There is no code path in which "the daemon is unavailable" means "allow".
 *
 * Trust: Node exposes no SO_PEERCRED, so peers are not identified by the kernel. Instead (1) the run dir is 0700 and
 * the socket 0600 and BOTH ends check that dir, socket and token belong to our uid and carry no group/other bits;
 * (2) every request and every reply carries an HMAC-SHA256 under a random token that lives in a 0600 file next to the
 * socket — only a process that can read that file (same uid) can be served, and only the daemon that wrote it can answer.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function readStdinRaw(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export const PROTO = 1;
/** Bigger inputs (a 1 MB file write) are not worth a copy through a socket: cold path. */
export const MAX_FRAME = 8 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 150;

export type Kind = "gate" | "hook";
export type Served = { stdout: string; stderr: string; exitCode: number };
/** What the client got back: a verdict to replay, or the reason the cold path must run (tests and `status` read it). */
export type Attempt = { served: Served } | { cold: string };

export const homeOf = (env: Record<string, string | undefined> = process.env): string => env.OPENGATE_HOME ?? join(homedir(), ".opengate");
export const runDirOf = (home: string): string => join(home, "run");
export const sockPathOf = (home: string): string => join(runDirOf(home), "gate.sock");
export const tokenPathOf = (home: string): string => join(runDirOf(home), "gate.token");
export const pidPathOf = (home: string): string => join(runDirOf(home), "gated.json");

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");

/** sha256 of a file's bytes; "absent" / "unreadable" are values too (a policy that appears or breaks changes the sha). */
export function fileSha(path: string): string {
  try { return sha256(readFileSync(path)); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
}

/** Home policy + project policy, as the gate would pick them (policy.ts: the project file is ignored when it IS the home file). */
export function policyShas(home: string, cwd: string): { policySha: string; projectSha: string } {
  const homeFile = join(home, "policy.json");
  const projFile = join(cwd, ".opengate", "policy.json");
  return { policySha: fileSha(homeFile), projectSha: resolve(projFile) === resolve(homeFile) ? "same" : fileSha(projFile) };
}

/** dev:ino of the ledger file — changes when it is replaced, restored from a backup or deleted under a running daemon. */
export function ledgerIdOf(home: string): string {
  try { const s = lstatSync(join(home, "ledger.db")); return `${s.dev}:${s.ino}`; } catch { return "none"; }
}

const CORE = ["gate", "gate-cmd", "hook-cmd", "policy", "decide-guard", "ledger", "gated", "gated-proto"];
/**
 * What code is this? package version + size and ctime of the modules that make a verdict. ctime (not mtime: npm
 * normalises mtimes) moves whenever the files are rewritten, so an upgrade, a rebuild or an edit makes an already
 * running daemon a stranger: clients stop using it until it is restarted.
 */
export function buildId(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  let ver = "?";
  try { ver = (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string }).version ?? "?"; } catch { /* "?" never matches a daemon that knows */ }
  const parts = CORE.map((n) => { try { const s = statSync(join(here, n + ext)); return `${n}:${s.size}:${Math.round(s.ctimeMs)}`; } catch { return `${n}:?`; } });
  return `${ver}+${sha256(parts.join("|")).slice(0, 12)}`;
}

/** null when `path` is exactly what we expect: ours, not a link, no group/other access. */
export function privateProblem(path: string, want: "dir" | "socket" | "file"): string | null {
  let s;
  try { s = lstatSync(path); } catch { return `${want} missing`; }
  const uid = process.getuid?.();
  if (uid === undefined) return "no uid on this platform";
  if (s.isSymbolicLink()) return `${want} is a symlink`;
  const okType = want === "dir" ? s.isDirectory() : want === "socket" ? s.isSocket() : s.isFile();
  if (!okType) return `${want} has the wrong type`;
  if (s.uid !== uid) return `${want} belongs to uid ${s.uid}, not us`;
  if ((s.mode & 0o077) !== 0) return `${want} is accessible to group/other (mode ${(s.mode & 0o777).toString(8)})`;
  return null;
}

export const macOf = (token: string, text: string): string => createHmac("sha256", token).update(text).digest("hex");
export function macOk(token: string, text: string, mac: unknown): boolean {
  if (typeof mac !== "string" || mac.length !== 64) return false;
  const a = Buffer.from(macOf(token, text)); const b = Buffer.from(mac);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function readToken(home: string): string | null {
  try {
    if (privateProblem(runDirOf(home), "dir") || privateProblem(tokenPathOf(home), "file")) return null;
    const t = readFileSync(tokenPathOf(home), "utf8").trim();
    return /^[0-9a-f]{64}$/.test(t) ? t : null;
  } catch { return null; }
}

export const newToken = (): string => randomBytes(32).toString("hex");

/** Cheap presence test run BEFORE stdin is touched: no socket file, no daemon, no behaviour change at all. */
export function daemonPresent(env: Record<string, string | undefined> = process.env): boolean {
  if (env.OPENGATE_GATED === "0" || process.platform === "win32") return false;
  try { return lstatSync(sockPathOf(homeOf(env))).isSocket(); } catch { return false; }
}

export function timeoutMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.OPENGATE_GATED_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 20 && n <= 10_000 ? n : DEFAULT_TIMEOUT_MS;
}

/**
 * One authenticated round trip. Resolves to the parsed, MAC-checked reply body, or a reason string. Never rejects,
 * never outlives `ms`.
 */
export function roundTrip(home: string, token: string, body: Record<string, unknown>, ms: number): Promise<{ reply: Record<string, unknown> } | { err: string }> {
  return new Promise((done) => {
    let settled = false;
    let buf = "";
    const nonce = randomBytes(16).toString("hex");
    const text = JSON.stringify({ v: PROTO, ...body, nonce });
    if (text.length > MAX_FRAME) return done({ err: "request too large" });
    const sock = createConnection(sockPathOf(home));
    const finish = (r: { reply: Record<string, unknown> } | { err: string }): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); sock.destroy(); done(r);
    };
    const timer = setTimeout(() => finish({ err: `no answer within ${ms} ms` }), ms);
    sock.on("error", (e) => finish({ err: `socket: ${(e as NodeJS.ErrnoException).code ?? e.message}` }));
    sock.on("close", () => finish({ err: "closed without an answer" }));
    sock.on("connect", () => { sock.write(JSON.stringify({ b: text, m: macOf(token, text) }) + "\n"); });
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_FRAME) return finish({ err: "reply too large" });
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const frame = JSON.parse(buf.slice(0, nl)) as { b?: unknown; m?: unknown };
        if (typeof frame.b !== "string" || !macOk(token, nonce + "." + frame.b, frame.m)) return finish({ err: "reply failed authentication" });
        const reply = JSON.parse(frame.b) as Record<string, unknown>;
        if (reply.nonce !== nonce) return finish({ err: "reply for another request" });
        finish({ reply });
      } catch { finish({ err: "garbage reply" }); }
    });
  });
}

/**
 * The client half of `gate` / `hook`: ask the daemon, accept its answer only if it proves it is the right daemon
 * for exactly this build, home, policy and ledger. `{cold: why}` for everything else.
 */
export async function attempt(kind: Kind, argv: string[], raw: string, env: NodeJS.ProcessEnv = process.env): Promise<Attempt> {
  try {
    if (raw.length > MAX_FRAME / 2) return { cold: "input too large" };
    const home = homeOf(env);
    const problem = privateProblem(runDirOf(home), "dir") ?? privateProblem(sockPathOf(home), "socket");
    if (problem) return { cold: problem };
    const token = readToken(home);
    if (!token) return { cold: "no usable token" };
    const cwd = process.cwd();
    const build = buildId();
    const shas = policyShas(home, cwd);
    const ledgerId = ledgerIdOf(home);
    const got = await roundTrip(home, token, { kind, argv, raw, env, cwd, home, build, ledgerId, ...shas }, timeoutMs(env));
    if ("err" in got) return { cold: got.err };
    const r = got.reply;
    if (typeof r.fallback === "string") return { cold: `daemon: ${r.fallback}` };
    // The reply must vouch for the very things we sent; a daemon that served something else is not trusted.
    if (r.build !== build || r.policySha !== shas.policySha || r.projectSha !== shas.projectSha || r.home !== home) return { cold: "reply does not match this build/policy" };
    if (typeof r.stdout !== "string" || typeof r.stderr !== "string" || !Number.isInteger(r.exitCode) || (r.exitCode as number) < 0 || (r.exitCode as number) > 255) return { cold: "malformed reply" };
    return { served: { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode as number } };
  } catch (e) {
    return { cold: `client error: ${(e as Error).message}` };
  }
}
