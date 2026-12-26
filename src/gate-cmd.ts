/**
 * `opengate gate` — the PreToolUse decision, as a module with a LEAN import graph.
 *
 * This runs before every tool call of every wired agent, so what it loads is paid per call
 * (docs/measurement.md §5.89). cli.ts statically imports ~140 modules; this file imports only what a
 * decision needs. Rare branches are dynamic imports that run when — and only when — the decision gets there:
 * the remote approvers (Telegram/SMTP/panel) are loaded by `prepareApprovers`, which gate.ts awaits just
 * before an ask would be put to them. Nothing here weakens a check; it changes WHEN code is loaded.
 *
 * Contract (unchanged, CLAUDE.md rule 1): any failure on this path is a DENY, never an allow.
 */
import { Ledger, opengateHome } from "./ledger.ts";
import { DecideGuard, clampDeadline, type PrestartedWorker } from "./decide-guard.ts";
import { AskRefused, runGate, type GateDeps } from "./gate.ts";
import { PhaseClock, phasesOf, type PhaseMap } from "./phase-clock.ts";
import type { GateOutput } from "./gate-io.ts";
import { buildOutput, buildCodexOutput, buildCursorOutput, buildHermesOutput, buildGeminiOutput, buildCopilotOutput, buildOpenclawOutput, buildAntigravityOutput, parseCursor, parseCopilot, parseAntigravity, parsePreToolUse, parseAliased } from "./gate-io.ts";
import { loadPolicy, loadProjectPolicy } from "./policy.ts";
import { observePolicy } from "./policy-timeline.ts";
import { knownSecretRef, secretRef } from "./vault.ts";
import { activeHalt } from "./halt.ts";
import { readScope } from "./engagement.ts";
import { chainApprover, lazyApprover, type Approver } from "./approver.ts";
import { SessionApprovalStore } from "./session-approval.ts";
import { DeferredApprovals, deferredWaitMs, deferredWindowsFor } from "./deferred-approval.ts";
import { parkedAsks, sealCall, sealSessionCall, takeSessionSeal } from "./sealed-resume.ts";
import { takeCheckpoint } from "./checkpoint.ts";
import { standingFor } from "./standing.ts";
import { loopGuardFor } from "./loop-guard.ts";
import { awayState } from "./away.ts";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { teamConfigFile } from "./team-policy-layer.ts";
import { hubMapFile } from "./team-hub-map.ts";
import { attributeHarness, logError, readStdin } from "./hook-cmd.ts";

type Approvers = {
  telegram: typeof import("./approver-telegram.ts");
  smtp: typeof import("./approver-smtp.ts");
  panel: typeof import("./approver-panel.ts");
  inbox: typeof import("./telegram-inbox.ts");
  health: typeof import("./approval-health.ts");
  channels: typeof import("./approval-channels.ts");
};

/** The cold path: read stdin (or take it from a caller that already did), decide, print. */
export async function runGateCommand(argv: string[], raw?: string, clock?: PhaseClock, prestarted?: PrestartedWorker): Promise<void> {
  const out = await decideGate(argv, { ...(raw === undefined ? {} : { raw }), ...(clock ? { clock } : {}), ...(prestarted ? { prestarted } : {}) });
  process.stdout.write(out.stdout);
  // Only Gemini's render sets this — its docs accept exit 2 + stderr text
  // alongside the stdout JSON, and both are sent since the docs allow both.
  if (out.stderr) process.stderr.write(out.stderr + "\n");
  if (out.exitCode !== 0) process.exit(out.exitCode);
}

/**
 * The decision itself, without touching stdout/exit, so the warm daemon (gated.ts) runs the SAME code as the cold path.
 * `guard`: a caller-owned DecideGuard (the daemon keeps its worker warm; never closed here). `refuseAsk`: the daemon
 * hands an `ask` back (AskRefused is rethrown, not turned into a deny) so the cold path can put the question properly.
 */
