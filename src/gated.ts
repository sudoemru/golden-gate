/**
 * `opengate gated serve` — the warm decision daemon (ADR-032). Opt-in: nothing starts it but `opengate gated start`.
 *
 * It runs the SAME code the cold path runs (`decideGate` from gate-cmd.ts, `cmdHook` from hook-cmd.ts) inside one
 * long-lived process, so Node's start-up, the module graph and the regex compilation are paid once. It adds no
 * decision logic of its own; everything below is about WHEN it is allowed to answer.
 *
 *  - It answers only a request that proves the same build, home, HOME, policy bytes (home + project) and ledger file
 *    as the daemon sees; anything else is handed back as `fallback` and the client runs the cold path.
 *  - It never asks anyone: an `ask` is refused (AskRefused) before any approver, session code or deferred request is
 *    touched, and the cold path puts the question. It does not serve policies with counters, rates or an enforcing judge,
 *    whose reservations/receipts would otherwise be written before the question and again by the cold path. A SHADOW
 *    judge is served: nothing is asked during the decision, the redacted state is queued after the receipt.
 *  - Halt, policy and project policy are re-read from disk on EVERY request (decideGate does exactly what the cold
 *    process does), and a changed policy file leaves its PolicyChanged receipt as before. Nothing is cached across
 *    requests but code and compiled regexes.
 *  - Receipts are written HERE, by the same Ledger class and the same single `BEGIN IMMEDIATE` transaction, with the
 *    same synchronous=FULL fsync as the cold path. One writer code path means the hash chain and the fsync contract
 *    cannot drift; SQLite's own lock serialises this process against cold-path writers. (Writing from the client
 *    instead would need the whole ledger + SQLite in the thin entry, which is most of what the daemon exists to avoid.)
 *  - Requests run one at a time: a request borrows the process environment and cwd of the client (that is what the
 *    cold process would have had), which is only safe single-file.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { DecideGuard, clampDeadline } from "./decide-guard.ts";
import { AskRefused } from "./gate.ts";
import { decideGate } from "./gate-cmd.ts";
import { cmdHook, sink } from "./hook-cmd.ts";
import { Ledger } from "./ledger.ts";
import { loadPolicy, loadProjectPolicy, readsCounters } from "./policy.ts";
import type { Policy } from "./policy.ts";
import {
  MAX_FRAME, PROTO, buildId, homeOf, ledgerIdOf, macOf, macOk, newToken, pidPathOf, policyShas, privateProblem, readToken, roundTrip, runDirOf, sockPathOf, tokenPathOf,
} from "./gated-proto.ts";

type Req = Record<string, unknown>;
type Reply = Record<string, unknown>;

export type Stats = { served: { gate: number; hook: number }; fallback: Record<string, number>; rejected: number; serviceMs: { gate: number[]; hook: number[] } };

/**
 * A policy whose evaluation writes (budget counters, rate reservations) or phones an ENFORCING judge before an ask: not
 * served warm. A shadow judge is served: an allowed call only queues its redacted state after the receipt
 * (judge-shadow-queue.ts), and an ask is handed to the cold path before the judge is consulted.
 */
export function statefulPolicy(p: Policy | null): string | null {
  if (!p) return null;
  if (p.judge && p.judge.mode !== "shadow") return "judge";
  if (readsCounters(p)) return "counters";
  if (p.agentBudgets?.length) return "agent-budgets";
  if ((p.rules ?? []).some((r) => r.rate)) return "rates";
  return null;
}

const strEnv = (v: unknown): Record<string, string> | null => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) { if (typeof x !== "string") return null; out[k] = x; }
  return out;
};

/** Runs `fn` with the client's environment and cwd, then puts ours back. Only ever called from the single request queue. */
async function withClientProcess<T>(env: Record<string, string>, cwd: string, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env } as Record<string, string>;
  const savedCwd = process.cwd();
  const swap = (to: Record<string, string>): void => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    for (const [k, v] of Object.entries(to)) process.env[k] = v;
  };
  try {
    swap(env);
    process.chdir(cwd);
    return await fn();
  } finally {
    swap(saved);
    try { process.chdir(savedCwd); } catch { /* the daemon's own cwd vanished: harmless, every request chdirs */ }
  }
}

export class Gated {
  readonly home = homeOf();
  readonly homeVar = process.env.HOME ?? "";
  readonly build = buildId();
  readonly started = new Date().toISOString();
  readonly stats: Stats = { served: { gate: 0, hook: 0 }, fallback: {}, rejected: 0, serviceMs: { gate: [], hook: [] } };
  private readonly guards = new Map<number, DecideGuard>();

  private guardFor(ms: number): DecideGuard {
    let g = this.guards.get(ms);
    if (!g) { g = new DecideGuard({ deadlineMs: ms }); this.guards.set(ms, g); if (this.guards.size > 4) { const [k, old] = this.guards.entries().next().value!; this.guards.delete(k); void old.close(); } }
    return g;
  }

