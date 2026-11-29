/**
 * `opengate gated start|stop|status` — operator-facing control of the optional warm decision daemon (ADR-032).
 * Light on purpose (node built-ins + gated-proto): the daemon proper (gated.ts) is only loaded by `gated serve`.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { homeOf, pidPathOf, privateProblem, readToken, roundTrip, runDirOf, sockPathOf } from "./gated-proto.ts";

const USAGE = `usage: opengate gated start|stop|status
  start    start the warm decision daemon for this OPENGATE_HOME (opt-in; nothing else starts it)
  stop     ask it to exit (authenticated), then remove its socket
  status   running? build, requests served by kind, why requests fell back to the cold path
Gate/hook calls use it when it is running and fall back to the ordinary path on ANY doubt (docs/architecture.md ADR-032).
OPENGATE_GATED=0 makes a process ignore a running daemon; OPENGATE_GATED_TIMEOUT_MS (default 150) bounds one attempt.`;

type Ping = { reply: Record<string, unknown> } | { err: string };
async function ping(home: string, ms = 1500): Promise<Ping> {
  const token = readToken(home);
  if (!token) return { err: "no usable token" };
  return roundTrip(home, token, { kind: "ping" }, ms);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function cmdGated(argv: string[]): Promise<number> {
  const sub = argv[0];
  const home = homeOf();
  if (sub === "serve") { // internal: the foreground process `start` spawns
    const { serve } = await import("./gated.ts");
    try { await serve(); } catch (e) { process.stderr.write(`opengate gated: ${(e as Error).message}\n`); return 1; }
    return -1; // keeps running; the server owns the process now
  }
  if (sub === "start") {
    if (process.platform === "win32") { process.stderr.write("opengate gated: not available on Windows (unix sockets)\n"); return 1; }
    if (Buffer.byteLength(sockPathOf(home)) > 100) { process.stderr.write(`opengate gated: socket path too long for a unix socket (limit ~104 bytes): ${sockPathOf(home)}; use a shorter OPENGATE_HOME\n`); return 1; }
    const have = await ping(home);
    if ("reply" in have) { process.stdout.write(`already running (pid ${String(have.reply.pid)})\n`); return 0; }
    mkdirSync(runDirOf(home), { recursive: true, mode: 0o700 });
    const logPath = `${runDirOf(home)}/gated.log`;
    const log = openSync(logPath, "a", 0o600);
    // The daemon never talks to an approver, so it never gets their credentials.
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^OPENGATE_(TG|SMTP)_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "gated", "serve"], { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
    closeSync(log);
    // A loaded host can take many seconds just to load the daemon's modules; give up early only if the child is gone.
    for (let i = 0; i < 300; i++) {
      await sleep(100);
      if (child.exitCode !== null) break;
      const up = await ping(home);
      if ("reply" in up) { process.stdout.write(`started (pid ${String(up.reply.pid)}, socket ${sockPathOf(home)})\n`); return 0; }
    }
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    let tail = "";
    try { tail = readFileSync(logPath, "utf8").slice(-400); } catch { /* no log */ }
    process.stderr.write(`opengate gated: did not come up (the process exited or 30 s passed); see ${logPath}\n${tail}`);
    return 1;
  }
  if (sub === "stop") {
    const token = readToken(home);
    if (!token) {
      if (existsSync(sockPathOf(home))) process.stderr.write("socket present but no usable token; if no daemon runs, remove the stale run/ files by hand\n");
      else process.stdout.write("not running\n");
      return existsSync(sockPathOf(home)) ? 1 : 0;
    }
    const r = await roundTrip(home, token, { kind: "stop" }, 3000);
    if ("err" in r) {
      // Dead daemon, stale socket: nothing answers, so there is nothing to stop. Clean our own leftovers.
      if (!privateProblem(sockPathOf(home), "socket")) { try { unlinkSync(sockPathOf(home)); } catch { /* gone */ } }
      process.stdout.write(`not running (${r.err}); stale socket removed\n`);
      return 0;
    }
    for (let i = 0; i < 50 && existsSync(sockPathOf(home)); i++) await sleep(100);
    process.stdout.write(existsSync(sockPathOf(home)) ? "asked to stop; socket still present\n" : "stopped\n");
    return existsSync(sockPathOf(home)) ? 1 : 0;
  }
  if (sub === "status") {
    const r = await ping(home);
    if ("err" in r) {
      let pid = "";
      try { pid = ` (pid file says ${String((JSON.parse(readFileSync(pidPathOf(home), "utf8")) as { pid?: number }).pid)})`; } catch { /* none */ }
      process.stdout.write(`not running: ${r.err}${pid}\n`);
      return 3;
    }
    const x = r.reply;
    const st = x.stats as { served: { gate: number; hook: number }; fallback: Record<string, number>; rejected: number; serviceMs: { gate: number[]; hook: number[] } };
    const pct = (a: number[], q: number): string => { if (!a.length) return "-"; const b = [...a].sort((m, n) => m - n); return `${b[Math.min(b.length - 1, Math.ceil(q * b.length) - 1)]} ms`; };
    process.stdout.write([
      `running: pid ${String(x.pid)}, since ${String(x.started)}`,
      `build: ${String(x.build)}${x.stale ? "  (STALE: the code on disk changed; restart with stop + start — clients already ignore this daemon)" : ""}`,
      `socket: ${sockPathOf(home)}`,
      `served: gate ${st.served.gate}, hook ${st.served.hook}; rejected frames ${st.rejected}`,
      `service time in the daemon (last ${Math.max(st.serviceMs.gate.length, st.serviceMs.hook.length)}): gate p50 ${pct(st.serviceMs.gate, 0.5)} p95 ${pct(st.serviceMs.gate, 0.95)}; hook p50 ${pct(st.serviceMs.hook, 0.5)} p95 ${pct(st.serviceMs.hook, 0.95)}`,
      `handed to the cold path: ${Object.entries(st.fallback).map(([k, v]) => `${k} ×${v}`).join(", ") || "none"}`,
      `ledger: last id ${String(x.ledgerLastId)}`,
      "",
    ].join("\n"));
    return 0;
  }
  process.stdout.write(USAGE + "\n");
  return sub === undefined || sub === "help" || sub === "--help" ? 0 : 1;
}