export async function decideGate(argv: string[], opts: { raw?: string; guard?: DecideGuard; refuseAsk?: boolean; warmSince?: number; clock?: PhaseClock; prestarted?: PrestartedWorker } = {}): Promise<GateOutput> {
  // Where the time goes (phase-clock.ts). The process entry hands over a clock that already holds boot/daemon/load;
  // without one (tests, the SDK) the default origin is process start, which is what `ms` always measured.
  // `warmSince` (the warm daemon): the instant the request arrived — a daemon's process uptime is not what the call cost.
  const clock = opts.clock ?? new PhaseClock(opts.warmSince ?? 0);
  const flag = (name: string): string | undefined => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  // Which wire format to speak. Wired by init as `gate --harness <name>`.
  const harness = flag("harness");
  const cursor = harness === "cursor";
  const hermes = harness === "hermes";
  const gemini = harness === "gemini";
  const copilot = harness === "copilot";
  const openclaw = harness === "openclaw";
  const antigravity = harness === "antigravity";
  const codex = harness === "codex";
  attributeHarness(harness, "claude-code");
  const io = codex
    // Same stdin as Claude Code; only `deny` is a reply Codex accepts.
    ? { parse: parsePreToolUse, render: buildCodexOutput }
    : cursor
    ? { parse: parseCursor, render: buildCursorOutput }
    : hermes
      ? { parse: parsePreToolUse, render: buildHermesOutput }
      : gemini
        // Gemini's BeforeTool stdin matches Claude Code's field names, so
        // parsing is unchanged — only the block JSON shape differs.
        ? { parse: parseAliased("gemini"), render: buildGeminiOutput }
        : copilot
          ? { parse: parseCopilot, render: buildCopilotOutput }
          : openclaw
            // OpenClaw's plugin already translates its own event into Claude
            // Code's wire shape before piping it to this process (see
            // wireOpenclaw) — only the render side is OpenClaw-specific.
            ? { parse: parseAliased("openclaw"), render: buildOpenclawOutput }
            : antigravity
              // toolCall{name,args} differs from Claude Code's field names
              // on both sides — see parseAntigravity/buildAntigravityOutput.
              ? { parse: parseAntigravity, render: buildAntigravityOutput }
              : undefined;
  let out: GateOutput;
  // Every pattern someone else wrote (user, project, timed or frozen-copy rules) runs in a worker under a
  // hard deadline (decide-guard.ts): a runaway regex is killed and the call is DENIED, instead of blocking
  // this process past the harness's fail-open timeout. The worker starts only when a job needs it; only
  // our own patterns on a small input are judged on this thread (inlineSafe).
  let guard: DecideGuard | undefined;
  let kick: (() => Promise<boolean>) | undefined;
  try {
    guard = opts.guard ?? new DecideGuard({ deadlineMs: clampDeadline(process.env.OPENGATE_DECIDE_DEADLINE_MS), ...(opts.prestarted ? { prestarted: opts.prestarted } : {}) });
    const raw = opts.raw ?? await readStdin();
    clock.lap("stdin");
    // The recorder is fail-open even here. Opening the ledger is a RECORDING
    // concern: if it throws — unwritable home, a locked database under
    // concurrent tool calls, a migration error — the decision must still be
    // made. Measured by a reviewer: sixteen concurrent gate invocations on a
    // fresh home produced one "database is locked", and with construction
    // inside the fail-closed catch that denied a plainly allowed call.
    let ledger: Ledger | undefined;
    try {
      ledger = new Ledger();
    } catch (err) {
      logError(err);
    }
    clock.lap("ledger_open");
    try {
      const policy = loadPolicy();
      // S-017: one stat per call; a policy file not seen before leaves a PolicyChanged receipt (fail-open).
      if (ledger) observePolicy(ledger, opengateHome(), Date.now(), { projectDir: process.cwd() });
      let projectPolicy = loadProjectPolicy();
      // Repo-policy contract hash (repo-policy-pin.ts, loaded only when the repo has a policy file): pinned on first sight; a change is not applied until accepted.
      let repoPolicyHeld: { reason: string } | null = null;
      if (projectPolicy) {
        const pin = (await import("./repo-policy-pin.ts")).gatePinStep(opengateHome(), process.cwd(), ledger);
        if (pin) { repoPolicyHeld = pin; projectPolicy = null; }
      }
      // Repo profile (repo-profile.ts, ADR-038): ask rules from an operator-accepted .opengate/profile.json; loaded only when the file exists.
      if (existsSync(join(process.cwd(), ".opengate", "profile.json"))) {
        const extra = (await import("./repo-profile.ts")).acceptedProfileRules(opengateHome(), process.cwd());
        if (extra) projectPolicy = projectPolicy ? { ...projectPolicy, rules: [...projectPolicy.rules, ...extra] } : { version: 1, default: "allow", rules: extra };
      }
      clock.lap("policy");
      const jc = policy.judge;
      // The providers are loaded only by a decision that asks the judge in line (judge-pick.ts `gateJudge`): always in
      // enforce mode; in shadow mode only for a call the policy already asks a human about. An allowed call in shadow
      // mode is queued for the drainer instead (judge-shadow-queue.ts), so the decision never waits for a model.
      const loadJudge = jc ? async () => (await import("./judge-pick.ts")).gateJudge(jc, knownSecretRef) : undefined;
      const judge = jc?.mode === "enforce" ? await loadJudge!() : undefined;
      const shadow = jc?.mode === "shadow" ? await import("./judge-shadow-queue.ts") : undefined;

      // Remote approvers are heavy (Telegram/SMTP/panel pull ~125 modules) and almost never asked: they are
      // loaded by prepareApprovers() — awaited by gate.ts only on the path that would ask one — and every
      // lazily built approver below reads `mods` only after that. A failed load throws inside runGate's ask
      // path, which the catch below turns into a deny.
      let mods: Approvers | undefined;
      const need = (): Approvers => { if (!mods) throw new Error("approver modules not loaded"); return mods; };
      const prepareApprovers = async (): Promise<void> => {
        if (mods) return;
        const [telegram, smtp, panel, inbox, health, channels] = await Promise.all([
          import("./approver-telegram.ts"), import("./approver-smtp.ts"), import("./approver-panel.ts"),
          import("./telegram-inbox.ts"), import("./approval-health.ts"), import("./approval-channels.ts"),
        ]);
        mods = { telegram, smtp, panel, inbox, health, channels };
      };
      const livePhoneUrl = (): string | undefined => { const h = need().health; return h.webServerLive() ? h.publicApprovalUrl() : undefined; };
      const tgApprover = (env: ReturnType<Approvers["telegram"]["telegramEnv"]>, global = true): Approver =>
        need().telegram.telegramApprover(env, { inboxLive: () => need().inbox.inboxLive(), publicUrl: livePhoneUrl(), ...(global ? { channels: need().channels.channelsFromEnv().channels } : {}) });
      const lazyPanel: Approver = {
        available: () => need().panel.panelApprover().available(),
        ask: (q) => need().panel.panelApprover().ask(q),
      };

      // ADR-029: a joined team's owner-signed policy may route asks to team approvers. team-gate.ts (hub, bridge) is
      // loaded only when this home is in a team; a home with no team config pays nothing (same null as teamGateFor).
      const team = ledger && (existsSync(teamConfigFile(opengateHome())) || existsSync(hubMapFile(opengateHome()))) ? (await import("./team-gate.ts")).teamGateFor(opengateHome(), ledger, { cwd: process.cwd() }) : null;

      // Hermes: the phone notifier (Telegram modules, fetch, the vault lookup) is loaded by gate.ts only once the call is
      // an ask. Loaded up front it cost EVERY decision ~225 ms (measured with the phase clock, measurement.md §5.97).
      const hermesNotify = hermes && ledger ? lazyHermesNotifier(ledger, prepareApprovers, need, clock, policy) : undefined;
      const deps: GateDeps = {
        guard,
        ...(opts.refuseAsk ? { refuseAsk: true } : {}),
        policy,
        projectPolicy,
        ...(repoPolicyHeld ? { repoPolicyHeld } : {}),
        ledger,
        ...(ledger ? {} : { ledgerMissing: true }),
        debtSpool: async (rec) => { (await import("./debt-spool.ts")).spoolDebt(opengateHome(), rec); }, // loaded only when a call needs it (gate-latency-fixes.test.ts)
        prepareApprovers,
        // Standing approvals (standing.ts, `approvals.standing`): a grant the operator gave for this exact call lets it through, receipted.
        ...(ledger ? { standing: standingFor(ledger, policy) } : {}),
        // Loop guard, shadow (loop-guard.ts): a digest on the receipt and a look at the ledger's tail after it; never a decision.
        ...(ledger ? { loopGuard: loopGuardFor(ledger, policy) } : {}),
        // The kill switch (halt.ts): read once per call; an unreadable halt.json counts as a halt (fail-closed).
        halt: activeHalt(opengateHome()),
        // The engagement scope (engagement.ts): one failed read when there is no scope.json.
        scope: readScope(opengateHome()),
        ...(judge ? { judge } : loadJudge ? { loadJudge } : {}),
        ...(shadow ? { shadowQueue: (entry) => { if (shadow.enqueueShadow(opengateHome(), entry).queued) kick = () => shadow.kickShadowDrain(opengateHome()); } } : {}),
        ...(io ? { io } : {}),
        // 2.3: which harness this is decides whether a `route` decision can
        // actually be applied (only Cursor's wire format has `updated_input`).
        ...(harness ? { harness } : {}),
        // Nobody at the keyboard? Telegram first (OPENGATE_TG_TOKEN/_CHAT),
        // else SMTP (the six OPENGATE_SMTP_* vars) — 2.47's chainApprover.
        // Neither configured leaves the decision table exactly what it was.
        // Built on first ask: their secrets may come from the keychain (lazyApprover).
        approver: chainApprover({
          telegram: lazyApprover(() => tgApprover(need().telegram.telegramEnv())),
          smtp: lazyApprover(() => need().smtp.smtpApprover(need().smtp.smtpEnv())),
          ...(policy.approver ? { forced: policy.approver } : {}),
        }),
        // 2.43: a matched scope in policy.approvers overrides the chain
        // above. `to` is a secret REFERENCE, never a value — an env var name
        // as before (K2.2 keeps that working unchanged), or "vault:NAME" to
        // read it from the OS keychain instead — resolved at the last
        // possible moment, so gate.ts itself never sees it.
        approverBuilders: {
          telegramFor: (chatEnvName) => lazyApprover(() => tgApprover({ ...need().telegram.telegramEnv(), chat: secretRef(chatEnvName), chat2: undefined }, false)),
          smtpFor: (toEnvName) => lazyApprover(() => need().smtp.smtpApprover({ ...need().smtp.smtpEnv(), to: secretRef(toEnvName) })),
        },
        // An open, watched panel answers the asks that auto/bypass modes used to deny silently.
        panelApprover: lazyPanel,
        ...(team ? { team } : {}),
        // At the desk, Claude Code auto/bypass asks are denied with a code and
        // approved only by a main-thread UserPromptSubmit in the same session.
        // If the ledger could not open, the throwing seam makes that path deny
        // explicitly rather than falling through to a remote approver.
        ...(!harness ? {
          sessionApprovals: ledger
            ? new SessionApprovalStore(ledger)
            : {
              pending: () => { throw new Error("approval ledger unavailable"); },
              consume: () => { throw new Error("approval ledger unavailable"); },
            },
          sessionSeal: { seal: (call) => { sealSessionCall(opengateHome(), call); }, take: (call) => takeSessionSeal(opengateHome(), call) },
          away: awayState().on,
        } : {}),
        // Hermes: an ask never waits (it would freeze every tool of the agent); it blocks at once with
        // the `opengate approve <id>` command and the identical call passes once after (deferred-approval.ts).
        ...(hermes ? {
          deferredApprovals: ledger
            ? new DeferredApprovals(ledger, { ...deferredWindowsFor(policy), seal: (nonce, call) => { sealCall(opengateHome(), nonce, call, ".seal", "hermes"); } })
            : {
              request: () => { throw new Error("approval ledger unavailable"); },
              consume: () => { throw new Error("approval ledger unavailable"); },
            },
          // The phone hears about it the moment the request is recorded (Telegram message, one-time link).
          ...(hermesNotify ? { deferredNotify: hermesNotify } : {}),
        } : {}),
        // Sealed resume (opt-in, `opengate sealed enable`): an ask that ends in a deny is also parked, so the operator can
        // approve it from anywhere and the exact call runs once (retry, or `opengate sealed run`). Off = nothing here.
        ...(ledger && (!harness || codex) ? (() => {
          const parked = parkedAsks(ledger, opengateHome(), codex ? "codex" : "claude-code", deferredWindowsFor(policy));
          return parked ? {
            parked,
            // The phone hears about a parked ask too. Built on first use only: a gate call that never parks pays nothing.
            ...(!harness || codex ? { deferredNotify: lazyNotifier(ledger, prepareApprovers, need, policy) } : {}),
          } : {};
        })() : {}),
        // A restore point before a destructive shell command (checkpoint.ts).
        checkpoint: (command, cwd) => takeCheckpoint(command, cwd, { home: opengateHome() }),
        checkpointHome: opengateHome(),
        // The gate's own share of the wait, on its receipt (hook-latency.ts).
        clock,
        ...(opts.warmSince !== undefined ? { warm: true } : {}),
        tail: readTail(),
      };
      clock.lap("setup");
      out = await runGate(raw, deps);
    } finally {
      ledger?.close();
      // A shadow verdict was queued: make sure a drainer is running (one stat while one is; a detached spawn otherwise).
      // After the receipt is written and the ledger closed; nothing it does can reach the decision.
      if (kick) { try { await kick(); } catch { /* the queue waits for the next call or `opengate maintain` */ } }
      clock.lap("close");
      // The worker hint is this process's own observation; the warm daemon's long-lived guard says nothing about a cold start.
      saveTail(clock, opts.guard ? undefined : (guard?.used ?? false));
    }
  } catch (err) {
    if (err instanceof AskRefused) throw err;
    logError(err);
    const render = codex ? buildCodexOutput : cursor ? buildCursorOutput : hermes ? buildHermesOutput : gemini ? buildGeminiOutput : copilot ? buildCopilotOutput : openclaw ? buildOpenclawOutput : antigravity ? buildAntigravityOutput : buildOutput;
    out = render("deny", "opengate: the gate failed, so the call was not allowed");
  }
  return out;
}