  async closeGuards(): Promise<void> { await Promise.all([...this.guards.values()].map((g) => g.close())); this.guards.clear(); }

  /** Service time (receive -> verdict) of the last 200 served requests, for `status`; a diagnostic, not a promise. */
  private note(kind: "gate" | "hook", t0: number): void {
    const a = this.stats.serviceMs[kind];
    a.push(Math.round((performance.now() - t0) * 10) / 10);
    if (a.length > 200) a.shift();
  }

  private fb(req: Req, reason: string): Reply {
    this.stats.fallback[reason] = (this.stats.fallback[reason] ?? 0) + 1;
    return { nonce: req.nonce, build: this.build, fallback: reason };
  }

  /** One request → one reply. Pure policy of "may I answer", then the shared decision code. */
  async handle(req: Req): Promise<Reply> {
    const nonce = req.nonce;
    if (req.v !== PROTO) return this.fb(req, "protocol version");
    if (req.kind === "ping") {
      let lastId: number | null = null;
      try { const l = new Ledger(); lastId = l.lastId(); l.close(); } catch { /* status shows null */ }
      return { nonce, build: this.build, pong: true, pid: process.pid, home: this.home, started: this.started, stats: this.stats, ledgerLastId: lastId, ledgerId: ledgerIdOf(this.home), stale: buildId() !== this.build };
    }
    if (req.kind !== "gate" && req.kind !== "hook") return this.fb(req, "unknown request");
    if (req.build !== this.build) return this.fb(req, "version skew");
    const env = strEnv(req.env);
    const argv = Array.isArray(req.argv) && req.argv.every((a) => typeof a === "string") ? (req.argv as string[]) : null;
    const { raw, cwd } = req;
    if (!env || !argv || typeof raw !== "string" || typeof cwd !== "string" || argv[0] !== req.kind) return this.fb(req, "malformed request");
    if (req.home !== this.home || homeOf(env) !== this.home) return this.fb(req, "different home");
    if ((env.HOME ?? "") !== this.homeVar) return this.fb(req, "different HOME");
    if (!existsSync(cwd)) return this.fb(req, "cwd not found");
    // The client hashed these bytes; the daemon must be looking at the same ones, before AND after it parses them.
    const same = (): boolean => { const s = policyShas(this.home, cwd); return s.policySha === req.policySha && s.projectSha === req.projectSha; };
    if (!same()) return this.fb(req, "policy changed");
    if (req.ledgerId !== ledgerIdOf(this.home)) return this.fb(req, "ledger replaced");
    const echo = { nonce, build: this.build, home: this.home, policySha: req.policySha, projectSha: req.projectSha };

    const t0 = performance.now();
    return withClientProcess(env, cwd, async (): Promise<Reply> => {
      if (req.kind === "hook") {
        if (argv.includes("--help") || argv.includes("-h")) return this.fb(req, "help");
        let out = "";
        const prev = sink.write;
        sink.write = (s: string) => { out += s; };
        try { await cmdHook(argv, raw, { startedAt: t0 }); } finally { sink.write = prev; }
        this.stats.served.hook++;
        this.note("hook", t0);
        return { ...echo, stdout: out, stderr: "", exitCode: 0 };
      }
      if (argv[1] === "replay" || argv.includes("--report")) return this.fb(req, "not a decision");
      const policy = loadPolicy();
      const project = loadProjectPolicy();
      if (!same()) return this.fb(req, "policy changed");
      const stateful = statefulPolicy(policy) ?? statefulPolicy(project);
      if (stateful) return this.fb(req, `policy uses ${stateful}`);
      try {
        // The clock starts when the request arrived: a daemon's process uptime is not what this call cost.
        const out = await decideGate(argv, { raw, guard: this.guardFor(clampDeadline(process.env.OPENGATE_DECIDE_DEADLINE_MS)), refuseAsk: true, warmSince: t0 });
        this.stats.served.gate++;
        this.note("gate", t0);
        return { ...echo, stdout: out.stdout, stderr: out.stderr ?? "", exitCode: out.exitCode };
      } catch (err) {
        if (err instanceof AskRefused) return this.fb(req, "ask goes to the approver");
        throw err;
      }
    });
  }
}

