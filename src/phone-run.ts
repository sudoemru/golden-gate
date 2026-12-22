/**
 * "Onayla ve çalıştır" — approve from the phone AND run the approved shell command once, here (H3).
 *
 * A Hermes ask never waits: the call is blocked, the operator approves later, and the agent has to retry the IDENTICAL
 * call inside the use window. When the agent moved on, or cannot reproduce a command it only kept a 120-character
 * summary of, the approval is wasted ("approved but never ran"). With the exact call sealed (sealed-resume.ts, on by
 * default for Hermes) the operator can instead let the gate's own chat loop run it.
 *
 * What it must not become is a wider approval, so every bound of the ordinary approval stays, and a few are added:
 *
 *  - the button is signed with the same MAC as every approval button, over nonce + command hash + expiry + `approve:run`
 *    (approval-sign.ts `signRun`); only the chat loop reads it, after the chat-id / user allow-list checks;
 *  - it is offered only for a SHELL command of a HERMES ask whose exact call is sealed, never for a team ask (a parked
 *    Claude Code / Codex ask keeps `opengate sealed run`: only the Hermes gate path tells the agent "already run");
 *  - the approval it writes is the ordinary `ApprovalDecision`; the run SPENDS it through the same
 *    `ApprovalDeferredConsumed` receipt the agent's retry uses (earliest receipt wins), so the call runs by the retry OR
 *    here, never both; the sealed input is re-fingerprinted against the approved fingerprint before anything runs;
 *  - the command is judged again by today's HOME policy: a rule that became a deny since the ask stops the run, and an
 *    operator halt stops it too;
 *  - the child gets no Golden Gate secret (child-env.ts), has a deadline, and its output never leaves the machine: the
 *    chat hears the exit code, the duration and the byte count; the output itself is kept in
 *    `<home>/resume/<id>.out` (0600, swept with the seals);
 *  - the agent hears about it once: its next identical call is refused with "already run from the phone, exit N"
 *    (deferred-approval.ts `phoneRun`) instead of silently becoming a second ask for a command that already ran.
 *
 * `approvals.phoneRun: false` in the home policy removes the button.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { HERMES_TOOLS } from "./adapters.ts";
import { policySecretNames, thirdPartyEnv } from "./child-env.ts";
import { activeHalt } from "./halt.ts";
import type { Ledger } from "./ledger.ts";
import { decide, type Policy } from "./policy.ts";
import { hasSeal, redeemApproved } from "./sealed-resume.ts";

/** How long a command started from the phone may run before it is stopped. */
export const PHONE_RUN_TIMEOUT_MS = 10 * 60_000;
/** At most this much output is kept on disk; the rest is counted, not stored. */
export const PHONE_RUN_MAX_OUT = 1024 * 1024;

export const isShellTool = (toolName: string): boolean => (HERMES_TOOLS[toolName] ?? toolName) === "Bash";

/** `approvals.phoneRun` (home policy, default on): only the literal `false` removes the button. */
export function phoneRunEnabled(policy: { approvals?: { phoneRun?: boolean } } | undefined): boolean {
  return policy?.approvals?.phoneRun !== false;
}

/** May the card of this request carry "Onayla ve çalıştır"? A Hermes ask, a shell command, not a team ask, exact call sealed. */
export function runOffered(home: string, policy: { approvals?: { phoneRun?: boolean } } | undefined, n: { nonce: string; toolName: string; harness: string | undefined; team?: boolean | undefined }): boolean {
  return phoneRunEnabled(policy) && !n.team && n.harness === "hermes" && isShellTool(n.toolName) && hasSeal(home, n.nonce);
}

/**
 * The same question answered from the LEDGER's own record of the request (never from what a caller says about it): the
 * request must be a deferred Hermes ask that a local approval can release. A team-routed ask that only the team's verdict
 * releases (`teamOnly`) and a teammate's mirrored ask are never run from the phone — the tap would otherwise go around the quorum.
 */