/** The same notifier, loaded when the first parked ask is announced (no one-time link: that must be decided before the request exists). */
function lazyNotifier(ledger: Ledger, prepare: () => Promise<void>, need: () => Approvers, policy: { approvals?: { phoneRun?: boolean } }): NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]> {
  let real: Promise<NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]>> | undefined;
  return { wantLink: false, send: async (n) => (await (real ??= hermesNotifier(ledger, prepare, need, policy))).send(n) };
}

/**
 * Hermes: the full notifier, built on the first ask. `wantLink`/`waitMs` are filled in by `prepare`, which gate.ts awaits
 * before it reads them; the load is booked as its own phase (`notify_load`) so the receipt of an ask shows what it cost.
 */
function lazyHermesNotifier(ledger: Ledger, prepare: () => Promise<void>, need: () => Approvers, clock: PhaseClock, policy: { approvals?: { phoneRun?: boolean } }): NonNullable<GateDeps["deferredNotify"]> {
  let real: NonNullable<GateDeps["deferredNotify"]> | undefined;
  const lazy: NonNullable<GateDeps["deferredNotify"]> = {
    wantLink: false,
    waitMs: deferredWaitMs(),
    prepare: async () => {
      if (real) return;
      clock.lap("approval");
      real = await hermesNotifier(ledger, prepare, need, policy);
      clock.lap("notify_load");
      lazy.wantLink = real.wantLink;
      if (real.waitMs !== undefined) lazy.waitMs = real.waitMs;
    },
    send: async (n) => { await lazy.prepare!(); return real!.send(n); },
  };
  return lazy;
}

/** The Hermes notifier itself: Telegram modules, the web link base, the inbox state. Called only for a call that asks. */
async function hermesNotifier(ledger: Ledger, prepare: () => Promise<void>, need: () => Approvers, policy: { approvals?: { phoneRun?: boolean } }): Promise<NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]>> {
  await prepare();
  const { runOfferedFor } = await import("./phone-run.ts");
  const { telegram, health, inbox, channels } = need();
  const { notifyApproval } = await import("./approval-notify.ts");
  const { spawnExpirySweep } = await import("./expiry-sweep.ts");
  const tg = telegram.telegramEnv();
  const base = health.webServerLive() ? health.publicApprovalUrl() : undefined;
  const timeout: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
  const inboxLive = inbox.inboxLive();
  return {
    wantLink: Boolean(base && tg.token && tg.chat),
    waitMs: deferredWaitMs(),
    send: (n) => notifyApproval(n, {
      env: tg, ledger, fetch: timeout, inboxLive, sweep: (at) => { spawnExpirySweep(at); },
      extra: channels.channelsFromEnv(process.env, {}, timeout).channels,
      linkUrl: base && n.linkToken ? `${base}/a/${n.linkToken}` : undefined,
      // "Onayla ve çalıştır": only for a Hermes shell ask whose exact call is sealed and that a local approval can release
      // (read back from the request the gate just recorded: harness, team-only routing).
      runOffer: (x) => runOfferedFor(ledger, opengateHome(), policy, x.nonce),
    }),
  };
}

const tailFile = (): string => join(opengateHome(), "gate-tail.json");

/**
 * Writing the receipt and closing the ledger happen after the receipt's own timing is fixed, so that share is kept in a
 * one-line file and reported by the NEXT decision (`tail` on its receipt). Under parallel calls it is "a recent call's",
 * which is all a percentile needs. Any failure reads as "no tail"; nothing here can change a decision.
 */
function readTail(): PhaseMap | null {
  try {
    const t = JSON.parse(readFileSync(tailFile(), "utf8")) as { write?: unknown; close?: unknown };
    return phasesOf({ write: t.write, close: t.close });
  } catch { return null; }
}

/** `worker`: whether this decision put a job on the deadline worker — the hint cli.ts reads to start the next one early. undefined = keep. */
function saveTail(clock: PhaseClock, worker: boolean | undefined): void {
  try {
    const p = clock.phases();
    const tail: { write?: number; close?: number; worker?: boolean } = {};
    if (p.write !== undefined) tail.write = p.write;
    if (p.close !== undefined) tail.close = p.close;
    if (worker === undefined) {
      try { if ((JSON.parse(readFileSync(tailFile(), "utf8")) as { worker?: unknown }).worker === true) tail.worker = true; } catch { /* no file yet */ }
    } else if (worker) tail.worker = true;
    writeFileSync(tailFile(), JSON.stringify(tail), { mode: 0o600 });
    // Bench seam (scripts/gate-bench.mjs): the whole clock, tail included, one JSON line per decision. Timings only.
    const trace = process.env.OPENGATE_GATE_TRACE;
    if (trace) {
      const cpu = process.cpuUsage();
      appendFileSync(trace, JSON.stringify({ ms: Math.round(clock.total() * 10) / 10, cpu_ms: Math.round((cpu.user + cpu.system) / 100) / 10, phases: p }) + "\n");
    }
  } catch { /* a diagnostic that cannot be written costs nothing else */ }
}
