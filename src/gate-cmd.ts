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
import { DecideGuard, clampDeadline } from "./decide-guard.ts";
import { AskRefused, runGate } from "./gate.ts";
import type { GateOutput } from "./gate-io.ts";
import { buildOutput, buildCodexOutput, buildCursorOutput, buildHermesOutput, buildGeminiOutput, buildCopilotOutput, buildOpenclawOutput, buildAntigravityOutput, parseCursor, parseCopilot, parseAntigravity, parsePreToolUse, parseAliased } from "./gate-io.ts";
import { loadPolicy, loadProjectPolicy } from "./policy.ts";
import { observePolicy } from "./policy-timeline.ts";
import { jevJudge } from "./judge-jev.ts";
import { ollamaJudge } from "./judge-ollama.ts";
import { knownSecretRef, secretRef } from "./vault.ts";
import { activeHalt } from "./halt.ts";
import { chainApprover, lazyApprover, type Approver } from "./approver.ts";
import { SessionApprovalStore } from "./session-approval.ts";
import { DeferredApprovals, deferredWaitMs, deferredWindowsFor } from "./deferred-approval.ts";
import { parkedAsks, sealCall, sealSessionCall, takeSessionSeal } from "./sealed-resume.ts";
import { takeCheckpoint } from "./checkpoint.ts";
import { awayState } from "./away.ts";
import { existsSync } from "node:fs";
import { teamConfigFile } from "./team-policy-layer.ts";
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
export async function runGateCommand(argv: string[], raw?: string): Promise<void> {
  const out = await decideGate(argv, raw === undefined ? {} : { raw });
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
export async function decideGate(argv: string[], opts: { raw?: string; guard?: DecideGuard; refuseAsk?: boolean } = {}): Promise<GateOutput> {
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
  try {
    guard = opts.guard ?? new DecideGuard({ deadlineMs: clampDeadline(process.env.OPENGATE_DECIDE_DEADLINE_MS) });
    const raw = opts.raw ?? await readStdin();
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
    try {
      const policy = loadPolicy();
      // S-017: one stat per call; a policy file not seen before leaves a PolicyChanged receipt (fail-open).
      if (ledger) observePolicy(ledger, opengateHome(), Date.now(), { projectDir: process.cwd() });
      const jc = policy.judge;
      // OPENGATE_JUDGE_URL is test-only: it lets scripts/gate-e2e.py point the
      // Jev wire adapter at its disposable loopback server. No other command
      // reads it, matching OPENGATE_TG_API_BASE's test seam.
      const judge = jc?.provider === "jev"
        // knownSecretRef: a vault key never stored is absent without a keychain process (~35 ms a Bash call, 04.10).
        ? jevJudge({ key: () => knownSecretRef(jc.keyEnv ?? "OPENROUTER_API_KEY"), model: jc.model, ...(process.env.OPENGATE_JUDGE_URL ? { url: process.env.OPENGATE_JUDGE_URL } : {}) })
        : jc?.provider === "ollama"
          ? ollamaJudge({ model: jc.model })
          : undefined;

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
      const team = ledger && existsSync(teamConfigFile(opengateHome())) ? (await import("./team-gate.ts")).teamGateFor(opengateHome(), ledger) : null;

      out = await runGate(raw, {
        guard,
        ...(opts.refuseAsk ? { refuseAsk: true } : {}),
        policy,
        projectPolicy: loadProjectPolicy(),
        ledger,
        prepareApprovers,
        // The kill switch (halt.ts): read once per call; an unreadable halt.json counts as a halt (fail-closed).
        halt: activeHalt(opengateHome()),
        ...(judge ? { judge } : {}),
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
            ? new DeferredApprovals(ledger, { ...deferredWindowsFor(policy), seal: (nonce, call) => { sealCall(opengateHome(), nonce, call); } })
            : {
              request: () => { throw new Error("approval ledger unavailable"); },
              consume: () => { throw new Error("approval ledger unavailable"); },
            },
          // The phone hears about it the moment the request is recorded (Telegram message, one-time link).
          ...(ledger ? { deferredNotify: await hermesNotifier(ledger, prepareApprovers, need) } : {}),
        } : {}),
        // Sealed resume (opt-in, `opengate sealed enable`): an ask that ends in a deny is also parked, so the operator can
        // approve it from anywhere and the exact call runs once (retry, or `opengate sealed run`). Off = nothing here.
        ...(ledger && (!harness || codex) ? (() => {
          const parked = parkedAsks(ledger, opengateHome(), codex ? "codex" : "claude-code", deferredWindowsFor(policy));
          return parked ? {
            parked,
            // The phone hears about a parked ask too. Built on first use only: a gate call that never parks pays nothing.
            ...(!harness || codex ? { deferredNotify: lazyNotifier(ledger, prepareApprovers, need) } : {}),
          } : {};
        })() : {}),
        // A restore point before a destructive shell command (checkpoint.ts).
        checkpoint: (command, cwd) => takeCheckpoint(command, cwd, { home: opengateHome() }),
        checkpointHome: opengateHome(),
        // The gate's own share of the wait, on its receipt (hook-latency.ts).
        elapsedMs: () => performance.now(),
      });
    } finally {
      ledger?.close();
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
function lazyNotifier(ledger: Ledger, prepare: () => Promise<void>, need: () => Approvers): NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]> {
  let real: Promise<NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]>> | undefined;
  return { wantLink: false, send: async (n) => (await (real ??= hermesNotifier(ledger, prepare, need))).send(n) };
}

/** Hermes only: loads the Telegram notifier modules up front (that harness always may message the phone). */
async function hermesNotifier(ledger: Ledger, prepare: () => Promise<void>, need: () => Approvers): Promise<NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]>> {
  await prepare();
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
    }),
  };
}