export function runOfferedFor(ledger: Ledger, home: string, policy: { approvals?: { phoneRun?: boolean } } | undefined, nonce: string, now = Date.now()): boolean {
  try {
    const since = new Date(now - 61 * 60_000).toISOString();
    const rows = ledger.database.prepare("SELECT payload FROM events WHERE ts >= ? AND event_type = 'ApprovalRequested' AND payload LIKE ? ORDER BY id DESC").all(since, `%${nonce}%`) as Array<{ payload: string | null }>;
    for (const r of rows) {
      let p: Record<string, unknown>;
      try { p = JSON.parse(r.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
      if (p.nonce !== nonce) continue;
      if (p.deferred !== true || typeof p.fingerprint !== "string" || p.teamOnly === true || p.team === true) return false;
      return runOffered(home, policy, { nonce, toolName: String(p.toolName ?? ""), harness: typeof p.harness === "string" ? p.harness : undefined });
    }
    return false;
  } catch { return false; }
}

export type RunOutcome = { code: number | null; timedOut: boolean; ms: number; bytes: number; outPath: string | null; error?: string };
export type Exec = (a: { command: string; cwd: string | null; env: Record<string, string | undefined>; timeoutMs: number; outPath: string }) => Promise<{ code: number | null; timedOut: boolean; bytes: number; error?: string }>;

/** bash -c, output to a 0600 file (capped), a deadline, no stdin. Never throws. */
export const shellExec: Exec = (a) => new Promise((done) => {
  let fd: number | null = null, bytes = 0, timedOut = false, settled = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (code: number | null, error?: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (fd !== null) { try { closeSync(fd); } catch { /* already closed */ } }
    done({ code, timedOut, bytes, ...(error ? { error } : {}) });
  };
  try {
    fd = openSync(a.outPath, "w", 0o600);
    const child = spawn("bash", ["-c", a.command], { ...(a.cwd ? { cwd: a.cwd } : {}), env: a.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    const keep = (chunk: Buffer): void => {
      const room = PHONE_RUN_MAX_OUT - Math.min(bytes, PHONE_RUN_MAX_OUT);
      if (room > 0 && fd !== null) { try { writeSync(fd, chunk.subarray(0, room)); } catch { /* disk full: keep counting */ } }
      bytes += chunk.length;
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 5_000).unref();
    }, a.timeoutMs);
    child.on("error", (e) => finish(null, e.message.slice(0, 200)));
    child.on("close", (code) => finish(code));
  } catch (e) {
    finish(null, e instanceof Error ? e.message.slice(0, 200) : "could not start");
  }
});

export type PhoneRun =
  | { ok: true; nonce: string; done: Promise<RunOutcome> }
  | { ok: false; reason: string; message: string };

/**
 * Spend the (already written) approval of request `nonce` and start its sealed shell command. Returns as soon as the
 * command is started (or refused); `done` resolves when it ends. Receipts: `ApprovalRunStarted`, `ApprovalRunFinished`
 * (exit, duration, bytes — never output), `ApprovalRunRefused` (why). Never throws.
 */
export function approveAndRun(a: { ledger: Ledger; home: string; nonce: string; policy: Policy; useMs: number; now?: number; exec?: Exec; timeoutMs?: number; env?: Record<string, string | undefined> }): PhoneRun {
  const note = (eventType: string, payload: Record<string, unknown>): void => {
    try { a.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType, payload: { nonce: a.nonce, via: "telegram", ...payload } }); } catch { /* a receipt never changes the outcome */ }
  };
  const refuse = (reason: string, message: string): PhoneRun => { note("ApprovalRunRefused", { why: reason }); return { ok: false, reason, message }; };
  try {
    if (activeHalt(a.home, a.now ?? Date.now())) return refuse("halted", "the gate is halted — nothing runs; the approval was not spent");
    const r = redeemApproved(a.ledger, a.home, a.nonce, { useMs: a.useMs, via: "phone-run", ...(a.now !== undefined ? { now: a.now } : {}) });
    if (!r.ok) return refuse(r.reason, r.message);
    if (r.harness !== "hermes") return refuse("not-hermes", "only a Hermes ask is run from the phone; the approval is spent — use `opengate sealed run` for other harnesses");
    const command = r.toolInput && typeof r.toolInput === "object" ? (r.toolInput as Record<string, unknown>).command : undefined;
    if (!isShellTool(r.toolName) || typeof command !== "string" || !command.trim()) return refuse("not-shell", "the approved call is not a shell command, so it was not run here; the approval is spent — the agent has to ask again");
    // Judged again with today's policy: what was an ask when it was asked may have become a deny since.
    let action: string;
    try { action = decide(a.policy, "Bash", r.toolInput, undefined, undefined, undefined, a.now ?? Date.now()).action; } catch { action = "deny"; }
    if (action === "deny") return refuse("policy-denies", "today's policy denies this command, so it was not run; the approval is spent");
    mkdirSync(join(a.home, "resume"), { recursive: true, mode: 0o700 });
    const outPath = join(a.home, "resume", `${a.nonce}.out`);
    const t0 = Date.now();
    note("ApprovalRunStarted", { toolName: r.toolName });
    const done = (a.exec ?? shellExec)({ command, cwd: r.cwd, env: thirdPartyEnv(a.env ?? process.env, policySecretNames(a.policy)), timeoutMs: a.timeoutMs ?? PHONE_RUN_TIMEOUT_MS, outPath })
      .catch((e: unknown) => ({ code: null, timedOut: false, bytes: 0, error: e instanceof Error ? e.message.slice(0, 200) : "failed" }))
      .then((x): RunOutcome => {
        const out: RunOutcome = { code: x.code, timedOut: x.timedOut, ms: Date.now() - t0, bytes: x.bytes, outPath, ...(x.error ? { error: x.error } : {}) };
        note("ApprovalRunFinished", { exit: out.code, timedOut: out.timedOut, ms: out.ms, bytes: out.bytes, ...(out.error ? { error: true } : {}) });
        return out;
      });
    return { ok: true, nonce: a.nonce, done };
  } catch {
    return refuse("error", "the run could not be started");
  }
}

/** One chat line for the end of a run: exit, duration, how much output and where it is kept. Never the output itself. */
export function runLine(id8: string, o: RunOutcome): string {
  const secs = o.ms >= 10_000 ? `${Math.round(o.ms / 1000)} s` : `${(o.ms / 1000).toFixed(1)} s`;
  const head = o.error ? `⚠ ${id8} başlatılamadı` : o.timedOut ? `⏱ ${id8} süre aşımıyla durduruldu` : o.code === 0 ? `✅ ${id8} çalıştı: exit 0` : `⚠ ${id8} çalıştı: exit ${o.code ?? "?"}`;
  return `${head} · ${secs} · çıktı ${o.bytes} bayt${o.bytes && o.outPath ? ` (bu makinede: ${o.outPath}, 2 saat)` : ""}. Ajan aynı çağrıyı tekrar denerse bir kez "telefondan çalıştırıldı" yanıtını alır.`;
}