/** Reads one frame, authenticates it, runs `onReq` (serialised by the caller) and writes the authenticated reply. */
function serveSocket(sock: Socket, token: string, enqueue: (job: () => Promise<void>) => void, gated: Gated, onStop: () => void): void {
  let buf = "";
  let got = false;
  sock.setEncoding("utf8");
  sock.setTimeout(3000, () => sock.destroy());
  sock.on("error", () => sock.destroy());
  sock.on("data", (chunk: string) => {
    if (got) return;
    buf += chunk;
    if (buf.length > MAX_FRAME) { gated.stats.rejected++; return void sock.destroy(); }
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    got = true;
    let req: Req;
    try {
      const frame = JSON.parse(buf.slice(0, nl)) as { b?: unknown; m?: unknown };
      if (typeof frame.b !== "string" || !macOk(token, frame.b, frame.m)) { gated.stats.rejected++; return void sock.destroy(); }
      req = JSON.parse(frame.b) as Req;
    } catch { gated.stats.rejected++; return void sock.destroy(); }
    if (typeof req.nonce !== "string") { gated.stats.rejected++; return void sock.destroy(); }
    enqueue(async () => {
      // Let the event loop notice sockets whose client already left: promise jobs alone never reach the poll phase.
      await new Promise<void>((r) => setImmediate(r));
      // The client gave up while queued (its timeout is short): doing the work now would only write a second receipt.
      if (sock.destroyed) return;
      sock.setTimeout(0);
      let reply: Reply;
      try {
        reply = req.kind === "stop" ? { nonce: req.nonce, build: gated.build, stopping: true } : await gated.handle(req);
      } catch (err) {
        reply = { nonce: req.nonce, build: gated.build, fallback: `internal error: ${String((err as Error).message ?? err).slice(0, 120)}` };
      }
      const body = JSON.stringify(reply);
      if (!sock.destroyed) sock.end(JSON.stringify({ b: body, m: macOf(token, req.nonce + "." + body) }) + "\n");
      if (req.kind === "stop") onStop();
    });
  });
}

/** Foreground server. Throws (with a reason a human can act on) instead of starting in a state it cannot defend. */
export async function serve(): Promise<void> {
  if (process.platform === "win32" || process.getuid === undefined) throw new Error("the warm daemon needs unix sockets and uids (Linux/macOS)");
  const home = homeOf();
  const dir = runDirOf(home);
  const sock = sockPathOf(home);
  if (Buffer.byteLength(sock) > 100) throw new Error(`socket path too long for a unix socket (${Buffer.byteLength(sock)} > 100 bytes): ${sock}; use a shorter OPENGATE_HOME`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let bad = privateProblem(dir, "dir");
  if (bad && lstatSync(dir).uid === process.getuid() && lstatSync(dir).isDirectory()) { chmodSync(dir, 0o700); bad = privateProblem(dir, "dir"); }
  if (bad) throw new Error(`${dir}: ${bad}; refusing to run`);

  // A socket file is either a live daemon (leave it alone) or stale (ours: remove) or not ours (refuse).
  if (existsSync(sock) || isLink(sock)) {
    const old = readToken(home);
    if (old) {
      const alive = await roundTrip(home, old, { kind: "ping" }, 500);
      if ("reply" in alive) throw new Error(`already running (pid ${String(alive.reply.pid)})`);
    }
    const why = privateProblem(sock, "socket");
    if (why) throw new Error(`${sock}: ${why}; will not remove it`);
    unlinkSync(sock);
  }

  const token = newToken();
  const tmp = tokenPathOf(home) + `.${process.pid}`;
  writeFileSync(tmp, token + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, tokenPathOf(home));

  const gated = new Gated();
  let chain: Promise<void> = Promise.resolve();
  let queued = 0;
  const enqueue = (job: () => Promise<void>): void => {
    if (queued >= 64) return;
    queued++;
    chain = chain.then(job).catch(() => undefined).finally(() => { queued--; });
  };
  let server: Server;
  const shutdown = async (): Promise<void> => {
    setTimeout(() => process.exit(0), 3000).unref(); // a connection that will not end must not keep a stopped daemon alive
    await new Promise<void>((r) => server.close(() => r()));
    await chain;
    await gated.closeGuards();
    try { if (readFileSync(tokenPathOf(home), "utf8").trim() === token) { unlinkSync(tokenPathOf(home)); unlinkSync(pidPathOf(home)); } } catch { /* already gone */ }
    try { unlinkSync(sock); } catch { /* already gone */ }
    process.exit(0);
  };
  server = createServer((s) => serveSocket(s, token, enqueue, gated, () => void shutdown()));
  const old = process.umask(0o177);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(sock, () => resolve()); });
  process.umask(old);
  chmodSync(sock, 0o600);
  const sockBad = privateProblem(sock, "socket");
  if (sockBad) { server.close(); throw new Error(`${sock}: ${sockBad}`); }
  writeFileSync(pidPathOf(home), JSON.stringify({ pid: process.pid, build: gated.build, started: gated.started, home }) + "\n", { mode: 0o600 });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void shutdown());
  process.stdout.write(`opengate gated: listening on ${sock} (pid ${process.pid}, build ${gated.build})\n`);
}

function isLink(p: string): boolean { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }
