/**
 * opengate — CLI entry.
 *
 *   opengate hook          ingest one hook event from stdin (wired by `init`)
 *   opengate init          wire recording hooks into ~/.claude/settings.json
 *   opengate log [n]       recent receipts (--session, --tool, --agent filters)
 *   opengate waste         what work got repeated, and what it cost
 *   opengate verify        walk the hash chain
 *   opengate stats         totals by tool / agent / day
 *   opengate path          print the ledger location
 */
import { renderForeignVerify, verifyForeign } from "./sync-foreign.ts";
import "./quiet-warnings.ts"; // first: before anything loads node:sqlite
import { setupTelegram } from "./telegram-setup.ts";
import { digest as digestOf, renderDigest } from "./digest.ts";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { laneSpend, renderLaneSpend } from "./lane-spend.ts";
import { decideDue, parseDue, type DueDecision } from "./distill-due.ts";
import { fileURLToPath } from "node:url";
import { redact, redactValue, findings, critical } from "./redact.ts";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PACKAGE_NAME } from "./pkg-name.ts";
import { compareResults, exitCodeOf, renderComparison, stampDigest } from "./measure-compare.ts";
import { Ledger, defaultDbPath, opengateHome, type EventInput, type LedgerEvent } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { SEMCONV, countSpans, ledgerToOtlp, postOtlp } from "./otel-export.ts";
import { ANCHOR_BRANCH, isPlainBranch, normalizeRemote as normalizeAnchorRemote, publicRemote as publicAnchorRemote, pushAnchorToGit, readGitAnchorConfig, verifyConfiguredGitAnchor, writeGitAnchorConfig, type PushResult } from "./anchor-git.ts";
import { anchorFreshness, anchorMaxAgeDays, readSigningPublicKey, checkAnchor, homeAnchorFile, parseDuration as parseAnchorDuration, latestHomeAnchor, makeAnchor, parseAnchor, readGitTagAnchor, writeAnchorFile, writeGitTagAnchor, type Anchor } from "./anchor.ts";
import { observePolicy, policyDiff, policyTimeline, renderPolicyLog } from "./policy-timeline.ts";
import { parseClaudeHook, parseCopilotHook, parseAntigravityHook, summarize } from "./hook.ts";
import { analyze } from "./waste.ts";
import { anonymiseReport } from "./safe.ts";
import { renderAdvice, renderWaste } from "./waste-report.ts";
import { advise } from "./advice.ts";
import { MemoryStore } from "./memory.ts";
import { distill, MAX_BATCH_BYTES_LARGE, MAX_BATCH_BYTES_SMALL, type Distiller } from "./distill.ts";
import { factHistory, fileHistory, renderFactHistory, renderFileHistory } from "./history.ts";
import { gateReport, renderGateReport } from "./gate-report.ts";
import { NoModelError, ollamaDistiller, resolveModel } from "./ollama.ts";
import { claudeDistiller, priceUsd, type MeteredDistiller } from "./claude.ts";
import { DISTILL_MARKER, claudeCliDistiller, findClaudeCli, type MeteredCliDistiller } from "./claude-cli.ts";
import { readTranscript } from "./import.ts";
import { renderSkillValue, skillValue } from "./skill-value.ts";
import { ForgeError, ForgeStore, FORGE_MIN_SESSIONS, RETIRE_AFTER_DAYS, afterAcceptance, census, forgeTargets, mine, polishDraft, renderCensus, renderProposal, renderProposals, type AfterAcceptance, type Draft } from "./forge.ts";
import { repairLines, repairStaleMcp } from "./mcp-repair.ts";
import { HARNESSES, detectHarnesses, harnessByName, wireInto, RECORDED_EVENTS, CLAUDE_ONLY_EVENTS, wireCursor, wireHermes, wireGemini, wireCopilot, wireOpenclaw, wireAntigravity, type Harness, wireMcpProxy, ACP_EDITORS, acpEditorByName, wireAcpProxy, type McpLaunch } from "./adapters.ts";
import { CATALOG as CONNECTOR_CATALOG, addConnector, connectorByName, connectorsStatusReport, removeConnector, renderConnectorsStatus } from "./connectors.ts";
import { runGate, summarize as gateSummary } from "./gate.ts";
import { DecideGuard, clampDeadline } from "./decide-guard.ts";
import { buildOutput, buildCodexOutput, buildCursorOutput, buildHermesOutput, buildGeminiOutput, buildCopilotOutput, buildOpenclawOutput, buildAntigravityOutput, parseCursor, parseCopilot, parseAntigravity, parsePreToolUse, parseAliased } from "./gate-io.ts";
import { telegramApprover, telegramEnv } from "./approver-telegram.ts";
import { blanketSpanMs, createBlanket, endTrustAll, grantLine, grantViews, INCIDENT_WHY, requestAgent, revokeGrants, trustAllActive, trustStatusLine } from "./standing.ts";
import { blanketExclude, parseStandingSpan, standingEnabled, standingMaxMs, standingSpanText } from "./approval-ttl.ts";
import { smtpApprover, smtpEnv } from "./approver-smtp.ts";
import { panelApprover, pendingApprovals, answerById, markPresence, type PendingPanelApproval } from "./approver-panel.ts";
import { chainApprover, lazyApprover, matchApproverScope, scopedApprover } from "./approver.ts";
import { addWorkingRules, projectHasWorkingRules, rulesLangFromEnv } from "./working-rules.ts";
import { PROFILE_HINT, cmdProfile, cmdRules, currentProfile, isFreshInstall, setProfile } from "./profile-cmd.ts";
import { DEFAULT_POLICY, WHEN_KEYS, TIMED_ALLOW_MAX_MS, addTimedAllow, counterValue, loadPolicy, loadPolicyFile, loadProjectPolicy, parseWhenCondition, policyFileProblemsAt, policyPath, prunePolicyFile, renderApprovers, type PruneUsage, ruleExpiry, upsertMcpUpstream, upsertAcpAgent, type Policy } from "./policy.ts";
import { runPolicyCompile } from "./cedar.ts";
import { applyPack, listPacks, packsDir, readPackSource, removePack } from "./policy-pack.ts";
import { KINDS, NoteStore, closeoutDecision, closeoutHeadless, isKind, decisionContent } from "./notes.ts";
import { NOTE_STATUSES, isNoteStatus, renderNoteProposal, type NoteStatus } from "./note-groups.ts";
import { actorFromEnv, agentRefusal, hasAgentEnv } from "./actor.ts";
import { readScope } from "./engagement.ts";
import { openDebtCount } from "./degraded-debt.ts";
import { pinDoctorLine } from "./repo-policy-pin.ts";
import { activeHalt, clearHalt, haltLine, readHalt, setHalt } from "./halt.ts";
import { killLine, killSessionTrees, type KillReport } from "./proc-tree.ts";
import { currentMode, modeLine } from "./mode.ts";
import { loopConfig, loopDoctorLine, loopSummary } from "./loop-guard.ts";
import { FRAMEWORKS as COMPLIANCE_FRAMEWORKS, buildPack, parseBound, verifyPack, writePack, type Framework as ComplianceFramework } from "./compliance.ts";
import { exitCodeFor, renderRules, renderText, scanRepo, toSarif, type Level as ScanLevel } from "./scan.ts";
import { TaskStore, renderTasks, todoCountLine } from "./tasks.ts";
import { GoalStore, renderGoals, renderGoalDetails } from "./goals.ts";
import { HandoffError, ackHandoff, dispatchHandoff, handoffLine, listHandoffs, type Sender } from "./handoff.ts";
import { PROFILES, isProfile, liteManifest, manifestHash } from "./profile.ts";
import { AGENT_NAME, AgentError, AgentStore, agentName, renderAgents, seenIdentities, agentIdentity } from "./agents.ts";
import { ACK_KINDS, AckStore, isAckKind } from "./ack.ts";
import { ReportStore } from "./reports.ts";
import { continuity, renderContinuity } from "./continuity.ts";
import { friction, renderFriction } from "./friction.ts";
import { fixTelegramEnvText, describeTelegramFinding, scanTelegramEnvText, telegramEnvFiles, telegramServiceInstructions } from "./telegram-env.ts";
import { hermesConfigPathFor, hermesEnabledAt } from "./hermes-config.ts";
import { doctor, fixPlan, renderDoctor, type Check } from "./doctor.ts";
import { applyUninstall, renderUninstallPlan, renderUninstallResults, uninstallPlan } from "./uninstall.ts";
import { PROMOTE_AT, RuleStore } from "./rules.ts";
import { DEFAULT_PORT, serve as servePanel } from "./panel.ts";
import { DEFAULT_PORT as SERVE_DEFAULT_PORT, serve as serveHttp, TunnelBinaryMissingError } from "./serve.ts";
import { fitBudget, fitBudgetReport, historyIntent, recall, recallPool, recallReceipt } from "./recall.ts";
import { rerank, sanitizeRerank } from "./recall-rerank.ts";
import { degradedLine, recallPoolMaybeHybrid, type Semantic } from "./recall-hybrid.ts";
import { EMBED_DEFAULT_MODEL, EmbeddingStore, embedConfigFrom, embedMissing, sanitizeEmbed } from "./embed.ts";
import { interactiveEmbedder } from "./embed-deadline.ts";
import { LOCAL_MODEL_FILES, LOCAL_RUNTIME_INSTALL, downloadLocalModel, embedderFor, localModelDir, localModelPresent, localRuntimePresent, verifyLocalModel } from "./embed-local.ts";
import type { SemanticStatus } from "./doctor.ts";
import { compileContext, recordContextRun } from "./context.ts";
import { runContextTask, runSkills } from "./skill-forge-cli.ts";
import { factTimes, knownAt, parseRecordedAt, renderFactTimes } from "./bitemporal.ts";
import { coach, renderCoach } from "./coach.ts";
import { why, renderWhy } from "./why.ts";
import { serve, sessionHint, type Reranker } from "./mcp.ts";
import { runProxy } from "./mcp-proxy.ts";
import { knownSecretValues } from "./taint.ts";
import { acceptToolPins, toolPinDetails } from "./mcp-pins.ts";
import { runAcpProxy } from "./acp-proxy.ts";
import { followSession, type ManagedAgentEvent } from "./managed-agent.ts";
import { indexPending, reindex, renderSearch, search } from "./search.ts";
import { maintain, renderMaintain } from "./maintain.ts";
import { parseKey } from "./crypto.ts";
import { chmodSync as chmodBackup } from "node:fs";
import { type Bundle, exportBundle, importBundle, recordExportRun } from "./bundle.ts";
import { addMember, initIdentity, loadIdentity, publicKeyLine, removeMember, ROLE_DOCS, roster, teamPull, teamPush, teamStatus } from "./team.ts";
import { DATASET_KINDS, datasetStats, exportDataset, isDatasetKind, recordDatasetExport, toJsonl, type DatasetKind } from "./dataset.ts";
import { renderRestoreReport, restoreFile } from "./restore.ts";
import { crontabHas, inspectSchedule, installSchedule, planSchedule, renderSchedules, runSchedule, ScheduleError, ScheduleStore, uninstallSchedule, type SchedulePlatform } from "./schedule.ts";
import { realpathSync } from "node:fs";
import {
  WorkflowStore, planWorkflow, renderWorkflow, renderWorkflowList, renderWorkflowStartHint, renderWorkflowWhy,
  type StepInput, type StepKind, type Lane,
} from "./workflow.ts";
import { runWorkflow } from "./runner.ts";
import { buildFleet, followFleet, renderFleet } from "./fleet.ts";
import { fmtBytes } from "./format.ts";
import { ollamaJudge } from "./judge-ollama.ts";
import { knownSecretRef, secretRef, vaultGet, vaultList, vaultRemove, vaultSet, vaultStatus, validSecretName, NoVaultBackendError } from "./vault.ts";
import { pickJudge, remoteConsent, type JudgeWant } from "./judge-pick.ts";
import { jevJudge } from "./judge-jev.ts";
import type { Judge } from "./judge.ts";
import { runJudgeEval } from "./judge-eval.ts";
import { gradeAtWrite, runFactGrade, sanitizeFactGrade, type GradeRow } from "./fact-grade.ts";
import { runFactConflicts } from "./fact-conflict.ts";
import { addressedOutput, runOutputScreen } from "./output-screen.ts";
import { explainEvent } from "./why-event.ts";
import { receiptChain, renderChain } from "./why-chain.ts";
import { promptHint, replayHints, promptFacts } from "./prompt-hint.ts";
import { hintUsage, renderHintUsage } from "./hint-usage.ts";
import { hintVerdict, renderHintVerdict } from "./hint-verdict.ts";
import { gateInProcess, latencyRows, latencyStamp, renderLatency, scanTranscripts } from "./hook-latency.ts";
import { gateBreakdown, renderBreakdown } from "./gate-breakdown.ts";
import { phasesOf } from "./phase-clock.ts";
import { compareSeries, renderSeriesVerdicts } from "./tail-stats.ts";
import { listBackups, makeBackup, rehearse } from "./backup.ts";
import type { SignatureOptions } from "./backup-sign.ts";
import { DEFAULT_REMOTE_KEEP, REMOTE_BACKUP_STALE_HOURS, backupToHub, listHubBackups, readRemoteState, resolveBackupKey, restoreFromHub, sanitizeAddress, scheduleLines, verifyHubBackup, writeRemoteState, type ScheduleFormat } from "./backup-remote.ts";
import { census as processCensus, reap } from "./process-census.ts";
import { judgeTriage, parseBacklog, renderTriage, triage, RECENT_DAYS as TRIAGE_DAYS, TRIAGE_JUDGE_TOP, type JudgedTriage } from "./triage.ts";
import { cachedEvidence, classify, evidenceFromLedger, isMachinePrompt, replayRoutes, routeHint, routeUsage, routingConfig, ROUTE_LANES, suggestLane, type RouteLane } from "./route.ts";
import { directionDigest, type Direction } from "./direction.ts";
import { briefHint, type BriefHint } from "./brief.ts";
import { syncHintLines } from "./sync-resume.ts";
import { NORECORD_FILE, contentless, norecordPath, recordingOff } from "./norecord.ts";
import { readSecret } from "./tty.ts";
import { inboxLive } from "./telegram-inbox.ts";
import { approvalSecret } from "./approval-sign.ts";
import { botApi, runChat } from "./telegram-chat.ts";
import { ExecError, fillToStdin, loginInfo, secretExec } from "./secret-exec.ts";
import { RequestError, cancelRequest, dropMeta, statusFor, waitFor } from "./secret-request.ts";
import { closeMessages, defaultCtx, requestSecret } from "./secret-request-send.ts";
import { AWAY_DEADLINE_MS, answerPermission, awayState, parseDuration, setAway, type PermissionInput } from "./away.ts";
import { applyRestore, checkpointPoints, planRestore, takeCheckpoint } from "./checkpoint.ts";
import { renderReplay, replayInputs, replayPolicies } from "./policy-replay.ts";
import { CARDS, cardFunnel, pickCard, renderFunnel } from "./cards.ts";
import { TextEmbeddingStore, embedTexts, searchHybrid, textItems } from "./search-semantic.ts";
import { applyRecite, applyRescope, correctFact, planRecite, planRescope, projectRoot, reciteHash, rescopeHash, supersedeFact } from "./fact-ops.ts";
import { planLockMessage } from "./plan-hash.ts";
import { refreshPolicy, staleCopies } from "./policy-refresh.ts";
import { findDuplicates, renderDuplicates } from "./fact-duplicates.ts";
import { DocStore, citationsFor, lineDiff, renderCitations, renderDocDiff, renderDocHistory, renderDocList, renderDocShow } from "./docs.ts";
import { APPROVAL_TTL_MS, SessionApprovalStore } from "./session-approval.ts";
import { deferredWaitMs, deferredWindowsFor } from "./deferred-approval.ts";
import { proxyResume } from "./sealed-resume.ts";
import { approvalChannels, probeTelegram, publicApprovalUrl, readTelegramHealth, setPublicApprovalUrl, webServerLive } from "./approval-health.ts";
import { notifyApproval, reconcileMessages } from "./approval-notify.ts";
import { spawnExpirySweep, sweepDelayMs } from "./expiry-sweep.ts";
import { channelsFromEnv } from "./approval-channels.ts";
import { isLoopback, startApprovalWeb } from "./approval-web.ts";
import { totpConfigured, totpRemove, totpSetup } from "./totp.ts";
import { syncNow, syncStatus } from "./sync-engine.ts";
import { layerStatus, policyNotice, syncedPolicyChange } from "./sync-layers.ts";
import { deviceOrigins, markDevices } from "./sync-search.ts";
import { beginPair, completePair, DefaultSyncKeyStore, joinPair } from "./sync-pair.ts";
import { describeDevices, removeDevice } from "./sync-devices.ts";
import { hubFromAddress } from "./sync-hub.ts";
import { migrateHubs } from "./sync-migrate.ts";
import { readSyncSettings, writeSyncSettings } from "./sync-state.ts";
import { exitWhenFlushed, requestPush, sessionStartPull, syncConfigured, type StartPull } from "./sync-runtime.ts";
import { agentState, syncRuntimeCli } from "./sync-agent.ts";
import { resolveAsOf } from "./provenance.ts";
import { MACHINE_COMMANDS, cachedOffer, checkEnabled, cliNotice, currentVersion, networkAllowed, readUpdateState, refreshUpdate, spawnRefresh, updateLine } from "./update-check.ts";
import { defaultUpdateDeps, detectInstall, runUpdate } from "./update-cmd.ts";
import { exportDiagnostics } from "./diagnostics.ts";

import { attributeHarness, cmdHook, logError, readStdin } from "./hook-cmd.ts";
import { runGateCommand } from "./gate-cmd.ts";

const argv = process.argv.slice(2);

// S-047: errors and usage lines echo argv, and argv can hold a credential (measured: `gate replay
// --policy <key>` printed it verbatim). 181 separate console.error calls share no helper, so the
// redaction sits on the stream itself. stdout is left alone: `secret get --reveal` prints there on purpose.
{
  const writeError = console.error.bind(console);
  console.error = (...args: unknown[]): void => writeError(...args.map((a) => (typeof a === "string" ? redact(a) : a)));
}
const cmd = argv[0] ?? "help";

/** The version the installed package declares; never throws. */
function packageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}


function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * `--as-of` as typed. Undefined only when absent: a trailing `--as-of`, or one
 * followed by another flag, is "" and `--as-of=N` is N — both used to fall
 * through to current recall and answer about the present without saying so.
 */
function asOfFlag(): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--as-of=")) return a.slice("--as-of=".length);
    if (a === "--as-of") {
      const v = argv[i + 1];
      return v === undefined || v.startsWith("--") ? "" : v;
    }
  }
  return undefined;
}

/**
 * The session a hand-typed command belongs to.
 *
 * MEASURED: the variable Claude Code exports to Bash-tool subprocesses is
 * CLAUDE_CODE_SESSION_ID. Reading CLAUDE_SESSION_ID — which is never set —
 * filed every note, task and report under "manual", so `closeout` could not
 * see the note it had just asked for and blocked again on the next Stop, all
 * the way to the harness's consecutive-block cap. Verified on this machine:
 * 1,165 events carry the session id from CLAUDE_CODE_SESSION_ID, and
 * CLAUDE_SESSION_ID is unset.
 *
 * Both names are accepted so the fix does not depend on one harness's spelling.
 */
export function sessionFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID;
  return v && v.trim() ? v : null;
}

/** Boolean flag: present or not. */
function has(name: string): boolean {
  return argv.includes(`--${name}`);
}

/** Every .jsonl under a directory tree, one level of nesting or many. */
function findTranscripts(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return; // an unreadable directory is not a reason to abandon the rest
    }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

// ── hook / gate shared process helpers and the recorder live in hook-cmd.ts (lean entry, see entry.ts) ──

export { RECORDED_EVENTS, CLAUDE_ONLY_EVENTS } from "./adapters.ts";

/**
 * Decide what the hooks should call.
 *
 * NOT a bare `opengate`. Under a version manager that name lives in a
 * per-shell directory, and a hook running with a minimal PATH will not find it
 * at all — the failure being a recorder that quietly stops recording. An
 * absolute interpreter-plus-script pair works from any environment, and closes
 * the PATH-hijack threat in docs/threat-model.md (T-8) at the same time.
 *
 * The exception is npx, whose cache directory is deleted after the run: wiring
 * that path would point the hooks at something that no longer exists.
 */
/**
 * `node:sqlite` is experimental before Node 24 and announces it on every single
 * process start — two lines of stderr per tool call once the hooks are wired.
 *
 * The flag goes here rather than in the shebang: `#!/usr/bin/env -S node --flag`
 * works on Debian but busybox `env` has no `-S`, so it breaks on Alpine. Both
 * were checked in containers. Node 22 and 24 both accept the flag, and on 24
 * there is no warning to suppress, so it is passed unconditionally rather than
 * version-sniffed.
 *
 * Only this one warning is silenced. A deprecation notice still gets through,
 * which is the point: the aim is to stop announcing a known-good dependency,
 * not to go quiet.
 */
const QUIET = "--disable-warning=ExperimentalWarning";

/** Where the packaged skill lives, and where Claude Code looks for it. Pure, so tests can check the paths. */
/**
 * Codex does not read Claude's skill directory; its global guidance is
 * `~/.codex/AGENTS.md`. Measured 23.09: the operator's Codex had the hooks and
 * the brain (MCP ready) and still answered "what is Golden Gate?" — nothing had
 * told it. The skill body goes in as one marked block, replaced on every init,
 * so the operator's own text around it is never touched.
 */
export const CODEX_GUIDANCE_START = "<!-- opengate:start — managed by `opengate init --harness codex`; edit the skill, not this block -->";
export const CODEX_GUIDANCE_END = "<!-- opengate:end -->";

export function withCodexGuidance(existing: string, skillMarkdown: string): string {
  const body = skillMarkdown.replace(/^---[\s\S]*?\n---\n/, "").trim();
  const block = `${CODEX_GUIDANCE_START}\n${body}\n${CODEX_GUIDANCE_END}`;
  const start = existing.indexOf(CODEX_GUIDANCE_START);
  const end = existing.indexOf(CODEX_GUIDANCE_END);
  if (start >= 0 && end > start) return `${existing.slice(0, start)}${block}${existing.slice(end + CODEX_GUIDANCE_END.length)}`;
  const trimmed = existing.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function skillInstallPlan(home: string = homedir(), here: string = fileURLToPath(import.meta.url)): { from: string; to: string } {
  // `here` is dist/cli.js (or src/cli.ts); the package root is one level up.
  return { from: join(here, "..", "..", "skills", "opengate", "SKILL.md"), to: join(home, ".claude", "skills", "opengate", "SKILL.md") };
}

export function resolveBin(execPath: string, scriptPath: string, platform: NodeJS.Platform = process.platform): { command: string; warning: string | null; exec?: { command: string; args: string[] } } {
  // Windows: node.exe and the script, spawned without a shell (exec form, see
  // adapters.ts wireInto). Measured 27.09 on the first Windows install: the
  // bare `opengate` .cmd shim was neither on the PATH Claude Code's bash saw
  // (no hook started) nor spawnable as an MCP server (CONNECTION_CLOSED).
  // The quoted string is what cmd.exe gets for `claude mcp add`, and what a
  // person reads.
  const npx = /[/\\]_npx[/\\]/.test(scriptPath);
  if (platform === "win32") {
    // The bare-command fallback below does not start on Windows, so an npx run keeps the exec form
    // and says the cache will go (04.10 CI: this branch used to return before the npx check, silently).
    return {
      command: `"${execPath}" ${QUIET} "${scriptPath}"`,
      warning: npx ? `Wired a path inside npx's cache, which is deleted later — the hooks will stop then.\nInstall it for real so they keep working:  npm install -g ${PACKAGE_NAME}` : null,
      exec: { command: execPath, args: [QUIET, scriptPath] },
    };
  }
  if (npx) {
    return {
      command: "opengate",
      warning:
        "Wired the bare command `opengate`, because npx runs from a cache directory that is deleted afterwards.\n" +
        `Install it for real so the hooks keep working:  npm install -g ${PACKAGE_NAME}`,
    };
  }
  return { command: `${execPath} ${QUIET} ${scriptPath}`, warning: null };
}

/** How an MCP entry launches this CLI: a program plus arguments, never the shell string hooks use
 * (the harness spawns an MCP `command` directly — see McpLaunch). */
export function mcpLaunch(execPath: string, scriptPath: string, platform: NodeJS.Platform = process.platform): McpLaunch {
  const r = resolveBin(execPath, scriptPath, platform);
  if (r.exec) return r.exec;
  return r.command === "opengate" ? { command: "opengate", args: [] } : { command: execPath, args: [QUIET, scriptPath] };
}

/**
 * Hook wiring as a pure transform, so it is testable without touching the
 * operator's real settings file.
 *
 * Two commands go in. `hook` records; `session-hint` tells the agent a brain
 * exists, in one line, on the sessions that actually start blind. Without the
 * second the brain ships unused — an agent that does not know memory is there
 * never asks it anything.
 */
/**
 * Is this hook entry one we wrote?
 *
 * Matched on the command naming this package AND ending in one of our
 * subcommands, so a differently-named tool is never touched. This is what lets
 * re-wiring replace our own stale entries — after a version bump moved the
 * path, or an upgrade from the era when we wired a bare `opengate` — instead
 * of stacking a second recorder onto every event.
 */
/**
 * Is this hook entry one of ours?
 *
 * Every tail init wires, not a subset. This used to recognise only `hook` and
 * `session-hint`, which meant a re-run of init after the checkout moved or the
 * node version changed would leave the old `gate` and `closeout` entries in
 * place — pointing at nothing — and add fresh ones beside them. Two gates, one
 * dead, failing on every tool call. `opengate doctor` reports that state; this
 * is what stops init from creating it.
 */
export const WIRED_TAILS = ["hook", "session-hint", "closeout", "gate", "mcp", "permission"] as const;
function isOurs(command: string): boolean {
  // `--harness <name>` may follow the tail: Codex is wired that way so its
  // events carry its own name and its gate speaks its own reply format.
  return /opengate|open-gate/i.test(command) && new RegExp(`\\s(${WIRED_TAILS.join("|")})(?: --harness [a-z-]+)?(?: --hint)?$`).test(command);
}

/**
 * `harness` is set for a harness that shares Claude Code's config shape but
 * not its identity (Codex). Measured 19.09: wired bare, every Codex event was
 * recorded as `claude-code`, and the gate's `allow` reply made Codex mark the
 * hook Failed. The flag rides on the recorder and the gate — the two commands
 * that write an agent name or a wire reply.
 */
export function wireHooks(settings: Record<string, unknown>, bin: string, harness?: string, opts: { hint?: boolean; lite?: boolean; exec?: { command: string; args: string[] } } = {}): Record<string, unknown> {
  const as = harness ? ` --harness ${harness}` : "";
  // `--hint` rides on the prompt recorder only (prompt-hint.ts): the one hook
  // whose stdout the harness puts in front of the model. Opt-in — measured
  // before wiring, docs/measurement.md 5.41 — and replaced, not stacked, when
  // init runs again without it.
  const all: readonly string[] = harness === "codex" ? RECORDED_EVENTS : [...RECORDED_EVENTS, ...CLAUDE_ONLY_EVENTS];
  const events = opts.lite ? ["PostToolUse"] : opts.hint ? all.filter((e) => e !== "UserPromptSubmit") : all;
  // Lite (profile.ts): the recorder on PostToolUse and the gate on PreToolUse, nothing else.
  const gate = { event: "PreToolUse", command: `${bin} gate${as}`, matcher: "*" };
  const { wired } = wireInto(settings, bin, events, opts.lite ? [gate] : [
    ...(opts.hint ? [{ event: "UserPromptSubmit", command: `${bin} hook${as} --hint` }] : []),
    { event: "SessionStart", command: `${bin} session-hint` },
    // The closeout is the only hook here that can block a session's end. It is
    // wired by default because a scratchpad nobody is prompted to write is a
    // scratchpad nobody writes.
    { event: "Stop", command: `${bin} closeout` },
    // The gate goes on `*` because a policy may name any tool, and narrowing
    // the matcher here would silently narrow what the policy is allowed to say.
    { event: "PreToolUse", command: `${bin} gate${as}`, matcher: "*" },
    // Away mode (away.ts): the permission dialog, answered from the phone. Claude
    // Code only — the decision shape is Claude Code's. At the desk it prints nothing.
    ...(harness === "codex" ? [] : [{ event: "PermissionRequest", command: `${bin} permission`, matcher: "*" }]),
  ], isOurs, as, opts.exec);
  (settings as { __wired?: number }).__wired = wired;
  return settings;
}

/**
 * `opengate init --mcp-proxy <name>` — a separate action from hook-wiring
 * above, so it gets its own early return rather than threading through the
 * `--settings`/`--harness`/`--all` branching that action does not use.
 */
function cmdInitMcpProxy(name: string): void {
  const override = flag("bin");
  const scriptPath = realpathSync(process.argv[1]!);
  const resolved = override ? { command: override, warning: null } : resolveBin(process.execPath, scriptPath);
  const harness = harnessByName(flag("harness") ?? "claude-code");
  if (!harness) {
    console.error(`Unknown harness '${flag("harness")}'. Known: ${HARNESSES.map((x) => x.name).join(", ")}.`);
    process.exitCode = 1;
    return;
  }
  if (!harness.mcpConfigPath) {
    console.log(
      [
        `${harness.name}'s MCP config is not rewritten by this tool — its config.toml has no serialiser here.`,
        `Add by hand, after backing the existing entry up yourself:`,
        `  [mcp_servers.${name}]`,
        `  command = "${resolved.command}"`,
        `  args = ["mcp-proxy", "--upstream", "<the server's original command and args, one space-separated string>", "--name", "${name}"]`,
      ].join("\n"),
    );
    return;
  }
  const path = harness.mcpConfigPath();
  let existing: unknown = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      console.error(`Skipped ${path}: it is not valid JSON, and overwriting it would lose your MCP servers.`);
      process.exitCode = 1;
      return;
    }
  } else {
    mkdirSync(join(path, ".."), { recursive: true });
  }
  const { config, result } = wireMcpProxy(existing, name, mcpLaunch(process.execPath, scriptPath));
  if (!result.ok) {
    console.error(`${harness.name}: ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  // The single source of truth `doctor` and a bare `mcp-proxy --name` read —
  // see policy.ts's `mcpUpstreams` doc comment.
  upsertMcpUpstream(undefined, name, result.upstreamArgv);
  console.log(result.alreadyProxied
    ? `${harness.name}: '${name}' already routes through opengate mcp-proxy in ${path}`
    : `${harness.name}: '${name}' now routes through opengate mcp-proxy in ${path} (original backed up under opengate_backup.${name})`);
  console.log(`\n  opengate doctor       confirm proxied/direct`);
}

const CONNECT_USAGE = [
  "Usage: opengate connect list",
  "       opengate connect show <name>",
  "       opengate connect add <name> [--harness h] [--settings <path>] [--with-rules] [--dir <path>] [--bin <bin>]",
  "       opengate connect remove <name> [--harness h] [--settings <path>]",
  "       opengate connect status [--harness h] [--settings <path>] [--json]",
  "       opengate connect pins <name> [--json]",
  "       opengate connect pins accept <name> [--tool <tool>]... --yes",
].join("\n");

/**
 * Which harness MCP config `connect add/remove` should act on: `--settings
 * <path>` (tests, and any non-standard install) wins outright over the named
 * (`--harness`, default claude-code) harness's own real `mcpConfigPath()` —
 * same override the `init` hook-wiring branch already gives every other
 * subcommand. `null` when the named harness has no rewritable MCP config at
 * all (Codex's config.toml — see adapters.ts's `mcpConfigPath` doc comment).
 */
function connectConfigTarget(): { harnessName: string; path: string } | null {
  const harnessName = flag("harness") ?? "claude-code";
  const explicit = flag("settings");
  if (explicit) return { harnessName, path: explicit };
  const harness = harnessByName(harnessName);
  if (!harness?.mcpConfigPath) return null;
  return { harnessName, path: harness.mcpConfigPath() };
}

/**
 * `opengate connect list|show|add|remove|status` (K2.1) — the connector
 * catalog. All the judgment (reusing `wireMcpProxy`/`upsertMcpUpstream`
 * exactly as `init --mcp-proxy` above does, never storing a secret VALUE)
 * lives in connectors.ts; this is wiring: flags in, its pure functions
 * called, redacted text out.
 */
function cmdConnect(): void {
  const sub = argv[1];

  if (sub === "pins") {
    const accepting = argv[2] === "accept";
    const name = argv[accepting ? 3 : 2];
    if (!name) { console.error(CONNECT_USAGE); process.exitCode = 2; return; }
    const ledger = new Ledger();
    try {
      if (accepting) {
        if (!has("yes")) {
          console.error(redact("connect pins accept requires --yes"));
          process.exitCode = 2;
          return;
        }
        const result = acceptToolPins(ledger, name, flags("tool"));
        console.log(redact(`Accepted ${result.accepted} pending pin(s) for ${name} (receipt #${result.eventId}).`));
        return;
      }
      const details = toolPinDetails(ledger, name);
      if (has("json")) {
        console.log(JSON.stringify(redactValue(details), null, 2));
        return;
      }
      const lines = [
        `${redact(name)}: pinned=${details.counts.pinned} pending=${details.counts.pending} changed=${details.counts.changed} added=${details.counts.added} missing=${details.counts.missing}`,
        ...details.active.map((p) => `  active  ${redact(p.tool)} ${redact(p.hash)}`),
        ...(details.pending?.added ?? []).map((p) => `  added   ${redact(p.tool)} ${redact(p.hash)}`),
        ...(details.pending?.changed ?? []).map((p) => `  changed ${redact(p.tool)} ${redact(p.from)} -> ${redact(p.to)}`),
        ...(details.pending?.missing ?? []).map((p) => `  missing ${redact(p.tool)} ${redact(p.hash)}`),
      ];
      console.log(lines.join("\n"));
    } catch (err) {
      console.error(redact(`connect pins: ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
    } finally {
      ledger.close();
    }
    return;
  }

  if (sub === "list") {
    for (const c of CONNECTOR_CATALOG) console.log(redact(`${c.name.padEnd(12)} ${c.description}`));
    return;
  }

  if (sub === "show") {
    const name = argv[2];
    const entry = name ? connectorByName(name) : undefined;
    if (!entry) {
      console.error(redact(`Unknown connector '${name ?? ""}'. Known: ${CONNECTOR_CATALOG.map((c) => c.name).join(", ")}.`));
      process.exitCode = 1;
      return;
    }
    console.log(redact([
      `${entry.name} — ${entry.description}`,
      `  launch: ${entry.argv.join(" ")}${entry.placeholder ? ` (needs ${entry.placeholderFlag} to fill ${entry.placeholder})` : ""}`,
      `  env: ${entry.env.length ? entry.env.join(", ") : "none"} (names only — a value is never read from, or written to, this catalog)`,
      `  risk: ${entry.risk}`,
      `  suggested rules: ${entry.suggestedRules.length ? `${entry.suggestedRules.length} (add with --with-rules)` : "none"}${entry.rulesNote ? ` — ${entry.rulesNote}` : ""}`,
      `  source: ${entry.source}`,
    ].join("\n")));
    return;
  }

  if (sub === "add") {
    const name = argv[2];
    if (!name) { console.error(CONNECT_USAGE); process.exitCode = 2; return; }
    const target = connectConfigTarget();
    if (!target) {
      console.error(redact(`'${flag("harness") ?? "claude-code"}''s MCP config is not a file this tool can rewrite — see \`opengate init --mcp-proxy\`'s manual-step message for that harness.`));
      process.exitCode = 1;
      return;
    }
    const override = flag("bin");
    const scriptPath = realpathSync(process.argv[1]!);
    const launch = override ?? mcpLaunch(process.execPath, scriptPath);
    const dir = flag("dir");
    const result = addConnector({
      name,
      bin: launch,
      configPath: target.path,
      withRules: has("with-rules"),
      args: dir ? { "<allowed-dir>": dir } : undefined,
    });
    if (!result.ok) {
      console.error(redact(`connect add: ${result.reason}`));
      process.exitCode = 1;
      return;
    }
    console.log(redact(result.alreadyProxied
      ? `'${name}' already routes through opengate mcp-proxy in ${result.path}`
      : `'${name}' now routes through opengate mcp-proxy in ${result.path} (original backed up under opengate_backup.${name})`));
    if (result.envNeeded.length) {
      console.log(redact(`  needs in your environment: ${result.envNeeded.join(", ")} (never written to ${result.path})`));
    }
    if (has("with-rules")) console.log(redact(`  policy: ${result.rulesAdded} starter rule(s) added to the home policy`));
    console.log("\n  opengate doctor       confirm proxied/direct");
    return;
  }

  if (sub === "remove") {
    const name = argv[2];
    if (!name) { console.error(CONNECT_USAGE); process.exitCode = 2; return; }
    const target = connectConfigTarget();
    if (!target) {
      console.error(redact(`'${flag("harness") ?? "claude-code"}''s MCP config is not a file this tool can rewrite.`));
      process.exitCode = 1;
      return;
    }
    const result = removeConnector({ name, configPath: target.path });
    if (!result.ok) {
      console.error(redact(`connect remove: ${result.reason}`));
      process.exitCode = 1;
      return;
    }
    console.log(redact(
      `'${name}': ${result.removedFromConfig ? `removed from ${result.path}` : `was not registered in ${result.path}`}; ` +
      `${result.removedFromPolicy ? "dropped from the home policy's mcpUpstreams" : "was not in the home policy's mcpUpstreams"}.`,
    ));
    return;
  }

  if (sub === "status" || sub === undefined) {
    const explicit = flag("settings");
    const configs = explicit
      ? [{ harness: flag("harness") ?? "claude-code", path: explicit }]
      : detectHarnesses()
          .filter((h): h is Harness & { mcpConfigPath: NonNullable<Harness["mcpConfigPath"]> } => !!h.mcpConfigPath)
          .map((h) => ({ harness: h.name, path: h.mcpConfigPath() }));
    const ledger = new Ledger();
    const rows = connectorsStatusReport({ configs, events: ledger.scanAll(), ledger });
    ledger.close();
    console.log(has("json") ? JSON.stringify(rows, null, 2) : renderConnectorsStatus(rows));
    return;
  }

  console.error(CONNECT_USAGE);
  process.exitCode = 2;
}

/**
 * `opengate init --acp <name> [--harness zed]` — a separate action from both
 * hook-wiring and `init --mcp-proxy`, same shape as `cmdInitMcpProxy`: it
 * rewrites only the named editor's `agent_servers` entry, never touches the
 * hook-wiring branches below, and gets its own early return.
 */
function cmdInitAcp(name: string): void {
  const override = flag("bin");
  const scriptPath = realpathSync(process.argv[1]!);
  const resolved = override ? { command: override, warning: null } : resolveBin(process.execPath, scriptPath);
  const editorName = flag("harness") ?? "zed";
  const editor = acpEditorByName(editorName);
  if (!editor) {
    console.error(`Unknown ACP editor '${editorName}'. Known: ${ACP_EDITORS.map((x) => x.name).join(", ")}.`);
    process.exitCode = 1;
    return;
  }
  if (editor.manualStep) {
    console.log(editor.manualStep);
    return;
  }
  const path = editor.configPath();
  let existing: unknown = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      console.error(`Skipped ${path}: it is not valid JSON, and overwriting it would lose your agent_servers entries.`);
      process.exitCode = 1;
      return;
    }
  } else {
    mkdirSync(join(path, ".."), { recursive: true });
  }
  const { config, result } = wireAcpProxy(existing, name, resolved.command);
  if (!result.ok) {
    console.error(`${editor.name}: ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  // The single source of truth `doctor` and a bare `acp-proxy --name` read —
  // see policy.ts's `acpAgents` doc comment.
  upsertAcpAgent(undefined, name, result.agentArgv);
  console.log(result.alreadyProxied
    ? `${editor.name}: '${name}' already routes through opengate acp-proxy in ${path}`
    : `${editor.name}: '${name}' now routes through opengate acp-proxy in ${path} (original backed up under opengate_backup.${name})`);
  console.log(`\n  opengate doctor       confirm proxied/direct`);
}

/** Set by the dispatcher BEFORE the receipts wrapper opens the ledger (which would make every install look used). */
let initWasFresh: boolean | undefined;

function cmdInit(): void {
  const acpName = flag("acp");
  if (acpName) {
    cmdInitAcp(acpName);
    return;
  }
  const mcpProxyName = flag("mcp-proxy");
  if (mcpProxyName) {
    cmdInitMcpProxy(mcpProxyName);
    return;
  }
  // Taken before anything below opens the ledger: "fresh" = no policy file and no ledger yet (profile-cmd.ts).
  const fresh = initWasFresh ?? isFreshInstall(undefined, defaultDbPath());
  const profileRaw = flag("profile");
  // `starter` is a policy profile on top of the full install (src/starter.ts); the install profiles stay full | lite.
  const starterAsked = profileRaw === "starter";
  const profileFlag = starterAsked ? "full" : (profileRaw ?? "full");
  if (!isProfile(profileFlag)) {
    console.error(`Unknown profile '${profileRaw}'. Known: ${[...PROFILES, "starter"].join(", ")}.`);
    process.exitCode = 2;
    return;
  }
  const lite = profileFlag === "lite";
  const override = flag("bin");
  const scriptPath = realpathSync(process.argv[1]!);
  const resolved = override
    ? { command: override, warning: null }
    : resolveBin(process.execPath, scriptPath);

  // Which harnesses to wire. --settings still points at one exact file, because
  // that is what the tests and any non-standard install need.
  const explicitPath = flag("settings");
  const named = flag("harness");
  const targets: Array<{ name: string; path: string; manualStep?: string }> = explicitPath
    ? [{ name: named ?? "claude-code", path: explicitPath }]
    : (has("all") ? detectHarnesses() : [harnessByName(named ?? "claude-code")].filter(Boolean) as Harness[])
        .map((x) => ({ name: x.name, path: x.configPath(), manualStep: x.manualStep }));

  if (!targets.length) {
    console.error(named
      ? `Unknown harness '${named}'. Known: ${HARNESSES.map((x) => x.name).join(", ")}.`
      : "No supported harness found on this machine.");
    process.exitCode = 1;
    return;
  }

  if (lite) {
    const unsupported = targets.filter((t) => t.name !== "claude-code" && t.name !== "codex");
    if (unsupported.length) {
      console.error(`--profile lite wires hooks for claude-code and codex only (not ${unsupported.map((t) => t.name).join(", ")}); use the full profile there.`);
      process.exitCode = 2;
      return;
    }
  }
  const manual: string[] = [];
  for (const t of targets) {
    if (t.name === "hermes") {
      // Hermes loads an in-process Python plugin rather than executing a shell
      // command from JSON. The published CLI file is itself executable, so it
      // can be passed as the single binary required by subprocess.run.
      const pluginDir = dirname(t.path);
      const manifestPath = join(pluginDir, "plugin.yaml");
      const generated = wireHermes(override ?? scriptPath);
      mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
      chmodSync(pluginDir, 0o700);
      const identical = existsSync(t.path) && existsSync(manifestPath)
        && readFileSync(t.path, "utf8") === generated.module
        && readFileSync(manifestPath, "utf8") === generated.manifest;
      if (!identical) {
        writeFileSync(manifestPath, generated.manifest, { mode: 0o600 });
        writeFileSync(t.path, generated.module, { mode: 0o600 });
      }
      // writeFileSync preserves an existing mode, so init repairs permissions
      // on a re-run as well as repairing content.
      chmodSync(manifestPath, 0o600);
      chmodSync(t.path, 0o600);
      console.log(identical ? `${t.name}: already wired in ${pluginDir}` : `${t.name}: wired plugin into ${pluginDir}`);
      // Same check as `opengate doctor` (hermes-config.ts): a plugin already listed under plugins.enabled is finished.
      const cfg = hermesConfigPathFor(t.path);
      if (hermesEnabledAt(cfg)) console.log(`${t.name}: enabled — opengate is listed under plugins.enabled in ${cfg}`);
      else if (t.manualStep) manual.push(`${t.name}: ${t.manualStep}`);
      continue;
    }
    if (t.name === "openclaw") {
      // OpenClaw plugins are directories too, same shape as Hermes: a
      // single-file ESM module plus its own package.json, not a JSON hooks
      // file. See wireOpenclaw for the exact contract and what is undetermined.
      const pluginDir = dirname(t.path);
      const packagePath = join(pluginDir, "package.json");
      const generated = wireOpenclaw(override ?? scriptPath);
      mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
      chmodSync(pluginDir, 0o700);
      const identical = existsSync(t.path) && existsSync(packagePath)
        && readFileSync(t.path, "utf8") === generated.module
        && readFileSync(packagePath, "utf8") === generated.packageJson;
      if (!identical) {
        writeFileSync(packagePath, generated.packageJson, { mode: 0o600 });
        writeFileSync(t.path, generated.module, { mode: 0o600 });
      }
      // writeFileSync preserves an existing mode, so init repairs permissions
      // on a re-run as well as repairing content.
      chmodSync(packagePath, 0o600);
      chmodSync(t.path, 0o600);
      console.log(identical ? `${t.name}: already wired in ${pluginDir}` : `${t.name}: wired plugin into ${pluginDir}`);
      if (t.manualStep) manual.push(`${t.name}: ${t.manualStep}`);
      continue;
    }
    if (t.name === "cursor") {
      // Cursor's hooks.json has its own shape and a failClosed flag; see wireCursor.
      let existing: unknown = {};
      if (existsSync(t.path)) {
        try {
          existing = JSON.parse(readFileSync(t.path, "utf8"));
        } catch {
          console.error(`Skipped ${t.path}: it is not valid JSON, and overwriting it would lose your hooks.`);
          process.exitCode = 1;
          continue;
        }
      } else {
        mkdirSync(join(t.path, ".."), { recursive: true });
      }
      const { config, wired } = wireCursor(existing, resolved.command);
      writeFileSync(t.path, JSON.stringify(config, null, 2) + "\n");
      console.log(wired ? `${t.name}: wired ${wired} hook(s) into ${t.path} (failClosed: true)` : `${t.name}: already wired in ${t.path}`);
      continue;
    }
    if (t.name === "gemini" || t.name === "copilot" || t.name === "antigravity") {
      // All three speak the same `hooks: {event: [{hooks:[{type,command}]}]}`
      // JSON container Claude Code/Codex use, just under their own file, so
      // the read/parse/write shell here mirrors the default branch below;
      // only the wiring function differs. Written, not verified live —
      // none of the three is installed anywhere this project has been
      // developed.
      let existing: unknown = {};
      if (existsSync(t.path)) {
        try {
          existing = JSON.parse(readFileSync(t.path, "utf8"));
        } catch {
          console.error(`Skipped ${t.path}: it is not valid JSON, and overwriting it would lose your hooks.`);
          process.exitCode = 1;
          continue;
        }
      } else {
        mkdirSync(join(t.path, ".."), { recursive: true });
      }
      const { config, wired } = t.name === "gemini"
        ? wireGemini(existing, resolved.command)
        : t.name === "copilot"
          ? wireCopilot(existing, resolved.command)
          : wireAntigravity(existing, resolved.command);
      writeFileSync(t.path, JSON.stringify(config, null, 2) + "\n");
      console.log(wired ? `${t.name}: wired ${wired} hook(s) into ${t.path}` : `${t.name}: already wired in ${t.path}`);
      if (t.manualStep) manual.push(`${t.name}: ${t.manualStep}`);
      continue;
    }
    let settings: Record<string, unknown> = {};
    if (existsSync(t.path)) {
      try {
        settings = JSON.parse(readFileSync(t.path, "utf8")) as Record<string, unknown>;
      } catch {
        // Refuse rather than overwrite: this file is the operator's, and a parse
        // failure here would otherwise silently discard their whole config.
        console.error(`Skipped ${t.path}: it is not valid JSON, and overwriting it would lose your settings.`);
        process.exitCode = 1;
        continue;
      }
    } else {
      mkdirSync(join(t.path, ".."), { recursive: true });
    }
    // The hint is Claude Code's: it is the harness whose UserPromptSubmit stdout is measured to reach the model.
    // On by default since 24.09 (measurement.md 5.49): the brain is handed over, not pointed at; --no-hint opts out.
    const beforeJson = JSON.stringify(settings);
    wireHooks(settings, resolved.command, t.name === "codex" ? "codex" : undefined, {
      hint: !lite && !has("no-hint") && t.name === "claude-code",
      ...(lite ? { lite: true } : {}),
      // Exec form only where it is documented: Claude Code's hooks.
      ...(resolved.exec && t.name === "claude-code" ? { exec: resolved.exec } : {}),
    });
    const wired = (settings as { __wired?: number }).__wired ?? 0;
    delete (settings as { __wired?: number }).__wired;
    // An unchanged file is not rewritten. Measured 23.09: Codex marks a
    // rewritten hooks.json as untrusted even when every byte is the same, and
    // `init` re-adds its own entries on every run — so a second init silently
    // put the operator's hooks back to inert.
    if (JSON.stringify(settings) === beforeJson) {
      console.log(`${t.name}: already wired in ${t.path} (file untouched)`);
    } else {
      writeFileSync(t.path, JSON.stringify(settings, null, 2) + "\n");
      console.log(wired ? `${t.name}: wired ${wired} hook(s) into ${t.path}` : `${t.name}: already wired in ${t.path}`);
    }
    if (t.manualStep) manual.push(`${t.name}: ${t.manualStep}`);
  }

  if (!lite && targets.some((t) => t.name === "codex") && !explicitPath) {
    // The same three habits Claude gets as a skill, where Codex reads guidance.
    const agents = join(homedir(), ".codex", "AGENTS.md");
    try {
      const skill = readFileSync(skillInstallPlan().from, "utf8");
      const existing = existsSync(agents) ? readFileSync(agents, "utf8") : "";
      const next = withCodexGuidance(existing, skill);
      if (next !== existing) { writeFileSync(agents, next); console.log(`codex:   guidance ${existing ? "updated" : "installed"} in ${agents}`); }
      else console.log(`codex:   guidance already current in ${agents}`);
    } catch (err) {
      console.error(`codex:   could not write ${agents}: ${String(err instanceof Error ? err.message : err)}`);
    }
  }

  if (!lite && targets.some((t) => t.name === "claude-code") && !explicitPath) {
    // The skill file teaches the agent the three habits: recall first, trust
    // the gate, leave a receipted note. Installed where Claude Code discovers it.
    const plan = skillInstallPlan();
    try {
      mkdirSync(join(plan.to, ".."), { recursive: true });
      copyFileSync(plan.from, plan.to);
      console.log(`skill:   installed ${plan.to}`);
    } catch (e) {
      console.log(`skill:   not installed (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  // The brain's MCP server, registered with Claude Code by init itself. Measured
  // 24.09 on a clean install: "one step left: claude mcp add …" was the first
  // thing a new user had to copy by hand, and doctor flagged it until they did.
  let mcpRegistered = false;
  // A registration whose binary is gone (package renamed / moved) is repaired in place — `mcp get` below only
  // knows that an entry EXISTS. Every harness's config, same runtime resolution as the Hermes plugin (#118).
  if (!lite && !explicitPath && !has("no-mcp")) {
    try { for (const l of repairLines(repairStaleMcp({ running: /[\\/]_npx[\\/]/.test(scriptPath) ? null : scriptPath }))) console.log(l); } catch { /* the registration below still runs */ }
  }
  if (!lite && targets.some((t) => t.name === "claude-code") && !explicitPath && !has("no-mcp")) {
    const claude = findClaudeCli();
    if (claude) {
      const win = process.platform === "win32";
      const q = (s: string) => (win ? `"${s}"` : `'${s.replace(/'/g, `'\\''`)}'`);
      // One command string through the platform shell: /bin/sh here, cmd.exe on
      // Windows (claude.cmd only starts through it; there is no /bin/sh).
      const sh = (line: string) => (win
        ? execSync(line, { stdio: "ignore", timeout: 15_000, windowsHide: true })
        : execFileSync("/bin/sh", ["-c", line], { stdio: "ignore", timeout: 15_000 }));
      try {
        // Windows re-registers every time: an older init wrote the bare
        // `opengate` .cmd shim, which Claude Code cannot spawn (CONNECTION_CLOSED,
        // measured 27.09), and `mcp get` alone cannot tell a good entry from it.
        if (win) {
          try { sh(`${q(claude)} mcp remove --scope user opengate`); } catch { /* none yet */ }
          throw new Error("re-register");
        }
        sh(`${q(claude)} mcp get opengate`);
        mcpRegistered = true;
        console.log("mcp:     already registered with Claude Code");
      } catch {
        try {
          sh(`${q(claude)} mcp add --scope user opengate -- ${resolved.command} mcp`);
          mcpRegistered = true;
          console.log("mcp:     registered with Claude Code (user scope) — agents can call recall, why, context");
        } catch (err) {
          console.log(`mcp:     could not register automatically (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
        }
      }
    }
  }

  if (lite) {
    // The manifest of what lite wires, hashed, and the hash receipted (profile.ts).
    const manifest = liteManifest(targets.some((t) => t.name === "codex") && targets.length === 1 ? "codex" : undefined);
    const hash = manifestHash(manifest);
    let eventId: number | null = null;
    const ledger = new Ledger();
    try {
      eventId = ledger.append({
        agent: "opengate", sessionId: "init", eventType: "ProfileInstalled", cwd: process.cwd(),
        payload: { profile: "lite", manifest_hash: hash, manifest, version: packageVersion(), harnesses: targets.map((t) => t.name) },
      }).id;
    } finally { ledger.close(); }
    console.log(`profile: lite — gate + ledger only (${manifest.hooks.length} hooks; no skill, no MCP, no session hint)`);
    console.log(`manifest: sha256 ${hash} (receipt #${eventId})`);
    console.log(`\nLedger:  ${defaultDbPath()}`);
    return;
  }
  // Starter profile: asked for, or the default of a FRESH install. An existing install is never changed silently: it gets one hint line.
  const wantStarter = starterAsked || (profileRaw === undefined && fresh && !explicitPath);
  if (wantStarter) {
    try {
      const r = setProfile("starter");
      console.log(`profile: starter${r.changed ? ` (written to ${r.path})` : " (already set)"} — routine and recoverable work never asks; irreversible work still does. Undo: opengate profile set standard`);
    } catch (e) {
      console.log(`profile: starter not applied (${e instanceof Error ? e.message : String(e)})`);
    }
    if (starterAsked) {
      const dir = resolve(flag("project-dir") ?? process.cwd());
      const lang = flag("lang") === "tr" || flag("lang") === "en" ? (flag("lang") as "tr" | "en") : rulesLangFromEnv();
      for (const r of addWorkingRules(dir, lang)) console.log(`rules:   ${r.action} ${r.file} (marked block; remove with: opengate rules remove)`);
    } else {
      console.log("rules:   run `opengate rules add` in your project to give the agent the short working rules (CLAUDE.md)");
    }
  } else if (profileRaw === undefined && !lite && currentProfile() !== "starter") {
    console.log(PROFILE_HINT);
  }
  if (resolved.warning) console.log(`\n${resolved.warning}`);
  if (manual.length) {
    // Never let a manual step hide at the bottom of a success message.
    console.log(`\nNOT FINISHED YET:`);
    for (const m of manual) console.log(`  ${m}`);
  }
  console.log(`\nLedger:  ${defaultDbPath()}`);
  console.log(`Command: ${resolved.command}`);
  console.log(
    [
      "",
      ...(mcpRegistered ? [] : [
        "One step left, to let your agents read the brain themselves:",
        `  claude mcp add --scope user opengate -- ${resolved.command} mcp`,
      ]),
      // Codex 0.155 has `codex mcp add`; measured 23.09, the operator's Codex
      // had the hooks but not the brain, because this line only named claude.
      ...(targets.some((t) => t.name === "codex") ? [`  codex mcp add opengate -- ${resolved.command} mcp`] : []),
      "",
      "Then use your agents as usual and come back to:",
      "  opengate waste        what work got repeated, and what it cost",
      "  opengate import       backfill from transcripts you already have",
      "  opengate distill      learn from it",
      "  opengate skill-value  what happened after each skill loaded",
      "  opengate why \"…\"      the receipts a fact came from",
      "  opengate history fact|file   what a fact used to say, what a file used to be",
      "  opengate gate --report        what the gate decided, in aggregate; the asks nobody saw",
      "  opengate redact [file] [--check]  mask secrets; --check exits 2 on a credential",
      "  opengate decide \"…\" --because \"…\"  a decision that keeps its reason",
      "  opengate doctor       is it actually working? — run this first, and after any move",
    ].join("\n"),
  );
}

function cmdLog(): void {
  const nArg = argv.find((a) => /^\d+$/.test(a));
  const ledger = new Ledger();
  const ids = seenIdentities(ledger.database);
  // `--agent` takes a name or a full identity (claude-code@laptop): the ledger column holds the name.
  const wanted = flag("agent");
  const wantedName = wanted && wanted.includes("@") ? [...ids.entries()].find(([, id]) => id === wanted)?.[0] ?? wanted : wanted;
  const rows = ledger.recent(nArg ? Number(nArg) : 20, {
    sessionId: flag("session"),
    toolName: flag("tool"),
    agent: wantedName,
  });
  ledger.close();
  if (!rows.length) {
    console.log("Ledger is empty. Run `opengate init`, then start an agent session.");
    return;
  }
  for (const r of rows.reverse()) {
    const t = r.ts.slice(5, 19).replace("T", " ");
    const tool = (r.toolName ?? r.eventType).padEnd(18);
    console.log(`#${String(r.id).padStart(5)}  ${t}  ${ids.get(r.agent) ?? r.agent}  ${tool} ${summarize(r.eventType, r.toolName, r.payload)}`);
  }
}

/**
 * What work did the agents repeat, and what did it cost?
 *
 * `--json` prints the raw report: that file is the baseline the brain's saving
 * will later be measured against (docs/measurement.md §4), so it has to be
 * capturable, not just readable.
 */
function cmdWaste(): void {
  const days = Number(flag("days") ?? 7) || 7;
  const limit = Number(flag("limit") ?? 10) || 10;
  const ledger = new Ledger();
  const events = ledger.scanAll();
  const acks = new AckStore(ledger);
  const analysed = analyze(events, { days });
  if (!analysed.events && events.length) analysed.olderEvents = events.length;
  const advice = advise(events, { days });
  const lanes = laneSpend(events, { days });

  // Settled items drop out, so the report is what is left to act on rather than
  // the same ten lines forever. `redundant` is the magnitude: an item settled at
  // 7 repeats comes back the moment it reaches 8. --all shows everything.
  const settled = has("all") ? [] : analysed.items.filter((i) => acks.settled("waste", i.target, i.redundant));
  const settledKeys = new Set(settled.map((i) => i.target));
  ledger.close();
  const raw = has("all")
    ? analysed
    : { ...analysed, items: analysed.items.filter((i) => !settledKeys.has(i.target)) };
  // --safe makes a real report publishable: project directories become stable
  // pseudonyms, filenames and every number survive untouched. Required before
  // posting a screenshot of your own ledger (docs/launch.md §A.2).
  const report = argv.includes("--safe") ? anonymiseReport(raw) : raw;
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ...report, advice, lanes }, null, 2));
    return;
  }
  console.log(
    renderWaste({
      ...report,
      items: report.items.slice(0, limit),
      crossAgent: report.crossAgent.slice(0, limit),
    }) + renderAdvice(advice) + renderLaneSpend(lanes, days),
  );
  if (settled.length) {
    console.log(
      `\n${settled.length} item(s) hidden as settled — they come back if they get worse.` +
      `\n  opengate waste --all     show them` +
      `\n  opengate ack --list      what is settled, and at what size`,
    );
  }
}

/**
 * Learn from what the agents did.
 *
 * Prints its own cost. A brain that burns more than it saves is the problem it
 * set out to solve, and the only honest way to know is to show both numbers
 * (docs/measurement.md §5).
 */
/**
 * The cost line.
 *
 * Two regimes, and the difference is not cosmetic. Against a local model we can
 * only estimate — bytes÷4, marked `~`, per the measurement rule. Against the API
 * the response reports what was actually billed, so the number is real and the
 * word "estimated" would be a lie in the other direction.
 */
export function costLine(
  r: { inputBytes: number; outputBytes: number },
  metered: MeteredDistiller | MeteredCliDistiller | null,
): string {
  if (metered && metered.usage.inputTokens > 0) {
    const { inputTokens, outputTokens } = metered.usage;
    // The CLI reports its own total, which already accounts for the different
    // rates on fresh, cached-write and cached-read input. Recomputing it from a
    // flat rate would be less accurate, not more.
    const usd = "costUsd" in metered.usage
      ? metered.usage.costUsd
      : priceUsd(metered.model, inputTokens, outputTokens);
    const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
    // A rate we do not have published is left blank rather than guessed.
    const money = usd === null ? "" : ` · $${usd.toFixed(3)}`;
    return `  cost       ${k(inputTokens)} in · ${k(outputTokens)} out${money} (billed)`;
  }
  return `  cost       ~${Math.round(r.inputBytes / 4000)}k in · ~${Math.round(r.outputBytes / 4000)}k out (estimated tokens)`;
}

async function cmdDistill(): Promise<void> {
  const days = Number(flag("days") ?? 7) || 7;
  // A flag reads better than an env var at a prompt, and the env var stays for
  // cron. The flag wins where both are set, because it is the more deliberate
  // of the two.
  const chosen = flag("model");
  const env = chosen ? { ...process.env, OPENGATE_MODEL: chosen } : process.env;

  // Order matters, and it is about install friction before it is about quality.
  //
  //   1. the `claude` CLI the operator already has — nothing to configure, and
  //      every person's brain is built by their own account
  //   2. an API key, if they would rather not spend subscription quota
  //   3. a local model, so the tool still works with no account at all
  //
  // A 14B local model measurably fabricates, which is why it is now last.
  let distiller: Distiller;
  let model: string;
  let metered: MeteredDistiller | null = claudeDistiller(env);
  let cli: MeteredCliDistiller | null = null;

  if (findClaudeCli() && !metered) {
    cli = claudeCliDistiller(env);
    distiller = cli;
    model = `${cli.model} (your claude CLI — this DOES draw on your Claude Code quota)`;
  } else if (metered) {
    distiller = metered;
    model = `${metered.model} (Anthropic API — billed to ANTHROPIC_API_KEY, not your Claude subscription)`;
  } else {
    // Resolve the model up front so "no model installed" is advice, not a run
    // that reports every batch as failed.
    try {
      model = await resolveModel();
    } catch (err) {
      console.error(err instanceof NoModelError ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    distiller = ollamaDistiller(env);
  }

  // `--due HH:MM` (distill-due.ts): an hourly schedule that runs once a day, at
  // the first hour the machine is awake and online after HH:MM.
  const dueFlag = flag("due");
  if (dueFlag !== undefined) {
    const due = parseDue(dueFlag);
    if (!due) { console.error("--due takes a local time, HH:MM (e.g. 09:30)."); process.exitCode = 2; return; }
    const probeLedger = new Ledger();
    let decision: DueDecision;
    try { decision = await decideDue(probeLedger, due, { needsNetwork: Boolean(cli || metered) }); } finally { probeLedger.close(); }
    if (!decision.run) { console.log(decision.why); return; }
  }

  // Write-time grading, SHADOW: the home policy's `factGrade` is the standing
  // consent, `--grade <provider>` tries one for a single run without editing
  // the policy (the same shape as `recall --rerank`). A judge that is not there
  // is said once, up front — never discovered one failed call at a time.
  const gradeCfg = flag("grade") ? sanitizeFactGrade({ provider: flag("grade"), model: flag("grade-model") }) : loadPolicy().factGrade;
  if (flag("grade") && !gradeCfg) {
    console.error("--grade takes a provider: ollama or jev.");
    process.exitCode = 2;
    return;
  }
  let grader: Judge | null = null;
  if (gradeCfg) {
    grader = gradeCfg.provider === "jev"
      ? jevJudge({ key: secretRef(gradeCfg.keyEnv ?? "OPENROUTER_API_KEY"), model: gradeCfg.model })
      : ollamaJudge({ model: gradeCfg.model ?? (await resolveModel().catch(() => undefined)) });
    if (!grader.available()) {
      console.error(redact(`Write-time grading is on (${gradeCfg.provider}) but the judge is not available — distilling without it.`));
      grader = null;
    }
  }
  const graded: GradeRow[] = [];

  const ledger = new Ledger();
  const store = new MemoryStore(ledger);
  const before = store.all().length;
  let r;
  try {
    // A 200k-window model should not be fed 24 KB at a time: that sizing is for
    // a local model, and against the CLI it cost ~572k tokens of repeated
    // per-call overhead on a 683-event ledger.
    const maxBatchBytes = cli || metered ? MAX_BATCH_BYTES_LARGE : MAX_BATCH_BYTES_SMALL;
    // --relearn is deliberately awkward to trigger by accident: on its own it
    // re-reads and re-pays for the whole ledger. It exists for one situation —
    // a prompt that was wrong when those events were first read.
    const relearn = has("relearn");
    if (relearn && !flag("scope")) {
      console.error("--relearn needs --scope. Without one it re-reads and re-pays for the whole ledger.");
      process.exitCode = 2;
      return;
    }
    r = await distill(ledger.scanAll(), store, distiller, {
      days, maxBatchBytes,
      ...(flag("scope") ? { scope: flag("scope") } : {}),
      ...(relearn ? { relearn } : {}),
      ...(grader ? {
        onFact: async (fact, cited) => {
          const row = await gradeAtWrite(fact, cited, grader, gradeCfg!.timeoutMs);
          graded.push(row);
          // One line per verdict, as it lands: a run that is killed keeps what it learned.
          process.stderr.write(`grade #${row.id} ${row.p === null ? row.why : row.p.toFixed(2)}${row.flagged ? " FLAGGED" : ""}\n`);
        },
      } : {}),
    });
    if (graded.length) {
      try {
        ledger.append({
          agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "fact-grade",
          payload: {
            at: "write", provider: gradeCfg!.provider,
            graded: graded.filter((g) => g.p !== null).length,
            flagged: graded.filter((g) => g.flagged).map((g) => g.id),
            failed: graded.filter((g) => g.p === null).length,
          },
        });
      } catch (err) {
        logError(err);
      }
    }
  } finally {
    ledger.close();
  }
  if (r.batches === 0) {
    console.log(
      r.skipped > 0
        ? `Nothing new to learn — all ${r.skipped} events in the last ${days} days are already cited.`
        : `No events in the last ${days} days. Use your agents, then come back.`,
    );
    return;
  }
  // The run leaves a receipt of its own: which model wrote to the brain, how
  // much, at what cost. Measured 22.09: the first scheduled run's report was
  // lost with its log, and nothing in the ledger could say which distiller
  // had produced 66 facts. Sizes are bytes; the tokens are the metered ones.
  try {
    const ledger = new Ledger();
    const m = cli ?? metered;
    ledger.append({
      agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "DistillRun",
      payload: {
        model, days, scope: flag("scope") ?? null, relearn: has("relearn"),
        batches: r.batches, accepted: r.accepted, rejected: r.rejected, failed: r.failed, skipped: r.skipped,
        ...(r.failureReason ? { failureReason: redact(r.failureReason).slice(0, 300) } : {}),
        inputBytes: r.inputBytes, outputBytes: r.outputBytes,
        ...(m && m.usage.inputTokens > 0 ? { inputTokens: m.usage.inputTokens, outputTokens: m.usage.outputTokens, ...("costUsd" in m.usage ? { costUsd: m.usage.costUsd } : {}) } : {}),
        graded: graded.length ? { provider: gradeCfg!.provider, flagged: graded.filter((g) => g.flagged).length } : null,
      },
    });
    ledger.close();
  } catch (err) {
    logError(err);
  }
  console.log(
    [
      `Distilled ${r.batches} batch(es) over ${days} days with ${model}.`,
      `  learned    ${r.accepted} (brain now holds ${before + r.accepted})`,
      `  rejected   ${r.rejected}`,
      ...r.rejectionReasons.slice(0, 3).map((x) => `               ${String(x.n).padStart(4)} × ${x.reason}`),
      r.failed ? `  failed     ${r.failed} batch(es)${r.abandoned ? " — gave up early, every call was failing the same way" : ""}` : "",
      r.failureReason ? `             ${r.failureReason}` : "",
      r.skipped ? `  skipped    ${r.skipped} events already cited` : "",
      graded.length ? gradeLine(graded) : "",
      costLine(r, cli ?? metered),
    ].filter(Boolean).join("\n"),
  );
}

/** Shadow verdicts, by id. A flag is a reading list (`opengate why`), not a finding: measured 20.09, 0 of 16 flags was a wrong fact. */
function gradeLine(rows: GradeRow[]): string {
  const flagged = rows.filter((g) => g.flagged);
  const failed = rows.filter((g) => g.p === null).length;
  return [
    `  graded     ${rows.length - failed} at write time (shadow — every fact above was stored either way)${failed ? `, ${failed} not answered` : ""}`,
    flagged.length ? `             flagged: ${flagged.map((g) => `#${g.id} (${g.p!.toFixed(2)})`).join(", ")} — read with \`opengate why\`` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Backfill the ledger from Claude Code's own transcripts.
 *
 * The brain is useless on day one because the ledger is empty — but the history
 * is not: Claude Code has been writing a JSONL transcript of every session all
 * along. This reads them.
 *
 * Files are processed oldest first so the chain's insertion order roughly
 * follows the operator's actual history. Re-running is a no-op: every imported
 * row carries the transcript's own uuid and duplicates are skipped.
 */
async function cmdImport(): Promise<void> {
  const dir = flag("dir") ?? join(homedir(), ".claude", "projects");
  const days = flag("days") ? Number(flag("days")) : null;
  const dryRun = has("dry-run");

  if (!existsSync(dir)) {
    // Nothing to backfill on a machine that has not run an agent yet is a fact,
    // not a failure — exit 0 so a Quickstart pasted as a script keeps going.
    console.log(`No transcripts at ${dir} yet — nothing to backfill. Pass --dir if yours live elsewhere.`);
    return;
  }

  const files = findTranscripts(dir);
  if (!files.length) {
    console.error(`No .jsonl transcripts under ${dir}.`);
    process.exitCode = 1;
    return;
  }

  const cutoff = days != null ? Date.now() - days * 86_400_000 : null;
  // mtime is a cheap proxy for "when this session happened" and is only used to
  // order and pre-filter; each event still carries its own true timestamp.
  const ordered = files
    .map((f) => ({ f, mtime: statSync(f).mtimeMs }))
    .filter((x) => cutoff == null || x.mtime >= cutoff)
    .sort((a, b) => a.mtime - b.mtime);

  if (!ordered.length) {
    console.log(`No transcripts in the last ${days} days. Try a wider --days.`);
    return;
  }

  const ledger = dryRun ? null : new Ledger();
  let seen = 0, written = 0, done = 0;
  let earliest: string | null = null, latest: string | null = null;

  try {
    for (const { f } of ordered) {
      let events;
      try {
        events = await readTranscript(f);
      } catch {
        // One unreadable transcript must not cost the operator the other 544.
        continue;
      }
      seen += events.length;
      for (const e of events) {
        if (!earliest || e.ts < earliest) earliest = e.ts;
        if (!latest || e.ts > latest) latest = e.ts;
      }
      if (ledger) written += ledger.appendMany(events);
      done++;
      if (done % 25 === 0 || done === ordered.length) {
        process.stderr.write(`\r  ${done}/${ordered.length} transcripts · ${seen} events found${ledger ? ` · ${written} new` : ""}   `);
      }
    }
  } finally {
    process.stderr.write("\n");
    ledger?.close();
  }

  const range = earliest && latest ? `${earliest.slice(0, 10)} → ${latest.slice(0, 10)}` : "none";
  if (dryRun) {
    console.log([
      `Would import from ${ordered.length} transcript(s).`,
      `  events     ${seen}`,
      `  range      ${range}`,
      "",
      "Nothing was written. Drop --dry-run to import.",
    ].join("\n"));
    return;
  }
  console.log([
    `Imported ${written} event(s) from ${ordered.length} transcript(s).`,
    `  found      ${seen}`,
    `  already in ${seen - written}`,
    `  range      ${range}`,
    "",
    written
      ? "Next: opengate distill --days 30   (imported events carry their real dates)"
      : "Nothing new — this history was already imported.",
  ].join("\n"));
}

const NOTE_VERBS: Record<string, NoteStatus> = { resolve: "resolved", wontfix: "wontfix", triage: "triaged", reopen: "open" };

/**
 * `note resolve|wontfix|triage|reopen <group key | note id> [--reason "…"]`: a receipted status event.
 * Who is asking comes from the environment (actor.ts), never from a flag, and
 * inside a harness the session comes from the environment too: the agent runs this
 * same command, and only the operator's status silences a group.
 */
function cmdNoteStatus(status: NoteStatus, target: string | undefined): void {
  if (!target) {
    console.error(`Usage: opengate note ${Object.keys(NOTE_VERBS).join("|")} <group key | note id> [--reason "…"]  (statuses: ${NOTE_STATUSES.join(", ")})`);
    process.exitCode = 1;
    return;
  }
  const by = actorFromEnv();
  const sessionId = hasAgentEnv() ? (sessionFromEnv() ?? "manual") : (flag("session") ?? sessionFromEnv() ?? "manual");
  const ledger = new Ledger();
  try {
    const g = new NoteStore(ledger).setStatus(target, status, { reason: flag("reason"), by, sessionId });
    if (by === "operator") console.log(`${g.key} → ${g.status}${g.reopenedAt ? " (reopened)" : ""} · ${g.count} note(s) kept · ${redact(g.label).slice(0, 80)}`);
    else console.log(`${g.key}: recorded as a proposal by ${by} — nothing is hidden until the operator confirms it from a terminal (\`opengate note ${Object.keys(NOTE_VERBS).find((k) => NOTE_VERBS[k] === status)} ${g.key}\`) · ${g.count} note(s) kept`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

/** Write one scratchpad note, with the session's tail as its receipt. */
function cmdNote(): void {
  const kind = argv[1] ?? "";
  const verb = NOTE_VERBS[kind];
  if (verb) { cmdNoteStatus(verb, argv[2]); return; }
  if (!isKind(kind)) {
    console.error(`Usage: opengate note <${KINDS.join("|")}> "<what happened>" [--area name]`);
    process.exitCode = 1;
    return;
  }
  const content = argv.slice(2).filter((a) => !a.startsWith("--") && a !== flag("area") && a !== flag("session")).join(" ");
  if (!content.trim()) {
    console.error("Say what happened. A note with no content is not a note.");
    process.exitCode = 1;
    return;
  }
  const ledger = new Ledger();
  try {
    const note = new NoteStore(ledger).add({
      kind,
      content,
      area: flag("area") ?? null,
      sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
    });
    console.log(
      note.sourceEventIds.length
        ? `Noted (#${note.id}, ${kind}) — ${note.sourceEventIds.length} event(s) attached as receipt.`
        : `Noted (#${note.id}, ${kind}) — no events in this session, so no receipt.`,
    );
  } finally {
    ledger.close();
  }
}

/** The scratchpad, newest first. */
function cmdNotes(): void {
  const ledger = new Ledger();
  try {
    if (has("groups")) {
      const st = flag("status"), kd = flag("kind");
      if ((st && !isNoteStatus(st)) || (kd && !isKind(kd))) { console.error(`--status takes ${NOTE_STATUSES.join("|")}; --kind takes ${KINDS.join("|")}`); process.exitCode = 1; return; }
      // Sort first (biggest group, then most recent), cut after: the limit must not drop the group that recurs most.
      const groups = new NoteStore(ledger).groups().filter((g) => (!st || g.status === st) && (!kd || g.kind === kd))
        .sort((a, b) => b.count - a.count || Date.parse(b.lastSeen) - Date.parse(a.lastSeen))
        .slice(0, Number(flag("limit") ?? 50) || 50)
        .map((g) => ({
          ...g, label: redact(g.label), statusReason: g.statusReason === null ? null : redact(g.statusReason),
          proposal: g.proposal ? { ...g.proposal, reason: g.proposal.reason === null ? null : redact(g.proposal.reason) } : null,
        }));
      if (has("json")) { console.log(JSON.stringify(groups, null, 2)); return; }
      if (!groups.length) { console.log("No note groups match."); return; }
      for (const g of groups) {
        console.log(`${g.key} ×${g.count} [${g.kind}] ${g.status}${g.reopenedAt ? ` (reopened ${g.reopenedAt.slice(0, 10)})` : ""} · ${g.firstSeen.slice(0, 10)} → ${g.lastSeen.slice(0, 10)} · ${g.label.replace(/\s+/g, " ").slice(0, 100)}`);
        if (g.statusReason && g.status !== "open") console.log(`      ${g.statusBy ?? "?"}: ${g.statusReason}`);
        if (g.proposal) console.log(`      ${renderNoteProposal(g)}`);
      }
      return;
    }
    const notes = new NoteStore(ledger).all(Number(flag("limit") ?? 20) || 20);
    if (!notes.length) {
      console.log("No notes yet. `opengate note friction \"…\"` writes one.");
      return;
    }
    for (const n of notes) {
      const receipt = n.sourceEventIds.length ? ` · events ${n.sourceEventIds.join(",")}` : " · no receipt";
      console.log(`#${n.id} ${n.createdAt.slice(0, 10)} [${n.kind}]${n.area ? ` (${n.area})` : ""} ${n.content}`);
      console.log(`      ${receipt.slice(3)}`);
    }
  } finally {
    ledger.close();
  }
}

/**
 * Stop hook: hold the session open until something is written down.
 *
 * The one place in this product that deliberately blocks. Everything else is
 * fail-open by contract — but a reminder you can ignore is a reminder you will
 * ignore, and the knowledge this collects is the knowledge that improves the
 * tool.
 *
 * It still refuses to take the turn hostage: any failure at all exits 0. A
 * broken closeout must cost the operator nothing.
 */
async function cmdCloseout(): Promise<void> {
  try {
    const raw = await readStdin();
    // Sync S1: push at every Stop — a request and a detached `sync push`, never the network (sync-runtime.ts).
    requestPush(opengateHome());
    let sessionId: string | null = null;
    let stopHookActive = false;
    try {
      const j = JSON.parse(raw) as { session_id?: string; stop_hook_active?: boolean };
      sessionId = j.session_id ?? null;
      stopHookActive = j.stop_hook_active === true;
    } catch {
      sessionId = null;
    }

    const ledger = new Ledger();
    let decision: ReturnType<typeof closeoutDecision>;
    try {
      const store = new NoteStore(ledger);
      const asked = sessionId
        ? ledger.recent(200, { sessionId }).some((e) => e.eventType === "CloseoutAsked")
        : false;
      const switchValue = (process.env.OPENGATE_CLOSEOUT ?? "").trim().toLowerCase();
      // Unattended runs (claude -p, SDK, codex exec, OPENGATE_CLOSEOUT=off) are never held open.
      const headless = closeoutHeadless(process.env) ||
        (switchValue !== "on" && sessionId != null && !store.hasPrompt(sessionId));
      decision = closeoutDecision({
        headless,
        sessionId,
        events: sessionId ? store.eventCount(sessionId) : 0,
        alreadyNoted: sessionId ? store.hasNote(sessionId) : true,
        leftTask: sessionId ? new TaskStore(ledger).hasTask(sessionId) : true,
        alreadyAsked: stopHookActive || asked,
      });
      if (decision.block && sessionId) {
        // Record the ask BEFORE making it. If this write fails — a read-only
        // sandbox, a locked or unwritable ledger — the note being asked for
        // could not be written either, and blocking would hold the session
        // hostage for something it cannot do. The throw lands in the outer
        // catch, which exits 0.
        ledger.append({ agent: agentName(), sessionId, eventType: "CloseoutAsked", payload: {} });
      }
    } finally {
      ledger.close();
    }

    if (decision.block && sessionId) {
      // ELF's idea, earned: the ledger already knows what went wrong, so the
      // prompt can lead with evidence rather than asking someone to remember.
      try {
        const ledger2 = new Ledger();
        try {
          const f = friction(ledger2.scanAll(), { sessionId });
          if (f.failures) {
            const top = f.items.slice(0, 3).map((i) => `    ${i.failures}x ${i.example}`).join("\n");
            decision = {
              block: true,
              message: `${decision.message}\n\nThis session had ${f.failures} failed call(s)` +
                `${f.retried ? `, ${f.retried} retried` : ""}. The roughest:\n${top}`,
            };
          }
        } finally {
          ledger2.close();
        }
      } catch { /* the hint is a courtesy; the block stands either way */ }
    }

    if (decision.block) {
      // exit 2 is the only guaranteed block in the hook contract; the message
      // has to go to stderr to reach the agent.
      process.stderr.write(`${decision.message}\n`);
      process.exit(2);
    }
  } catch (err) {
    logError(err);
  }
}

/** What measurably happened after each skill loaded. */
function cmdSkillValue(): void {
  const days = flag("days") ? Number(flag("days")) : null;
  const ledger = new Ledger();
  try {
    console.log(renderSkillValue(skillValue(ledger.scanAll(), days != null ? { days } : {})));
  } finally {
    ledger.close();
  }
}

/**
 * Skill Forge: draft skills from repeated evidence; only the operator promotes.
 * `propose` writes proposals (and ForgeProposed receipts) to the ledger, never
 * a skill file; `accept` is the only path that writes one.
 */
async function cmdForge(): Promise<void> {
  const sub = argv[1] ?? "list";
  const who = { sessionId: flag("session") ?? sessionFromEnv() ?? "forge", agent: "opengate", cwd: process.cwd() };
  const targets = forgeTargets();
  if (flag("skills-dir")) targets.skillsDir = flag("skills-dir")!;
  if (flag("agents")) targets.agentsFile = flag("agents")!;
  if (has("no-agents")) targets.agentsFile = null;
  const ledger = new Ledger();
  try {
    const store = new ForgeStore(ledger);
    const id = Number(argv[2]);
    if (sub === "propose") {
      const days = flag("days") ? Number(flag("days")) : 30;
      const minSessions = flag("min-sessions") ? Math.max(2, Number(flag("min-sessions"))) : FORGE_MIN_SESSIONS;
      const limit = flag("limit") ? Number(flag("limit")) : 10;
      let drafts: Draft[] = mine(ledger.scanAll(), new NoteStore(ledger).surfaced(100_000), { days, minSessions, limit });
      const extra: Record<string, unknown> = { days, minSessions };
      if (flag("draft-with")) {
        if (flag("draft-with") !== "claude") { console.error("--draft-with takes only: claude"); process.exitCode = 1; return; }
        if (!findClaudeCli()) { console.error("--draft-with claude: the claude CLI is not on PATH; drafts stay model-free."); }
        else {
          const call = claudeCliDistiller();
          const polished: Draft[] = [];
          for (const d of drafts) {
            const r = await polishDraft(d, call);
            if (!r.polished) console.error(`  ${d.name}: kept the model-free draft (${r.why})`);
            polished.push(r.draft);
          }
          drafts = polished;
          extra.polishedBy = "claude-cli";
          extra.costUsd = Number(call.usage.costUsd.toFixed(4));
        }
      }
      if (has("dry-run")) {
        console.log(`${drafts.length} draft(s) from the last ${days} days (dry run — nothing stored):\n`);
        for (const d of drafts) console.log(`  ${d.name.padEnd(44)} ${d.kind.padEnd(8)} ${d.evidence}`);
        return;
      }
      const r = store.propose(drafts, who, extra);
      const withdrawn = store.withdrawStale(new Set(drafts.map((d) => d.key)), who, "withdrawn: the current miner no longer proposes it (evidence aged out, or a stricter rule filters it)");
      console.log(`${r.created.length} new proposal(s), ${r.refreshed.length} refreshed, ${r.skipped} already decided, ${withdrawn.length} withdrawn — each seen in ${minSessions}+ separate sessions.`);
      for (const p of withdrawn) console.log(`  withdrawn #${p.id} ${p.name}`);
      for (const p of [...r.created, ...r.refreshed]) console.log(`  #${String(p.id).padStart(3)}  ${p.name.padEnd(44)} ${p.kind.padEnd(8)} ${p.evidence}`);
      if (r.created.length || r.refreshed.length) console.log("\nRead one: opengate forge show <id>   Promote: opengate forge accept <id> [--edit file]   Refuse: opengate forge reject <id> --because \"…\"");
      return;
    }
    if (sub === "show") {
      const p = Number.isInteger(id) ? store.get(id) : null;
      if (!p) { console.error("Usage: opengate forge show <id>"); process.exitCode = 1; return; }
      console.log(renderProposal(p));
      return;
    }
    if (sub === "accept") {
      if (!Number.isInteger(id)) { console.error("Usage: opengate forge accept <id> [--edit file] [--skills-dir dir] [--agents file | --no-agents]"); process.exitCode = 1; return; }
      const edit = flag("edit");
      try {
        const p = store.accept(id, { targets, editedMarkdown: edit ? readFileSync(edit, "utf8") : null, who });
        console.log(`Accepted #${id} — ${p.name}\n  skill:  ${p.skillPath}${p.agentsPath ? `\n  codex:  block in ${p.agentsPath}` : ""}`);
        console.log(`  Its use is measured from now on: opengate forge list`);
      } catch (err) {
        console.error(String(err instanceof Error ? err.message : err));
        process.exitCode = 1;
      }
      return;
    }
    if (sub === "reject") {
      const because = flag("because");
      if (!Number.isInteger(id) || !because?.trim()) { console.error('Usage: opengate forge reject <id> --because "<why>"'); process.exitCode = 1; return; }
      try {
        const p = store.reject(id, because, who);
        console.log(`Rejected #${id} (${p.name}) — it will not be proposed again.`);
      } catch (err) {
        console.error(String(err instanceof Error ? err.message : err));
        process.exitCode = 1;
      }
      return;
    }
    if (sub === "census") {
      const c = census(targets.skillsDir, ledger.scanAll());
      console.log(renderCensus(c));
      if (c.never.length && has("names")) console.log(`\nNever invoked: ${c.never.join(", ")}`);
      return;
    }
    if (sub !== "list") { console.error(`Unknown: opengate forge ${sub}`); process.exitCode = 1; return; }
    const events = ledger.scanAll();
    const retireDays = flag("retire-days") ? Number(flag("retire-days")) : RETIRE_AFTER_DAYS;
    const ps = store.list();
    const measures = new Map<number, AfterAcceptance>();
    for (const p of ps) {
      const m = afterAcceptance(p, events, { retireDays });
      if (m) measures.set(p.id, m);
    }
    console.log(renderProposals(ps, measures));
    console.log(`\n${renderCensus(census(targets.skillsDir, events))}`);
  } catch (err) {
    if (err instanceof ForgeError) { console.error(err.message); process.exitCode = 1; return; }
    throw err;
  } finally {
    ledger.close();
  }
}

/**
 * PreToolUse: the gate.
 *
 * The only command here that is fail-CLOSED. Note the shape of the catch: an
 * unexpected crash still denies, because a gate that opens when it breaks is
 * not a gate. That is the exact opposite of cmdHook above, and the difference
 * is deliberate — read both before changing either.
 */
async function cmdGate(): Promise<void> {
  if (argv[1] === "replay") { cmdGateReplay(); return; }
  // `--report` is a read over past decisions and never touches stdin: the
  // PreToolUse contract expects a hook payload there, and a report run
  // from a terminal would otherwise hang waiting for one.
  if (has("report")) {
    const days = Number(flag("days") ?? 7);
    const ledger = new Ledger();
    console.log(renderGateReport(gateReport(ledger.scanAll(), { days: Number.isFinite(days) && days > 0 ? days : 7 })));
    ledger.close();
    return;
  }
  // The decision itself lives in gate-cmd.ts (lean import graph; see there).
  await runGateCommand(argv);
}

/**
 * `opengate gate replay --policy <file> [--days 30] [--json]` — what a policy
 * edit would have decided over this machine's real gated calls
 * (policy-replay.ts). Read-only; a PolicySimulated receipt keeps the counts.
 */
function cmdGateReplay(): void {
  const file = flag("policy");
  if (!file) { console.error("Usage: opengate gate replay --policy <file|synced[:receipt]> [--days 30] [--json]"); process.exitCode = 2; return; }
  // `synced[:id]`: the last (or that) policy change sync applied here — before vs after (sync-layers.ts).
  const synced = /^synced(?::(\d+))?$/.exec(file);
  if (synced && !existsSync(resolve(file))) { cmdGateReplaySynced(synced[1] === undefined ? undefined : Number(synced[1])); return; }
  const candidate = loadPolicyFile(resolve(file));
  if (!candidate) { console.error(`opengate: ${file} is not a readable policy file`); process.exitCode = 1; return; }
  const days = Math.max(1, Number(flag("days") ?? 30) || 30);
  const ledger = new Ledger();
  try {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const ids = (ledger.database.prepare(
      `SELECT id FROM events WHERE ts >= ? AND event_type IN ('GateDecision', 'PostToolUse', 'PostToolUseFailure')`,
    ).all(since) as Array<{ id: number }>).map((r) => r.id);
    const { inputs, skipped } = replayInputs(ledger.getMany(ids));
    const report = replayPolicies(inputs, loadPolicy(), candidate, skipped);
    const hash = createHash("sha256").update(readFileSync(resolve(file))).digest("hex").slice(0, 16);
    ledger.append({
      agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "PolicySimulated", cwd: process.cwd(),
      payload: { file: hash, days, calls: report.calls, changed: report.changed, loosened: report.loosened, transitions: Object.fromEntries(report.transitions.map((t) => [`${t.from}>${t.to}`, t.n])) },
    });
    console.log(has("json") ? JSON.stringify(redactValue(report), null, 2) : renderReplay(report, days, file));
  } finally {
    ledger.close();
  }
}

function cmdGateReplaySynced(id: number | undefined): void {
  const days = Math.max(1, Number(flag("days") ?? 30) || 30);
  const ledger = new Ledger();
  try {
    const change = syncedPolicyChange(ledger, opengateHome(), id);
    if (!change) { console.error("opengate: no synced policy change to replay here (or its snapshots are gone)"); process.exitCode = 1; return; }
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const ids = (ledger.database.prepare(
      `SELECT id FROM events WHERE ts >= ? AND event_type IN ('GateDecision', 'PostToolUse', 'PostToolUseFailure')`,
    ).all(since) as Array<{ id: number }>).map((r) => r.id);
    const { inputs, skipped } = replayInputs(ledger.getMany(ids));
    const report = replayPolicies(inputs, change.before, change.after, skipped);
    ledger.append({
      agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "PolicySimulated", cwd: process.cwd(),
      payload: { synced: change.receipt, days, calls: report.calls, changed: report.changed, loosened: report.loosened, transitions: Object.fromEntries(report.transitions.map((t) => [`${t.from}>${t.to}`, t.n])) },
    });
    console.log(has("json") ? JSON.stringify(redactValue({ ...report, synced: { receipt: change.receipt, from: change.from, at: change.at, loosened: change.loosened } }), null, 2)
      : renderReplay(report, days, "synced", {
        title: `the policy change synced from ${change.from} at ${change.at.slice(0, 16).replace("T", " ")} (receipt #${change.receipt}) against the policy before it`,
        than: "before the change",
        footer: "Nothing was changed. The change is already in force; the file it replaced is kept beside policy.json (policy.json.bak-sync-*).",
      }));
  } finally {
    ledger.close();
  }
}

/** Show the policy in force, and where each half came from. */
/** `opengate policy log [--json]` — when the home policy changed and what each change did (S-017). */
function cmdPolicyLog(): void {
  const ledger = new Ledger();
  try {
    const changes = policyTimeline(ledger);
    // A policy file the gate does not apply as written (a rule with no "tool", a typo'd key) is named here too:
    // the log is where the operator looks to see what the file does.
    const problems = policyFileProblemsAt(policyPath()).map((x) => redact(x));
    if (has("json")) console.log(JSON.stringify(problems.length ? { changes, problems } : changes, null, 2));
    else {
      console.log(renderPolicyLog(changes));
      for (const x of problems) console.log(`warning: policy file: ${x}`);
    }
  } finally {
    ledger.close();
  }
}

function cmdPolicyDiff(): void {
  const raw = flag("since");
  const since = raw === undefined ? 0 : Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(since) || since < 0) { console.error("Usage: opengate policy diff [--since <receipt id>]"); process.exitCode = 2; return; }
  const ledger = new Ledger();
  try { console.log(policyDiff(ledger, opengateHome(), since)); } finally { ledger.close(); }
}

/**
 * A command that can write a policy file (a policy verb, rewiring, a synced policy) runs between two looks at the
 * files: the first names any out-of-band edit made before it, the second names what the command itself changed
 * (backlog #80). The actor comes from the environment, never from a flag. Fail-open: a ledger that will not open
 * never stops the command.
 */
async function withPolicyReceiptsValue(fn: () => Promise<number>): Promise<number> {
  let rc = 0;
  await withPolicyReceipts(async () => { rc = await fn(); });
  return rc;
}

async function withPolicyReceipts(fn: () => unknown): Promise<void> {
  const look = (opts: { via?: string; actor?: string }): void => {
    let ledger: Ledger | undefined;
    try { ledger = new Ledger(); observePolicy(ledger, opengateHome(), Date.now(), { ...opts, projectDir: process.cwd() }); } catch { /* fail-open */ } finally { try { ledger?.close(); } catch { /* */ } }
  };
  look({});
  try { await fn(); } finally {
    const verb = argv.slice(0, argv[0] === "policy" ? 2 : 1).join(" ") + (argv.includes("--apply") ? " --apply" : "") + (argv.includes("--write") ? " --write" : "");
    look({ via: `cli:${verb}`, actor: actorFromEnv() });
  }
}

/**
 * `opengate handoff --to <agent> --task "…" [--file f]…` · `handoff list [--to a] [--open]` · `handoff ack <id>
 * [--status accepted|done|declined] [--note …]` (handoff.ts, ADR-025). The sender is derived from the
 * environment like every other authority question (actor.ts): an agent is held to the policy's handoff matrix,
 * the operator is not, and a caller that is neither is refused.
 */
function cmdHandoff(): void {
  const actor = actorFromEnv();
  const sender: Sender = actor.startsWith("agent:")
    ? { actor: "agent", name: agentName(), id: agentIdentity().id }
    : { actor: "operator", name: "operator", id: "operator" };
  const sessionId = sessionFromEnv() ?? "manual";
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    if (sub === "list") {
      const to = flag("to");
      const rows = listHandoffs(ledger, { ...(to ? { to } : {}), ...(has("open") ? { open: true } : {}) });
      console.log(rows.length ? rows.map(handoffLine).join("\n") : "No handoffs.");
      return;
    }
    if (actor === "unknown") throw new HandoffError("handoff needs a known caller: an agent (its harness environment) or the operator at a terminal");
    if (sub === "ack") {
      const id = Number(argv[2]);
      const status = flag("status");
      if (!Number.isInteger(id) || id <= 0) throw new HandoffError("usage: opengate handoff ack <id> [--status accepted|done|declined] [--note …]");
      if (status !== undefined && status !== "accepted" && status !== "done" && status !== "declined") throw new HandoffError("--status is accepted, done or declined");
      const note = flag("note");
      const h = ackHandoff({ ledger, id, by: sender, ...(status ? { status } : {}), ...(note ? { note } : {}), sessionId });
      console.log(redact(`Handoff #${h.id} ${h.status}.`));
      return;
    }
    const to = flag("to");
    const task = flag("task");
    if (!to || !task) throw new HandoffError('usage: opengate handoff --to <agent> --task "…" [--file <path>]…  |  handoff list [--to a] [--open]  |  handoff ack <id>');
    const h = dispatchHandoff({
      ledger, matrix: loadPolicy().handoff, sender, to, task, files: flags("file"), cwd: process.cwd(), sessionId,
    });
    console.log(redact(`Handed #${h.id} to ${h.to}${h.git ? ` (git state ${h.git.stateHash.slice(0, 12)})` : ""}.`));
  } catch (e) {
    if (!(e instanceof HandoffError)) throw e;
    console.error(redact(e.message));
    process.exitCode = 1;
  } finally { ledger.close(); }
}

function cmdPolicy(): void {
  if (argv[1] === "compile") { cmdPolicyCompile(); return; }
  if (argv[1] === "pack") { cmdPolicyPack(); return; }
  if (argv[1] === "prune") { cmdPolicyPrune(); return; }
  if (argv[1] === "log") { cmdPolicyLog(); return; }
  if (argv[1] === "diff") { if (argv.includes("--stale")) cmdPolicyStale(); else cmdPolicyDiff(); return; }
  if (argv[1] === "refresh") { cmdPolicyRefresh(); return; }
  if (argv[1] === "allow") { cmdPolicyAllow(); return; }
  // The current built-in rules as JSON — for reading, or for an `extends: "none"`
  // file that must carry its own set. Copied into an ordinary file they only
  // freeze: the built-ins already run beneath it (see `policy prune`).
  if (argv[1] === "builtin") { console.log(JSON.stringify(DEFAULT_POLICY.rules, null, 2)); return; }
  const home = loadPolicy();
  const project = loadProjectPolicy();
  const own = home.rules.length - (home.builtinCount ?? 0);
  console.log(`Home policy   ${policyPath()}  ${home === DEFAULT_POLICY ? "(built-in default)" : home.extends === "none" ? `(${home.rules.length} rule(s), built-ins OFF — extends: none)` : `(${own} rule(s) of yours, then ${home.builtinCount ?? 0} built-in(s))`}${home.cedar ? ` [cedar: ${home.cedar}]` : ""}`);
  console.log(`Project       ${project ? `${join(process.cwd(), ".opengate", "policy.json")} (${project.rules.length} rule(s), may only tighten)${project.cedar ? ` [cedar: ${project.cedar}]` : ""}` : "none"}`);
  console.log("");
  console.log(`default: ${home.default}`);
  if (home.approvals?.pending) console.log(`approvals.pending: ${home.approvals.pending} (a deferred request stays answerable that long; default 30m)`);
  if (home.approvals?.ttl) console.log(`approvals.ttl: ${home.approvals.ttl} (an approved call stays usable that long; default 2m)`);
  for (const r of home.rules) {
    const args = [
      ...Object.entries(r.argMatches ?? {}).map(([k, v]) => `${k || "*"}~/${v}/`),
      ...Object.entries(r.fileMatches ?? {}).map(([k, v]) => `file(${k})~/${v}/`),
    ].join(" ");
    const ex = ruleExpiry(r, Date.now());
    const life = ex.state === "none" ? "" : ex.state === "active" ? ` [expires ${r.expires}]` : ex.state === "ignored" ? ` [expiry ${String(r.expires)} ignored: tightening rules do not expire]` : ex.state === "expired" ? ` [EXPIRED ${r.expires} — inert]` : ` [expires unreadable: ${JSON.stringify(r.expires)} — treated as expired]`;
    console.log(`  ${r.action.padEnd(5)} ${r.tool.padEnd(8)} ${args}${r.source === "cedar" ? " [cedar]" : ""}${life}${home.timedAllows?.some((t) => JSON.stringify(t) === JSON.stringify(r)) ? " [timedAllows]" : ""}`);
    if (r.reason) console.log(`        ${r.reason}`);
  }
}

/**
 * `opengate approvals [--watch]` and `opengate approve|deny <id>` — the
 * terminal as an approval surface, beside the panel (approve gated calls from
 * the web or the command line). Same handoff as the panel: the
 * gate's panel approver writes `ApprovalRequested {via:"panel"}` and waits;
 * the answer here is `ApprovalDecision {via:"cli"}`. Same limits too: only in
 * the auto/bypass gap (where the harness shows no dialog), and only while
 * something is watching — `--watch` stamps the same presence file the panel
 * does, so an unwatched terminal never holds an agent waiting.
 */
function approvalLine(a: PendingPanelApproval, now = Date.now()): string {
  const left = Math.max(0, Math.round((a.expiresAt - now) / 1000));
  return `${a.nonce.slice(0, 8)}  ${a.toolName}  ${a.summary.replace(/\s+/g, " ").slice(0, 120)}\n          why: ${a.reason.replace(/\s+/g, " ").slice(0, 140)}  (${left}s left)`;
}

/** An authority verb run under an agent identity: say so, exit 2, change nothing. */
function refusedForAgent(what: string): boolean {
  const msg = agentRefusal(what);
  if (!msg) return false;
  console.error(msg);
  process.exitCode = 2;
  return true;
}

/** The one-time approval page's base URL, only while its server is actually running (a link to nowhere is worse than none). */
function livePhoneUrl(): string | undefined {
  return webServerLive() ? publicApprovalUrl() : undefined;
}

/** Hermes deferred asks: message the phone with whatever can answer (signed buttons if the chat loop runs, a one-time link if the page runs). */
function phoneNotifier(ledger: Ledger): NonNullable<Parameters<typeof runGate>[1]["deferredNotify"]> {
  const tg = telegramEnv();
  const base = livePhoneUrl();
  const timeout: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
  return {
    wantLink: Boolean(base && tg.token && tg.chat),
    waitMs: deferredWaitMs(),
    send: (n) => notifyApproval(n, {
      env: tg, ledger, fetch: timeout, inboxLive: inboxLive(), sweep: (at) => { spawnExpirySweep(at); },
      linkUrl: base && n.linkToken ? `${base}/a/${n.linkToken}` : undefined,
    }),
  };
}

function cmdApproveWeb(): void | Promise<void> {
  const sub = argv[1];
  if (refusedForAgent(`\`opengate approve-web ${sub ?? ""}\``)) return;
  const usage = () => console.log("Usage: opengate approve-web serve [--port 8787] [--host 127.0.0.1] [--lan] | url <https://…>|--off | totp setup|remove|status | status");
  if (sub === "url") {
    if (has("off")) { setPublicApprovalUrl(null); console.log("Public approval URL cleared."); return; }
    const u = argv[2];
    if (!u || !/^https?:\/\/[^\s]+$/.test(u)) { console.error("opengate: give the externally reachable base URL, e.g. https://gate.example.ts.net"); process.exitCode = 2; return; }
    if (u.startsWith("http://") && !/^http:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^/]*\.ts\.net)/.test(u)) console.error("opengate: warning — a plain http:// address that is not LAN/Tailscale sends the one-time link in clear text.");
    setPublicApprovalUrl(u); console.log(`Approval links will point to ${u.replace(/\/+$/, "")}/a/<token>. Start the page with: opengate approve-web serve`); return;
  }
  if (sub === "totp") {
    const act = argv[2];
    if (act === "setup") {
      const r = totpSetup();
      console.log(`Second factor on. Add this to your authenticator app (shown once):\n  secret: ${r.base32}\n  uri:    ${r.uri}\nApproving on the page now needs a 6-digit code; denying never does.`);
    } else if (act === "remove") console.log(totpRemove() ? "Second factor removed." : "No second factor was set.");
    else if (act === "status") console.log(totpConfigured() ? "TOTP: on" : "TOTP: off");
    else usage();
    return;
  }
  if (sub === "status") { for (const c of approvalChannels({ telegram: telegramEnv() })) console.log(`${c.live ? (c.healthy ? "●" : "▲") : (c.healthy ? "○" : "✗")} ${c.id.padEnd(9)} ${c.detail}${c.fix ? `\n            fix: ${c.fix}` : ""}`); return; }
  if (sub !== "serve") { usage(); return; }
  const host = flag("host") ?? "127.0.0.1";
  const port = Number(flag("port") ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("opengate: --port must be 0-65535"); process.exitCode = 2; return; }
  if (!isLoopback(host)) {
    if (!has("lan")) { console.error(`opengate: ${host} is not loopback. Reaching the page from the LAN needs --lan, and a second factor (opengate approve-web totp setup). A tunnel to 127.0.0.1 needs neither.`); process.exitCode = 2; return; }
    if (!totpConfigured()) { console.error("opengate: refusing to listen beyond loopback without a second factor — run `opengate approve-web totp setup` first."); process.exitCode = 2; return; }
  }
  const tg = telegramEnv();
  return startApprovalWeb({
    host, port,
    afterDecision: async (ledger) => { if (tg.token && tg.chat) await reconcileMessages(ledger, botApi(tg.token, tg.apiBase), Date.now(), reaskOpts()); },
    afterStore: (req) => closeMessages(tg, req, `✅ ${req.label} — stored. This link is spent.`),
  }).then(({ port: p }) => {
    console.log(`Approval page on http://${host}:${p}/a/<one-time token> — nothing else is served. Ctrl-C stops it.${publicApprovalUrl() ? "" : "\nSet where phones reach it: opengate approve-web url <https://…>"}`);
    return new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
  });
}

/**
 * `opengate telegram fix-env [--file <path>] [--apply]` - repair OPENGATE_TG_* lines a phone keyboard damaged (smart quotes, a
 * pasted `export`, a duplicate). Dry run by default; --apply keeps `<file>.bak-<ts>` (0600) first. Prints names and line numbers,
 * never a value. A masked (***) or empty value cannot be repaired - it needs `opengate telegram setup` or a fresh paste.
 */
function cmdTelegramFixEnv(): void {
  const given = flag("file");
  const files = given ? [resolve(given)] : telegramEnvFiles(homedir());
  if (!files.length) { console.log("No env file with OPENGATE_TG_* lines found (looked at the unit's EnvironmentFile= and ~/.hermes/.env). Pass --file <path>."); return; }
  let unresolved = 0;
  let repaired = 0;
  for (const file of files) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch (err) { console.error(`${file}: cannot read (${err instanceof Error ? err.message : String(err)})`); process.exitCode = 1; continue; }
    const found = scanTelegramEnvText(text);
    if (!found.length) { console.log(`${file}: OPENGATE_TG_* lines are plain ASCII, each set once - nothing to do`); continue; }
    for (const f of found) console.log(`${file}: ${describeTelegramFinding(f)}`);
    const fix = fixTelegramEnvText(text);
    unresolved += fix.unresolved.length;
    if (!has("apply")) { console.log(`  dry run - ${fix.fixed.length} repairable; add --apply to write (a backup ${file}.bak-<time> is kept)`); continue; }
    if (fix.text === text) continue;
    const backup = `${file}.bak-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
    writeFileSync(backup, text, { mode: 0o600 });
    const mode = statSync(file).mode & 0o777;
    writeFileSync(file, fix.text, { mode });
    repaired++;
    console.log(`  repaired ${fix.fixed.length} line(s); backup ${backup}`);
  }
  if (unresolved) { console.log(`${unresolved} value(s) are masked or empty: repair cannot invent them - run \`opengate telegram setup\` or paste the real value (plain ASCII, no quotes).`); process.exitCode = 1; }
  if (repaired) console.log("Now restart the listener so it reads the file: systemctl --user restart opengate-telegram.service (and restart the Hermes gateway only when the fleet is idle - its gate reads the same env).");
}

async function cmdTelegramCheck(): Promise<void> {
  const env = telegramEnv();
  if (!env.token) { console.error("Telegram is not connected — run `opengate telegram setup` first."); process.exitCode = 1; return; }
  const r = await probeTelegram(env);
  console.log(r.state === "ok" ? "Telegram: getUpdates answers — no other poller holds this bot." : `Telegram: ${r.state} — ${r.detail}`);
  if (r.state !== "ok") process.exitCode = 1;
}

function cmdApproveDeny(decision: "approve" | "deny"): void {
  if (refusedForAgent(`\`opengate ${decision}\``)) return;
  if (has("all")) { cmdApproveAll(decision); return; }
  const id = argv.slice(1).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--for");
  if (!id) { console.error(`Usage: opengate ${decision} <id>${decision === "approve" ? " [--for 1d|7d]" : ""}   (ids: opengate approvals)`); process.exitCode = 2; return; }
  // `--for 1d|7d|<n>m|h|d`: a standing approval for the exact same call (standing.ts). Default is once. Checked before anything is written.
  const forRaw = argv.find((a) => a.startsWith("--for="))?.slice(6) ?? flag("for");
  let forMs: number | undefined;
  if (argv.some((a) => a === "--for" || a.startsWith("--for="))) {
    if (decision === "deny") { console.error("opengate: --for applies to approve only (a denial is never standing)"); process.exitCode = 2; return; }
    const ms = parseStandingSpan(forRaw);
    if (ms === null) { console.error(`opengate: --for "${String(forRaw ?? "").slice(0, 20)}" is not a duration like 1d, 7d, 12h or 90m (1m–30d)`); process.exitCode = 2; return; }
    forMs = ms;
  }
  const ledger = new Ledger();
  try {
    const home = loadPolicy();
    const r = answerById(ledger, id, decision, Date.now(), { useMs: deferredWindowsFor(home).useMs, ...(forMs !== undefined ? { forMs, policy: home } : {}) });
    if (r.ok) console.log(r.message);
    else { console.error(`opengate: ${r.message}`); process.exitCode = 1; }
  } finally {
    ledger.close();
  }
}

/**
 * `opengate approve --all [--agent <name>] [--for 7d]` — "Genel onay": every ask of one agent passes for a period (standing.ts).
 * Operator terminal only (refusedForAgent ran first); `--for` defaults to 7d and is capped by approvals.standingMax. `--agent` may be
 * left out only while the waiting asks all belong to one agent.
 */
function cmdApproveAll(decision: "approve" | "deny"): void {
  if (decision === "deny") { console.error("opengate: --all applies to approve only (a denial is never blanket)"); process.exitCode = 2; return; }
  const agentRaw = argv.find((a) => a.startsWith("--agent="))?.slice(8) ?? flag("agent");
  const forRaw = argv.find((a) => a.startsWith("--for="))?.slice(6) ?? flag("for");
  const ledger = new Ledger();
  try {
    const home = loadPolicy();
    let forMs = blanketSpanMs(home);
    if (forRaw !== undefined) {
      const ms = parseStandingSpan(forRaw);
      if (ms === null) { console.error(`opengate: --for "${String(forRaw).slice(0, 20)}" is not a duration like 1d, 7d, 12h or 90m (1m–30d)`); process.exitCode = 2; return; }
      forMs = ms;
    }
    let agent = typeof agentRaw === "string" ? agentRaw.trim() : "";
    if (!agent) {
      const seen = new Set(pendingApprovals(ledger).map((a) => requestAgent(ledger, a.nonce)).filter((x): x is string => x !== null));
      if (seen.size !== 1) { console.error(`opengate: say which agent: opengate approve --all --agent <name> --for 7d${seen.size > 1 ? `   (waiting asks belong to: ${[...seen].join(", ")})` : ""}`); process.exitCode = 2; return; }
      agent = [...seen][0]!;
    }
    const r = createBlanket(ledger, { agent, forMs, via: "cli", policy: home });
    if (!r.ok) { console.error(`opengate: ${r.message}`); process.exitCode = 1; return; }
    const g = r.grant;
    console.log(`BLANKET approval ${g.id}: every ask of ${g.agent} passes without asking until ${new Date(g.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC (${standingSpanText(g.spanMs)}) — except: ${blanketExclude(home).join(", ") || "nothing"}; denies still deny. Each pass is a StandingGrantUsed receipt. List: opengate grants · end it: opengate revoke ${g.id} (or --all)`);
  } finally {
    ledger.close();
  }
}

/** `opengate grants [--all] [--json]` — the standing approvals (standing.ts): id, agent, tool, redacted input, cwd, expiry, uses. Read-only. */
function cmdGrants(): void {
  const ledger = new Ledger();
  try {
    const policy = loadPolicy();
    const now = Date.now();
    const all = grantViews(ledger, policy, now);
    const shown = has("all") ? all : all.filter((g) => g.state === "active" || g.state === "off");
    if (has("json")) { console.log(JSON.stringify(shown.map(({ fp: _fp, ...g }) => ({ ...g, summary: redact(g.summary) })), null, 2)); return; }
    if (!standingEnabled(policy)) console.log("Standing approvals are OFF (policy approvals.standing: false): no grant matches while that holds.");
    if (!shown.length) { console.log(has("all") ? "No standing grants were ever made." : "No active standing grants. (A phone answer of 1 gün / 7 gün, or `opengate approve <id> --for 7d`, makes one; `opengate approve --all --agent <name>` makes a blanket.)"); return; }
    for (const g of shown) console.log(grantLine(g, now, policy));
    console.log(`\nEnd one: opengate revoke <id> · all: opengate revoke --all · cap ${standingSpanText(standingMaxMs(policy))} (approvals.standingMax)`);
  } finally {
    ledger.close();
  }
}

/** `opengate revoke <grant-id>|--all` — end standing approvals now. Human-only, like approve. */
function cmdRevoke(): void {
  if (refusedForAgent("`opengate revoke`")) return;
  const which = has("all") ? "all" : argv[1];
  if (!which || which.startsWith("--")) { console.error("Usage: opengate revoke <grant-id> | --all   (ids: opengate grants)"); process.exitCode = 2; return; }
  const ledger = new Ledger();
  try {
    const r = revokeGrants(ledger, loadPolicy(), which, "cli");
    if (r.ok) console.log(r.message);
    else { console.error(`opengate: ${r.message}`); process.exitCode = 1; }
  } finally {
    ledger.close();
  }
}

async function cmdApprovals(): Promise<void> {
  if (has("channels")) {
    for (const c of approvalChannels({ telegram: telegramEnv() })) console.log(`${c.live ? (c.healthy ? "●" : "▲") : (c.healthy ? "○" : "✗")} ${c.id.padEnd(9)} ${c.detail}${c.fix ? `\n            fix: ${c.fix}` : ""}`);
    return;
  }
  if (has("watch") && refusedForAgent("`opengate approvals --watch` (it answers asks and marks the panel as watched)")) return;
  if (!has("watch")) {
    const ledger = new Ledger();
    try {
      const list = pendingApprovals(ledger);
      if (!list.length) {
        console.log("No approval is waiting. Asks reach this list in auto/bypass mode while `opengate approvals --watch` or the panel is open, and always from Hermes (its blocked calls wait here for 10 minutes).");
        return;
      }
      for (const a of list) console.log(approvalLine(a));
      console.log("\nAnswer: opengate approve <id> · opengate deny <id>");
    } finally {
      ledger.close();
    }
    return;
  }
  console.log("Watching for gate asks (auto/bypass mode). Type  a <id>  to approve,  d <id>  to deny — or just  a / d  for the newest. Ctrl-C stops; silence is a deny.");
  const shown = new Set<string>();
  let newest: string | null = null;
  const tick = () => {
    markPresence();
    const ledger = new Ledger();
    try {
      for (const a of pendingApprovals(ledger)) {
        newest = a.nonce;
        if (shown.has(a.nonce)) continue;
        shown.add(a.nonce);
        console.log(`\n${approvalLine(a)}`);
      }
    } catch (err) {
      logError(err);
    } finally {
      ledger.close();
    }
  };
  tick();
  const timer = setInterval(tick, 2000);
  if (!process.stdin.isTTY) {
    // No keyboard (a background watcher): keep presence and print; answer with `opengate approve|deny <id>`.
    await new Promise<void>((resolve) => process.once("SIGINT", () => { clearInterval(timer); resolve(); }));
    return;
  }
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const m = line.trim().match(/^([ad])(?:\s+([0-9a-f]+))?$/i);
    if (!m) { if (line.trim()) console.log("a <id> approves, d <id> denies"); return; }
    const ledger = new Ledger();
    try {
      const target = m[2] ?? newest;
      if (!target) { console.log("nothing is waiting"); return; }
      console.log(answerById(ledger, target, m[1]!.toLowerCase() === "a" ? "approve" : "deny", Date.now(), { useMs: deferredWindowsFor(loadPolicy()).useMs }).message);
    } finally {
      ledger.close();
    }
  });
  await new Promise<void>((resolve) => {
    const stop = () => { clearInterval(timer); rl.close(); resolve(); };
    process.once("SIGINT", stop);
    rl.once("close", () => { clearInterval(timer); resolve(); });
  });
}

/**
 * `opengate record off|on|status` — keep this project's content out of the
 * ledger (norecord.ts). The marker lives at the project root, so it covers
 * every subdirectory and worktree; the gate is unaffected either way.
 */
function cmdRecord(): void {
  const sub = argv[1] ?? "status";
  const path = norecordPath(process.cwd());
  const off = existsSync(path);
  if (sub === "status") {
    console.log(off ? `Recording is OFF for this project (${path}). The gate still decides and keeps its receipts.` : "Recording is on for this project.");
    return;
  }
  if (sub !== "off" && sub !== "on") { console.error("Usage: opengate record off|on|status"); process.exitCode = 2; return; }
  if ((sub === "off") === off) { console.log(`Already ${sub}.`); return; }
  if (sub === "off") writeFileSync(path, "Golden Gate keeps no prompt, tool input or tool output from this project. `opengate record on` undoes it.\n");
  else rmSync(path, { force: true });
  const ledger = new Ledger();
  try {
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: sub === "off" ? "RecordingOff" : "RecordingOn", cwd: process.cwd(), payload: { marker: NORECORD_FILE } });
  } finally {
    ledger.close();
  }
  console.log(sub === "off" ? `Recording is OFF for this project — ${path}. The gate still decides.` : "Recording is on again for this project.");
}

/**
 * The PermissionRequest hook (away.ts). Prints a decision only while the
 * operator is away AND a person answered; otherwise nothing, and Claude Code
 * shows its own dialog as usual. Any failure prints nothing.
 */
async function cmdPermission(): Promise<void> {
  if (process.env[DISTILL_MARKER]) return;
  try {
    if (!awayState().on) return; // at the desk: out of the way, before reading anything else
    const input = JSON.parse(await readStdin()) as PermissionInput;
    const policy = loadPolicy();
    const scope = matchApproverScope(policy.approvers, input.cwd ?? null);
    const builders = {
      telegramFor: (chatEnvName: string) => telegramApprover({ ...telegramEnv(), chat: secretRef(chatEnvName), chat2: undefined }, { deadlineMs: AWAY_DEADLINE_MS, inboxLive: () => inboxLive(), publicUrl: livePhoneUrl() }),
      smtpFor: (toEnvName: string) => smtpApprover({ ...smtpEnv(), to: secretRef(toEnvName) }, { deadlineMs: AWAY_DEADLINE_MS }),
    };
    const approver = scope ? scopedApprover(scope, builders) : chainApprover({
      telegram: telegramApprover(telegramEnv(), { deadlineMs: AWAY_DEADLINE_MS, inboxLive: () => inboxLive(), publicUrl: livePhoneUrl(), channels: channelsFromEnv().channels }),
      smtp: smtpApprover(smtpEnv(), { deadlineMs: AWAY_DEADLINE_MS }),
      ...(policy.approver ? { forced: policy.approver } : {}),
    });
    const ledger = new Ledger();
    try {
      const out = await answerPermission(input, { approver, ledger, agent: agentName() });
      if (out) process.stdout.write(out);
    } finally {
      ledger.close();
    }
  } catch (err) {
    logError(err);
  }
}

/**
 * `opengate halt [--reason "…"] [--for 1h]` · `opengate halt status` · `opengate resume` — the kill switch (halt.ts).
 * Governance verbs: an agent identity is refused here and the gate asks about the command text (policy.ts), so
 * only the operator's terminal stops or restarts the agents. With sync configured the state is published as a
 * signed record to the other devices (sync-layers.ts).
 */
async function cmdHalt(): Promise<void> {
  const home = opengateHome();
  if (argv[1] === "status") {
    const line = haltLine(activeHalt(home));
    console.log(line ?? "Not halted.");
    return;
  }
  if (refusedForAgent("`opengate halt`")) return;
  const forRaw = flag("for");
  const forMs = forRaw ? parseDuration(forRaw) : null;
  if (forRaw && !forMs) { console.error("--for takes a duration like 45m or 2h"); process.exitCode = 2; return; }
  const state = setHalt(home, { reason: flag("reason") ?? null, forMs, by: actorFromEnv() });
  // New calls are denied from here on; now stop what is already running under the governed sessions (proc-tree.ts). Fail-soft: the stop holds either way.
  const keepProcesses = has("keep-processes");
  let stopped: KillReport | null = null;
  if (!keepProcesses) { try { stopped = await killSessionTrees(home); } catch { /* in force already; a failed kill is reported as none stopped */ } }
  const ledger = new Ledger();
  try {
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "manual", eventType: "HaltSet", cwd: process.cwd(), payload: { id: state.id, until: state.until, reason: state.reason, by: state.by, ...(stopped ? { stopped: stopped.killed.slice(0, 50), sessions: stopped.harnesses.length, survivors: stopped.survivors.slice(0, 50) } : { stopped: "skipped" }) } });
    // Incident mode ends "Her şeye onay" for good (standing.ts): it does not come back at `resume`.
    endTrustAll(ledger, loadPolicy(), { by: "cli", why: INCIDENT_WHY });
  } catch { /* the halt is in force; a failed receipt must not undo it */ } finally { ledger.close(); }
  if (syncConfigured(home)) requestPush(home);
  console.log(`HALTED${state.until ? ` until ${state.until}` : ""}: every tool call except reading this project's files is denied ("halted by operator")${syncConfigured(home) ? "; other devices follow at their next sync" : ""}. Lift it with \`opengate resume\` in your own terminal.`);
  console.log(stopped ? killLine(stopped) : "Running processes were left alone (--keep-processes).");
  if (stopped?.survivors.length) console.log(`Still running after SIGKILL: ${stopped.survivors.slice(0, 10).join(", ")} (not ours to stop, or in an uninterruptible state).`);
}

function cmdResume(): void {
  if (refusedForAgent("`opengate resume`")) return;
  const home = opengateHome();
  const cur = readHalt(home);
  if (cur === null || (cur !== "corrupt" && !cur.halted)) { console.log("Not halted."); return; }
  const state = clearHalt(home, { by: actorFromEnv() });
  const ledger = new Ledger();
  try {
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "manual", eventType: "HaltCleared", cwd: process.cwd(), payload: { id: state.id, by: state.by, was: cur === "corrupt" ? "unreadable" : cur.id } });
  } catch { /* the halt is lifted; a failed receipt must not undo it */ } finally { ledger.close(); }
  if (syncConfigured(home)) requestPush(home);
  console.log(`Resumed. The gate decides by policy again${syncConfigured(home) ? "; other devices follow at their next sync" : ""}.`);
}

/** `opengate away on [--for 2h] | off | status` — route the permission dialog to the phone. */
function cmdAway(): void {
  const sub = argv[1] ?? "status";
  const state = awayState();
  if (sub === "status") {
    console.log(state.on
      ? `Away: ON since ${new Date(state.since ?? Date.now()).toLocaleTimeString()}${state.until ? `, until ${new Date(state.until).toLocaleTimeString()}` : ""}. Permission dialogs go to your approver; no answer keeps the dialog on screen.`
      : "Away: off — permission dialogs stay on the screen.");
    return;
  }
  if (sub !== "on" && sub !== "off") { console.error("Usage: opengate away on [--for 2h] | off | status"); process.exitCode = 2; return; }
  const forMs = sub === "on" ? parseDuration(flag("for")) : null;
  if (sub === "on" && flag("for") && !forMs) { console.error("--for takes a duration like 45m or 2h"); process.exitCode = 2; return; }
  const next = setAway(sub === "on", forMs ? { forMs } : {});
  const ledger = new Ledger();
  try {
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: sub === "on" ? "AwayOn" : "AwayOff", cwd: process.cwd(), payload: { until: next.until ?? null } });
  } finally {
    ledger.close();
  }
  if (sub === "off") { console.log("Away: off."); return; }
  const tg = telegramEnv();
  const channel = tg.token && tg.chat ? "Telegram" : "your configured approver (none found — run `opengate telegram setup`)";
  console.log(`Away: ON${next.until ? ` until ${new Date(next.until).toLocaleTimeString()}` : ""}. Claude Code's permission dialogs go to ${channel}; no answer in ${AWAY_DEADLINE_MS / 60_000} min keeps the dialog on screen.`);
}

/**
 * `opengate checkpoint list | show <id> | restore <id> [paths…] [--yes]` — the
 * restore points the gate took before destructive shell commands. Found from
 * the GateDecision receipts that carry them; restoring is a dry run until
 * `--yes`, only ever puts back files that existed in the snapshot (newer
 * files are left alone), and leaves a CheckpointRestored receipt.
 */
function cmdCheckpoint(): void {
  const sub = argv[1] ?? "list";
  const ledger = new Ledger();
  try {
    const points = checkpointPoints(ledger);
    if (sub === "list") {
      if (!points.length) { console.log("No restore points yet. The gate takes one before a destructive shell command in a git repository."); return; }
      for (const x of points.slice(0, Number(flag("limit") ?? 15))) {
        console.log(`${x.cp.id}  ${x.ts.slice(0, 16).replace("T", " ")}  before ${x.cp.kind}  ${redact(x.summary).slice(0, 70)}${x.cp.copied ? `  (+${x.cp.copied} copied)` : ""}`);
      }
      console.log("\nShow one: opengate checkpoint show <id> · put files back: opengate checkpoint restore <id> [paths…] --yes");
      return;
    }
    const id = argv[2];
    const x = points.find((p) => p.cp.id === id);
    if (!id || !x) { console.error(`opengate: no restore point '${id ?? ""}' — see opengate checkpoint list`); process.exitCode = 1; return; }
    // The repository the snapshot was taken in — the receipt's own record, since
    // `cd repo && …` runs somewhere other than the session's directory.
    const where = x.cp.root ?? x.cwd;
    if (!where) { console.error("opengate: that receipt has no directory to restore into"); process.exitCode = 1; return; }
    let root: string;
    try {
      root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: where, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      console.error(`opengate: ${redact(where)} is no longer a git repository`); process.exitCode = 1; return;
    }
    const paths = argv.slice(3).filter((a) => !a.startsWith("--"));
    const plan = planRestore(root, x.cp.ref, opengateHome(), x.cp.id, paths);
    console.log(`Restore point ${x.cp.id} — taken before ${x.cp.kind}: ${redact(x.summary).slice(0, 100)}`);
    console.log(`  ${plan.changed.length} file(s) differ from it in ${redact(root)}${plan.changed.length ? ":" : ""}`);
    for (const f of plan.changed.slice(0, 40)) console.log(`    ${redact(f)}`);
    if (plan.changed.length > 40) console.log(`    … and ${plan.changed.length - 40} more`);
    if (plan.copies.length) console.log(`  ${plan.copies.length} copied file(s) outside git's view: ${plan.copies.map((c) => redact(c)).join(", ")}`);
    if (sub === "show") return;
    if (sub !== "restore") { console.error("Usage: opengate checkpoint list | show <id> | restore <id> [paths…] [--yes]"); process.exitCode = 2; return; }
    if (!has("yes")) { console.log("\nDry run. Add --yes to put these back (files created after the restore point are left alone)."); return; }
    const done = applyRestore(plan, opengateHome(), x.cp.id);
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "CheckpointRestored", cwd: root, payload: { checkpoint: x.cp.id, from: x.event, restored: done.restored, copiesBack: done.copiesBack } });
    console.log(`Restored ${done.restored} file(s)${done.copiesBack ? ` and ${done.copiesBack} copied file(s)` : ""} from ${x.cp.id}.`);
  } finally {
    ledger.close();
  }
}

/**
 * `opengate telegram chat [--once]` — the brain on the phone (telegram-chat.ts).
 * Runs until stopped; while it runs it is the only reader of the bot's updates,
 * and gate approvals come back through it.
 */
/**
 * Edits the Telegram messages of requests that were answered or have expired (buttons removed, outcome stated).
 * With --at it first sleeps until that instant: the gate starts one of these, detached, for every request it sends,
 * so an unanswered request does not keep tappable buttons (expiry-sweep.ts).
 */
/** "Yeniden iste" needs someone to read the press: an expired message keeps the button only while the chat loop is listening. */
function reaskOpts(): { reaskSecret?: Buffer } {
  try { return inboxLive() ? { reaskSecret: approvalSecret() } : {}; } catch { return {}; }
}

async function cmdTelegramReconcile(): Promise<void> {
  const env = telegramEnv();
  if (!env.token || !env.chat) return;
  const at = Number(flag("at"));
  if (has("at") && Number.isFinite(at)) await new Promise<void>((resolve) => setTimeout(resolve, sweepDelayMs(at)));
  const ledger = new Ledger();
  try {
    const n = await reconcileMessages(ledger, botApi(env.token, env.apiBase), Date.now(), reaskOpts());
    if (!has("at")) console.log(`Edited ${n} message(s).`);
  } finally { ledger.close(); }
}

async function cmdTelegramChat(): Promise<void> {
  const env = telegramEnv();
  if (!env.token || !env.chat) { console.error("Telegram is not connected — run `opengate telegram setup` first."); process.exitCode = 1; return; }
  const ledger = new Ledger();
  let stopping = false;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });
  try {
    const teamSeam = (await import("./team-gate.ts")).telegramTeamSeam(opengateHome(), ledger);
    const deps = { ledger, store: new MemoryStore(ledger), api: botApi(env.token, env.apiBase), chat: env.chat.trim(), ...(env.chat2?.trim() ? { chat2: env.chat2.trim() } : {}), users: env.users, ...(teamSeam ? { team: teamSeam } : {}) };
    if (!has("once")) console.log("Listening on Telegram. Write 'yardım' to your bot. Ctrl-C stops; gate approvals come back through this loop while it runs.");
    const n = await runChat({ ...deps, once: has("once"), stop: () => stopping });
    if (has("once")) console.log(`Handled ${n} update(s).`);
  } finally {
    ledger.close();
  }
}

/**
 * `opengate telegram service install|remove|status` — keep the chat loop
 * running (macOS launchd, KeepAlive; restarts it if it exits). Linux gets the
 * unit to install by hand: a systemd user service is the operator's to enable.
 */
function cmdTelegramService(): void {
  const sub = argv[2] ?? "status";
  const label = "com.opengate.telegram-chat";
  const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const script = realpathSync(process.argv[1]!);
  if (process.platform !== "darwin") {
    // A ready unit, not a hint: EnvironmentFile (the env file the token lives in), quoted ExecStart, Restart, install target.
    // Nothing is written - a systemd user unit is the operator's to create.
    const home = homedir();
    const hermesEnv = join(home, ".hermes", ".env");
    console.log(telegramServiceInstructions({
      node: process.execPath, script, unitPath: "~/.config/systemd/user/opengate-telegram.service",
      envFile: existsSync(hermesEnv) ? "%h/.hermes/.env" : "%h/.config/opengate/telegram.env",
      ...(process.env.OPENGATE_HOME ? { opengateHome: process.env.OPENGATE_HOME } : {}),
    }));
    return;
  }
  const domain = `gui/${process.getuid?.() ?? 0}`;
  if (sub === "status") {
    console.log(`${existsSync(plist) ? "installed" : "not installed"} · ${inboxLive() ? "listening now" : "not listening"}`);
    return;
  }
  if (sub === "remove") {
    try { execFileSync("launchctl", ["bootout", domain, plist], { stdio: "ignore" }); } catch { /* not loaded */ }
    rmSync(plist, { force: true });
    console.log("Removed. Gate approvals go back to polling Telegram themselves.");
    return;
  }
  if (sub !== "install") { console.error("Usage: opengate telegram service install|remove|status"); process.exitCode = 2; return; }
  const env = telegramEnv();
  if (!env.token || !env.chat) { console.error("Telegram is not connected — run `opengate telegram setup` first."); process.exitCode = 1; return; }
  const logs = join(opengateHome(), "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const x = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${x(process.execPath)}</string>
    <string>${x(script)}</string>
    <string>telegram</string>
    <string>chat</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${x(join(logs, "telegram-chat.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${x(join(logs, "telegram-chat.err.log"))}</string>
</dict>
</plist>
`;
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, content, { mode: 0o600 });
  try { execFileSync("launchctl", ["bootout", domain, plist], { stdio: "ignore" }); } catch { /* not loaded yet */ }
  execFileSync("launchctl", ["bootstrap", domain, plist], { stdio: "pipe" });
  const ledger = new Ledger();
  try { ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "TelegramServiceInstalled", payload: { label } }); } finally { ledger.close(); }
  console.log(`Installed and started (${label}). Write 'yardım' to your bot. Stop it with: opengate telegram service remove`);
}

/** `opengate approvers` — read-only table of who gets asked in each scope
 * (2.43). Never prints an env var's value, only whether it is set. */
/** K3: a team without a server — identity, roster, signed push/pull through a shared folder (team.ts). */
function cmdTeam(): void {
  const sub = argv[1];
  const home = opengateHome();
  const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
  const USAGE = "Usage: opengate team init --name <me> | whoami | add <name> --pubkey <file|string> [--role r]… | remove <name> | list | roles | push <dir> [--scope <dir>]… | pull <dir> | status [--json]";
  if (sub === "roles") {
    console.log(ROLE_DOCS.map((r) => `  ${r.role.padEnd(18)} ${r.can}`).join("\n"));
    return;
  }
  const ledger = new Ledger();
  try {
    switch (sub) {
      case "init": {
        const name = flag("name");
        if (!name) throw new Error("team init needs --name <me>");
        const id = initIdentity(home, ledger, name, sessionId);
        console.log(redact(`Team identity '${id.name}' created (${id.fingerprint}).\nShare this line with teammates (it is public):\n  ${publicKeyLine(id)}`));
        break;
      }
      case "whoami": {
        const id = loadIdentity(home);
        if (!id) throw new Error("no team identity — run `opengate team init --name <me>`");
        console.log(redact(`${id.name}  ${id.fingerprint}\n  ${publicKeyLine(id)}`));
        break;
      }
      case "add": {
        const name = argv[2];
        const raw = flag("pubkey");
        if (!name || name.startsWith("--") || !raw) throw new Error("team add <name> --pubkey <file|string> [--role r]");
        const text = existsSync(raw) ? readFileSync(raw, "utf8") : raw;
        const roles = flags("role").flatMap((r) => r.split(","));
        const res = addMember(ledger, { name, publicKey: text, roles }, sessionId);
        console.log(redact(`${res.action}: ${res.member.name}  ${res.member.fingerprint}  ${res.member.roles.join(",")}`));
        break;
      }
      case "remove": {
        const name = argv[2];
        if (!name) throw new Error("team remove <name>");
        const m = removeMember(ledger, name, sessionId);
        console.log(redact(`removed: ${m.name} (${m.fingerprint}) — anything this key signs is now refused`));
        break;
      }
      case "list": {
        const r = roster(ledger);
        const me = loadIdentity(home)?.fingerprint;
        console.log(redact(r.members.map((m) => `  ${(m.fingerprint === me ? "* " : "  ") + m.name.padEnd(16)} ${m.fingerprint}  ${m.roles.join(",")}`).join("\n") || "  (empty roster)"));
        if (r.revoked.length) console.log(redact(`  revoked: ${r.revoked.map((x) => `${x.name} (${x.fingerprint})`).join(", ")}`));
        break;
      }
      case "push": {
        const dir = argv[2];
        if (!dir || dir.startsWith("--")) throw new Error("team push <dir> [--scope <dir>]…");
        const scopes = flags("scope");
        const res = teamPush(ledger, home, dir, scopes.length ? scopes : [process.cwd()], sessionId);
        for (const f of res.files) console.log(redact(`  pushed ${f.scope}: ${f.facts} fact(s), ${f.events} event(s), ${f.golden} golden → ${f.file}`));
        for (const s of res.empty) console.log(redact(`  nothing to push for ${s}`));
        break;
      }
      case "pull": {
        const dir = argv[2];
        if (!dir || dir.startsWith("--")) throw new Error("team pull <dir>");
        const res = teamPull(ledger, home, dir, sessionId);
        console.log(redact(`Pulled ${res.files} file(s): ${res.imported.length} imported, ${res.seen} already imported, ${res.own} own, ${res.refused.length} refused.`));
        for (const i of res.imported) console.log(redact(`  + ${i.signer} (${i.fingerprint}): ${i.facts} fact(s), ${i.events} event(s)${i.golden ? `, ${i.golden} golden` : ""}${i.goldenRefused ? `, ${i.goldenRefused} golden refused (not curator)` : ""}`));
        for (const r of res.refused) console.log(redact(`  - refused ${r.file}: ${r.reason}${r.fingerprint ? ` (${r.fingerprint})` : ""}${r.detail ? ` — ${r.detail}` : ""}`));
        break;
      }
      case "status": {
        const s = teamStatus(ledger, home);
        if (has("json")) { console.log(JSON.stringify(redactValue(s), null, 2)); break; }
        console.log(redact([
          `me       ${s.me ? `${s.me.name}  ${s.me.fingerprint}` : "(no identity — team init --name <me>)"}`,
          `members  ${s.members.length}${s.revoked ? ` (${s.revoked} revoked)` : ""}`,
          `push     ${s.lastPush ? `${s.lastPush.ts}, ${s.lastPush.files} file(s)` : "never"}`,
          `pull     ${s.lastPull ? `${s.lastPull.ts}, ${s.lastPull.imported} imported, ${s.lastPull.refused} refused` : "never"}`,
        ].join("\n")));
        break;
      }
      default:
        console.error(USAGE);
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

function defaultDeviceName(): string {
  const name = hostname().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return name || "device";
}

/** S0 pairing is deliberately interactive: the first device stays online long enough to wrap K once. */
async function cmdDevices(): Promise<void> {
  const sub = argv[1];
  const home = opengateHome();
  const ledger = new Ledger();
  const keys = new DefaultSyncKeyStore();
  try {
    if (sub === "list") {
      console.log(redact(describeDevices(home, ledger).join("\n")));
      return;
    }
    if (sub === "remove") {
      const removal = await removeDevice({ home, ledger, keys, target: argv[2], yes: has("yes"), tty: Boolean(process.stdin.isTTY), ask: (question) => askYes(question, false) });
      console.log(redact(removal.lines.join("\n")));
      return;
    }
    if (sub === "pair") {
      let current: ReturnType<typeof readSyncSettings> | null = null;
      try { current = readSyncSettings(home); } catch { /* first device */ }
      const address = flag("hub") ?? current?.hubs[0];
      if (!address) throw new Error("devices pair needs a hub: --hub folder:<path> | ssh://host/path | http(s)://host:port (opengate hub serve) | git:<url> | s3://bucket/prefix | webdav(s)://host/path");
      const name = flag("name") ?? loadIdentity(home)?.name ?? current?.deviceName ?? defaultDeviceName();
      const hub = hubFromAddress(address, undefined, { home });
      const offer = await beginPair({ home, ledger, hub, name, keys });
      // #185: the address is persisted only once the hub has accepted the offer — an unreachable or
      // mistyped hub must not become this device's hub (a later `pair` without --hub would reuse it).
      const createdSettings = !current;
      if (createdSettings) writeSyncSettings(home, { deviceName: name, hubs: [address], epoch: 1 }, ledger);
      console.log(redact(["Pairing code (valid 10 minutes, once):", offer.code, `This device: ${offer.fingerprint}`, `Key storage: ${keys.description}`, "Waiting for the other device…"].join("\n")));
      // Asked BEFORE the key is wrapped (review, 29.09: v1 printed "compare" after K had left).
      const confirm = async (peer: { name: string; fingerprint: string }): Promise<boolean> => {
        console.log(redact(`Device "${peer.name}" wants to join: ${peer.fingerprint}\nCheck that the other screen shows exactly this fingerprint.`));
        if (has("yes")) return true;
        if (!process.stdin.isTTY) {
          console.log("No terminal to ask on, so the key is not sent. Run with --yes to allow without asking.");
          return false;
        }
        return askYes("Send this device the sync key?", false);
      };
      let result: Awaited<ReturnType<typeof completePair>>;
      try {
        result = await completePair(offer, { home, ledger, hub, keys, confirm });
      } catch (err) {
        // A pairing that never completed (expired, declined, bad request) leaves no hub behind either.
        if (createdSettings) rmSync(join(home, "sync.json"), { force: true });
        throw err;
      }
      console.log(redact(`Paired ${result.peerFingerprint}.`));
      return;
    }
    if (sub === "join") {
      const code = argv[2];
      if (!code || code.startsWith("--")) throw new Error("devices join <code> [--hub <this device's path to the same hub>] [--name <device>] [--replace-key]");
      const name = flag("name") ?? loadIdentity(home)?.name ?? defaultDeviceName();
      const onWaiting = (fingerprint: string): void => {
        console.log(redact(`This device: ${fingerprint}\nWaiting for the first device to confirm this fingerprint…`));
      };
      const replaceKey = has("replace-key");
      const hadKey = keys.get() !== undefined;
      // --hub: the same hub as this device reaches it — a synced folder sits at a different path on
      // every machine (Drive on macOS vs Windows). Safe to override: the hub is untrusted, the code's secret is not.
      const hubFlag = flag("hub");
      const hub = hubFlag ? hubFromAddress(hubFlag, undefined, { home }) : undefined;
      const result = await joinPair(code, { home, ledger, name, keys, onWaiting, replaceKey, ...(hub ? { hub } : {}) });
      // A deliberate key replacement is the only case that may rewrite an existing sync.json (30.09 review 3, pairing 1).
      // Env-only platforms (no keychain) always "have a key" — OPENGATE_SYNC_KEY — so a first join must also write when no sync.json exists yet.
      let hadSettings = true;
      try { readSyncSettings(home); } catch { hadSettings = false; }
      if (!hadKey || replaceKey || !hadSettings) writeSyncSettings(home, { deviceName: name, hubs: [hubFlag ?? result.hub], epoch: 1 }, ledger);
      console.log(redact([`Paired with ${result.peerFingerprint} (the device this code names).`, `Hub: ${hubFlag ?? result.hub}`, `Key storage: ${keys.description}`].join("\n")));
      return;
    }
    throw new Error("Usage: opengate devices pair [--hub <hub>] [--name n] [--yes] | join <code> [--hub <hub>] [--name n] [--replace-key] | list | remove <name|fingerprint> [--yes]");
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

async function cmdSync(): Promise<void> {
  const sub = argv[1] ?? "status";
  const home = opengateHome();
  const ledger = new Ledger();
  let runtime = false;
  try {
    // S1 runtime: `sync push` (the Stop hook's detached push) and `sync agent …` (sync-agent.ts).
    if (sub === "push" || sub === "agent") { runtime = true; process.exitCode = await syncRuntimeCli(argv.slice(1), { home, ledger }); return; }
    if (sub === "now") {
      const result = await syncNow({ home, ledger });
      if (has("json")) console.log(JSON.stringify(redactValue(result), null, 2));
      else {
        console.log(redact(`Sync: ${result.pushed} pushed, ${result.pulled} pulled, ${result.applied} op(s) applied, ${result.queued} queued.`));
        for (const problem of result.problems) console.log(redact(`  ${problem.kind}: ${problem.device ?? problem.hub}${problem.seq ? `/${problem.seq}` : ""} — ${problem.detail}`));
      }
      return;
    }
    if (sub === "status") {
      const status = await syncStatus({ home, ledger });
      if (has("json")) console.log(JSON.stringify(redactValue(status), null, 2));
      else {
        console.log(redact(`own seq  ${status.ownSeq}\nqueued   ${status.queued}\n${layerStatus(home)}`));
        for (const hub of status.hubs) console.log(redact(`hub      ${hub.address}  ${hub.reachable ? `reachable ${hub.ms} ms · lag ${hub.lag ?? "?"}${hub.ownMissing ? ` · missing ${hub.ownMissing} of this device's records (refilled next run)` : ""} · ${JSON.stringify(hub.heads)}` : `unreachable — ${hub.error ?? "no answer"}`}`));
        for (const cycle of status.cycles) console.log(redact(`cycle    ${cycle} — none of these facts stands; resolve with \`opengate fact correct <id> \"<what is true>\"\` using a local id`));
      }
      return;
    }
    if (sub === "migrate") {
      const to = flag("to");
      if (!to || to.startsWith("--")) throw new Error("Usage: opengate sync migrate --to <hub> [--replace] [--json]");
      const result = await migrateHubs({ home, ledger, to, replace: has("replace") });
      if (has("json")) console.log(JSON.stringify(redactValue(result), null, 2));
      else console.log(redact(`Migrated to ${result.target}: ${result.copied} copied, ${result.skipped} already there, ${result.verified} verified byte for byte. Hubs now: ${result.hubs.join(", ")}`));
      return;
    }
    throw new Error("Usage: opengate sync now [--json] | status [--json] | push [--quiet] | agent [--once] | agent install|remove|status | migrate --to <hub> [--replace]");
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    ledger.close();
    // A guarded hub call that was cut may still hold a socket or a child: end once output is out.
    if (runtime && !["install", "remove", "status"].includes(argv[2] ?? "")) exitWhenFlushed(Number(process.exitCode ?? 0));
  }
}

function cmdApprovers(): void {
  console.log(renderApprovers(loadPolicy(), loadProjectPolicy()));
}

/**
 * `opengate secret set|get|list|remove|status` (K2.2) — the OS keychain
 * fronted by a CLI, so a secret's NAME can sit in policy (`judge.keyEnv`,
 * `approvers[].to`, or `OPENGATE_TG_TOKEN`'s own value) as `vault:NAME`
 * instead of the value itself.
 *
 * `set`/`get --reveal` are the only two places a value ever touches this
 * process: `set` reads it from stdin (never argv — see vault.ts's header for
 * exactly how), `get --reveal` is the only command that ever prints it back.
 * Every other subcommand, and every receipt this leaves, carries the name
 * and the backend only.
 */
async function cmdSecret(): Promise<void> {
  const sub = argv[1];
  const name = argv[2];
  const usage = () => {
    console.error([
      "Usage: opengate secret set <name> [--from-stdin]   (reads the value from stdin either way — never argv)",
      "       opengate secret get <name> --reveal          (prints the value; without --reveal, only says whether it exists)",
      "       opengate secret list                         (names only)",
      "       opengate secret remove <name>",
      "       opengate secret status [<name>]              (backend + name count; with a name: the state of its last request)",
      "       opengate secret request <name> [--label \"…\"] [--kind password|token|login] [--username u] [--origin https://…] [--ttl 10m]",
      "       opengate secret wait <name> [--timeout 10m]  (prints stored | expired | cancelled | pending; never a value)",
      "       opengate secret cancel <name>",
      "       opengate secret exec --env VAR=vault:<name> [--env …] -- <cmd…>   (value injected, output masked)",
      "       opengate secret fill --login <name> [--to-stdin-of -- <cmd…>]   (JSON {username, origin}; or pipe the password to a command)",
    ].join("\n"));
    process.exitCode = 1;
  };

  if (sub === "request") {
    if (!name || !validSecretName(name)) { usage(); return; }
    const ttlRaw = flag("ttl");
    const ttlMs = ttlRaw === undefined ? undefined : parseDuration(ttlRaw);
    if (ttlRaw !== undefined && ttlMs === null) { console.error("opengate: --ttl is like 90s, 10m or 1h"); process.exitCode = 2; return; }
    try {
      const { req, delivered } = await requestSecret({
        name, label: flag("label"), kind: flag("kind"), username: flag("username"), origin: flag("origin"),
        ...(ttlMs ? { ttlMs } : {}), requester: actorFromEnv(),
      }, defaultCtx());
      console.log(`Requested "${req.name}" (${req.label}): one-time link sent to ${delivered} chat(s), expires ${new Date(req.expiresAt).toISOString()}. The link is not shown here.\nNext: opengate secret wait ${req.name}`);
    } catch (err) {
      console.error(`opengate: ${redact(err instanceof Error ? err.message : String(err))}`);
      process.exitCode = err instanceof RequestError ? 3 : 1;
    }
    return;
  }

  if (sub === "wait") {
    if (!name || !validSecretName(name)) { usage(); return; }
    const tRaw = flag("timeout");
    const tMs = tRaw === undefined ? 600_000 : parseDuration(tRaw);
    if (tMs === null) { console.error("opengate: --timeout is like 90s, 10m or 1h"); process.exitCode = 2; return; }
    const st = await waitFor(name, tMs);
    console.log(st.state);
    process.exitCode = st.state === "stored" ? 0 : st.state === "pending" ? 124 : 1;
    return;
  }

  if (sub === "cancel") {
    if (!name || !validSecretName(name)) { usage(); return; }
    console.log(cancelRequest(name) ? "cancelled" : "nothing pending");
    return;
  }

  if (sub === "exec" || (sub === "fill" && has("login"))) {
    const dd = argv.indexOf("--");
    const head = dd >= 0 ? argv.slice(0, dd) : argv;
    const tail = dd >= 0 ? argv.slice(dd + 1) : [];
    const out = (s: string) => { process.stdout.write(s); };
    const err = (s: string) => { process.stderr.write(s); };
    try {
      if (sub === "exec") {
        const specs: string[] = [];
        for (let i = 0; i < head.length; i++) if (head[i] === "--env" && head[i + 1] !== undefined) specs.push(head[i + 1]!);
        process.exitCode = await secretExec(specs, tail, { stdout: out, stderr: err });
        return;
      }
      const login = head[head.indexOf("--login") + 1];
      if (!login) { usage(); return; }
      const ti = head.indexOf("--to-stdin-of");
      if (ti < 0) { console.log(JSON.stringify(loginInfo(login))); return; }
      const inline = head[ti + 1];
      const cmd = tail.length ? tail : (inline ? inline.split(/\s+/).filter(Boolean) : []);
      process.exitCode = await fillToStdin(login, cmd, { stdout: out, stderr: err });
    } catch (e) {
      console.error(`opengate: ${redact(e instanceof Error ? e.message : String(e))}`);
      process.exitCode = e instanceof ExecError ? 2 : 1;
    }
    return;
  }

  if (sub === "list") {
    const names = vaultList();
    if (!names.length) { console.log("No secrets in the vault yet.  opengate secret set <name>"); return; }
    for (const n of names) console.log(`  ${n}`);
    console.log(`\n${names.length} secret(s) — names only; values never leave the keychain except \`secret get --reveal\`.`);
    return;
  }

  if (sub === "status" && name) {
    if (!validSecretName(name)) { usage(); return; }
    const st = statusFor(name);
    console.log(`${name}: request ${st.state}${st.label ? ` (${st.label})` : ""}; ${vaultList().includes(name) ? "a value is stored" : "no value stored"}`);
    return;
  }

  if (sub === "status") {
    const s = vaultStatus();
    console.log(s.backend
      ? `backend: ${s.backend}\nnames:   ${s.count}`
      : "backend: none — no macOS `security` or Linux `secret-tool` found on this machine; set/remove are refused, there is no fallback file");
    return;
  }

  if (sub === "set") {
    if (!name || !validSecretName(name)) { usage(); return; }
    const value = await readSecret(`Value for ${name} (it will not be shown), then Enter: `);
    if (!value) {
      console.error("Refusing to store an empty secret. Pipe the value in: printf '%s' \"$SECRET\" | opengate secret set <name>");
      process.exitCode = 1;
      return;
    }
    try {
      const backend = vaultSet(name, value, {});
      const ledger = new Ledger();
      try {
        ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "manual", eventType: "SecretSet", payload: { name, backend } });
      } finally {
        ledger.close();
      }
      console.log(`Stored "${name}" in ${backend}.`);
    } catch (err) {
      console.error(redact(err instanceof Error ? err.message : String(err)));
      process.exitCode = err instanceof NoVaultBackendError ? 3 : 1;
    }
    return;
  }

  if (sub === "get") {
    if (!name || !validSecretName(name)) { usage(); return; }
    // The one verb that puts a credential in front of whoever runs it: the operator's terminal only. An agent
    // that read it would carry the approver token / S3 key / SMTP password into its own transcript.
    if (has("reveal") && refusedForAgent("`opengate secret get --reveal`")) return;
    if (!has("reveal")) {
      console.log(vaultGet(name) !== undefined ? `"${name}" is set. Add --reveal to print it.` : `No secret named "${name}".`);
      return;
    }
    const value = vaultGet(name);
    if (value === undefined) {
      console.error(`No secret named "${name}".`);
      process.exitCode = 1;
      return;
    }
    // The one place this file ever prints a secret value.
    console.log(value);
    return;
  }

  if (sub === "remove") {
    if (!name || !validSecretName(name)) { usage(); return; }
    try {
      const backend = vaultRemove(name, {});
      dropMeta(name);
      const ledger = new Ledger();
      try {
        ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "manual", eventType: "SecretRemoved", payload: { name, backend } });
      } finally {
        ledger.close();
      }
      console.log(`Removed "${name}" from ${backend}.`);
    } catch (err) {
      console.error(redact(err instanceof Error ? err.message : String(err)));
      process.exitCode = err instanceof NoVaultBackendError ? 3 : 1;
    }
    return;
  }

  usage();
}

/**
 * `opengate policy compile [--check]` (P4, `cedar.ts`) — the CLI's only job
 * here is argv/exit-code plumbing; the actual read-compile-write-receipt
 * work is `runPolicyCompile()`, which is pure enough to unit test without a
 * process. `--check` validates only: no file is written, no event recorded,
 * and any error exits 1.
 */
function cmdPolicyCompile(): void {
  const check = has("check");
  const ledger = check ? undefined : new Ledger();
  try {
    const results = runPolicyCompile({ check, ...(ledger ? { ledger } : {}) });
    let sawAny = false;
    let hadError = false;
    for (const r of results) {
      if (r.status === "missing") continue;
      sawAny = true;
      if (r.status === "error") {
        hadError = true;
        const loc = r.error.line !== null ? `:${r.error.line}:${r.error.column}` : "";
        console.error(`${r.target.cedarPath}${loc}: ${redact(r.error.message)}`);
        continue;
      }
      for (const w of r.warnings) console.warn(`${r.target.cedarPath}: warning: ${redact(w)}`);
      console.log(r.status === "checked"
        ? `${r.target.cedarPath}: OK — ${r.ruleCount} rule(s) would compile`
        : `Compiled ${r.ruleCount} rule(s) from ${r.target.cedarPath} into ${r.target.policyJsonPath}.`);
    }
    if (!sawAny) console.log("No policy.cedar found at ~/.opengate/policy.cedar or .opengate/policy.cedar.");
    if (hadError) process.exitCode = 1;
  } finally {
    ledger?.close();
  }
}

/**
 * `opengate policy prune [--include-older] [--apply]` — drop the built-in
 * copies the home policy file carries (`prunePolicyFile`). Dry run unless
 * `--apply`; a write keeps a backup and leaves a `PolicyPruned` receipt.
 */
const DEFAULT_UNUSED_DAYS = 90;

/** Read-only: the rule reasons the ledger's GateDecision receipts named in the last `days`, and how many days of decisions it holds. */
function readPruneUsage(days: number, includeRestrictive: boolean): PruneUsage {
  const matched = new Set<string>();
  let covered = 0;
  const dbPath = defaultDbPath();
  if (existsSync(dbPath)) {
    const ledger = new Ledger();
    try {
      const db = ledger.database;
      const first = db.prepare("SELECT MIN(ts) AS t FROM events WHERE event_type = 'GateDecision'").get() as { t: string | null };
      if (first.t) covered = Math.floor((Date.now() - Date.parse(first.t)) / 86_400_000);
      const rows = db.prepare("SELECT DISTINCT json_extract(payload, '$.rule') AS r FROM events WHERE event_type = 'GateDecision' AND ts >= ? AND json_valid(payload) AND json_type(payload, '$.rule') = 'text'").all(new Date(Date.now() - days * 86_400_000).toISOString()) as Array<{ r: string }>;
      for (const x of rows) matched.add(x.r);
    } finally { ledger.close(); }
  }
  return { days, matchedReasons: matched, coveredDays: covered, includeRestrictive };
}

function cmdPolicyPrune(): void {
  const apply = argv.includes("--apply");
  const expired = argv.includes("--expired");
  const includeOlder = argv.includes("--include-older");
  const expectPlan = flag("expect-plan");
  const duplicates = argv.includes("--duplicates");
  const unused = argv.includes("--unused");
  const includeRestrictive = argv.includes("--include-restrictive");
  const daysRaw = flag("days");
  if ((daysRaw !== undefined || includeRestrictive) && !unused) { console.error("opengate: --days and --include-restrictive belong to --unused"); process.exitCode = 2; return; }
  const days = daysRaw === undefined ? DEFAULT_UNUSED_DAYS : Number(daysRaw);
  if (!Number.isInteger(days) || days < 1 || days > 3650) { console.error("opengate: --days takes a whole number of days (1-3650)"); process.exitCode = 2; return; }
  if (apply && (unused || duplicates)) {
    const refusal = agentRefusal("`opengate policy prune --unused/--duplicates --apply`");
    if (refusal) { console.error(refusal); process.exitCode = 2; return; }
  }
  const usage = unused ? readPruneUsage(days, includeRestrictive) : undefined;
  const r = prunePolicyFile({ apply, includeOlder, expectPlan, expired, duplicates, ...(usage ? { usage } : {}) });
  if (r.skipped === "no-file") { console.log(`No policy file at ${r.path} — the built-ins are in force as they are. Nothing to prune.`); return; }
  if (r.skipped === "extends-none") { console.log(`${r.path} sets "extends": "none": its ${r.rules} rule(s) are the only ones in force, copies included. Nothing pruned.`); return; }
  if (r.skipped === "unreadable") { console.error(`${r.path} is not a policy the gate can read (the gate runs the built-ins instead). Fix or move it first.`); process.exitCode = 1; return; }
  const current = r.copies.filter((c) => c.kind === "current");
  const older = r.copies.filter((c) => c.kind === "older");
  const drop = r.copies.filter((c) => c.removable);
  const pinned = r.copies.filter((c) => !c.removable && (c.kind === "current" || includeOlder));
  const timedOut = r.expiredRules ?? [];
  const flags = `${includeOlder ? " --include-older" : ""}${expired ? " --expired" : ""}${duplicates ? " --duplicates" : ""}${unused ? ` --unused --days ${days}${includeRestrictive ? " --include-restrictive" : ""}` : ""}`;
  for (const d of r.duplicateRules ?? []) console.log(`  duplicate, rule #${d.index + 1} is identical to rule #${d.of + 1}: ${d.reason}`);
  if (r.usageRefused) console.log(`  --unused: the ledger holds only ${r.usageRefused.coveredDays} day(s) of gate decisions, fewer than the ${r.usageRefused.days} asked about — no rule is judged unused. Lower --days or wait.`);
  for (const x of r.unusedRules ?? []) console.log(`  unused ${days}d, rule #${x.index + 1} (${x.action}): ${x.reason}${x.removable ? "" : `   [kept: removing a ${x.action} rule would loosen the gate; --include-restrictive lists it for removal]`}`);
  if (unused && !r.usageRefused && r.unusedUnknown) console.log(`  ${r.unusedUnknown} rule(s) have no reason text and cannot be traced in receipts: kept.`);
  for (const e of timedOut) console.log(`  expired timed allow, ${e.list === "timedAllows" ? "timedAllows" : "rule"} #${e.index + 1}: ${e.reason}${e.state === "invalid" ? " (unreadable expires)" : ""}`);
  for (const e of r.expiredLeases ?? []) console.log(`  expired lease #${e.index + 1} (${e.id})${e.state === "invalid" ? " (unreadable expires)" : ""}`);
  console.log(`${r.path}: ${r.rules} rule(s) — ${current.length} copy today's built-ins, ${older.length} look like older copies.`);
  for (const c of older) console.log(`  older copy, rule #${c.index + 1}: ${c.reason}`);
  if (older.length && !includeOlder) console.log("  Older copies stay unless you pass --include-older. They are matched on tool, action and reason, so check none of them is a rule of your own (opengate policy builtin shows today's version).");
  if (pinned.length) console.log(`  ${pinned.length} stay where they are (rule ${pinned.map((c) => `#${c.index + 1}`).join(", ")}): a looser rule of yours comes after them and would decide first without them.`);
  if (r.refused) { console.error(planLockMessage(r.refused.expected, r.refused.current, `opengate policy prune${includeOlder ? " --include-older" : ""}${expired ? " --expired" : ""}`)); process.exitCode = 2; return; }
  const total = r.total ?? 0;
  if (total === 0) { console.log("Nothing to remove."); return; }
  if (!apply) {
    console.log(`Would remove ${total} rule(s). Your own rules keep deciding first, in their order; the current built-ins then decide beneath them, in their own order — as on a fresh install.`);
    console.log("Dry run — add --apply to write it (the old file is kept as a backup).");
    console.log(`plan ${r.plan} — apply with: opengate policy prune${flags} --apply --expect-plan ${r.plan}`);
    return;
  }
  console.log(`Removed ${total} rule(s). Backup: ${r.backup}`);
  console.log(`plan ${r.plan} (applied)`);
  const ledger = new Ledger();
  try {
    ledger.append({
      agent: "opengate",
      sessionId: "manual",
      eventType: "PolicyPruned",
      cwd: null,
      payload: { removed: total, duplicates: r.duplicateRules?.length ?? 0, unused: r.unusedRules?.filter((x) => x.removable).length ?? 0, unusedDays: unused ? days : null, expired: timedOut.length, current: drop.filter((c) => c.kind === "current").length, older: drop.filter((c) => c.kind === "older").length, kept: r.rules + (r.timedCount ?? 0) - total, backup: r.backup, plan: r.plan },
    });
  } catch { /* the prune already happened; a failed receipt must not undo it */ }
  finally { ledger.close(); }
}

const SKIP_NOTE: Record<string, string> = {
  "no-file": "no policy file — the built-ins are in force as they are",
  "extends-none": `the file sets "extends": "none" — its rules are the only ones in force`,
  unreadable: "the file is not a policy the gate can read (the gate runs the built-ins instead); fix or move it first",
};

/** `opengate policy diff --stale [--json]` — read-only: which file rules are copies of built-ins, and the exact text of each side. */
function cmdPolicyStale(): void {
  const r = staleCopies();
  if (argv.includes("--json")) { console.log(JSON.stringify({ ...r, stale: r.stale.map((s) => ({ ...s, fileRule: redactValue(s.fileRule) })) }, null, 2)); return; }
  if (r.skipped) { console.log(`${r.path}: ${SKIP_NOTE[r.skipped]}. Nothing stale.`); return; }
  const older = r.stale.filter((s) => s.kind === "older");
  console.log(`${r.path}: ${r.rules} rule(s) — ${r.stale.length - older.length} copy today's built-ins, ${older.length} differ from them (stale).`);
  for (const s of older) {
    console.log(`\nrule #${s.index + 1}  ${s.fileRule.action} ${s.fileRule.tool}  "${s.reason}"${s.removable ? "" : "  [stays: a looser rule of yours follows it]"}`);
    console.log(`  differs in: ${s.differs.join(", ") || "(no closest built-in)"}`);
    console.log(`  your file : ${redact(JSON.stringify(s.fileRule))}`);
    for (const c of s.current) console.log(`  built-in  : ${JSON.stringify(c)}`);
  }
  if (!older.length) console.log("No stale copies.");
  else console.log(`\nStale copies are matched on tool, action and reason — check none is a rule of your own. \`opengate policy refresh\` shows the plan; \`--write\` (in your own terminal) applies it.`);
}

/**
 * `opengate policy refresh [--dry-run] [--out <file>] [--write [--expect-plan <hash>]]` — remove the built-in copies
 * (current and stale) from the home policy file so today's built-ins decide beneath the operator's own rules.
 * Dry run unless `--write`; `--write` is the operator's call (terminal, no agent variables), keeps a backup and
 * leaves a `PolicyRefreshed` receipt. `--out` writes the proposal to a NEW file; the policy file is not touched.
 */
function cmdPolicyRefresh(): void {
  const write = argv.includes("--write");
  if (write && argv.includes("--dry-run")) { console.error("opengate: --dry-run and --write exclude each other"); process.exitCode = 2; return; }
  if (write && refusedForAgent("`policy refresh --write` (it rewrites the gate's policy file)")) return;
  let r: ReturnType<typeof refreshPolicy>;
  try { r = refreshPolicy({ write, out: flag("out"), expectPlan: flag("expect-plan") }); }
  catch (e) { console.error(`opengate: ${redact(e instanceof Error ? e.message : String(e))}`); process.exitCode = 2; return; }
  if (r.skipped) { console.log(`${r.path}: ${SKIP_NOTE[r.skipped]}. Nothing to refresh.`); if (r.skipped === "unreadable") process.exitCode = 1; return; }
  const cur = r.removing.filter((s) => s.kind === "current").length;
  console.log(`${r.path}: ${r.rules} rule(s) — ${r.removing.length} to remove (${cur} identical to today's built-ins, ${r.removing.length - cur} stale), ${r.staying.length} stay (a looser rule of yours follows them).`);
  for (const s of r.removing.filter((x) => x.kind === "older")) console.log(`  stale #${s.index + 1}: ${s.reason}`);
  for (const s of r.staying) console.log(`  stays #${s.index + 1}: ${s.reason}`);
  if (r.proposal) console.log(`Proposal written to ${r.proposal} (the policy file was not touched).`);
  if (r.refused) { console.error(planLockMessage(r.refused.expected, r.refused.current, "opengate policy refresh")); process.exitCode = 2; return; }
  if (r.removing.length === 0) { console.log("Nothing to remove."); return; }
  if (!write) {
    console.log("Dry run — run `opengate policy diff --stale` to read both texts; add --write in your own terminal to apply (the old file is kept as a backup).");
    console.log(`plan ${r.plan} — apply with: opengate policy refresh --write --expect-plan ${r.plan}`);
    return;
  }
  console.log(`Removed ${r.removed} rule(s). Backup: ${r.backup}`);
  console.log(`plan ${r.plan} (applied)`);
  const ledger = new Ledger();
  try {
    ledger.append({
      agent: "opengate", sessionId: "manual", eventType: "PolicyRefreshed", cwd: null,
      payload: { removed: r.removed, stale: r.removing.filter((s) => s.kind === "older").length, kept: r.rules - r.removed, staying: r.staying.length, backup: r.backup, plan: r.plan, actor: actorFromEnv() },
    });
  } catch { /* the rewrite already happened; a failed receipt must not undo it */ }
  finally { ledger.close(); }
}

/**
 * `opengate policy allow "<pattern>" --for <dur> [--tool Bash] [--field command]`
 * — a time-limited allow in the HOME policy (`addTimedAllow`). `--for` is
 * required: a permanent allow is a policy edit, not a shortcut. Receipted
 * (`PolicyRuleAdded`, carries `expires`). Never a project policy.
 */
function cmdPolicyAllow(): void {
  const fail = (msg: string) => { console.error(`opengate: ${msg}`); process.exitCode = 2; };
  if (argv.includes("--project")) return fail("a project policy can only tighten (ADR-005); `policy allow` writes the home policy only");
  const pattern = argv[2] && !argv[2].startsWith("--") ? argv[2] : "";
  const dur = flag("for");
  if (!pattern || !dur) return fail('usage: opengate policy allow "<pattern>" --for <30m|2h|1d> [--tool Bash] [--field command] [--raw]');
  const m = /^(\d+)\s*d$/i.exec(dur.trim());
  const forMs = m ? Number(m[1]) * 86_400_000 : parseDuration(dur);
  if (forMs === null || forMs < 1_000 || forMs > TIMED_ALLOW_MAX_MS) return fail("--for takes 30s, 30m, 2h or 1d (1 second to 30 days)");
  let added;
  try { added = addTimedAllow({ pattern, forMs, tool: flag("tool"), field: flag("field"), anchor: !has("raw") }); }
  catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
  const { rule } = added;
  console.log(`Allowed ${rule.tool} ${Object.keys(rule.argMatches!)[0]}~/${redact(Object.values(rule.argMatches!)[0]!)}/ until ${rule.expires} (timedAllows #${added.index + 1} in ${added.path}).`);
  console.log("After that time the rule is inert and the usual asks apply again. `opengate policy prune --expired` removes it.");
  const ledger = new Ledger();
  try {
    // The actor comes from the environment, never from a flag: the agent runs this same command.
    const actor = actorFromEnv();
    ledger.append({
      agent: "opengate",
      sessionId: sessionFromEnv() ?? "manual",
      eventType: "PolicyRuleAdded",
      cwd: null,
      payload: { action: "allow", actor, tool: rule.tool, field: Object.keys(rule.argMatches!)[0], pattern: redact(pattern), stored: redact(Object.values(rule.argMatches!)[0]!), raw: has("raw"), expires: rule.expires, for_ms: forMs, index: added.index, list: "timedAllows" },
    });
  } catch { /* the rule is written; a failed receipt must not undo it */ }
  finally { ledger.close(); }
}

/**
 * `opengate policy pack list|show <name>|apply <name> [--project]|remove
 * <name> [--project]` (P5, `policy-pack.ts`) — argv parsing, printing and
 * exit codes only; `applyPack`/`removePack`/`listPacks` do the actual read/
 * splice/compile/receipt work and are pure enough to unit test without a
 * process. `--packs-dir <dir>` overrides where packs/ is read from — not
 * printed in HELP, it exists only so tests can point at a throwaway pack
 * directory instead of the three shipped ones.
 */
function cmdPolicyPack(): void {
  const sub = argv[2];
  const name = argv[3];
  const dir = flag("packs-dir") ?? packsDir();
  const project = has("project");

  if (sub === "list") {
    const packs = listPacks(dir);
    if (!packs.length) { console.log(`No packs found at ${dir}.`); return; }
    console.log("NAME".padEnd(20) + "VERSION".padEnd(9) + "RULES".padEnd(7) + "DESCRIPTION");
    for (const p of packs) console.log(p.name.padEnd(20) + `v${p.version}`.padEnd(9) + String(p.ruleCount).padEnd(7) + p.description);
    return;
  }
  if (sub === "show") {
    if (!name) { console.error("Usage: opengate policy pack show <name>"); process.exitCode = 2; return; }
    try {
      console.log(readPackSource(dir, name));
    } catch (err) {
      console.error(redact(String(err instanceof Error ? err.message : err)));
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "apply" || sub === "remove") {
    if (!name) { console.error(`Usage: opengate policy pack ${sub} <name> [--project]`); process.exitCode = 2; return; }
    const ledger = new Ledger();
    try {
      if (sub === "apply") {
        const result = applyPack({ dir, name, project, ledger });
        console.log(`Applied ${name} v${result.version} (${result.rules} rule(s)) into ${result.cedarPath} (scope: ${result.scope}).`);
        for (const r of result.compile) {
          if (r.status === "compiled") console.log(`  compiled ${r.ruleCount} rule(s) from ${r.target.cedarPath}`);
          if (r.status === "error") console.log(`  warning: ${r.target.cedarPath} did not compile: ${redact(r.error.message)}`);
        }
      } else {
        const result = removePack({ name, project, ledger });
        console.log(result.removed
          ? `Removed ${name} from ${result.cedarPath} and recompiled.`
          : `${name} was not applied at ${result.cedarPath} — nothing to remove.`);
      }
    } catch (err) {
      console.error(redact(String(err instanceof Error ? err.message : err)));
      process.exitCode = 1;
    } finally {
      ledger.close();
    }
    return;
  }
  console.error("Usage: opengate policy pack list | show <name> | apply <name> [--project] | remove <name> [--project]");
  process.exitCode = 2;
}

/**
 * Unfinished work.
 *
 * `todo "<text>"` records, `todo` lists, `todo done <n>` closes. Deliberately
 * three words of surface: the reason unfinished work goes unrecorded is never
 * that the command was missing, it is that writing it down cost more than
 * shrugging.
 */
function cmdTodo(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new TaskStore(ledger);

    if (sub === "done") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error(`Usage: opengate todo done <id>`);
        process.exitCode = 1;
        return;
      }
      console.log(store.close(id) ? `Closed #${id}.` : `#${id} is not open.`);
      return;
    }

    const goalArg = flag("goal");
    const goalId = goalArg === undefined ? null : Number(goalArg);
    if (goalArg !== undefined && !Number.isInteger(goalId)) {
      console.error(`Usage: opengate todo ["<what is left>"] [--goal <id>]`);
      process.exitCode = 1;
      return;
    }
    const text = argv.slice(1).filter((a) => !a.startsWith("--") && a !== flag("area") && a !== flag("scope") && a !== flag("session") && a !== goalArg).join(" ");
    if (text.trim()) {
      try {
        const t = store.add({
          content: text,
          area: flag("area") ?? null,
          scope: flag("scope") ?? process.cwd(),
          sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
          goalId,
        });
        console.log(t.sourceEventIds.length
          ? `Noted as #${t.id} — ${t.sourceEventIds.length} event(s) attached, so you can see where you stopped.`
          : `Noted as #${t.id} — no events in this session, so no receipt.`);
      } catch (err) {
        console.error(redact(String(err instanceof Error ? err.message : err)));
        process.exitCode = 1;
      }
      return;
    }

    const scope = has("all") ? undefined : process.cwd();
    const open = store.open(undefined, scope);
    if (!open.length) {
      console.log(has("all") ? "Nothing open." : `Nothing open for ${process.cwd()}. ${todoCountLine(store, scope)}`);
      return;
    }
    console.log(`${renderTasks(open)}\n\n${todoCountLine(store, scope, open.length)}`);
  } finally {
    ledger.close();
  }
}

/** The current outcome above todo: receipted goals with explicitly linked work. */
function cmdGoal(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new GoalStore(ledger);

    if (sub === "done") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate goal done <id>");
        process.exitCode = 1;
        return;
      }
      const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
      console.log(store.close(id, sessionId) ? `Closed goal #${id}.` : `Goal #${id} is not active.`);
      return;
    }

    if (sub === "show") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate goal show <id>");
        process.exitCode = 1;
        return;
      }
      const goal = store.get(id);
      if (!goal) {
        console.error(`Goal #${id} does not exist.`);
        process.exitCode = 1;
        return;
      }
      console.log(renderGoalDetails(goal, store.tasksOf(id), ledger.scanAll()));
      return;
    }

    if (sub === "link") {
      const goalId = Number(argv[2]);
      const taskId = Number(argv[3]);
      if (!Number.isInteger(goalId) || !Number.isInteger(taskId)) {
        console.error("Usage: opengate goal link <goalId> <taskId>");
        process.exitCode = 1;
        return;
      }
      try {
        if (!store.link(goalId, taskId)) {
          console.error(`Task #${taskId} does not exist.`);
          process.exitCode = 1;
          return;
        }
        console.log(`Linked t#${taskId} → g#${goalId}.`);
      } catch (err) {
        console.error(redact(String(err instanceof Error ? err.message : err)));
        process.exitCode = 1;
      }
      return;
    }

    const text = argv.slice(1)
      .filter((arg) => !arg.startsWith("--") && arg !== flag("scope") && arg !== flag("session"))
      .join(" ")
      .trim();
    if (text) {
      const scope = flag("scope") ?? process.cwd();
      const goal = store.add({
        content: text,
        scope,
        sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
      });
      console.log(redact(`Goal #${goal.id} — active for ${scope}`));
      return;
    }

    const listed = store.list(undefined, flag("scope"));
    if (!listed.length) {
      console.log(flag("scope") ? `No goals for ${redact(flag("scope")!)}.` : "No goals yet.");
      return;
    }
    console.log(renderGoals(listed));
  } finally {
    ledger.close();
  }
}

/** Every occurrence of a repeatable flag, in order — `flag()` only ever finds the first. */
function flags(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  }
  return out;
}

/**
 * `kind[@lane][^1,2]:title` → a step; splits on the FIRST colon so a title may
 * contain its own. `@lane` assigns a lane (K1.4/K2.4 — e.g. `@codex`, `@ssh`),
 * `^1,2` declares the earlier steps it waits for. Plain `kind:title` is unchanged.
 */
function parseStepFlag(raw: string): StepInput {
  const i = raw.indexOf(":");
  if (i < 0) throw new Error(`--step '${raw}' is not "<kind>[@lane][^deps]:<title>"`);
  const head = raw.slice(0, i).trim();
  const m = /^([^@^]+?)\s*(?:@\s*([^@^]+?))?\s*(?:\^([\d,\s]*))?$/.exec(head);
  if (!m) throw new Error(`--step '${raw}' is not "<kind>[@lane][^deps]:<title>"`);
  const depends = m[3] !== undefined ? m[3].split(",").map((d) => d.trim()).filter(Boolean).map(Number) : undefined;
  return {
    kind: m[1]!.trim() as StepKind,
    title: raw.slice(i + 1).trim(),
    ...(m[2] ? { lane: m[2] as Lane } : {}),
    ...(depends ? { depends } : {}),
  };
}

/**
 * `opengate workflow` — a named, ordered, resumable list of steps.
 *
 * Deliberately narrow: this command records and advances a plan, it does not
 * run one. `todo --run` and `fleet` (out of scope for this brief) are where
 * execution would live.
 */
function cmdWorkflow(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new WorkflowStore(ledger);
    const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";

    if (sub === "start") {
      const name = argv[2] && !argv[2].startsWith("--") ? argv[2] : "";
      const stepFlags = flags("step");
      if (!name || !stepFlags.length) {
        console.error('Usage: opengate workflow start <name> --step "<kind>[@lane][^deps]:<title>" [--step …]');
        process.exitCode = 1;
        return;
      }
      try {
        const steps = stepFlags.map(parseStepFlag);
        const wf = store.start({ name, steps, sessionId });
        console.log(renderWorkflowStartHint(wf));
      } catch (err) {
        console.error(redact(String(err instanceof Error ? err.message : err)));
        process.exitCode = 1;
      }
      return;
    }

    if (sub === "status") {
      const idArg = argv[2];
      if (idArg === undefined) {
        console.log(renderWorkflowList(store.all()));
        return;
      }
      const id = Number(idArg);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate workflow status [id]");
        process.exitCode = 1;
        return;
      }
      const wf = store.status(id, ledger.scanAll());
      if (!wf) {
        console.error(`Workflow #${id} does not exist.`);
        process.exitCode = 1;
        return;
      }
      console.log(renderWorkflow(wf));
      return;
    }

    if (sub === "step") {
      const action = argv[2];
      const id = Number(argv[3]);
      const idx = Number(argv[4]);
      if ((action !== "done" && action !== "skip" && action !== "retry") || !Number.isInteger(id) || !Number.isInteger(idx)) {
        console.error("Usage: opengate workflow step done|skip|retry <id> <idx>");
        process.exitCode = 1;
        return;
      }
      if (action === "retry") {
        // K1.4: reopen an abandoned step; its old receipt stays in the ledger.
        const ok = store.reopen(id, idx);
        if (ok) {
          try {
            ledger.append({ agent: "opengate", sessionId, eventType: "WorkflowStepReopened", cwd: null, payload: { workflow_id: id, step: idx } });
          } catch { /* fail open */ }
        }
        console.log(ok ? `Step ${idx} of w#${id}: reopened — run it again with \`opengate todo --run ${id}\`.` : `w#${id} step ${idx} is not abandoned; nothing to retry.`);
        if (!ok) process.exitCode = 1;
        return;
      }
      const ok = store.stepAdvance(id, idx, action === "done" ? "done" : "skipped", ledger.scanAll());
      console.log(ok ? `Step ${idx} of w#${id}: ${action}.` : `w#${id} has no step ${idx}.`);
      if (!ok) process.exitCode = 1;
      return;
    }

    if (sub === "resume") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate workflow resume <id>");
        process.exitCode = 1;
        return;
      }
      const wf = store.resume(id, ledger.scanAll());
      if (!wf) {
        console.error(`Workflow #${id} does not exist.`);
        process.exitCode = 1;
        return;
      }
      console.log(renderWorkflowStartHint(wf));
      return;
    }

    if (sub === "why") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate workflow why <id>");
        process.exitCode = 1;
        return;
      }
      const wf = store.get(id);
      if (!wf) {
        console.error(`Workflow #${id} does not exist.`);
        process.exitCode = 1;
        return;
      }
      console.log(renderWorkflowWhy(wf, ledger.scanAll()));
      return;
    }

    if (sub === "template") {
      const action = argv[2];
      const name = argv[3];
      if (action === "save") {
        const fromId = Number(flag("from"));
        if (!name || !Number.isInteger(fromId)) {
          console.error("Usage: opengate workflow template save <name> --from <id>");
          process.exitCode = 1;
          return;
        }
        try {
          const tmpl = store.templateSave(ledger, name, fromId, sessionId);
          console.log(redact(`Saved template '${tmpl.name}' — ${tmpl.steps.length} step(s).`));
        } catch (err) {
          console.error(redact(String(err instanceof Error ? err.message : err)));
          process.exitCode = 1;
        }
        return;
      }
      if (action === "apply") {
        if (!name) {
          console.error('Usage: opengate workflow template apply <name> [--param k=v …]');
          process.exitCode = 1;
          return;
        }
        const params: Record<string, string> = {};
        for (const kv of flags("param")) {
          const i = kv.indexOf("=");
          if (i > 0) params[kv.slice(0, i)] = kv.slice(i + 1);
        }
        try {
          const wf = store.templateApply(name, params, sessionId);
          console.log(renderWorkflowStartHint(wf));
        } catch (err) {
          console.error(redact(String(err instanceof Error ? err.message : err)));
          process.exitCode = 1;
        }
        return;
      }
      console.error("Usage: opengate workflow template save <name> --from <id> | apply <name> [--param k=v …]");
      process.exitCode = 1;
      return;
    }

    console.error(
      'Usage: opengate workflow start <name> --step "<kind>[@lane][^deps]:<title>" [--step …]\n' +
      "       opengate workflow status [id]\n" +
      "       opengate workflow step done|skip|retry <id> <idx>\n" +
      "       opengate workflow resume <id>\n" +
      "       opengate workflow why <id>\n" +
      "       opengate workflow template save <name> --from <id> | apply <name> [--param k=v …]",
    );
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

/** `opengate todo --plan` — one model call turning open todos into a dry-run workflow. */
async function cmdTodoPlan(): Promise<void> {
  const scope = flag("scope");
  const ledger = new Ledger();
  try {
    const tasks = new TaskStore(ledger);
    const events = ledger.scanAll();
    const open = tasks.open(events, scope);
    if (!open.length) {
      console.log(scope ? `No open todos for ${redact(scope)}.` : "No open todos. Nothing to plan.");
      return;
    }

    // Same two model clients `distill` has. `--planner ollama` plans with the
    // local model and needs no login — measured 17.09: the operator's claude
    // CLI had an expired OAuth session and the plan could not run at all.
    const planner = flag("planner") ?? (findClaudeCli() ? "claude" : "ollama");
    let model;
    if (planner === "ollama") {
      try {
        await resolveModel();
      } catch (err) {
        console.error(err instanceof NoModelError ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      model = ollamaDistiller(process.env);
    } else if (planner === "claude") {
      if (!findClaudeCli()) {
        console.error("No `claude` CLI found on PATH — use `--planner ollama` to plan with a local model.");
        process.exitCode = 1;
        return;
      }
      model = claudeCliDistiller(process.env);
    } else {
      console.error("Unknown --planner. Use: claude | ollama");
      process.exitCode = 1;
      return;
    }

    const store = new WorkflowStore(ledger);
    const deps = {
      store: new MemoryStore(ledger),
      tasks,
      goals: new GoalStore(ledger),
      reports: new ReportStore(ledger),
      events,
      db: ledger.database,
    };
    const todos = open.map((t) => ({ id: t.id, content: t.content, scope: t.scope }));
    const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
    const result = await planWorkflow(store, deps, todos, model, sessionId);

    if (!result.ok) {
      console.error(redact(result.error));
      process.exitCode = 1;
      return;
    }
    if (has("json")) {
      console.log(JSON.stringify({
        workflow: result.workflow,
        rejected: result.rejected,
      }, null, 2));
      return;
    }
    console.log(
      [
        renderWorkflow(result.workflow),
        `(recorded, not run — ${result.rejected.length} step(s) rejected)`,
      ].join("\n"),
    );
  } finally {
    ledger.close();
  }
}

/** `opengate todo --run <id>` — execute a workflow's pending steps through their lanes (src/runner.ts). */
async function cmdTodoRun(): Promise<void> {
  const id = Number(flag("run"));
  if (!Number.isInteger(id)) {
    console.error('Usage: opengate todo --run <id> [--dry-run] [--allow-writes] [--lanes codex,omp] [--max-parallel N]');
    process.exitCode = 1;
    return;
  }
  const maxParallelArg = flag("max-parallel");
  const maxParallel = maxParallelArg === undefined ? 1 : Number(maxParallelArg);
  if (maxParallelArg !== undefined && (!Number.isInteger(maxParallel) || maxParallel < 1)) {
    console.error("--max-parallel must be a positive integer");
    process.exitCode = 1;
    return;
  }
  const lanesArg = flag("lanes");
  const lanes = lanesArg?.split(",").map((s) => s.trim()).filter(Boolean) as Lane[] | undefined;

  const ledger = new Ledger();
  try {
    const policy = loadPolicy();
    const store = new WorkflowStore(ledger);
    suggestLanes(ledger, store, policy, id, lanes);
    const result = await runWorkflow(
      { ledger, store, reports: new ReportStore(ledger), policy, projectPolicy: loadProjectPolicy() },
      id,
      { dryRun: has("dry-run"), allowWrites: has("allow-writes"), lanes, maxParallel },
    );
    console.log(result.summary);
    if (!result.ok) process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

/**
 * Lane suggestions for a workflow's pending steps (route.ts), printed before
 * the run. Applied only with `--auto-lane` or `policy.routing.apply`, never in
 * a dry run, never over a manual step; each change leaves a LaneApplied receipt.
 */
function suggestLanes(ledger: Ledger, store: WorkflowStore, policy: Policy, id: number, lanes: Lane[] | undefined): void {
  const wf = store.get(id);
  if (!wf) return;
  const now = Date.now();
  const cfg = routingConfig(policy);
  const evidence = evidenceFromLedger(ledger, now);
  const allowed = (lanes ? lanes.filter((l): l is RouteLane => (ROUTE_LANES as readonly string[]).includes(l)) : [...ROUTE_LANES]);
  const apply = has("auto-lane") || cfg.apply;
  const dry = has("dry-run");
  const lines: string[] = [];
  for (const step of wf.steps.filter((s) => s.status === "pending")) {
    const s = suggestLane(step.title, { kind: step.kind, evidence, priors: cfg.priors, now, allowed });
    if (!s || s.lane === step.lane) continue;
    let note = "";
    if (step.lane === "manual") note = " — manual stays manual";
    else if (apply && dry) note = " — would apply";
    else if (apply && store.setLane(id, step.idx, s.lane)) {
      note = " — applied";
      ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "LaneApplied", cwd: process.cwd(), payload: { workflow: id, step: step.idx, from: step.lane, to: s.lane, class: s.class, why: s.why } });
    }
    lines.push(redact(`  step ${step.idx}: planned ${step.lane ?? "none"} → suggested ${s.lane} (${s.why.join(" · ")})${note}`));
  }
  if (!lines.length) return;
  console.log(["Lane suggestions:", ...lines, ...(apply ? [] : ["  (suggestions only — apply with --auto-lane, or set routing.apply in the home policy)"]), ""].join("\n"));
}

/** `opengate fleet` — a live table of every workflow-tagged event, ours or another orchestrator's (src/fleet.ts). */
async function cmdFleet(): Promise<void> {
  if (["run", "status", "logs", "results", "lanes"].includes(argv[1] ?? "")) { process.exitCode = await (await import("./fleet-cli.ts")).runFleetCommand(argv.slice(1), { sessionId: flag("session") ?? sessionFromEnv() ?? "manual", cwd: process.cwd() }); return; }
  const ledger = new Ledger();
  try {
    const store = new WorkflowStore(ledger);
    const agents = new AgentStore(ledger);
    if (has("follow")) {
      await followFleet({ events: () => ledger.scanAll(), store, agents }, { print: (s) => console.log(s) });
      return;
    }
    console.log(renderFleet(buildFleet(ledger.scanAll(), store, agents)));
  } finally {
    ledger.close();
  }
}

/** Names in event rows, optionally described by harness and persona metadata. */
function cmdAgent(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new AgentStore(ledger);

    if (sub === "register") {
      const name = argv[2];
      const harness = flag("harness");
      if (!name || !harness) {
        console.error('Usage: opengate agent register <name> --harness <h> [--persona "…"]');
        process.exitCode = 1;
        return;
      }
      try {
        store.register(name, {
          harness,
          persona: flag("persona") ?? null,
          sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
        });
        console.log(redact(`Registered ${name} (${harness}) — set OPENGATE_AGENT=${name} in that agent's environment`));
      } catch (err) {
        if (!(err instanceof AgentError)) throw err;
        console.error(redact(err.message));
        process.exitCode = 1;
      }
      return;
    }

    if (sub === "forget") {
      const name = argv[2];
      if (!name) {
        console.error("Usage: opengate agent forget <name>");
        process.exitCode = 1;
        return;
      }
      console.log(redact(store.forget(name) ? `Forgot ${name}.` : `No registered agent '${name}'.`));
      return;
    }

    if (sub !== undefined) {
      console.error('Usage: opengate agent [register <name> --harness <h> [--persona "…"] | forget <name>]');
      process.exitCode = 1;
      return;
    }
    console.log(renderAgents(store.seen(ledger.scanAll())));
  } finally {
    ledger.close();
  }
}

/**
 * Mark a finding settled — at the size it is now.
 *
 * Not a dismiss button. The acknowledgement records the magnitude, so it lapses
 * the moment the finding grows, and anything we cannot currently measure is
 * never treated as done.
 */
function cmdAck(): void {
  const ledger = new Ledger();
  try {
    const store = new AckStore(ledger);

    if (has("list") || argv.length === 1) {
      const all = store.all();
      if (!all.length) {
        console.log(`Nothing settled yet.  opengate ack waste "<target>" marks one.`);
        return;
      }
      for (const a of all) {
        console.log(`  ${a.kind.padEnd(6)} ${a.key}`);
        console.log(`         settled at ${a.magnitude} on ${a.ackedAt.slice(0, 10)}${a.note ? ` — ${a.note}` : ""}`);
      }
      console.log(`\nEach comes back on its own if it grows past the size it was settled at.`);
      return;
    }

    const kind = argv[1] ?? "";
    if (!isAckKind(kind)) {
      console.error(`Usage: opengate ack <${ACK_KINDS.join("|")}> "<key>" [--note "…"]  ·  opengate ack --list`);
      process.exitCode = 1;
      return;
    }
    const key = argv[2];
    if (!key) {
      console.error("Which one? Pass the target exactly as the report prints it.");
      process.exitCode = 1;
      return;
    }
    if (has("undo")) {
      console.log(store.unack(kind, key) ? `No longer settled: ${key}` : `${key} was not settled.`);
      return;
    }

    // The size is measured now rather than taken on trust, so "settled at 7"
    // means seven, not seven-according-to-whoever-typed-the-command.
    const events = ledger.scanAll();
    const magnitude = kind === "waste"
      ? analyze(events, { days: Number(flag("days") ?? 30) || 30 }).items.find((i) => i.target === key)?.redundant ?? null
      : Number(flag("at") ?? NaN);
    if (magnitude == null || Number.isNaN(magnitude)) {
      console.error(`Could not measure '${key}' right now, so it stays open — an unknown is never done.`);
      process.exitCode = 1;
      return;
    }
    const a = store.ack(kind, key, magnitude, flag("note") ?? null);
    console.log(`Settled: ${a.key} at ${a.magnitude}. It comes back if it grows past that.`);
  } finally {
    ledger.close();
  }
}

/**
 * Reports — by reference.
 *
 * `report` lists, `report add <path>` registers one, `report scan <dir>`
 * registers a tree. The content is never copied: the file on disk is
 * authoritative and stays there. What this adds is which events produced it and
 * whether what it describes still holds.
 */
function cmdReport(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new ReportStore(ledger);

    if (sub === "add") {
      const path = argv[2];
      if (!path) {
        console.error(`Usage: opengate report add <path> [--title "…"] [--scope dir]`);
        process.exitCode = 1;
        return;
      }
      try {
        const r = store.add({
          path,
          title: flag("title") ?? null,
          scope: flag("scope") ?? process.cwd(),
          sessionId: flag("session") ?? sessionFromEnv() ?? null,
        });
        console.log(r.sourceEventIds.length
          ? `Registered #${r.id} — ${r.sourceEventIds.length} event(s) attached, so it can go stale when they do.`
          : `Registered #${r.id} — no session events, so no provenance and no staleness.`);
      } catch (err) {
        console.error(String(err instanceof Error ? err.message : err));
        process.exitCode = 1;
      }
      return;
    }

    if (sub === "scan") {
      const dir = argv[2];
      if (!dir) {
        console.error("Usage: opengate report scan <dir> [--scope dir]");
        process.exitCode = 1;
        return;
      }
      const { added, skipped } = store.scan(dir, { scope: flag("scope") ?? null });
      console.log(`Registered ${added} report(s) from ${dir}${skipped ? `, skipped ${skipped}` : ""}.`);
      // Said plainly rather than left to be discovered: a scanned report has no
      // link to the work that made it, and inventing one would be worse.
      if (added) console.log("These carry no provenance — nothing links them to the work that produced them.");
      return;
    }

    if (sub === "forget") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error("Usage: opengate report forget <id>");
        process.exitCode = 1;
        return;
      }
      console.log(store.forget(id) ? `Forgotten #${id}. The file is untouched.` : `No report #${id}.`);
      return;
    }

    const query = argv.slice(1).filter((a) => !a.startsWith("--") && a !== flag("scope") && a !== flag("limit")).join(" ");
    const list = store.list(undefined, {
      query: query || undefined,
      scope: has("all") ? undefined : flag("scope"),
      limit: Number(flag("limit") ?? 25) || 25,
    });
    if (!list.length) {
      console.log(query
        ? `No report matches '${query}'.`
        : `No reports yet.  opengate report scan ~/claude-reports  registers what you already have.`);
      return;
    }
    for (const r of list) {
      const marks = [
        r.missing ? "MISSING — the file is gone" : "",
        r.stale ? "STALE — the code it describes changed since" : "",
      ].filter(Boolean).join(" · ");
      console.log(`#${String(r.id).padStart(4)} ${r.producedAt.slice(0, 10)}  ${r.title ?? r.path}`);
      console.log(`      ${r.path}${r.bytes != null ? `  (${fmtBytes(r.bytes)})` : ""}`);
      if (marks) console.log(`      ${marks}`);
    }
  } finally {
    ledger.close();
  }
}

/** What does it cost that knowledge dies at the session boundary? */
function cmdContinuity(): void {
  const days = flag("days") ? Number(flag("days")) : null;
  const ledger = new Ledger();
  try {
    const r = continuity(ledger.scanAll(), days != null ? { days } : {});
    if (has("json")) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(renderContinuity(r, Number(flag("limit") ?? 10) || 10));
  } finally {
    ledger.close();
  }
}

/** What failed, and what you had to try again. */
function cmdFriction(): void {
  const days = flag("days") ? Number(flag("days")) : null;
  const ledger = new Ledger();
  try {
    const r = friction(ledger.scanAll(), {
      ...(days != null ? { days } : {}),
      ...(flag("session") ? { sessionId: flag("session") } : {}),
    });
    if (has("json")) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(renderFriction(r, Number(flag("limit") ?? 10) || 10));
  } finally {
    ledger.close();
  }
}

/** Failure immunity: the table the gate reads, and the shadow/advise comparison (immunity.ts). Opt-in through the policy key `immunity`. */
async function cmdImmunity(): Promise<void> {
  const sub = argv[1] && !argv[1].startsWith("--") ? argv[1] : "report";
  if (sub !== "report" && sub !== "refresh" && sub !== "show") { console.error("Usage: opengate immunity [report|refresh|show] [--days 30] [--min 3] [--json]"); process.exitCode = 2; return; }
  const im = await import("./immunity.ts");
  const num = (name: string, d: number, lo: number, hi: number): number => { const v = Number(flag(name) ?? d); return Number.isInteger(v) && v >= lo && v <= hi ? v : d; };
  const cfg = { days: num("days", im.IMMUNITY_DEFAULTS.days, 1, 365), minFailures: num("min", im.IMMUNITY_DEFAULTS.minFailures, 2, 50) };
  if (sub === "show") {
    const t = im.readImmunityTable();
    if (!t) { console.log("No table yet. `opengate immunity refresh` writes it."); return; }
    if (has("json")) { console.log(JSON.stringify(t, null, 2)); return; }
    console.log(`Table built ${t.built} (threshold ${t.minFailures}, last ${t.days} days): ${Object.keys(t.entries).length} call(s)`);
    for (const [sig, e] of Object.entries(t.entries)) console.log(`  ${sig}  ${e.n}x  last ${e.last.slice(0, 16)}  ${e.tool}: ${e.example}`);
    return;
  }
  const ledger = new Ledger();
  try {
    if (sub === "refresh") {
      const t = im.buildImmunityTable(ledger.scanAll(), cfg);
      const file = im.writeImmunityTable(t);
      console.log(`${Object.keys(t.entries).length} call(s) at ${cfg.minFailures}+ identical failures in a row (last ${cfg.days} days) -> ${file}`);
      return;
    }
    const r = im.immunityReport(ledger.scanAll(), cfg);
    console.log(has("json") ? JSON.stringify(r, null, 2) : im.renderImmunityReport(r));
  } finally {
    ledger.close();
  }
}

/** Suggestions derived from measurement; this command promotes nothing. */
function cmdCoach(): void {
  // `coach cards` — whether the one-line teaching at session start works (cards.ts).
  if (argv[1] === "cards") {
    const ledger = new Ledger();
    try { console.log(renderFunnel(cardFunnel(ledger.database))); } finally { ledger.close(); }
    return;
  }
  if (argv[1] === "dismiss") {
    const id = argv[2];
    if (!id || !CARDS.some((c) => c.id === id)) { console.error(`Usage: opengate coach dismiss <${CARDS.map((c) => c.id).join("|")}>`); process.exitCode = 2; return; }
    const ledger = new Ledger();
    try { ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "CardDismissed", cwd: process.cwd(), payload: { card: id } }); } finally { ledger.close(); }
    console.log(`The '${id}' card will not be shown again.`);
    return;
  }
  const days = Number(flag("days") ?? 30);
  const ledger = new Ledger();
  try {
    const report = coach(
      {
        events: ledger.scanAll(),
        ruleStore: new RuleStore(ledger),
        noteStore: new NoteStore(ledger),
      },
      {
        days,
        ...(flag("scope") ? { scope: flag("scope") } : {}),
      },
    );
    console.log(has("json") ? JSON.stringify(report, null, 2) : renderCoach(report));
  } finally {
    ledger.close();
  }
}

/** Installed is not working. Run the binaries, walk the chain, check the paths. */
/** What doctor says about semantic recall: probed here (async), judged in doctor.ts (sync). */
async function semanticStatus(policy: Policy): Promise<SemanticStatus> {
  const cfg = embedConfigFrom(policy);
  if (!cfg) return { on: false };
  const ledger = new Ledger();
  try {
    const facts = new MemoryStore(ledger).current();
    const cov = new EmbeddingStore(ledger).coverage(cfg.model, facts);
    let reachable = false;
    try { reachable = (await embedderFor({ ...cfg, timeoutMs: Math.max(cfg.timeoutMs, 5000) }).embed(["doctor probe"], "query")).length === 1; } catch { reachable = false; }
    return { on: true, model: cfg.model, reachable, ...cov };
  } finally {
    ledger.close();
  }
}

/** Anchor receipts for `doctor`, or null when the ledger cannot be read (the ledger check says why). */
function anchorFreshnessOrNull(): ReturnType<typeof anchorFreshness> | null {
  if (!existsSync(defaultDbPath())) return null;
  try { const l = new Ledger(); try { return anchorFreshness(l); } finally { l.close(); } } catch { return null; }
}

async function doctorChecks(opts: { offline?: boolean } = {}): Promise<Check[]> {
  const policy = loadPolicy();
  const semantic = await semanticStatus(policy);
  const jc = policy.judge;
  const judge = jc?.provider === "jev"
    ? jevJudge({ key: secretRef(jc.keyEnv ?? "OPENROUTER_API_KEY"), model: jc.model })
    : jc?.provider === "ollama"
      ? ollamaJudge({ model: jc.model })
      : undefined;
  // Doctor is interactive: it may ask the registry (at most daily, 1.5 s cap, never throws).
  const here = currentVersion();
  if (!opts.offline && networkAllowed()) await refreshUpdate(here);
  const checks = doctor({
    version: { current: here, latest: cachedOffer(here)?.latest ?? null, off: !checkEnabled() },
    ...(syncConfigured(opengateHome()) ? { syncAgent: agentState(opengateHome()) } : {}),
    // `permission` is Claude Code's alone; doctor checks it there ("away approvals wired").
    expectedTails: WIRED_TAILS.filter((t) => t !== "mcp" && t !== "permission"),
    ...(process.argv[1] ? { entry: process.argv[1] } : {}),
    policyFile: policyPath(),
    ledgerPath: defaultDbPath(),
    backupDir: join(opengateHome(), "backups"),
    anchorMaxAgeDays: anchorMaxAgeDays(),
    anchorFreshness: anchorFreshnessOrNull(),
    halt: activeHalt(opengateHome()),
    scope: readScope(opengateHome()),
    debt: (() => { try { const l = existsSync(defaultDbPath()) ? new Ledger() : null; try { return openDebtCount(opengateHome(), l); } finally { l?.close(); } } catch { return 0; } })(),
    repoPolicy: (() => { try { return pinDoctorLine(opengateHome(), process.cwd()); } catch { return null; } })(),
    // Incident mode (mode.ts). Only an existing ledger is opened: doctor must not create the file it checks.
    incident: (() => { if (!existsSync(defaultDbPath())) return null; try { const l = new Ledger(); try { return modeLine(currentMode(l)); } finally { l.close(); } } catch { return null; } })(),
    // Loop guard (loop-guard.ts), shadow: its thresholds and what it recorded in 7 days. The home policy file decides its settings.
    loopGuard: (() => {
      const cfg = loopConfig(loadPolicyFile(policyPath()) ?? undefined);
      if (!existsSync(defaultDbPath())) return loopDoctorLine(cfg, null);
      try { const l = new Ledger(); try { return loopDoctorLine(cfg, cfg.on ? loopSummary(l) : null); } finally { l.close(); } } catch { return loopDoctorLine(cfg, null); }
    })(),
    remoteBackup: readRemoteState(opengateHome()),
    processes: (() => { try { return processCensus(realpathSync(process.argv[1]!)); } catch { return null; } })(),
    mcpConfigPath: join(homedir(), ".claude.json"),
    mcpHome: homedir(),
    policy,
    projectPolicy: loadProjectPolicy(),
    ...(judge ? { judge } : {}),
    semantic,
    approvalChannels: approvalChannels({ telegram: telegramEnv() }),
    env: process.env,
    telegramEnv: { files: telegramEnvFiles(homedir()) },
  });
  // The model layer's line exists only when a models.json does; its code is loaded only then (ADR-036 K10).
  try {
    if (existsSync(join(opengateHome(), "models.json"))) {
      const { modelLayerCheck } = await import("./models/cli.ts");
      let ledger: Ledger | null = null;
      try { ledger = new Ledger(); } catch { ledger = null; }
      const check = modelLayerCheck(opengateHome(), process.cwd(), ledger);
      try { ledger?.close(); } catch { /* closing */ }
      if (check) checks.push(check);
    }
  } catch { /* doctor's other checks stand */ }
  return checks;
}

/** Run this same CLI again with other arguments, output straight to the terminal. */
function runSelf(args: string[]): number {
  const r = spawnSync(process.execPath, [QUIET, realpathSync(process.argv[1]!), ...args], { stdio: "inherit" });
  return r.status ?? 1;
}

async function askYes(question: string, byDefault: boolean): Promise<boolean> {
  if (has("yes") || !process.stdin.isTTY) return byDefault;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`${question} ${byDefault ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    return a ? a.startsWith("y") || a.startsWith("e") : byDefault;
  } finally {
    rl.close();
  }
}

/**
 * Apply what doctor can fix by itself (doctor.ts `autofixOf`: re-wiring and the
 * ledger only), then check again. Returns the checks after the fixes.
 */
async function applyFixes(before: Check[]): Promise<{ after: Check[]; ran: string[][] }> {
  // init registers the MCP server through the Claude Code CLI; without that CLI
  // re-running init cannot fix it (seen in a clean-home run, 27.09).
  const plan = fixPlan(findClaudeCli() ? before : before.filter((c) => c.name !== "mcp registered"));
  if (!plan.length) return { after: before, ran: [] };
  console.log(`\nDoctor can fix ${plan.length} thing(s) by itself:`);
  for (const argv of plan) console.log(`  opengate ${argv.join(" ")}`);
  if (!(await askYes("Run them now?", true))) return { after: before, ran: [] };
  for (const argv of plan) {
    console.log(`\n> opengate ${argv.join(" ")}`);
    runSelf(argv);
  }
  return { after: await doctorChecks(), ran: plan };
}

async function cmdDoctor(): Promise<void> {
  if (has("reap")) { cmdReap(); return; }
  let checks = await doctorChecks();
  if (has("fix")) {
    const before = checks.filter((c) => !c.ok).length;
    const { after, ran } = await applyFixes(checks);
    checks = after;
    const left = checks.filter((c) => !c.ok).length;
    try {
      const ledger = new Ledger();
      ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "DoctorFixed", payload: { ran: ran.map((a) => a.join(" ")), before, after: left } });
      ledger.close();
    } catch { /* the fixes stand without their receipt */ }
    if (ran.length) console.log(`\nBefore: ${before} problem(s). After: ${left}.`);
  }
  if (has("json")) {
    console.log(JSON.stringify(checks, null, 2));
  } else {
    console.log(renderDoctor(checks, { all: has("all") }));
  }
  // Non-zero when anything is wrong, so this can sit in a cron and be trusted.
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

/**
 * `opengate status [--json]` (status.ts): the state of this home on one screen. Reads only — no hook is run, no chain
 * walked, no receipt written; the warm daemon is pinged (authenticated, 400 ms at most). Always exit 0: a state is not a failure.
 */
async function cmdStatus(): Promise<void> {
  const { probeDaemon, renderStatus, statusReport } = await import("./status.ts");
  const home = opengateHome();
  const report = statusReport(home, currentVersion(), { daemon: await probeDaemon(home) });
  console.log(has("json") ? JSON.stringify(report, null, 2) : redact(renderStatus(report)));
}

/**
 * `opengate uninstall [--dry-run] [--json]` / `opengate uninstall --apply` (uninstall.ts).
 *
 * The dry run is the default and the only thing an agent, a pipe or a test can run: it reads and prints. `--apply`
 * turns the gate off for every harness, so it is the operator's call (actor.ts: a terminal, no agent variable) — and
 * `--dry-run` wins when both are given. Under `node --test` a real account home is refused outright, whatever the flags.
 */
function cmdUninstall(): void {
  const home = homedir();
  const opts = { home, dataDir: opengateHome(), tails: WIRED_TAILS };
  const apply = has("apply") && !has("dry-run");
  if (!apply) {
    const plan = uninstallPlan(opts);
    console.log(has("json") ? JSON.stringify(plan, null, 2) : renderUninstallPlan(plan));
    return;
  }
  const refusal = agentRefusal("uninstalling (it switches the gate off in every harness)");
  if (refusal) { console.error(refusal); process.exitCode = 2; return; }
  let accountHome = "";
  try { accountHome = realpathSync(userInfo().homedir); } catch { /* no passwd entry: nothing to compare */ }
  if (process.env.NODE_TEST_CONTEXT && accountHome && (() => { try { return realpathSync(home) === accountHome; } catch { return false; } })()) {
    console.error("opengate: uninstall --apply refused — running under node --test against a real account home.");
    process.exitCode = 2;
    return;
  }
  const claude = findClaudeCli();
  const r = applyUninstall(opts, {
    ...(claude ? { claudeMcpRemove: (name: string): boolean => {
      if (!/^[a-z0-9-]+$/.test(name)) return false;
      try { execFileSync(claude, ["mcp", "remove", "--scope", "user", name], { stdio: "ignore", timeout: 15_000, shell: process.platform === "win32" }); return true; } catch { return false; }
    } } : {}),
  });
  console.log(has("json") ? JSON.stringify(r, null, 2) : renderUninstallResults(r, home));
  try {
    const ledger = new Ledger();
    try {
      ledger.append({
        agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "Uninstalled", toolName: null, cwd: null,
        payload: { actor: actorFromEnv(), version: currentVersion(), steps: r.results.map((x) => ({ target: x.step.target, kind: x.step.kind, count: x.step.count, status: x.status })) },
      });
    } finally { ledger.close(); }
  } catch { /* the uninstall stands without its receipt */ }
  if (r.results.some((x) => x.status === "failed")) process.exitCode = 1;
}

/**
 * `opengate doctor --reap [--yes]` (NA-005, process-census.ts): orphaned stdio children of this install.
 * Dry run lists them; `--yes` sends SIGTERM to each one a second `ps` read still confirms, with a
 * `ProcessReaped` receipt per candidate. Stale proxies under a live session are never touched.
 */
function cmdReap(): void {
  const rows = processCensus(realpathSync(process.argv[1]!));
  if (!rows) { console.error("doctor --reap: no process list on this platform (ps unavailable)."); process.exitCode = 1; return; }
  const orphans = rows.filter((r) => r.orphan);
  const stale = rows.filter((r) => r.stale && !r.orphan);
  if (!orphans.length) console.log(`No orphaned opengate process (${rows.length} running).`);
  for (const o of orphans) console.log(`  orphan  pid ${o.pid}  ${o.role}  started ${new Date(o.startedAt).toISOString()}`);
  if (stale.length) console.log(`${stale.length} process(es) under a live session run older code: ${stale.map((x) => `${x.role} pid ${x.pid} (parent ${x.ppid})`).join(", ")} — restart those sessions; --reap leaves them alone.`);
  if (!orphans.length) return;
  if (!has("yes")) { console.log("Dry run — add --yes to send SIGTERM to the orphans above."); return; }
  const done = reap(orphans);
  for (const d of done) console.log(`  ${d.result.padEnd(10)} pid ${d.pid}  ${d.role}  ${d.why}`);
  try {
    const l = new Ledger();
    try { for (const d of done) l.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "ProcessReaped", toolName: null, cwd: null, payload: { pid: d.pid, role: d.role, result: d.result, why: d.why } }); } finally { l.close(); }
  } catch { /* the signal stands without its receipt */ }
}

/**
 * `opengate setup [--yes]` — the whole install in one guided pass.
 *
 * Measured 27.09 on the first Windows install: four rounds of "run this, send
 * me the output" (Node, Claude Code, init, MCP, doctor) before anything could
 * be trusted. This does them in order, fixes what doctor can fix by itself,
 * asks about each optional feature, and ends with what works and what is left.
 * `--yes` takes every default and asks nothing (optional features stay off).
 */
async function cmdSetup(): Promise<void> {
  const line = (s = "") => console.log(s);
  line("Golden Gate setup\n");

  // 1. What is here.
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  let gitOk = false;
  try { execFileSync(process.platform === "win32" ? "where" : "which", ["git"], { stdio: "ignore" }); gitOk = true; } catch { /* absent */ }
  const harnesses = detectHarnesses();
  const claude = findClaudeCli();
  line(`  Node      ${process.versions.node} ${nodeOk ? "ok" : "— needs 22.13 or newer"}`);
  line(`  System    ${process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : process.platform}`);
  line(`  Git       ${gitOk ? "found" : "not found — restore points before destructive commands need it (optional)"}`);
  line(`  Agents    ${harnesses.length ? harnesses.map((h) => h.name).join(", ") : "none found"}`);
  line(`  Claude    ${claude ? "found" : "not found"}`);
  if (!harnesses.length) {
    line("\nNo coding agent found to protect. Install Claude Code first, run it once to sign in, then run `opengate setup` again:");
    line(process.platform === "win32" ? "  npm install -g @anthropic-ai/claude-code   (Git for Windows is needed too: winget install --id Git.Git -e)" : "  npm install -g @anthropic-ai/claude-code");
    process.exitCode = 1;
    return;
  }

  // 2. Wire it.
  line("");
  if (await askYes(`Connect Golden Gate to ${harnesses.map((h) => h.name).join(", ")} (recorder, gate, brain)?`, true)) {
    runSelf(["init"]);
  } else {
    line("Skipped — nothing was changed.");
    return;
  }

  // 3. Check, and fix what can be fixed without asking a person anything hard.
  line("\nChecking…");
  const { after } = await applyFixes(await doctorChecks());

  // 4. Optional, one question each; `--yes` leaves them off.
  const optional: string[] = [];
  if (!has("yes") && process.stdin.isTTY) {
    const tg = telegramEnv();
    if (!tg.token || !tg.chat) {
      if (await askYes("\nGet gate questions on your phone (Telegram) when you are away from the keyboard?", false)) {
        runSelf(["telegram", "setup"]);
        optional.push("telegram");
      }
    }
    const scheduled = process.platform === "darwin"
      ? existsSync(join(homedir(), "Library", "LaunchAgents", "com.opengate.distill-nightly.plist"))
      : process.platform === "linux" ? crontabHas("distill-nightly") : true;
    if (!scheduled && await askYes("Distill the day's work into the brain once a day (uses your Claude plan, ~once a day)?", true)) {
      runSelf(["schedule", "add", "distill-nightly", "--every", "hourly", "--", "opengate", "distill", "--days", "1", "--due", "09:30"]);
      optional.push("nightly distill");
    }
    // No automatic installs (ADR-012): the notifier tells, `opengate update` installs, `update schedule` prints a check timer.
  }

  // 5. Where it stands.
  const final = optional.length ? await doctorChecks() : after;
  const problems = final.filter((c) => !c.ok);
  line(`\n${problems.length ? `${problems.length} thing(s) still need you:` : "Everything checks out."}`);
  for (const c of problems) {
    const say = c.name === "mcp registered" && !findClaudeCli()
      ? "Claude Code was not found — install it, sign in once, then run `opengate setup` again"
      : c.fix ?? c.detail;
    line(`  !! ${c.name} — ${say}`);
  }
  {
    const here = currentVersion();
    if (networkAllowed()) await refreshUpdate(here);
    const offer = cachedOffer(here);
    line(`\nVersion ${here}${offer ? ` — ${updateLine(offer)}` : checkEnabled() ? " (newest known)" : " (update notices are off)"}`);
  }
  line("\nNext: open your agent in any project and work as usual. Then `opengate stats` shows what was recorded,");
  line("and `opengate doctor` checks it again at any time (`opengate doctor --fix` repairs what it can).");
  try {
    const ledger = new Ledger();
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "SetupRun", payload: { harnesses: harnesses.map((h) => h.name), problems: problems.length, optional } });
    ledger.close();
  } catch { /* setup stands without its receipt */ }
  if (problems.length) process.exitCode = 1;
}

/**
 * `opengate maintain --rekey [--apply]` (S-044): re-seal the ledger under OPENGATE_NEW_KEY. The current key
 * stays in OPENGATE_KEY; both are read from the environment only and never printed. Dry run by default;
 * --apply first writes a consistent backup (VACUUM INTO, 0600), then verifies the chain with the new key.
 */
function cmdRekey(): void {
  const raw = process.env.OPENGATE_NEW_KEY;
  if (!raw) {
    console.error("opengate: set OPENGATE_NEW_KEY to the new key (64 hex characters, or base64 of 32 bytes); the current one stays in OPENGATE_KEY");
    process.exitCode = 2;
    return;
  }
  let next: Buffer;
  try { next = parseKey(raw); } catch (e) {
    console.error(`opengate: OPENGATE_NEW_KEY is malformed (${(e as Error).message})`);
    process.exitCode = 2;
    return;
  }
  const apply = has("apply");
  const dbPath = defaultDbPath();
  const ledger = new Ledger();
  let backup: string | null = null;
  try {
    if (apply) {
      backup = `${dbPath}.pre-rekey-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      ledger.database.prepare("VACUUM INTO ?").run(backup);
      chmodBackup(backup, 0o600);
    }
    const r = ledger.rekey(next, { apply });
    if (r.unreadable > 0) {
      console.error(`opengate: ${r.unreadable} sealed payload(s) do not open with the current OPENGATE_KEY — nothing was re-sealed (a half-rotated ledger would be readable by neither key)`);
      process.exitCode = 2;
      return;
    }
    if (!apply) {
      console.log(`Dry run: ${r.resealed} sealed payload(s) would be re-sealed under OPENGATE_NEW_KEY; ${r.plain} plain payload(s) stay as they are. Add --apply to rotate (a backup is written first).`);
      return;
    }
    console.log(`${r.resealed} sealed payload(s) re-sealed; ${r.plain} plain payload(s) untouched. Backup: ${backup}`);
  } finally {
    ledger.close();
  }
  const after = new Ledger(dbPath, { ...process.env, OPENGATE_KEY: raw });
  try {
    const v = after.verify();
    if (!v.ok) {
      console.error(`opengate: chain check after rotation failed (broken at ${v.brokenAtId ?? "-"}, ${v.unverifiable} unverifiable) — restore from ${backup}`);
      process.exitCode = 2;
      return;
    }
    console.log(`Hash chain verified with the new key (${v.count} events). Now set OPENGATE_KEY to the new key everywhere opengate runs, and unset OPENGATE_NEW_KEY.`);
    after.append({ agent: "opengate", sessionId: "manual", eventType: "LedgerRekeyed", toolName: null, cwd: null, payload: { backup } });
  } finally {
    after.close();
  }
}

/**
 * `opengate maintain` also empties the shadow judge's queue (judge-shadow.ts): the safety net for entries no drainer
 * picked up. Only when something is queued, only while the home policy still has a shadow judge (the drainer checks),
 * one pass, no lingering. Never fails the maintenance run.
 */
async function drainShadowJudge(): Promise<void> {
  if (has("rekey") || has("tier")) return;
  try {
    const { shadowQueueState } = await import("./judge-shadow-queue.ts");
    const state = shadowQueueState(opengateHome());
    if (!state.queued && !state.dropped) return;
    const { runDrainer } = await import("./judge-shadow.ts");
    const { gateJudge } = await import("./judge-pick.ts");
    const s = await runDrainer({ home: opengateHome(), policy: () => loadPolicy(), judgeFor: (jc) => gateJudge(jc, knownSecretRef), openLedger: () => new Ledger() }, { lingerMs: 0 });
    if (s.locked && !has("json")) console.error(redact(`judge shadow queue: ${s.answered} answered, ${s.failed} failed, ${s.discarded} discarded (judge off), ${s.dropped} dropped (queue full)`));
  } catch { /* the queue waits for the next drainer */ }
}

/**
 * `opengate maintain --tier [--older-than 90d] [--apply [--expect-plan <hash>]] [--json]` (ADR-037, first layer, OFF by default): move the
 * payload text of old, high-volume events into an immutable cold segment under `<home>/cold/`; every row stays, `verify` still passes.
 * A dry run by default (prints a plan hash); `--apply` is the operator's call (refused for an agent identity), needs a verified backup newer
 * than the newest event it touches, and leaves a `PayloadsTiered` receipt. Nothing schedules it.
 */
async function cmdTier(): Promise<void> {
  const apply = has("apply");
  if (apply && refusedForAgent("`opengate maintain --tier --apply` (it rewrites the ledger)")) return;
  if (!apply && flag("expect-plan") !== undefined) { console.error("opengate: --expect-plan only applies to `maintain --tier --apply`"); process.exitCode = 2; return; }
  let days: number | undefined;
  const older = flag("older-than");
  if (older !== undefined) {
    try {
      const ms = (await import("./anchor.ts")).parseDuration(older);
      if (ms % 86_400_000 !== 0) throw new Error("use whole days or weeks, e.g. 90d, 12w");
      days = ms / 86_400_000;
    } catch (e) { console.error(`opengate: --older-than: ${(e as Error).message}`); process.exitCode = 2; return; }
  }
  const t = await import("./ledger-tier.ts");
  const ledger = new Ledger();
  try {
    if (!apply) {
      const { ids: _ids, ...plan } = t.planTier(ledger, { ...(days ? { olderThanDays: days } : {}) });
      if (has("json")) { console.log(JSON.stringify(plan, null, 2)); return; }
      console.log(`Dry run: ${plan.rows} payload(s), ${fmtBytes(plan.payloadBytes)} of text, older than ${plan.olderThanDays} days (before ${plan.cutoff.slice(0, 10)}) would move to a cold segment.`);
      console.log(`Kept hot: ${plan.keptCited} cited by a fact/note/task/report/goal${plan.keptSealed ? `, ${plan.keptSealed} sealed (no key loaded)` : ""}; write-tool calls and state events never move.`);
      console.log(`plan ${plan.planHash}${plan.rows ? ` — apply with: opengate maintain --tier${older ? ` --older-than ${older}` : ""} --apply --expect-plan ${plan.planHash}` : ""}`);
      return;
    }
    const r = t.applyTier(ledger, opengateHome(), { ...(days ? { olderThanDays: days } : {}), ...(flag("expect-plan") ? { expectPlan: flag("expect-plan")! } : {}) });
    if (!r.ok) { console.error(`opengate: tiering refused — ${r.refused}`); process.exitCode = 2; return; }
    if (!r.applied) { console.log(`Nothing to move (${r.note}).`); return; }
    console.log(`Moved ${r.plan.rows} payload(s) (${fmtBytes(r.bytes)}) to ${join(opengateHome(), "cold", r.segment)} (sha256 ${r.sha256.slice(0, 16)}…). Receipt: PayloadsTiered. The file shrinks only after a VACUUM (\`opengate maintain --vacuum\`).`);
    const reader = t.coldReader(ledger, opengateHome());
    try {
      const v = ledger.verify({ cold: reader });
      const tv = t.verifyTiers(ledger, opengateHome(), { deep: true });
      if (!v.ok || !tv.ok) { console.error(`opengate: deep verify after tiering FAILED (broken at ${v.brokenAtId ?? "-"}) — restore the backup and keep ${r.segment}`); process.exitCode = 2; return; }
      console.log(`Deep verify after tiering: OK (${v.count} events, ${v.offloaded ?? 0} offloaded rows re-hashed from segments).`);
    } finally { reader.close(); }
  } finally {
    ledger.close();
  }
}

/** Verify and compact the ledger, then refresh its readable redacted mirror. */
function cmdMaintain(): void {
  if (has("rekey")) { cmdRekey(); return; }
  const ledger = new Ledger();
  try {
    const report = maintain(ledger, {
      vacuum: has("vacuum"),
      mirror: !has("no-mirror"),
      ...(flag("retain") ? { retainDays: Number(flag("retain")) } : {}),
    });
    console.log(has("json") ? JSON.stringify(report, null, 2) : renderMaintain(report, defaultDbPath()));
    if (!report.ok) process.exitCode = 2;
  } finally {
    ledger.close();
  }
}

/**
 * `opengate export --otel [<file>|<otlp-http-url>] [--days N | --since <iso>] [--session <id>] [--content]` — the ledger as OpenTelemetry
 * GenAI spans (otel-export.ts, ADR-019). A file (OTLP/JSON, the default: `opengate-otel-<ts>.json`) never touches a network; a
 * http(s):// target POSTs to `<url>/v1/traces` with headers from OTEL_EXPORTER_OTLP_HEADERS. Tool arguments/results only with --content, redacted.
 */
async function cmdExportOtel(): Promise<void> {
  const oi = argv.indexOf("--otel");
  const given = argv[oi + 1];
  const target = given && !given.startsWith("--") ? given : null;
  const days = Math.max(1, Number(flag("days") ?? 7) || 7);
  const since = flag("since") && !flag("since")!.startsWith("--") ? flag("since")! : new Date(Date.now() - days * 86_400_000).toISOString();
  const session = flag("session");
  const ledger = new Ledger();
  try {
    const rows = ledger.database.prepare(
      `SELECT id FROM events WHERE ts >= ? ${session ? "AND session_id = ?" : ""} ORDER BY id`,
    ).all(...(session ? [since, session] : [since])) as Array<{ id: number }>;
    const events: LedgerEvent[] = [];
    for (let i = 0; i < rows.length; i += 20_000) events.push(...ledger.getMany(rows.slice(i, i + 20_000).map((r) => r.id)));
    const doc = ledgerToOtlp(events, { version: packageVersion(), content: has("content") });
    const spans = countSpans(doc);
    const traces = new Set(doc.resourceSpans[0]!.scopeSpans[0]!.spans.map((s) => s.traceId)).size;
    let where: string;
    let kind: "file" | "otlp-http";
    if (target && /^https?:\/\//i.test(target)) {
      const r = await postOtlp(target, doc, {});
      where = `${target} (${r.posted} request(s))`;
      kind = "otlp-http";
    } else {
      const file = resolve(target ?? `opengate-otel-${Date.now()}.json`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
      where = file;
      kind = "file";
    }
    ledger.append({ agent: "opengate", sessionId: session ?? sessionFromEnv() ?? "cli", eventType: "OtelExported", cwd: process.cwd(), payload: { spans, traces, target: kind, content: has("content"), since, semconv: SEMCONV.core, semconv_status: SEMCONV.status } });
    console.log(`Exported ${spans} span(s) in ${traces} trace(s) (events since ${since.slice(0, 10)}${session ? `, session ${redact(session)}` : ""}) → ${where}\n  GenAI semantic conventions (${SEMCONV.status}; ${SEMCONV.source}), tool ${has("content") ? "arguments and results INCLUDED, redacted" : "arguments and results not included (--content adds them)"}`);
  } finally { ledger.close(); }
}

/** One scope's events, plus what is receipted to them, as one signed JSON file. */
function cmdExport(): void {
  if (has("otel")) {
    cmdExportOtel().catch((err: unknown) => { console.error(redact(`opengate: otel export failed: ${err instanceof Error ? err.message : String(err)}`)); process.exitCode = 1; });
    return;
  }
  const scope = flag("scope") ?? process.cwd();
  const since = flag("since");
  const out = flag("out") ?? join(process.cwd(), `opengate-export-${Date.now()}.json`);
  const key = process.env.OPENGATE_BUNDLE_KEY;
  const strictScope = has("strict-scope");
  const ledger = attachCold(new Ledger(), opengateHome());
  try {
    const { bundle, counts } = exportBundle(ledger, { scope, since, key, strictScope });
    writeFileSync(out, JSON.stringify(bundle, null, 2), { encoding: "utf8", mode: 0o600 });
    chmodSync(out, 0o600);
    const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
    recordExportRun(ledger, sessionId, scope, since ?? null, out, counts, !!key);
    new ReportStore(ledger).add({ path: out, title: `opengate export — ${scope}`, scope, sessionId });
    console.log(redact([
      `Exported ${counts.events} event(s) from ${scope} → ${out}`,
      `  facts   ${counts.facts}${counts.factsCarried ? ` (${counts.factsCarried} carried by ${counts.receiptEvents} receipt events from other scopes)` : ""}${counts.factsExcluded ? ` (${counts.factsExcluded} excluded — not fully linked to this scope)` : ""}`,
      `  notes   ${counts.notes}`,
      `  tasks   ${counts.tasks}`,
      `  goals   ${counts.goals}`,
      `  agents  ${counts.agents}`,
      `  bundle  ${fmtBytes(statSync(out).size)}`,
      key ? "  signed  yes (OPENGATE_BUNDLE_KEY)" : "  signed  no",
    ].join("\n")));
    if (!key) console.error("Warning: unsigned — set OPENGATE_BUNDLE_KEY before sharing this file if the recipient should trust it without importing on trust.");
  } finally {
    ledger.close();
  }
}

/** A bundle from `opengate export`, imported as new local events (see bundle.ts). */
async function cmdImportBundle(): Promise<void> {
  const path = argv[1];
  if (!path) {
    console.error("Usage: opengate import-bundle <file>");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(path)) {
    console.error(`No such file: ${path}`);
    process.exitCode = 1;
    return;
  }
  let bundle: Bundle;
  try {
    bundle = JSON.parse(readFileSync(path, "utf8")) as Bundle;
  } catch (err) {
    console.error(`Not valid JSON: ${redact(err instanceof Error ? err.message : String(err))}`);
    process.exitCode = 1;
    return;
  }
  const key = process.env.OPENGATE_BUNDLE_KEY;
  const ledger = new Ledger();
  try {
    const result = importBundle(ledger, bundle, { key });
    for (const warning of result.warnings) console.error(`Warning: ${warning}`);
    console.log(redact([
      `Imported from ${path} (${result.verified === "signature" ? "signature verified" : "linkage only, unsigned"}).`,
      `  events   ${result.events}${result.receiptEvents ? ` (${result.receiptEvents} receipt events from other scopes)` : ""}`,
      `  facts    ${result.facts}${result.rejectedFacts ? ` (${result.rejectedFacts} rejected — unmappable source)` : ""}${result.skippedFacts ? ` (${result.skippedFacts} skipped — already present)` : ""}${result.supersessionsSkipped ? ` (${result.supersessionsSkipped} supersede link${result.supersessionsSkipped === 1 ? "" : "s"} skipped — one end already retired here)` : ""}`,
      `  notes    ${result.notes}`,
      `  tasks    ${result.tasks}`,
      `  goals    ${result.goals}`,
      `  agents   ${result.agents}`,
    ].join("\n")));
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

const DATASET_USAGE = `Usage: opengate dataset export --kind <${DATASET_KINDS.join("|")}> [--days N] [--scope dir] [--out file.jsonl] [--limit N] [--safe]
       opengate dataset stats [--days N] [--scope dir]
opengate trains nothing — this shapes ledger data for whoever fine-tunes elsewhere.`;

function parseDatasetFilter(): { scope: string | undefined; sinceMs: number | undefined; days: number | null } {
  const scope = flag("scope");
  const daysRaw = flag("days");
  const days = daysRaw !== undefined && Number.isFinite(Number(daysRaw)) ? Number(daysRaw) : null;
  const sinceMs = days !== null ? Date.now() - days * 86_400_000 : undefined;
  return { scope, sinceMs, days };
}

function cmdDatasetStats(): void {
  const { scope, sinceMs } = parseDatasetFilter();
  const ledger = new Ledger();
  try {
    const stats = datasetStats(ledger, { scope, sinceMs });
    console.log(redact(JSON.stringify({ note: "candidate rows only — opengate trains nothing", ...stats }, null, 2)));
  } finally {
    ledger.close();
  }
}

function cmdDatasetExport(): void {
  const kind = flag("kind");
  if (!isDatasetKind(kind)) {
    console.error(DATASET_USAGE);
    process.exitCode = 1;
    return;
  }
  const { scope, sinceMs, days } = parseDatasetFilter();
  const limitRaw = flag("limit");
  const limit = limitRaw !== undefined && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined;
  const safe = has("safe");
  const out = flag("out") ?? join(process.cwd(), `opengate-dataset-${kind}-${Date.now()}.jsonl`);

  const ledger = new Ledger();
  try {
    const result = exportDataset(ledger, { kind: kind as DatasetKind, scope, sinceMs, limit, safe });
    const content = toJsonl(result.rows);
    writeFileSync(out, content, { encoding: "utf8", mode: 0o600 });
    chmodSync(out, 0o600);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
    recordDatasetExport(
      ledger, sessionId,
      { kind: kind as DatasetKind, scope: scope ?? null, days, safe },
      { rows: result.rows.length, dropped: result.dropped },
      out, sha256,
    );
    console.log(redact([
      `Exported ${result.rows.length} row(s) of ${result.candidates} candidate(s) (kind=${kind}) → ${out}`,
      `  dropped  ${result.dropped} (a critical finding survived redact() — never written)`,
      `  sha256   ${sha256}`,
      `  file     ${fmtBytes(statSync(out).size)}`,
      "  NOTE: this is data, not a model — opengate does not train anything.",
    ].join("\n")));
  } finally {
    ledger.close();
  }
}

function cmdDataset(): void {
  const sub = argv[1];
  if (sub === "stats") { cmdDatasetStats(); return; }
  if (sub === "export") { cmdDatasetExport(); return; }
  console.error(DATASET_USAGE);
  process.exitCode = 1;
}

/**
 * Golden rules. The tool proposes (`candidates`); only the operator promotes.
 * ELF promoted automatically; a wrong golden rule is injected into every
 * session forever, so here a human is in the loop by construction.
 */
function cmdRule(): void {
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const rules = new RuleStore(ledger);
    if (sub === "candidates") {
      const c = rules.candidates(flag("scope"));
      if (!c.length) {
        console.log(`No candidates: nothing has been confirmed by ${PROMOTE_AT}+ independent sessions yet.`);
        return;
      }
      console.log(`${c.length} candidate(s) — each confirmed by ${PROMOTE_AT}+ separate sessions. Promote with: opengate rule add <id>\n`);
      for (const x of c) console.log(`  #${String(x.memory.id).padStart(4)}  ${String(x.sessions).padStart(2)} sessions  [${x.memory.kind}] ${x.memory.content}`);
      return;
    }
    if (sub === "add" || sub === "drop") {
      if (refusedForAgent(`\`opengate rule ${sub}\` (golden rules are promoted by the operator only)`)) return;
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) {
        console.error(`Usage: opengate rule ${sub} <memory-id>${sub === "add" ? ' [--note "…"]' : ""}`);
        process.exitCode = 1;
        return;
      }
      if (sub === "drop") {
        console.log(rules.demote(id) ? `#${id} is no longer a golden rule.` : `#${id} was not a golden rule.`);
        return;
      }
      try {
        const g = rules.promote(id, flag("note") ?? null);
        const n = rules.sessionsOf(id);
        console.log(`Golden: #${id} — ${g.memory.content}`);
        console.log(n < PROMOTE_AT
          ? `  (backed by ${n} session(s), below the ${PROMOTE_AT} the tool proposes at — your call, and it is recorded as yours)`
          : `  backed by ${n} independent session(s)`);
      } catch (err) {
        console.error(String(err instanceof Error ? err.message : err));
        process.exitCode = 1;
      }
      return;
    }
    const all = rules.all(flag("scope"));
    if (!all.length) {
      console.log("No golden rules yet.  opengate rule candidates  shows what has earned a look.");
      return;
    }
    for (const g of all) {
      console.log(`  #${String(g.memory.id).padStart(4)}  ${g.promotedAt.slice(0, 10)}  [${g.memory.kind}] ${g.memory.content}`);
      if (g.note) console.log(`         ${g.note}`);
    }
    console.log(`\n${all.length} golden rule(s). They rank first in recall and are announced as a count at session start — never as text.`);
  } finally {
    ledger.close();
  }
}

/**
 * The local panel. Read-only, loopback-only, token-gated.
 *
 * Runs in the foreground and prints one URL. It does not open a browser for
 * you: this serves your ledger, and a command that opens a window at something
 * you did not read first is a command that surprises people.
 */
async function cmdPanel(): Promise<void> {
  if (argv[1] === "serve") { await (await import("./panel-web-cmd.ts")).cmdPanelServe(argv.slice(2)); return; }
  const port = Number(flag("port") ?? DEFAULT_PORT) || DEFAULT_PORT;
  try {
    const { url } = await servePanel({ port });
    console.log([
      `Panel: ${url}`,
      "",
      "  Read-only. Bound to 127.0.0.1 and nothing else.",
      "  The token is new for this run and dies with it — the port is reachable",
      "  by any process on this machine, the ledger file is not.",
      "",
      "  Ctrl-C to stop.",
    ].join("\n"));
  } catch (err) {
    const e = err as { code?: string };
    console.error(e.code === "EADDRINUSE"
      ? `Port ${port} is busy. Try: opengate panel --port ${port + 1}`
      : String(err instanceof Error ? err.message : err));
    process.exitCode = 1;
  }
}

/**
 * `opengate live [--port N] [--presence]` — the live activity panel (live.ts, docs/guides/panel.md): the stream
 * of gated calls, what is waiting for you with Approve / Deny, denials with reasons, coverage, restore points.
 * 127.0.0.1 only; reach it from a phone through an ssh tunnel.
 */
async function cmdLive(): Promise<void> {
  // The panel can answer asks, so starting it is the operator's call: an agent that could start its own would read its own token and approve itself.
  if (refusedForAgent("`opengate live` (it can approve asks)")) return;
  const { serveLive, LIVE_DEFAULT_PORT, newPairCode, sendPairCode } = await import("./live.ts");
  const port = Number(flag("port") ?? LIVE_DEFAULT_PORT) || LIVE_DEFAULT_PORT;
  try {
    // Approve in the panel needs a second factor the token cannot give: TOTP if set, else a code sent to the phone now.
    let pairCode: string | undefined, factorLine: string;
    if (totpConfigured()) factorLine = "Approve needs your authenticator code (TOTP).";
    else {
      const code = newPairCode();
      const n = await sendPairCode(telegramEnv(), code);
      if (n > 0) { pairCode = code; factorLine = `Approve needs the pairing code just sent to your Telegram (${n} chat${n > 1 ? "s" : ""}). It is not shown here.`; }
      else factorLine = "Approve is OFF here: no TOTP (opengate approve-web totp setup) and no Telegram to send a pairing code. Deny works; answer asks in Telegram or `opengate approve`.";
    }
    const h = await serveLive({ port, presence: has("presence"), ...(pairCode ? { pairCode } : {}) });
    console.log([
      `Live panel: ${h.url}`,
      "",
      "  Bound to 127.0.0.1 and nothing else. The token is new for this run and dies with it.",
      `  From a phone:  ssh -N -L ${h.port}:127.0.0.1:${h.port} <this-machine>   then open the URL above on the phone.`,
      "  Approve / Deny use the same signed answer Telegram's buttons use.",
      `  ${factorLine}`,
      has("presence") ? "  --presence: asks in auto mode are routed here while this page is open." : "  Asks in auto mode are NOT routed here unless you start with --presence.",
      "",
      "  Ctrl-C to stop.",
    ].join("\n"));
    const stop = (): void => { void h.close().finally(() => process.exit(0)); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (err) {
    const e = err as { code?: string };
    console.error(e.code === "EADDRINUSE" ? `Port ${port} is busy. Try: opengate live --port ${port + 1}` : String(err instanceof Error ? err.message : err));
    process.exitCode = 1;
  }
}

/**
 * `opengate serve` — the panel's surface, generalised over HTTP: `POST /mcp`
 * (JSON-RPC, the same tools) plus a read-only, redacted `GET /api/*`.
 *
 * Bearer-token gated on every request, even on loopback (docs/threat-model.md
 * T-18). `--public` is the operator's call, never ours: we tunnel through
 * whatever is already on PATH and never fetch anything ourselves.
 */
async function cmdServe(): Promise<void> {
  const port = Number(flag("port") ?? SERVE_DEFAULT_PORT) || SERVE_DEFAULT_PORT;
  const bind = flag("bind");
  const sessionId = flag("session") ?? sessionFromEnv() ?? "manual";
  let handle: Awaited<ReturnType<typeof serveHttp>>;
  try {
    handle = await serveHttp({ port, ...(bind ? { bind } : {}), public: has("public"), sessionId });
  } catch (err) {
    console.error(err instanceof TunnelBinaryMissingError
      ? err.message
      : String(err instanceof Error ? err.message : err));
    process.exitCode = 1;
    return;
  }

  if (handle.generated) console.log(`Token (shown once — set OPENGATE_SERVE_TOKEN to reuse it):\n  ${handle.token}\n`);
  if (handle.bindWarning) console.log(handle.bindWarning);
  console.log(`Local:  ${handle.url}`);
  if (handle.publicUrl) console.log(`Public: ${handle.publicUrl}`);
  console.log([
    "",
    "  POST /mcp                                     JSON-RPC (same tools as `opengate mcp`)",
    "  GET  /api/context|search|coach|goals|agents   read-only, redacted",
    "  every request needs:  Authorization: Bearer <token>",
    "",
    "  Ctrl-C to stop.",
  ].join("\n"));

  const shutdown = (): void => {
    handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * What the prompt hint WOULD have said on the prompts already in the ledger.
 * Runs before anything is wired: the fire rate decides whether it ever is.
 */
function cmdHint(): void {
  if (has("usage")) { cmdHintUsage(); return; }
  if (!has("replay")) { console.error("Usage: opengate hint --replay [--days 7] [--sample 8] | --usage [--days 14] [--json]"); process.exitCode = 2; return; }
  const days = Number(flag("days") ?? 7) || 7;
  const sample = Number(flag("sample") ?? 8) || 8;
  const cutoff = Date.now() - days * 86_400_000;
  const ledger = new Ledger();
  try {
    const store = new MemoryStore(ledger);
    const prompts = ledger.scanAll()
      .filter((e) => e.eventType === "UserPromptSubmit" && Date.parse(e.ts) >= cutoff)
      .map((e) => { try { return String((JSON.parse(e.payload ?? "{}") as { prompt?: unknown }).prompt ?? ""); } catch { return ""; } })
      .filter(Boolean);
    const sources = store.current().flatMap((m) => m.sourceEventIds);
    const r = replayHints(store, prompts, { sample, events: [...ledger.writeEvents(), ...ledger.getMany(sources)] });
    const fm = r.factsMode;
    const pct = (n: number): string => (r.prompts ? `${Math.round((100 * n) / r.prompts)}%` : "—");
    console.log(redact([
      `Prompt hint replay — ${r.prompts} prompts in ${days} days`,
      `  would speak   ${r.fired} (${pct(r.fired)}); facts claimed p50 ${r.facts.p50}, max ${r.facts.max}`,
      `  silent        ${r.silent.machine} written by the harness (${pct(r.silent.machine)}), ${r.silent.short} too short (${pct(r.silent.short)}), ${r.silent.noMatch} nothing plainly known (${pct(r.silent.noMatch)})`,
      ...r.sample.map((x) => `  · ${x.prompt}\n      ${x.line}`),
      ...(fm ? [
        `Facts mode (the default) — would speak ${fm.fired} (${pct(fm.fired)}); adds p50 ${fm.tokens.p50} / max ${fm.tokens.max} tokens`,
        ...fm.sample.map((x) => `  · ${x.prompt}\n${x.text.split("\n").map((l) => `      ${l}`).join("\n")}`),
      ] : []),
      "Nothing was printed to any session and nothing was recorded. Wire it with `opengate init --hint`.",
    ].join("\n")));
  } finally {
    ledger.close();
  }
}

/**
 * `opengate hint --usage [--days 14] [--json]` — what the live hint handed and
 * whether the agent visibly used it; what the agent asked for that no hint
 * handed (hint-usage.ts). Reads prompts, hints and recalls in the window, and
 * tool calls only in sessions a hint spoke in. Read-only, records nothing.
 */
function cmdHintUsage(): void {
  const days = Number(flag("days") ?? 14) || 14;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const ledger = new Ledger();
  try {
    const db = ledger.database;
    const ids = (db.prepare(
      `SELECT id FROM events WHERE ts >= ? AND (event_type IN ('UserPromptSubmit', 'PromptHint', 'Recall')
         OR (event_type IN ('PostToolUse', 'PostToolUseFailure') AND session_id IN (SELECT session_id FROM events WHERE event_type = 'PromptHint' AND ts >= ?)))`,
    ).all(since, since) as Array<{ id: number }>).map((r) => r.id);
    const store = new MemoryStore(ledger);
    const text = (id: number): string | null => store.get(id)?.content ?? null;
    const u = hintUsage(ledger.getMany(ids), text);
    // The keep / off-by-default verdict (hint-verdict.ts): a recommendation printed under the measurement, nothing more.
    const minSample = flag("min-sample");
    if (minSample !== undefined && !(Number.isInteger(Number(minSample)) && Number(minSample) >= 1)) {
      console.error("--min-sample takes a whole number of measurable handings (1 or more)");
      process.exitCode = 2;
      return;
    }
    const verdict = hintVerdict(u, minSample === undefined ? {} : { minSample: Number(minSample) });
    console.log(has("json") ? JSON.stringify({ days, ...u, verdict }, null, 2) : renderHintUsage(u, days, text) + "\n" + renderHintVerdict(verdict, days));
  } finally {
    ledger.close();
  }
}

/**
 * `opengate latency [--days 7] [--dir <transcripts>] [--json]` — what each
 * hook costs the agent (hook-latency.ts): Claude Code's own timings with
 * coverage against the ledger's run counts, and the gate's in-process share
 * from its receipts. Read-only.
 *
 * `--compare <ISO time>` (NB-005): the gate's p95 in the `--days` before that instant against the `--days`
 * after it, per harness, as a distribution-free verdict (tail-stats.ts). Exit 1 if any harness REGRESSED.
 */
function cmdLatency(): void {
  const days = Number(flag("days") ?? 7) || 7;
  const split = flag("compare");
  if (split !== undefined) { cmdLatencyCompare(split, days); return; }
  if (has("breakdown")) { cmdLatencyBreakdown(days); return; }
  const nowMs = Date.now();
  const sinceMs = nowMs - days * 86_400_000;
  const since = new Date(sinceMs).toISOString();
  const { runs, ...scan } = scanTranscripts(flag("dir") ?? join(homedir(), ".claude", "projects"), { sinceMs });
  const ledger = new Ledger();
  try {
    const db = ledger.database;
    // Claude Code runs only: the transcripts are its own. PreToolUse is the gate, so its runs are its receipts.
    const counts = new Map((db.prepare(
      "SELECT event_type AS e, COUNT(*) AS n FROM events WHERE ts >= ? AND agent = 'claude-code' GROUP BY event_type",
    ).all(since) as Array<{ e: string; n: number }>).map((r) => [r.e === "GateDecision" ? "PreToolUse" : r.e, r.n]));
    // Decisions a human waited on (an approver was asked) measure the human, not the gate.
    const samples = (db.prepare(
      `SELECT agent, CAST(json_extract(payload, '$.ms') AS REAL) AS ms, json_extract(payload, '$.warm') AS warm FROM events
        WHERE ts >= ? AND event_type = 'GateDecision' AND json_valid(payload)
          AND json_type(payload, '$.ms') IN ('integer', 'real') AND json_extract(payload, '$.approver') IS NULL`,
    ).all(since) as Array<{ agent: string; ms: number; warm: number | null }>).map((s) => ({ agent: s.agent, ms: s.ms, warm: s.warm === 1 }));
    // PR-1: the stamp says which build, window and sample sizes the numbers are from; each row carries its verdict.
    const stamp = latencyStamp({ version: currentVersion(), days, sinceMs, nowMs, decisions: samples.length, hookRuns: runs.filter((r) => r.ms !== null).length, transcripts: scan.files });
    const report = { days, stamp, rows: latencyRows(runs, counts), scan, gate: gateInProcess(samples) };
    console.log(has("json") ? JSON.stringify(report, null, 2) : renderLatency(report));
  } finally {
    ledger.close();
  }
}

/**
 * `opengate latency --breakdown [--days 7] [--json]` (PR-5): the gate's time by phase, from the phases each
 * decision wrote on its own receipt (gate-breakdown.ts). Read-only.
 */
function cmdLatencyBreakdown(days: number): void {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const ledger = new Ledger();
  try {
    const rows = ledger.database.prepare(
      `SELECT agent, CAST(json_extract(payload, '$.ms') AS REAL) AS ms, json_extract(payload, '$.warm') AS warm,
              json_extract(payload, '$.phases') AS phases, json_extract(payload, '$.tail') AS tail FROM events
        WHERE ts >= ? AND event_type = 'GateDecision' AND json_valid(payload)
          AND json_type(payload, '$.ms') IN ('integer', 'real') AND json_extract(payload, '$.approver') IS NULL`,
    ).all(since) as Array<{ agent: string; ms: number; warm: number | null; phases: string | null; tail: string | null }>;
    const parse = (s: string | null) => { try { return s ? phasesOf(JSON.parse(s)) : null; } catch { return null; } };
    const samples = rows.flatMap((r) => { const phases = parse(r.phases); return phases ? [{ agent: r.agent, warm: r.warm === 1, ms: r.ms, phases, tail: parse(r.tail) }] : []; });
    const report = { days, version: currentVersion(), breakdown: gateBreakdown(samples), without: rows.length - samples.length };
    console.log(has("json") ? JSON.stringify(report, null, 2) : renderBreakdown(report));
  } finally {
    ledger.close();
  }
}

/** Decisions a human waited on (an approver was asked) measure the human, not the gate. */
const GATE_MS_SQL = `SELECT agent, CAST(json_extract(payload, '$.ms') AS REAL) AS ms FROM events
  WHERE ts >= ? AND ts < ? AND event_type = 'GateDecision' AND json_valid(payload)
    AND json_type(payload, '$.ms') IN ('integer', 'real') AND json_extract(payload, '$.approver') IS NULL`;

function cmdLatencyCompare(split: string, days: number): void {
  const at = Date.parse(split);
  if (!/^\d{4}-\d{2}-\d{2}/.test(split) || !Number.isFinite(at) || at > Date.now()) {
    console.error("Usage: opengate latency --compare <ISO time in the past, e.g. 2026-10-20T12:00Z> [--days 7] [--json]");
    process.exitCode = 2;
    return;
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  const ledger = new Ledger();
  try {
    const q = ledger.database.prepare(GATE_MS_SQL);
    const read = (from: number, to: number) => (q.all(iso(from), iso(to)) as Array<{ agent: string; ms: number }>).map((r) => ({ series: r.agent, ms: r.ms }));
    const rows = compareSeries(read(at - days * 86_400_000, at), read(at, Math.min(Date.now(), at + days * 86_400_000)));
    const report = { split: iso(at), days, rows };
    console.log(has("json") ? JSON.stringify(report, null, 2) : renderSeriesVerdicts(report));
    if (rows.some((r) => r.verdict === "REGRESSED")) process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

/**
 * `opengate diagnostics [--out <path>] [--json]` — one local support file for an issue report
 * (diagnostics.ts): version, install, every doctor check, a policy summary, wired hooks, ledger
 * counts and the error log tail, home folded and redacted. Never asks the registry, sends nothing;
 * failing checks are reported, not an error. Exit 1 only if the file cannot be written.
 */
async function cmdDiagnostics(): Promise<void> {
  try {
    const entry = (() => { try { return realpathSync(process.argv[1]!); } catch { return process.argv[1] ?? ""; } })();
    const r = exportDiagnostics({
      version: currentVersion(), install: detectInstall(entry), checks: await doctorChecks({ offline: true }),
      policy: loadPolicy(), tails: WIRED_TAILS, home: opengateHome(),
    }, { out: flag("out"), json: has("json") });
    console.log(`${r.path}  (${fmtBytes(r.bytes)}, ${r.checks} checks, ${r.failing} failing)`);
  } catch (err) {
    console.error(`diagnostics: could not write the file: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

/**
 * `opengate triage [--limit 5] [--all] [--json]` — what to look at next across
 * open work (todo + the project's backlog.md), notes and the gate's asks
 * (triage.ts). Model-free; a TriageRun receipt keeps the counts and the top.
 */
async function cmdTriage(): Promise<void> {
  const started = performance.now();
  const limit = Number(flag("limit") ?? 5) || 5;
  // T2: `--judge auto|ollama|jev` re-ranks the top. auto = Jev if its key exists and sending is
  // consented (home policy triage.judge "auto"/"jev", or --send), else the local model, else none.
  const judgeName = flag("judge");
  let judge: Judge | undefined;
  let judgeWhy: string | null = null;
  if (judgeName !== undefined) {
    if (!["auto", "ollama", "jev"].includes(judgeName)) {
      console.error("Usage: opengate triage [--judge auto|ollama|jev] [--model m] [--send]");
      process.exitCode = 2;
      return;
    }
    const policy = loadPolicy();
    const picked = await pickJudge(judgeName as JudgeWant, {
      remoteConsent: remoteConsent(policy, has("send")),
      jevKey: () => knownSecretRef(policy.judge?.keyEnv ?? "OPENROUTER_API_KEY"),
      // --model, else the home policy's triage.model, else the installed default — measured 04.10: llama3.1:8b answered
      // "urgent?" with 0.50 for every item; qwen3 14b told them apart (measurement 5.66).
      ollamaModel: async () => {
        const m = flag("model") ?? (policy as { triage?: { model?: unknown } }).triage?.model;
        if (typeof m === "string" && m) return m;
        try { return await resolveModel(); } catch { return undefined; }
      },
    });
    judgeWhy = picked.why;
    if (!picked.judge) {
      // auto with nothing to ask is the model-free order, said once; an explicit provider that is not there is an error.
      console.error(`judge: ${picked.why}`);
      if (judgeName !== "auto") { process.exitCode = 2; return; }
    } else {
      judge = picked.judge;
    }
  }
  const root = projectRoot(process.cwd());
  let backlogText = "";
  try { backlogText = readFileSync(join(root, "backlog.md"), "utf8"); } catch { /* no backlog here */ }
  const ledger = new Ledger();
  try {
    const since = new Date(Date.now() - TRIAGE_DAYS * 86_400_000).toISOString();
    // Prompts, gate decisions and approval-code receipts: the rest of the ledger says nothing triage uses.
    const ids = (ledger.database.prepare(
      `SELECT id FROM events WHERE ts >= ? AND event_type IN ('UserPromptSubmit', 'GateDecision', 'ApprovalPending', 'ApprovalApproved', 'ApprovalConsumed', 'ApprovalExpired', 'ApprovalsVoided')`,
    ).all(since) as Array<{ id: number }>).map((r) => r.id);
    let t = triage({
      // Every open todo with --all; otherwise this project's (and the unscoped ones).
      todos: new TaskStore(ledger).open(undefined).filter((x) => has("all") || !x.scope || projectRoot(x.scope) === root),
      backlog: parseBacklog(backlogText),
      notes: new NoteStore(ledger).surfaced(1000),
      events: ledger.getMany(ids),
      now: Date.now(),
      cwd: root,
    }, { limit: judge ? Math.max(limit, TRIAGE_JUDGE_TOP) : limit });
    let judged: JudgedTriage | undefined;
    if (judge) {
      if (!has("json")) console.error(`asking ${judge.name} (${judgeWhy}) about the top ${Math.min(TRIAGE_JUDGE_TOP, t.next.length)} item(s)…`);
      judged = await judgeTriage(t, judge);
      t = { ...judged.triage, next: judged.triage.next.slice(0, limit) };
    }
    // Statuses an agent asked for: shown, never applied (note-groups.ts).
    const proposals = new NoteStore(ledger).groups().filter((g) => g.proposal)
      .map((g) => ({ key: g.key, kind: g.kind, count: g.count, text: redact(g.label).replace(/\s+/g, " ").slice(0, 80), line: renderNoteProposal({ key: g.key, proposal: { ...g.proposal!, reason: g.proposal!.reason === null ? null : redact(g.proposal!.reason) } }) }));
    if (proposals.length) t = { ...t, proposals };
    console.log(has("json") ? JSON.stringify(t, null, 2) : renderTriage(t));
    ledger.append({
      agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "TriageRun", cwd: root,
      payload: {
        counts: t.counts, top: t.next.map((w) => w.id), waiting: t.waiting.map((w) => w.id), notes: t.notes.length, asks: t.asks.length,
        judge: judged && judge ? { name: judge.name, why: judgeWhy, asked: judged.asked, answered: judged.answered, failed: judged.failed, ms: judged.ms, before: judged.before, after: judged.after }
          : judgeWhy ? { name: null, why: judgeWhy } : null,
        ms: Math.round(performance.now() - started),
      },
    });
  } finally {
    ledger.close();
  }
}

/** `opengate route "<work>" [--kind research|diagnose|prepare|change] [--json]` — which lane, and why (route.ts). Read-only. */
function cmdRoute(): void {
  if (has("replay")) { cmdRouteReplay(); return; }
  if (has("usage")) { cmdRouteUsage(); return; }
  const parts: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--kind") { i++; continue; }
    if (!argv[i]!.startsWith("--")) parts.push(argv[i]!);
  }
  const text = parts.join(" ").trim();
  const kind = flag("kind");
  if (!text || (kind && !["research", "diagnose", "prepare", "change"].includes(kind))) {
    console.error('Usage: opengate route "<work>" [--kind research|diagnose|prepare|change] [--json]');
    process.exitCode = 2;
    return;
  }
  const ledger = new Ledger();
  try {
    const now = Date.now();
    const evidence = evidenceFromLedger(ledger, now);
    const s = suggestLane(text, { kind: (kind as StepKind | undefined) ?? null, evidence, priors: routingConfig(loadPolicy()).priors, now });
    if (has("json")) { console.log(JSON.stringify({ suggestion: s, class: classify(text, kind as StepKind | undefined).class, evidence: [...evidence.values()] }, null, 2)); return; }
    if (!s) { console.log("No suggestion: the kind of work is unclear (no cue, or a tie between two) — keep it where it is."); return; }
    console.log(redact([`${s.class} → ${s.lane}`, ...s.why.map((w) => `  ${w}`), ...(s.alternatives.length ? [`  then: ${s.alternatives.join(", ")}`] : [])].join("\n")));
  } finally {
    ledger.close();
  }
}

/** `opengate route --usage [--days 14] [--json]` — were the prompt-time route hints taken (route.ts `routeUsage`)? Read-only. */
function cmdRouteUsage(): void {
  const days = Number(flag("days") ?? 14) || 14;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const ledger = new Ledger();
  try {
    const sessions = (ledger.database.prepare("SELECT DISTINCT session_id AS s FROM events WHERE ts >= ? AND event_type = 'RouteHint'").all(since) as Array<{ s: string }>).map((r) => r.s);
    const ids = sessions.length ? (ledger.database.prepare(
      `SELECT id FROM events WHERE ts >= ? AND session_id IN (${sessions.map(() => "?").join(",")}) AND event_type IN ('UserPromptSubmit', 'RouteHint', 'PostToolUse', 'PostToolUseFailure')`,
    ).all(since, ...sessions) as Array<{ id: number }>).map((r) => r.id) : [];
    const u = routeUsage(ledger.getMany(ids));
    if (has("json")) { console.log(JSON.stringify({ days, ...u }, null, 2)); return; }
    const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : "—");
    console.log([
      `Route hint usage — last ${days} days`,
      `  hints ${u.hints}: handed to the named lane ${u.taken} (${pct(u.taken, u.hints)}) · delegated elsewhere ${u.otherLane} · not handed off ${u.hints - u.taken - u.otherLane}`,
      ...Object.entries(u.byClass).map(([k, b]) => `  ${k.padEnd(6)} ${b!.taken} of ${b!.hints}`),
      ...(u.hints ? [] : ["  (no RouteHint yet — the line is off unless the home policy sets routing.hint: true)"]),
    ].join("\n"));
  } finally {
    ledger.close();
  }
}

/** `opengate route --replay [--days 14] [--floor 2] [--sample 8]` — what the prompt-time route hint would have said. Records nothing. */
function cmdRouteReplay(): void {
  const days = Number(flag("days") ?? 14) || 14;
  const floor = Number(flag("floor") ?? 2) || 2;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const ledger = new Ledger();
  try {
    // claude-code only: the hint is wired there, and a codex/omp session's prompt is already a delegate's brief.
    const ids = (ledger.database.prepare("SELECT id FROM events WHERE ts >= ? AND event_type = 'UserPromptSubmit' AND agent = 'claude-code'").all(since) as Array<{ id: number }>).map((r) => r.id);
    const prompts = ledger.getMany(ids)
      .map((e) => { try { return (JSON.parse(e.payload ?? "{}") as { prompt?: unknown }).prompt; } catch { return null; } })
      .filter((p): p is string => typeof p === "string");
    const machine = prompts.filter(isMachinePrompt).length;
    const r = replayRoutes(prompts.filter((p) => !isMachinePrompt(p)), { floor, sample: Number(flag("sample") ?? 8) || 8 });
    const pct = (n: number): string => (r.prompts ? `${Math.round((100 * n) / r.prompts)}%` : "—");
    console.log(redact([
      `Route hint replay — ${r.prompts} operator prompts in ${days} days (${machine} written by a machine, left out; sweep and trace only)`,
      `  would speak at cue floor 1: ${r.byFloor[1]} (${pct(r.byFloor[1]!)}) · 2: ${r.byFloor[2]} (${pct(r.byFloor[2]!)}) · 3: ${r.byFloor[3]} (${pct(r.byFloor[3]!)})`,
      `  at floor ${floor}: ${Object.entries(r.byClass).map(([k, n]) => `${k} ${n}`).join(" · ") || "none"}`,
      ...r.sample.map((x) => `  · [${x.class}: ${x.cues.join(", ")}] ${x.prompt}`),
      "Nothing was printed to any session and nothing was recorded.",
    ].join("\n")));
  } finally {
    ledger.close();
  }
}

/** What does the brain know about this? The same answer the agent gets. */
async function cmdRecall(): Promise<void> {
  const rerankFlag = flag("rerank");
  const queryParts: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (["--rerank", "--scope", "--as-of", "--recorded-as-of"].includes(argv[i]!)) { i++; continue; }
    if (!argv[i]!.startsWith("--")) queryParts.push(argv[i]!);
  }
  const query = queryParts.join(" ");
  const ledger = new Ledger();
  const store = new MemoryStore(ledger);
  const asOfRaw = asOfFlag();
  const asOf = asOfRaw === undefined ? null : resolveAsOf(asOfRaw, (id) => ledger.getMany([id])[0]);
  if (asOfRaw !== undefined && !asOf) {
    ledger.close();
    console.error(redact(`Invalid --as-of cutoff: ${asOfRaw || "(no value)"} — an event id or an ISO-8601 time`));
    process.exitCode = 2;
    return;
  }
  const recordedRaw = flag("recorded-as-of");
  const recordedAt = recordedRaw === undefined ? null : parseRecordedAt(recordedRaw);
  if (recordedRaw !== undefined && !recordedAt) {
    ledger.close();
    console.error(redact(`Invalid --recorded-as-of: ${recordedRaw || "(no value)"} — an ISO-8601 time`));
    process.exitCode = 2;
    return;
  }
  // Two axes: --as-of is when it was TRUE (valid time), --recorded-as-of is when the brain KNEW it.
  const facts = recordedAt
    ? knownAt(store, ledger.database, recordedAt, flag("scope"), asOf?.stamp)
    : asOf ? store.at(asOf.stamp, flag("scope")) : store.current(flag("scope"));
  // A question about the past also reads retired facts (historyIntent): their receipts belong to the timeline too.
  const sources = (asOf || recordedAt || !historyIntent(query) ? facts : store.all(flag("scope"))).flatMap((memory) => memory.sourceEventIds);
  // Semantic recall is off unless the home policy or OPENGATE_EMBED turns it on; off = the lexical pool, unchanged.
  const { pool, info: semanticInfo } = await recallPoolMaybeHybrid({
    store, events: [...ledger.writeEvents(), ...ledger.getMany(sources)], query, facts,
    opts: {
      scope: flag("scope"),
      includeStale: argv.includes("--stale"),
      golden: new RuleStore(ledger).goldenIds(flag("scope")),
      cwd: process.cwd(),
      ...(asOf || recordedAt ? { asOf: asOf?.stamp ?? { ts: recordedAt!, id: Number.MAX_SAFE_INTEGER }, asOfFacts: facts } : {}),
    },
  }, query.trim() ? semanticFromPolicy(ledger) : undefined);
  if (!query.trim()) {
    ledger.close();
    console.log("Usage: opengate recall \"<question>\" [--scope <dir>] [--stale] [--as-of <event-id|ISO-8601>] [--recorded-as-of <ISO-8601>] [--json]");
    return;
  }
  // A reranker may reorder; the budget is applied after it, always.
  const reranker = has("no-rerank") ? undefined : rerankerFromPolicy(rerankFlag);
  let ranked = pool;
  if (reranker) { try { ranked = await reranker(query, pool); } catch { ranked = pool; } }
  const fit = fitBudgetReport(ranked);
  recallReceipt(ledger, { sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? "cli", query, scope: flag("scope"), fit, via: "cli", reranked: ranked !== pool, cwd: process.cwd(), ...(asOf ? { asOf: { eventId: asOf.eventId, ts: asOf.ts } } : {}), ...(semanticInfo ? { semantic: semanticInfo } : {}) });
  ledger.close();
  const out = fit.kept;
  const degraded = degradedLine(semanticInfo);
  const asOfLine = [
    asOf ? (asOf.eventId === null ? `As of timestamp ${asOf.ts}` : `As of event #${asOf.eventId} (${asOf.ts})`) : null,
    recordedAt ? `Recorded as of ${recordedAt}` : null,
  ].filter((x) => x !== null).join(" · ") || null;
  if (!out.length) {
    if (asOfLine) console.log(asOfLine);
    console.log("Nothing recalled. Try `opengate search` — the ledger may hold events no fact was distilled from — or `opengate distill`, or --stale to include outdated facts.");
    if (degraded) console.log(degraded);
    return;
  }
  if (has("json")) {
    console.log(JSON.stringify(redactValue(asOf || recordedAt ? { ...(asOf ? { asOf: { eventId: asOf.eventId, ts: asOf.ts } } : {}), ...(recordedAt ? { recordedAsOf: recordedAt } : {}), facts: out } : out), null, 2));
    return;
  }
  if (asOfLine) console.log(asOfLine);
  for (const r of out) {
    console.log(redact(`${r.superseded ? "[superseded — no longer stands] " : ""}${r.stale ? "[stale] " : ""}${r.content}`));
    console.log(redact(`         ${r.kind} · confidence ${r.confidence} · from receipts ${r.sources.join(", ")}`));
  }
  if (degraded) console.log(degraded);
}

/** Pull a bounded project briefing, then record only its counts. */
function cmdContext(): void {
  const scope = argv[1] && !argv[1].startsWith("--") ? argv[1] : process.cwd();
  const budgetArg = flag("budget");
  const ledger = new Ledger();
  try {
    const out = compileContext(
      {
        store: new MemoryStore(ledger),
        tasks: new TaskStore(ledger),
        goals: new GoalStore(ledger),
        reports: new ReportStore(ledger),
        ledger,
        db: ledger.database,
      },
      {
        scope,
        ...(budgetArg !== undefined ? { budget: Number(budgetArg) } : {}),
        ...(flag("query") !== undefined ? { query: flag("query") } : {}),
        ...(flag("since") !== undefined ? { since: flag("since") } : {}),
        golden: new RuleStore(ledger).goldenIds(scope),
      },
    );
    console.log(has("json") ? JSON.stringify(out, null, 2) : out.text);
    recordContextRun(ledger, flag("session") ?? sessionFromEnv() ?? "manual", out.report, scope);
  } finally {
    ledger.close();
  }
}

/** Search every local knowledge source and event without an external service. */
async function cmdSearch(): Promise<void> {
  const valueFlags = new Set(["--kind", "--scope", "--limit"]);
  const words: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (valueFlags.has(arg)) {
      i++;
    } else if (!arg.startsWith("--")) {
      words.push(arg);
    }
  }
  const query = words.join(" ").trim();

  const ledger = new Ledger();
  try {
    if (has("reindex")) reindex(ledger.database, ledger.key);
    // Always catch rows written while a rebuild was finishing, and keep the
    // command's invariant explicit: indexing happens before every search.
    indexPending(ledger.database, ledger.key);
    if (!query) {
      console.log('Usage: opengate search "<query>" [--kind k] [--scope s] [--limit n] [--all] [--this-device] [--reindex] [--json]');
      return;
    }
    // By meaning too, over notes and documents, when semantic recall is on (search-semantic.ts).
    const cfg = embedConfigFrom(loadPolicy());
    // Items synced from another device are marked with its name; --this-device leaves them out (sync-search.ts).
    const origins = deviceOrigins(ledger);
    const thisDevice = has("this-device");
    const found = await searchHybrid(ledger.database, query, {
      ...(flag("kind") ? { kind: flag("kind") } : {}),
      ...(flag("scope") ? { scope: flag("scope") } : {}),
      ...(flag("limit") ? { limit: Number(flag("limit")) } : {}),
      all: has("all"), origins, thisDevice,
    }, cfg ? interactiveEmbedder(cfg) : undefined); // the facts' floor override does not apply: notes are another scale
    const { info } = found;
    const hits = markDevices(found.hits, origins, thisDevice);
    console.log(has("json") ? JSON.stringify(hits, null, 2) : renderSearch(hits));
    const degraded = degradedLine(info);
    if (degraded && !has("json")) console.log(degraded);
  } finally {
    ledger.close();
  }
}

/** Where did that come from? The command this product exists to be able to run. */
/** `fact supersede|correct|rescope` — the operator's hand on the brain. Receipted; never deletes. */
function cmdFact(): void {
  const usage = "Usage: opengate fact supersede <oldId> <newId> [--because \"…\"]\n       opengate fact correct <id> \"<corrected statement>\" [--because \"…\"]\n       opengate fact rescope [--map <from>=<to>]… [--apply [--expect-plan <hash>]]\n       opengate fact recite [--apply [--expect-plan <hash>]]\n       opengate fact duplicates [--scope <dir>|--all] [--min 0.6] [--json]";
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new MemoryStore(ledger);
    const who = { agent: agentName(), sessionId: sessionFromEnv() ?? "manual", cwd: process.cwd(), because: flag("because") };
    if (sub === "times") {
      const scope = has("all") ? undefined : flag("scope") ?? process.cwd();
      const list = factTimes(ledger.database, scope);
      console.log(has("json") ? JSON.stringify(list, null, 2) : renderFactTimes(list));
      return;
    }
    if (sub === "supersede") {
      const oldId = Number(argv[2]), newId = Number(argv[3]);
      if (!Number.isInteger(oldId) || !Number.isInteger(newId)) { console.error(redact(usage)); process.exitCode = 2; return; }
      const r = supersedeFact(ledger, store, oldId, newId, who);
      if (!r.ok) { console.error(redact(`Refused: ${r.why}.`)); process.exitCode = 1; return; }
      console.log(redact(`#${oldId} is superseded by #${newId}. It stays readable: opengate history fact ${oldId}`));
      return;
    }
    if (sub === "correct") {
      const id = Number(argv[2]);
      const statement = argv[3];
      if (!Number.isInteger(id) || !statement || statement.startsWith("--")) { console.error(redact(usage)); process.exitCode = 2; return; }
      const r = correctFact(ledger, store, id, statement, who);
      if (!r.ok) { console.error(redact(`Refused: ${r.why}.`)); process.exitCode = 1; return; }
      console.log(redact(`#${id} is corrected by #${r.newId}, which cites the same receipts plus this correction. Check it: opengate why ${r.newId}`));
      return;
    }
    if (sub === "duplicates") {
      const scope = has("all") ? undefined : flag("scope") ?? process.cwd();
      const minRaw = Number(flag("min"));
      const min = Number.isFinite(minRaw) && minRaw > 0 && minRaw <= 1 ? minRaw : undefined;
      const facts = store.current();
      const report = findDuplicates(facts, { scope, min });
      console.log(redact(has("json") ? JSON.stringify(report, null, 2) : renderDuplicates(report, new Map(facts.map((m) => [m.id, m])))));
      return;
    }
    if (sub === "rescope") {
      const map: Record<string, string> = {};
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] !== "--map") continue;
        const pair = argv[++i] ?? "";
        const eq = pair.indexOf("=");
        if (eq <= 0 || eq === pair.length - 1) { console.error(redact(`--map wants <from>=<to>, got '${pair}'.`)); process.exitCode = 2; return; }
        map[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      const plan = planRescope(store, { map });
      const expect = flag("expect-plan");
      const hash = rescopeHash(plan);
      const mapArgs = Object.entries(map).map(([a, b]) => ` --map ${a}=${b}`).join("");
      if (has("apply") && expect !== undefined && expect !== hash) { console.error(redact(planLockMessage(expect, hash, `opengate fact rescope${mapArgs}`))); process.exitCode = 2; return; }
      if (!plan.moves.length) { console.log("Every fact is already filed under its project."); return; }
      const total = plan.moves.reduce((n, m) => n + m.facts, 0);
      for (const m of plan.moves) console.log(redact(`  ${String(m.facts).padStart(4)}  ${m.from}  →  ${m.to}`));
      if (!has("apply")) { console.log(redact(`Dry run: ${total} facts in ${plan.moves.length} scopes would move. Nothing is deleted; use --apply. A deleted sibling worktree cannot be derived — name it with --map <from>=<to>.`)); console.log(redact(`plan ${hash} — apply with: opengate fact rescope${mapArgs} --apply --expect-plan ${hash}`)); return; }
      const done = applyRescope(ledger, store, plan, who, expect);
      console.log(redact(`Moved ${done.facts} facts; one FactsRescoped receipt written (plan ${done.plan}).`));
      return;
    }
    if (sub === "recite") {
      const plan = planRecite(store, ledger.scanAll(), gateSummary);
      const expect = flag("expect-plan");
      const hash = reciteHash(plan);
      if (has("apply") && expect !== undefined && expect !== hash) { console.error(redact(planLockMessage(expect, hash, "opengate fact recite"))); process.exitCode = 2; return; }
      if (!plan.moves.length && !plan.unmapped.length) { console.log("No standing fact cites only gate decisions."); return; }
      for (const m of plan.moves) console.log(redact(`  #${m.fact}  gate ${m.from.join(",")}  →  call ${m.to.join(",")}`));
      for (const u of plan.unmapped) console.log(redact(`  #${u.fact}  left alone — no recorded call behind gate ${u.gates.join(",")} (denied, or not recorded)`));
      if (!has("apply")) { console.log(redact(`Dry run: ${plan.moves.length} facts would be re-cited onto the calls the gate decided, ${plan.unmapped.length} left alone. Nothing is deleted; use --apply.`)); console.log(redact(`plan ${hash} — apply with: opengate fact recite --apply --expect-plan ${hash}`)); return; }
      const done = applyRecite(ledger, store, plan, who, expect);
      console.log(redact(`Re-cited ${done.facts} facts; one FactsRecited receipt written (plan ${done.plan}). The old ones stay readable: opengate history fact <id>.`));
      return;
    }
    console.error(redact(usage));
    process.exitCode = 2;
  } finally {
    ledger.close();
  }
}

function cmdWhy(): void {
  const query = argv.slice(1).filter((a) => !a.startsWith("--")).join(" ");
  if (!query.trim()) {
    console.log("Usage: opengate why \"<a fact the brain knows>\"   |   opengate why <event id> [--json]   (the receipt chain around one event)");
    return;
  }
  // `why <id>` / `why #<id>` / `why event <id>`: the receipt chain around one event (why-chain.ts) — request, answer, grant,
  // rule and decision, the call that ran, the model call and its files — after what that one receipt says (why-event.ts).
  const ev = /^(?:(?:event|decision)\s+)?#?(\d+)$/i.exec(query.trim());
  if (ev) {
    const l = attachCold(new Ledger(), opengateHome());
    try {
      const id = Number(ev[1]);
      const chain = receiptChain(l, id);
      if (has("json")) { console.log(JSON.stringify(chain, null, 2)); if (!chain.found) process.exitCode = 1; return; }
      const [one] = l.getMany([id]);
      // The single-receipt explanation exists for two types; for every other type the chain line says what it is.
      if (one && (one.eventType === "GateDecision" || one.eventType === "UntrustedContentSeen")) console.log(`${explainEvent((ids) => l.getMany(ids), id)}\n`);
      console.log(renderChain(chain));
      if (!chain.found) process.exitCode = 1;
    } finally { l.close(); }
    return;
  }
  const ledger = attachCold(new Ledger(), opengateHome());
  const result = why(new MemoryStore(ledger), ledger.scanAll(), query);
  // Additive: a fact `cite`d to a document paragraph carries that paragraph
  // as extra evidence alongside its ordinary ledger receipts.
  const citations = result.match ? citationsFor(ledger.database, result.match.id) : [];
  ledger.close();
  if (has("json")) {
    console.log(JSON.stringify(redactValue({ ...result, citations }), null, 2));
    return;
  }
  console.log(renderWhy(result) + renderCitations(citations));
}

/**
 * `opengate doc` — the document store: revisioned, receipted (docs.ts).
 *
 * Documents are stored BY CONTENT, the opposite of `report` (by reference):
 * this command holds the actual bytes so `cite` can point a fact at a
 * specific paragraph of a specific revision, long after the file on disk has
 * moved on.
 */
function cmdDoc(): void {
  const usage = 'Usage: opengate doc add <path> [--title "…"] [--scope dir]\n       opengate doc list [--scope dir] [--limit n] [--json]\n       opengate doc show <id> [--rev n] [--json]\n       opengate doc history <id> [--json]\n       opengate doc diff <id> <revA> <revB> [--json]\n       opengate doc cite <factId> <docId> <paragraphIndex> [--rev n]';
  const sub = argv[1];
  const ledger = new Ledger();
  try {
    const store = new DocStore(ledger);
    const who = { agent: agentName(), sessionId: sessionFromEnv() ?? "manual", cwd: process.cwd() };

    if (sub === "add") {
      const path = argv[2];
      if (!path) { console.error(redact(usage)); process.exitCode = 2; return; }
      const r = store.add({ path, title: flag("title") ?? null, scope: flag("scope") ?? process.cwd(), ...who });
      if (!r.ok) { console.error(redact(`Refused: ${r.why}.`)); process.exitCode = 1; return; }
      console.log(redact(r.added
        ? `#${r.doc.id} rev ${r.revision.rev} — ${fmtBytes(r.revision.bytes)}, receipt #${r.revision.eventId}.`
        : `#${r.doc.id} unchanged — content hash matches rev ${r.revision.rev}, nothing written.`));
      return;
    }

    if (sub === "list") {
      const docs = store.list({ scope: flag("scope"), limit: Number(flag("limit") ?? 50) || 50 });
      console.log(has("json") ? JSON.stringify(redactValue(docs), null, 2) : redact(renderDocList(docs)));
      return;
    }

    if (sub === "show") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) { console.error(redact(usage)); process.exitCode = 2; return; }
      const doc = store.get(id);
      if (!doc) { console.error(redact(`No doc #${id}.`)); process.exitCode = 1; return; }
      const revNum = flag("rev") ? Number(flag("rev")) : null;
      const revision = store.revision(id, revNum);
      if (!revision) { console.error(redact(`No revision${revNum != null ? ` ${revNum}` : ""} for doc #${id}.`)); process.exitCode = 1; return; }
      const content = store.content(id, revision.rev) ?? "";
      const revisions = store.revisions(id);
      if (has("json")) {
        console.log(JSON.stringify(redactValue({ doc, revision, paragraphs: content ? content.split(/\r?\n[ \t]*\r?\n+/).map((p) => p.trim()).filter(Boolean) : [], revisions }), null, 2));
        return;
      }
      console.log(renderDocShow(doc, revision, content, revisions));
      return;
    }

    if (sub === "history") {
      const id = Number(argv[2]);
      if (!Number.isInteger(id)) { console.error(redact(usage)); process.exitCode = 2; return; }
      const doc = store.get(id);
      if (!doc) { console.error(redact(`No doc #${id}.`)); process.exitCode = 1; return; }
      const revisions = store.revisions(id);
      console.log(has("json") ? JSON.stringify(redactValue({ doc, revisions }), null, 2) : renderDocHistory(doc, revisions));
      return;
    }

    if (sub === "diff") {
      const id = Number(argv[2]);
      const revA = Number(argv[3]);
      const revB = Number(argv[4]);
      if (!Number.isInteger(id) || !Number.isInteger(revA) || !Number.isInteger(revB)) { console.error(redact(usage)); process.exitCode = 2; return; }
      const contentA = store.content(id, revA);
      const contentB = store.content(id, revB);
      if (contentA == null || contentB == null) { console.error(redact(`No such revision pair for doc #${id}: ${revA}, ${revB}.`)); process.exitCode = 1; return; }
      const ops = lineDiff(contentA, contentB);
      console.log(has("json") ? JSON.stringify(redactValue(ops), null, 2) : renderDocDiff(revA, revB, ops));
      return;
    }

    if (sub === "cite") {
      const factId = Number(argv[2]);
      const docId = Number(argv[3]);
      const paragraph = Number(argv[4]);
      if (!Number.isInteger(factId) || !Number.isInteger(docId) || !Number.isInteger(paragraph)) { console.error(redact(usage)); process.exitCode = 2; return; }
      const revFlag = flag("rev") ? Number(flag("rev")) : null;
      const r = store.cite(factId, docId, paragraph, revFlag, who);
      if (!r.ok) { console.error(redact(`Refused: ${r.why}.`)); process.exitCode = 1; return; }
      console.log(redact(`Fact #${factId} now cites doc #${docId} rev ${r.rev} ¶${paragraph}: "${r.text}" — receipt #${r.eventId}.`));
      return;
    }

    console.error(redact(usage));
    process.exitCode = 2;
  } finally {
    ledger.close();
  }
}

/**
 * `opengate history fact|file` — the chain behind a fact, the diffs behind a file.
 *
 * Read-only over what the ledger and store already hold; nothing here writes
 * — except `history file <path> --restore <id>`, the one write in this
 * command, delegated whole to restore.ts (gated, receipted) rather than
 * duplicated here. Every string printed passes redact(), inside history.ts
 * or restore.ts.
 */
function cmdHistory(): void {
  const rest = argv.slice(1);
  if (rest[0] === "file" && has("restore")) {
    cmdHistoryRestore(rest[1], flag("restore"), has("yes"));
    return;
  }

  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--as-of") { i++; continue; }
    if (!rest[i]!.startsWith("--")) positional.push(rest[i]!);
  }
  const [sub, ...words] = positional;
  const arg = words.join(" ").trim();
  if ((sub !== "fact" && sub !== "file") || !arg) {
    console.log('Usage: opengate history fact <id|"words"> [--as-of <event-id|ISO-8601>] [--json]\n       opengate history file <path>\n       opengate history file <path> --restore <eventId> [--yes]');
    return;
  }
  const ledger = attachCold(new Ledger(), opengateHome());
  const events = ledger.scanAll();
  if (sub === "fact") {
    const asOfRaw = asOfFlag();
    const asOf = asOfRaw === undefined ? null : resolveAsOf(asOfRaw, (id) => ledger.getMany([id])[0]);
    if (asOfRaw !== undefined && !asOf) {
      console.error(redact(`Invalid --as-of cutoff: ${asOfRaw || "(no value)"} — an event id or an ISO-8601 time`));
      process.exitCode = 2;
      ledger.close();
      return;
    }
    const h = factHistory(new MemoryStore(ledger), events, arg, asOf ? { asOf: asOf.stamp } : {});
    if (has("json")) {
      console.log(JSON.stringify(redactValue({ asOf: asOf ? { eventId: asOf.eventId, ts: asOf.ts } : null, history: h }), null, 2));
    } else if (h) {
      if (asOf) console.log(asOf.eventId === null ? `As of timestamp ${asOf.ts}` : `As of event #${asOf.eventId} (${asOf.ts})`);
      console.log(renderFactHistory(h));
    } else {
      if (asOf) console.log(asOf.eventId === null ? `As of timestamp ${asOf.ts}` : `As of event #${asOf.eventId} (${asOf.ts})`);
      console.log("No fact matches that. Try `opengate recall` to find its wording, or give its #id.");
    }
  } else {
    console.log(renderFileHistory(arg, fileHistory(events, arg)));
  }
  ledger.close();
}

/**
 * `opengate history file <path> --restore <eventId> [--yes]` — reverse one
 * recorded Edit. All the judgment lives in restore.ts; this is just wiring:
 * load the policy the same way `gate`/`policy` do, hand off, print, set the
 * exit code a refusal deserves.
 */
function cmdHistoryRestore(path: string | undefined, eventIdRaw: string | undefined, yes: boolean): void {
  const eventId = eventIdRaw ? Number(eventIdRaw) : NaN;
  if (!path || !Number.isFinite(eventId)) {
    console.log("Usage: opengate history file <path> --restore <eventId> [--yes]");
    process.exitCode = 2;
    return;
  }
  const ledger = attachCold(new Ledger(), opengateHome());
  try {
    const report = restoreFile({
      ledger,
      events: ledger.scanAll(),
      policy: loadPolicy(),
      projectPolicy: loadProjectPolicy(),
      path,
      eventId,
      yes,
      sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
      cwd: dirname(path),
    });
    console.log(renderRestoreReport(report));
    if (report.status !== "applied") process.exitCode = 2;
  } finally {
    ledger.close();
  }
}

/**
 * `opengate redact [file] [--check]` — mask secrets in text.
 *
 * Without --check: the masked text on stdout, for piping. With --check: what
 * was found, by kind, and exit 2 if any of it is a credential. The pattern
 * list lives in redact.ts, never in a prompt — a list of what to hide is a
 * list of what exists.
 */
async function cmdRedact(): Promise<void> {
  const file = argv.slice(1).find((a) => !a.startsWith("--"));
  const text = file ? readFileSync(file, "utf8") : await readStdin();
  if (has("check")) {
    const f = findings(text);
    if (!f.length) {
      console.log("clean: nothing redact() would mask");
      return;
    }
    for (const x of f) console.log(`${String(x.n).padStart(4)}  ${x.kind}`);
    if (critical(f)) {
      console.error("critical: a credential is present — do not publish this");
      process.exitCode = 2;
    }
    return;
  }
  process.stdout.write(redact(text));
}

/** `opengate decide "<what>" --because "<why>"` — a note that carries its reason. */
function cmdDecide(): void {
  const because = flag("because");
  const what = argv.slice(1).filter((a) => !a.startsWith("--") && a !== because && a !== flag("area") && a !== flag("session")).join(" ").trim();
  if (!what || !because?.trim()) {
    console.error('Usage: opengate decide "<what was decided>" --because "<why>"\nA decision without its reason is the thing this command exists to prevent.');
    process.exitCode = 1;
    return;
  }
  const ledger = new Ledger();
  try {
    const note = new NoteStore(ledger).add({
      kind: "decision",
      content: decisionContent(what, because),
      area: flag("area") ?? null,
      sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
    });
    console.log(`Decided (#${note.id}) — ${note.sourceEventIds.length} event(s) attached as receipt.`);
  } finally {
    ledger.close();
  }
}

/** The MCP server an agent connects to. Thirteen brain tools over stdio. */
/**
 * The reranker the HOME policy asked for, or none. `--rerank <provider>` tries one
 * for a single CLI call without editing the policy; a project policy is never read.
 */
function rerankerFromPolicy(override?: string): Reranker | undefined {
  const cfg = override ? sanitizeRerank({ provider: override }) : loadPolicy().rerank;
  if (!cfg) return undefined;
  const judge: Judge = cfg.provider === "jev"
    ? jevJudge({ key: secretRef(cfg.keyEnv ?? "OPENROUTER_API_KEY"), model: cfg.model })
    : ollamaJudge({ model: cfg.model ?? process.env.OPENGATE_MODEL });
  return async (query, pool) => (await rerank(query, pool, judge, cfg.timeoutMs)).facts;
}

/**
 * Semantic recall as the HOME policy (or OPENGATE_EMBED) asks for it, or none.
 * The provider is local Ollama; nothing here leaves the machine.
 */
function semanticFromPolicy(ledger: Ledger): Semantic | undefined {
  const cfg = embedConfigFrom(loadPolicy());
  if (!cfg) return undefined;
  return { ...interactiveEmbedder(cfg), embeddings: new EmbeddingStore(ledger), ...(cfg.floor ? { floor: cfg.floor } : {}), ...(cfg.provider === "local" ? { fusion: "append" as const } : {}) };
}

/**
 * `opengate embed [--all] [--scope dir] [--json]` — fill the vector table ahead
 * of time so recall never waits on it. Without --all, at most EMBED_BATCH_CLI
 * facts per run. Leaves a `FactsEmbedded` receipt when it changed anything.
 */
const EMBED_BATCH_CLI = 200;
/**
 * `opengate embed --local [--yes] [--verify]` — the no-daemon path. Without --yes it only says what
 * it would fetch (nothing leaves the machine); with --yes it downloads the checksum-pinned model
 * once into <home>/models. It does not turn semantic recall on: set OPENGATE_EMBED=local or
 * policy.embed {"provider":"local"} for that.
 */
async function cmdEmbedLocalSetup(): Promise<boolean> {
  if (!localRuntimePresent()) {
    console.log(`The local embedder needs the transformers.js runtime (~700 MB, native onnxruntime). Install it yourself, then re-run:\n  ${LOCAL_RUNTIME_INSTALL()}`);
    process.exitCode = 1;
    return false;
  }
  if (has("verify")) {
    const bad = await verifyLocalModel();
    console.log(bad.length ? `model files that do not match their pinned sha256: ${bad.join(", ")}` : "model files match their pinned sha256");
    if (bad.length) { process.exitCode = 1; return false; }
  }
  if (!localModelPresent()) {
    const mb = (LOCAL_MODEL_FILES.reduce((s, f) => s + f.bytes, 0) / 1e6).toFixed(0);
    if (!has("yes")) {
      console.log(`The local model is not downloaded. --yes fetches ${LOCAL_MODEL_FILES.length} files (~${mb} MB) from huggingface.co (Xenova/paraphrase-multilingual-MiniLM-L12-v2) into ${localModelDir()}, each checked against a pinned sha256. Nothing else leaves this machine.`);
      process.exitCode = 1;
      return false;
    }
    try {
      const r = await downloadLocalModel(undefined, fetch, (l) => console.log(l));
      console.log(`downloaded ${r.downloaded.length}, already present ${r.skipped.length}; all sha256-verified.`);
    } catch (e) {
      console.log(`download failed: ${(e as Error).message}`);
      process.exitCode = 1;
      return false;
    }
  }
  return true;
}

async function cmdEmbed(): Promise<void> {
  const ledger = new Ledger();
  try {
    let cfg = embedConfigFrom(loadPolicy());
    if (has("local")) {
      if (!(await cmdEmbedLocalSetup())) return;
      if (cfg?.provider !== "local") {
        cfg = sanitizeEmbed({ provider: "local" })!;
        console.log("Using the local model for this run. To make recall use it: OPENGATE_EMBED=local, or in ~/.opengate/policy.json:\n  \"embed\": { \"provider\": \"local\" }");
      }
    }
    if (!cfg) {
      console.log("Semantic recall is off. Turn it on with OPENGATE_EMBED=ollama (or OPENGATE_EMBED=local after `opengate embed --local --yes`), or in ~/.opengate/policy.json:\n  \"embed\": { \"provider\": \"ollama\", \"model\": \"" + EMBED_DEFAULT_MODEL + "\" }");
      process.exitCode = 1;
      return;
    }
    const store = new MemoryStore(ledger);
    const embeddings = new EmbeddingStore(ledger);
    const facts = store.current(flag("scope"));
    const run = await embedMissing(embeddings, embedderFor({ ...cfg, timeoutMs: Math.max(cfg.timeoutMs, 30_000) }), facts, has("all") ? Infinity : EMBED_BATCH_CLI, 32);
    if (run.embedded || run.failed) {
      try {
        ledger.append({
          agent: "opengate", sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? "cli", eventType: "FactsEmbedded", cwd: process.cwd(),
          payload: { model: cfg.model, embedded: run.embedded, failed: run.failed, remaining: run.remaining, total: facts.length, ms: run.ms },
        });
      } catch { /* fail open: the vectors are written, the receipt is best effort */ }
    }
    // Notes and documents too, for `search` by meaning (search-semantic.ts).
    const items = textItems(ledger.database);
    const textRun = await embedTexts(new TextEmbeddingStore(ledger.database), embedderFor({ ...cfg, timeoutMs: Math.max(cfg.timeoutMs, 30_000) }), items, has("all") ? Infinity : EMBED_BATCH_CLI, undefined, 32);
    if (!has("json")) console.log(`${cfg.model}: ${textRun.embedded} note/document piece(s) embedded now, ${textRun.remaining} left${textRun.failed ? `, ${textRun.failed} failed` : ""}`);
    const cov = embeddings.coverage(cfg.model, facts);
    if (has("json")) {
      console.log(JSON.stringify({ model: cfg.model, embeddedNow: run.embedded, failed: run.failed, remaining: run.remaining, ms: run.ms, embedded: cov.embedded, total: cov.total }, null, 2));
    } else {
      console.log(`${cfg.model}: embedded ${run.embedded} now, ${cov.embedded} of ${cov.total} facts have a vector (${run.ms} ms)`);
      if (run.failed) console.log(`${run.failed} could not be embedded — ${cfg.provider === "local" ? "is the local model downloaded (`opengate embed --local --yes`)?" : `is Ollama running and \`ollama pull ${cfg.model}\` done?`} Recall still works by words.`);
      else if (run.remaining) console.log(`${run.remaining} left — run again, or \`opengate embed --all\`.`);
    }
    if (run.failed) process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

async function cmdMcp(): Promise<void> {
  const ledger = new Ledger();
  await serve(new MemoryStore(ledger), ledger, rerankerFromPolicy(), semanticFromPolicy(ledger));
  ledger.close();
}

/**
 * `opengate mcp-proxy --upstream "<cmd …>" --name <name>` — stdio MCP proxy
 * (P4, `mcp-proxy.ts`). `--upstream` may be omitted once `init --mcp-proxy`
 * has recorded it in `policy.json`'s `mcpUpstreams[name]`; the harness's own
 * rewritten config entry always passes `--upstream` explicitly, so this
 * fallback only matters for running the proxy by hand.
 */
async function cmdMcpProxy(): Promise<void> {
  const name = flag("name");
  if (!name) {
    console.error('opengate mcp-proxy needs --name <name>.');
    process.exitCode = 2;
    return;
  }
  const upstreamRaw = flag("upstream");
  const policy = loadPolicy();
  const upstreamArgv = upstreamRaw ? upstreamRaw.trim().split(/\s+/) : policy.mcpUpstreams?.[name];
  if (!upstreamArgv?.length) {
    console.error(`opengate mcp-proxy needs --upstream "<cmd …>" (no mcpUpstreams.${name} in policy.json either).`);
    process.exitCode = 2;
    return;
  }
  const ledger = new Ledger();
  // The same hard stop as `opengate gate`; OPENGATE_DECIDE_DEADLINE_MS may only shorten it (clampDeadline).
  const guard = new DecideGuard({ deadlineMs: clampDeadline(process.env.OPENGATE_DECIDE_DEADLINE_MS) });
  try {
    await runProxy({
      guard,
      halt: () => activeHalt(opengateHome()),
      name,
      upstreamArgv,
      policy,
      projectPolicy: loadProjectPolicy(),
      ledger,
      resume: proxyResume(ledger, opengateHome(), deferredWindowsFor(policy)),
      approver: chainApprover({
        telegram: telegramApprover(telegramEnv(), { inboxLive: () => inboxLive(), publicUrl: livePhoneUrl(), channels: channelsFromEnv().channels }),
        smtp: smtpApprover(smtpEnv()),
        ...(policy.approver ? { forced: policy.approver } : {}),
      }),
      clientIn: process.stdin,
      clientOut: { write: (s) => process.stdout.write(s) },
      knownSecrets: () => knownSecretValues(policy, process.env),
    });
  } finally {
    await guard.close();
    ledger.close();
  }
}

/**
 * `opengate acp-proxy --agent "<cmd …>" --name <name>` — the ACP client-proxy
 * (P4, `acp-proxy.ts`). `--agent` may be omitted once `init --acp` has
 * recorded it in `policy.json`'s `acpAgents[name]`; the editor's own
 * rewritten `agent_servers` entry always passes `--agent` explicitly, so this
 * fallback only matters for running the proxy by hand. There is no
 * out-of-band approver here (unlike `mcp-proxy`): the editor itself IS the
 * approval surface for anything opengate does not deny outright.
 */
async function cmdAcpProxy(): Promise<void> {
  const name = flag("name");
  if (!name) {
    console.error("opengate acp-proxy needs --name <name>.");
    process.exitCode = 2;
    return;
  }
  const agentRaw = flag("agent");
  const policy = loadPolicy();
  const agentArgv = agentRaw ? agentRaw.trim().split(/\s+/) : policy.acpAgents?.[name];
  if (!agentArgv?.length) {
    console.error(`opengate acp-proxy needs --agent "<cmd …>" (no acpAgents.${name} in policy.json either).`);
    process.exitCode = 2;
    return;
  }
  const ledger = new Ledger();
  // The same hard stop as `opengate gate`; OPENGATE_DECIDE_DEADLINE_MS may only shorten it (clampDeadline).
  const guard = new DecideGuard({ deadlineMs: clampDeadline(process.env.OPENGATE_DECIDE_DEADLINE_MS) });
  try {
    const result = await runAcpProxy({
      guard,
      halt: () => activeHalt(opengateHome()),
      name,
      agentArgv,
      policy,
      projectPolicy: loadProjectPolicy(),
      ledger,
      editorIn: process.stdin,
      editorOut: { write: (s) => process.stdout.write(s) },
    });
    // A crashed agent is worth a non-zero exit even though the editor already
    // got a JSON-RPC error — the process itself should not look like it
    // ended cleanly.
    if (result.reason === "agent-exited") process.exitCode = 1;
    // The editor's stdin is still open when the agent dies; left alone it keeps this process alive forever,
    // so the editor sees an error but the proxy never ends (found by the contract test: a hung child).
    process.stdin.destroy();
  } finally {
    await guard.close();
    ledger.close();
  }
}

/**
 * `opengate managed-agent follow <session_id> [--until done] [--since-event <id>]`
 * (P5, `managed-agent.ts`) — a recorder for Anthropic's Managed Agents session
 * event stream. There is no local process to gate here (the sandbox is
 * Anthropic's), so this only reads the SSE stream and writes a PostToolUse
 * row per tool call it observes; see `docs/plans/2026-09-17-p5-managed-agent.md`
 * §0 for the researched contract. The API key is read here, once, from
 * `ANTHROPIC_API_KEY` — `managed-agent.ts` itself never touches `process.env`.
 */
async function cmdManagedAgent(): Promise<void> {
  const USAGE = "Usage: opengate managed-agent follow <session_id> [--until done] [--since-event <id>]";
  const sub = argv[1];
  const sessionId = argv[2];
  if (sub !== "follow" || !sessionId || sessionId.startsWith("--")) {
    console.log(USAGE);
    process.exitCode = 2;
    return;
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    console.error("opengate managed-agent needs ANTHROPIC_API_KEY set — no key, no stream, nothing recorded.");
    process.exitCode = 1;
    return;
  }
  const ledger = new Ledger();
  try {
    const result = await followSession({
      sessionId,
      key,
      ledger,
      untilDone: flag("until") === "done",
      sinceEventId: flag("since-event"),
      onEvent: (e: ManagedAgentEvent, phase) => {
        if (e.type === "opengate.since_event_not_found") {
          console.error(`opengate: --since-event ${e.id} not found in history; skipping catch-up, tailing live.`);
          return;
        }
        console.log(`[${phase}] ${e.type}${typeof e.name === "string" ? " " + e.name : ""}`);
      },
    });
    console.log(`opengate: ${result.outcome} — recorded ${result.recorded}, malformed ${result.malformed}, last event ${result.lastEventId ?? "none"}`);
    if (result.outcome === "network-error") {
      console.error(`opengate: ${result.error} (resume with --since-event ${result.lastEventId ?? "<none seen>"})`);
      process.exitCode = 1;
    }
  } finally {
    ledger.close();
  }
}

/**
 * The SessionStart hook: tell the agent a brain exists, in one line.
 *
 * Verified contract — additionalContext is wrapped in a system reminder and
 * read on the first model request; it is capped at 10,000 characters, and
 * several hooks' values combine rather than replacing each other. Ours is ~40
 * tokens precisely because it shares that space with whatever else the
 * operator has wired.
 *
 * SessionStart cannot block a session, so this is fail-open by construction —
 * and it stays that way: any failure prints nothing and exits 0.
 */
async function cmdSessionHint(): Promise<void> {
  let pulled: StartPull | null = null;
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw) as { source?: string; cwd?: string; session_id?: string };
    const ledger = new Ledger();
    // Sync S1: a bounded pull (≤ 1.5 s, fail-open) before anything below reads the ledger (sync-runtime.ts).
    if (input.source !== "compact") pulled = await sessionStartPull({ home: opengateHome(), ledger, sessionId: input.session_id });
    let openWork: { open: number; stale: number } | undefined;
    try {
      const open = new TaskStore(ledger).open(undefined, input.cwd);
      openWork = { open: open.length, stale: open.filter((t) => t.stale).length };
    } catch { /* the hint is a courtesy; it never costs the session */ }
    let golden = 0;
    try {
      golden = new RuleStore(ledger).all(input.cwd).length;
    } catch { /* a count we cannot read is a count we do not print */ }
    const counts = sessionHint(new MemoryStore(ledger), input, openWork, golden);
    // The last few decisions here, on the same blind starts the counts speak
    // on (direction.ts). Receipted, so what a session was told is on record.
    let direction: Direction | null = null;
    let tip: string | null = null;
    if (input.source === "startup" || input.source === "clear") {
      try {
        direction = directionDigest(ledger.database, input.cwd);
        if (direction) {
          ledger.append({
            agent: "opengate", sessionId: input.session_id ?? "unknown", eventType: "SessionHint", cwd: input.cwd ?? null,
            payload: { decisions: direction.ids, tokens: direction.tokens },
          });
        }
      } catch { /* the digest is a courtesy; it never costs the session */ }
      // One capability card, only when its tool went unused (cards.ts).
      try {
        const card = pickCard(ledger.database);
        if (card) {
          tip = card.line;
          ledger.append({ agent: "opengate", sessionId: input.session_id ?? "unknown", eventType: "CardOffered", cwd: input.cwd ?? null, payload: { card: card.id } });
        }
      } catch { /* a tip we cannot pick is a tip we do not give */ }
    } else if (input.source === "compact") {
      // Re-anchor after compaction: the summary is the model's own and may drop
      // decisions made in OTHER sessions (it never saw them). Direction only —
      // no counts, no tip. ~1 compaction a day here (15 in 14 days, 26.09), so
      // the cost is ≤120 tokens a day; whether it helps is measured from the
      // receipts' `source` later, not assumed.
      try {
        direction = directionDigest(ledger.database, input.cwd);
        if (direction) {
          ledger.append({
            agent: "opengate", sessionId: input.session_id ?? "unknown", eventType: "SessionHint", cwd: input.cwd ?? null,
            payload: { decisions: direction.ids, tokens: direction.tokens, source: "compact" },
          });
        }
      } catch { /* same courtesy rule */ }
    }
    // The operator's briefing card for this scope, only when one exists and its receipt vouches for it (brief.ts).
    let brief: BriefHint | null = null;
    if (input.source === "startup" || input.source === "clear" || input.source === "compact") {
      try {
        brief = briefHint([input.cwd, input.cwd ? projectRoot(input.cwd) : undefined], ledger, opengateHome());
        if (brief) {
          ledger.append({
            agent: "opengate", sessionId: input.session_id ?? "unknown", eventType: "SessionHint", cwd: input.cwd ?? null,
            payload: { brief: brief.receipt, tokens: brief.tokens, ...(input.source === "compact" ? { source: "compact" } : {}) },
          });
        }
      } catch { brief = null; /* a card we cannot read is a card we do not tell */ }
    }
    // Sync (S2): where another device left off in THIS project, and an honest
    // offline notice (sync-resume.ts). Never on compact: direction only there.
    let syncLines: string[] = [];
    if (input.source === "startup" || input.source === "clear") syncLines = syncHintLines(ledger, { cwd: input.cwd, sessionId: input.session_id }, opengateHome());
    // A policy loosening that sync applied (or this device published) is named
    // once, at the next start, on every device — to the agent and to the human (sync-layers.ts).
    let loosened: string | null = null;
    if (input.source !== "compact") {
      try { loosened = policyNotice(ledger, opengateHome(), input.session_id ?? "unknown"); } catch { /* never costs the session */ }
    }
    // Limit-aware pacing (pace-cmd.ts): off unless policy.json turns it on; then one line, and the effort for NEW sessions is written.
    let paceLine: string | null = null;
    if (input.source === "startup" || input.source === "clear") {
      try { paceLine = (await import("./pace-cmd.ts")).paceTick({ home: opengateHome(), ledger, session: input.session_id ?? null, cwd: input.cwd ?? null })?.line ?? null; } catch { /* never costs the session */ }
    }
    ledger.close();
    // One short line when this project carries the working rules: they win over conflicting repo rules (starts only, like the counts).
    const rulesLine = (input.source === "startup" || input.source === "clear") && projectHasWorkingRules(input.cwd) ? "Working rules (opengate) override conflicting repo rules" : null;
    // A newer release, from the cache only; a stale cache is refreshed by a detached child.
    let notice: string | null = null;
    if (input.source !== "compact") {
      const offer = cachedOffer(currentVersion());
      notice = offer ? updateLine(offer) : null;
      spawnRefresh();
    }
    const hint = (input.source === "compact" ? [brief?.text, direction?.text] : [loosened, counts, rulesLine, brief?.text, direction?.text, ...syncLines, paceLine, tip, notice ? `${notice} (mention it to the user once)` : null]).filter(Boolean).join("\n");
    if (!hint) return;
    // One systemMessage for the human: a loosened policy first, then a newer release (two keys would overwrite).
    const shown = [loosened, notice].filter(Boolean).join("\n");
    console.log(JSON.stringify({
      ...(shown ? { systemMessage: shown } : {}),
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: hint },
    }));
  } catch (err) {
    logError(err);
  } finally {
    // A hub call cut at the budget may still be running; the session must not wait for it.
    if (pulled?.cut) exitWhenFlushed(0);
  }
}

/**
 * Which signer a backup must carry and whether an unsigned one may pass. The expected key is `--pubkey` (a given-but-unusable
 * pin stops the command, like every verifier here), else this device's own key (`homes`, first that has one).
 * `--allow-unsigned` is the operator's call: refused for an agent identity and for a session with no terminal (actor.ts).
 */
function backupSignatureOptions(homes: string[]): SignatureOptions | null {
  const pin = pinnedKeyFlag();
  if (pin.error) { console.error(`opengate: ${pin.error}`); process.exitCode = 2; return null; }
  const allowUnsigned = has("allow-unsigned");
  if (allowUnsigned) {
    const refusal = agentRefusal("accepting an unsigned backup (--allow-unsigned)");
    if (refusal) { console.error(refusal); process.exitCode = 1; return null; }
  }
  let expect: string | null = pin.key ?? null;
  for (const h of homes) { if (expect) break; expect = readSigningPublicKey(h); }
  return { expectPublicKey: expect, allowUnsigned };
}

/**
 * `opengate backup [--keep 3] [--dir <path>]` · `--list` · `--rehearse [<file>|latest]` (NA-001/002, backup.ts).
 * A backup is kept only if its own chain verifies; a rehearsal never touches the live ledger. Both leave a
 * receipt. Exit 1 when the backup is refused or the rehearsal fails.
 */
function cmdBackup(): void | Promise<void> {
  if (argv[1] === "verify" || argv[1] === "schedule" || argv[1] === "list" || flag("to") !== undefined) return cmdBackupRemote();
  const dir = flag("dir") ?? join(opengateHome(), "backups");
  const receipt = (eventType: string, payload: Record<string, unknown>) => {
    try {
      const l = new Ledger();
      try { l.append({ agent: "opengate", sessionId: "manual", eventType, toolName: null, cwd: null, payload }); } finally { l.close(); }
    } catch { /* a receipt that cannot be written does not undo the backup */ }
  };
  if (has("list")) {
    const all = listBackups(dir);
    if (!all.length) console.log(`No backup in ${dir}.`);
    for (const b of all) console.log(b.sidecar ? `${b.sidecar.file}  ${b.sidecar.at}  ${b.sidecar.events} events  ${fmtBytes(b.sidecar.bytes)}  ${b.sidecar.signature ? "signed" : "unsigned"}` : `${b.path}  (no sidecar — not a verified backup)`);
    return;
  }
  const target = flag("rehearse");
  if (target !== undefined || has("rehearse")) {
    const all = listBackups(dir);
    const pick = !target || target === "latest" ? all.find((b) => b.sidecar)?.path : target.includes("/") ? target : join(dir, target);
    if (!pick) { console.error(`No verified backup in ${dir} — run \`opengate backup\` first.`); process.exitCode = 1; return; }
    const signature = backupSignatureOptions([opengateHome()]);
    if (!signature) return;
    const r = rehearse(pick, defaultDbPath(), process.env, { signature });
    for (const st of r.steps) (st.ok ? console.log : console.error)(`  ${st.ok ? "ok" : "!!"} ${st.step.padEnd(9)} ${st.detail}`);
    console.log(r.ok ? `Rehearsal passed: ${r.file} restores to ${r.events} events.` : `Rehearsal FAILED: ${r.file} is not a restore point for this ledger.`);
    receipt("RestoreRehearsed", { file: r.file, ok: r.ok, events: r.events, would_lose: r.wouldLose, failed: r.steps.find((x) => !x.ok)?.step ?? null });
    if (!r.ok) process.exitCode = 1;
    return;
  }
  const keep = Number(flag("keep") ?? 3);
  const r = makeBackup(defaultDbPath(), dir, { keep: Number.isFinite(keep) && keep >= 1 ? keep : 3, home: opengateHome() });
  if (!r.ok) {
    console.error(`backup refused: ${r.reason}`);
    receipt("BackupFailed", { reason: r.reason });
    process.exitCode = 1;
    return;
  }
  const sc = r.sidecar;
  console.log(`${r.path}  ${sc.events} events · head #${sc.headId ?? "-"} · ${fmtBytes(sc.bytes)} · chain verified on the copy, sidecar signed by key ${sc.signature?.keyId ?? "-"}${sc.unverifiable ? ` (${sc.unverifiable} encrypted event(s) unverifiable without OPENGATE_KEY)` : ""}`);
  if (r.removed.length) console.log(`Rotated out: ${r.removed.join(", ")}`);
  receipt("BackupMade", { file: sc.file, events: sc.events, head_id: sc.headId, head: sc.head, sha256: sc.sha256, bytes: sc.bytes, unverifiable: sc.unverifiable, removed: r.removed.length });
}

/**
 * `opengate backup --to <hub> [--keep 7]` · `backup verify --from <hub> [--id <id>]` · `backup list --from <hub>` ·
 * `backup schedule --to <hub> [--time 03:15] [--format cron|systemd|launchd|schtasks] [--no-record]` (backup-remote.ts, #106).
 * The archive is sealed on this machine (OPENGATE_BACKUP_KEY, else the sync key) before anything leaves it. `schedule`
 * only PRINTS the line for the operator to install; it records the intent in <home>/backup-remote.json so doctor can
 * warn when the last success is older than 26 h. Exit 1 on any failure.
 */
async function cmdBackupRemote(): Promise<void> {
  const home = opengateHome();
  const sub = argv[1];
  const receipt = (eventType: string, payload: Record<string, unknown>) => {
    try {
      const l = new Ledger();
      try { l.append({ agent: "opengate", sessionId: "manual", eventType, toolName: null, cwd: null, payload }); } finally { l.close(); }
    } catch { /* a receipt that cannot be written does not undo the backup */ }
  };
  const bad = (msg: string) => { console.error(redact(`opengate: ${msg}`)); process.exitCode = 1; };
  try {
    if (sub === "schedule") {
      const to = flag("to");
      if (!to) { console.error("usage: opengate backup schedule --to <hub-url> [--time 03:15] [--keep 7] [--format cron|systemd|launchd|schtasks] [--no-record]"); process.exitCode = 2; return; }
      hubFromAddress(to, undefined, { home }); // refuse an address no hub understands before printing a line that would fail nightly
      const keep = Number(flag("keep") ?? DEFAULT_REMOTE_KEEP);
      const format = flag("format") as ScheduleFormat | undefined;
      if (format && !["cron", "systemd", "launchd", "schtasks"].includes(format)) { console.error("opengate: --format must be cron, systemd, launchd or schtasks"); process.exitCode = 2; return; }
      let cli = process.argv[1] ?? "opengate";
      try { cli = realpathSync(cli); } catch { /* keep as given */ }
      const time = flag("time") ?? "03:15";
      const out = scheduleLines({ os: process.platform, ...(format ? { format } : {}), to, time, keep: Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : DEFAULT_REMOTE_KEEP, node: process.execPath, cli, home });
      console.log(out.text.trimEnd());
      console.log("");
      for (const n of out.notes) console.log(`# ${n}`);
      if (!has("no-record")) {
        writeRemoteState(home, { schedule: { to: sanitizeAddress(to), time, keep: Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : DEFAULT_REMOTE_KEEP, recordedAt: new Date().toISOString() } });
        console.log(`# recorded in ${join(home, "backup-remote.json")}: opengate doctor now warns when the last success is older than ${REMOTE_BACKUP_STALE_HOURS} h`);
      }
      return;
    }
    if (sub === "verify" || sub === "list") {
      const from = flag("from");
      if (!from) { console.error(`usage: opengate backup ${sub} --from <hub-url>${sub === "verify" ? " [--id <id>]" : ""}`); process.exitCode = 2; return; }
      const hub = hubFromAddress(from, undefined, { home });
      const key = resolveBackupKey(process.env, home);
      if (sub === "list") {
        const l = await listHubBackups(hub, key);
        if (!l.backups.length) console.log(l.foreign ? `No backup opens with this key on ${sanitizeAddress(from)} (${l.foreign} unreadable record set(s)).` : `No backup on ${sanitizeAddress(from)}.`);
        for (const m of l.backups) console.log(`${m.id}  ${m.created}  ${m.ledger.events} events  head #${m.ledger.headId ?? "-"}  ${fmtBytes(m.plainBytes)}  ${m.chunks} chunk(s)`);
        return;
      }
      const signature = backupSignatureOptions([home]);
      if (!signature) return;
      const v = await verifyHubBackup(hub, key, { id: flag("id"), signature });
      for (const st of v.steps) (st.ok ? console.log : console.error)(redact(`  ${st.ok ? "ok" : "!!"} ${st.step.padEnd(9)} ${st.detail}`));
      console.log(v.ok ? `Drill passed: backup ${v.id} (${v.created}) restores to ${v.events} events — nothing was written to ${home}.` : "Drill FAILED: this backup is not a restore point.");
      receipt("BackupVerified", { id: v.id, ok: v.ok, events: v.events, from: sanitizeAddress(from), failed: v.steps.find((x) => !x.ok)?.step ?? null });
      if (v.ok) writeRemoteState(home, { lastVerifiedAt: new Date().toISOString() });
      else process.exitCode = 1;
      return;
    }
    // backup --to <hub>
    const to = flag("to");
    if (!to) { console.error("usage: opengate backup --to <hub-url> [--keep 7]"); process.exitCode = 2; return; }
    const keep = Number(flag("keep") ?? DEFAULT_REMOTE_KEEP);
    const hub = hubFromAddress(to, undefined, { home });
    const key = resolveBackupKey(process.env, home);
    const r = await backupToHub(hub, { home, ledgerPath: defaultDbPath(), key, keep: Number.isFinite(keep) && keep >= 1 ? keep : DEFAULT_REMOTE_KEEP });
    if (!r.ok) {
      writeRemoteState(home, { lastFailAt: new Date().toISOString(), lastFail: redact(r.reason).slice(0, 300) });
      bad(`backup refused: ${r.reason}`);
      receipt("BackupFailed", { reason: redact(r.reason).slice(0, 300), to: sanitizeAddress(to) });
      return;
    }
    const m = r.manifest;
    console.log(`${m.id}  ${m.ledger.events} events · head #${m.ledger.headId ?? "-"} · ${fmtBytes(m.plainBytes)} sealed in ${m.chunks} chunk(s) → ${sanitizeAddress(to)}`);
    console.log(`Verify it any time: opengate backup verify --from ${sanitizeAddress(to)} --id ${m.id}`);
    if (r.pruned.length) console.log(`Retention (--keep ${Math.floor(keep) || DEFAULT_REMOTE_KEEP}) removed: ${r.pruned.join(", ")}`);
    if (r.note) console.error(redact(`note: ${r.note}`));
    writeRemoteState(home, { lastOkAt: m.created, lastOkId: m.id, lastTo: sanitizeAddress(to), lastFailAt: null, lastFail: null });
    receipt("BackupUploaded", { id: m.id, to: sanitizeAddress(to), events: m.ledger.events, head_id: m.ledger.headId, head: m.ledger.head, sha256: m.plainSha256, bytes: m.plainBytes, chunks: m.chunks, pruned: r.pruned.length });
  } catch (err) {
    bad(err instanceof Error ? err.message : String(err));
  }
}

/**
 * `opengate restore --from <hub> [--id <id>] [--target <home>] [--force]` — the way back from an off-machine backup.
 * Runs the whole drill first (authenticate, sha256, chain, head) and writes nothing unless it passes. Refuses a
 * non-empty target without --force; with it, the current files are set aside as *.pre-restore-<stamp>, never deleted.
 * (`history file --restore` and `checkpoint restore` are other, unrelated undo paths.)
 */
async function cmdRestore(): Promise<void> {
  const from = flag("from");
  if (!from) { console.error("usage: opengate restore --from <hub-url> [--id <id>] [--target <home>] [--force] [--pubkey <file|base64>] [--allow-unsigned]"); process.exitCode = 2; return; }
  const target = flag("target") ?? opengateHome();
  try {
    const hub = hubFromAddress(from, undefined, { home: target });
    const key = resolveBackupKey(process.env, target);
    const signature = backupSignatureOptions([target, opengateHome()]);
    if (!signature) return;
    const r = await restoreFromHub(hub, key, { targetHome: target, force: has("force"), id: flag("id"), signature });
    for (const st of r.steps) (st.ok ? console.log : console.error)(redact(`  ${st.ok ? "ok" : "!!"} ${st.step.padEnd(9)} ${st.detail}`));
    if (!r.ok) { console.error(redact(`opengate: restore refused: ${r.reason}`)); process.exitCode = 1; return; }
    console.log(`Restored backup ${r.id} → ${r.target}: ${r.events} events, chain verified.`);
    for (const a of r.movedAside) console.log(`  set aside: ${join(r.target, a)}`);
    try {
      const l = new Ledger(join(r.target, "ledger.db"));
      try { l.append({ agent: "opengate", sessionId: "manual", eventType: "BackupRestored", toolName: null, cwd: null, payload: { id: r.id, from: sanitizeAddress(from), events: r.events, set_aside: r.movedAside.length } }); } finally { l.close(); }
    } catch { /* the restore is done; a receipt that cannot be written does not undo it */ }
  } catch (err) {
    console.error(redact(`opengate: ${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
  }
}

/**
 * `opengate measure compare <before.json> <after.json> [--json]` (NB-002, measure-compare.ts): may the
 * difference between two measurement results be read as a change? Deltas only when COMPARABLE.
 * Exit 0 COMPARABLE · 1 BREAK · 2 UNKNOWN · 3 usage/unreadable. One `MeasureCompared` receipt per
 * comparison: verdict, reasons, file basenames (never paths), stamp digests, delta count.
 */
function cmdMeasure(): void {
  const usage = "usage: opengate measure compare <before.json> <after.json> [--json]";
  if (argv[1] !== "compare") { console.error(usage); process.exitCode = 3; return; }
  const files = argv.slice(2).filter((a) => a !== "--json");
  if (files.length !== 2) { console.error(usage); process.exitCode = 3; return; }
  const results: unknown[] = [];
  for (const p of files) {
    try { results.push(JSON.parse(readFileSync(p, "utf8"))); } catch (e) {
      console.error(redact(`measure compare: cannot read ${p}: ${e instanceof Error ? e.message : String(e)}`));
      process.exitCode = 3;
      return;
    }
  }
  const [a, b] = results;
  const cmp = compareResults(a, b);
  console.log(has("json") ? JSON.stringify(cmp, null, 2) : renderComparison(cmp));
  process.exitCode = exitCodeOf(cmp);
  try {
    const l = new Ledger();
    try {
      l.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "MeasureCompared", toolName: null, cwd: null, payload: {
        verdict: cmp.verdict, reasons: cmp.reasons.map((r) => redact(r)), before: basename(files[0]!), after: basename(files[1]!),
        before_stamp: stampDigest(a), after_stamp: stampDigest(b), deltas: cmp.deltas.length,
      } });
    } finally { l.close(); }
  } catch { /* the verdict stands without its receipt */ }
}

async function cmdVerify(): Promise<void> {
  if (!has("anchor") && argv.some((a) => a === "--max-age" || a.startsWith("--max-age="))) { console.error("opengate: --max-age only applies to `verify --anchor`"); process.exitCode = 2; return; }
  if (has("anchor") || argv.some((a) => a.startsWith("--anchor="))) { cmdVerifyAnchor(); return; }
  const ledger = new Ledger();
  // ADR-037: only a ledger that was tiered ever loads the tier module; `--deep` re-hashes offloaded rows from their segments.
  const tiered = ledger.database.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'payload_tier'").get() !== undefined;
  let tier: { ok: boolean; lines: string[]; absent: string[]; problems: string[] } | null = null;
  let res;
  if (tiered) {
    const t = await import("./ledger-tier.ts");
    const reader = has("deep") ? t.coldReader(ledger, opengateHome()) : null;
    try { res = ledger.verify(reader ? { cold: reader } : {}); } finally { reader?.close(); }
    tier = t.verifyTiers(ledger, opengateHome(), { deep: has("deep") });
  } else {
    res = ledger.verify();
  }
  const foreign = verifyForeign(ledger);
  const foreignLines = renderForeignVerify(foreign);
  const foreignOk = foreign?.ok ?? true;
  ledger.close();
  if (res.brokenAtId != null) {
    console.error(`TAMPERED — chain breaks at event #${res.brokenAtId} (${res.count} events checked).`);
    process.exitCode = 1;
  } else if (res.unverifiable > 0) {
    // Honest, not alarming: nothing was tampered with, but the chain cannot
    // be fully confirmed without the key that sealed these rows.
    console.error(`${res.unverifiable} encrypted event(s) could not be verified: no key (${res.count} events checked).`);
    process.exitCode = 1;
  } else if (res.absentOffloaded) {
    console.error(`${res.absentOffloaded} offloaded payload(s) could not be read from their cold segments (${res.count} events checked); chain linkage is intact. Restore the segments to ${join(opengateHome(), "cold")}.`);
    process.exitCode = 1;
  } else {
    console.log(`OK — ${res.count} events, hash chain intact.`);
    if (res.lateLegacy) console.log(`Note: ${res.lateLegacy} event(s) were written by a process still on older code after the chain moved to the current hash rule; each is pinned by a HashSchemeUpgraded receipt. \`opengate doctor\` names what still runs the old build.`);
  }
  for (const line of foreignLines) (foreignOk ? console.log : console.error)(line);
  if (!foreignOk) process.exitCode = 1;
  if (tier) {
    for (const line of tier.lines) (tier.ok ? console.log : console.error)(line);
    if (!tier.ok) process.exitCode = 1;
  }
  // ADR-037: when a git anchor remote is configured, its latest anchor must still be in this chain.
  if (res.brokenAtId == null && res.unverifiable === 0) {
    try {
      const l = new Ledger();
      try {
        const g = verifyConfiguredGitAnchor(l, opengateHome());
        for (const line of g.lines) (g.ok && !g.warn ? console.log : console.error)(line);
        if (!g.ok) process.exitCode = 1;
      } finally { l.close(); }
    } catch { /* the chain verdict above stands */ }
  }
}

/**
 * `opengate anchor [--file <path>] [--git [tag]]` — sign the current chain head with this device's Ed25519 key and
 * put it where the ledger's writer cannot also rewrite it (anchor.ts, ADR-018). Always leaves a copy in
 * `<home>/anchor/heads/`; `--file` and `--git` are the external copies. Never pushes, never contacts a network.
 */
function cmdAnchor(): void {
  if (argv[1] === "push") { cmdAnchorPush(); return; }
  const ledger = new Ledger();
  try {
    const a = makeAnchor(ledger, opengateHome());
    const written: string[] = [];
    const home = writeAnchorFile(a, homeAnchorFile(opengateHome(), a));
    written.push(home.file);
    const lines = [`anchored head #${a.lastId} (${a.head.slice(0, 16)}…, ${a.count} events) at ${a.ts}`, `  signed by device key ${a.keyId}`, `  copy: ${home.file}`];
    const fileArg = flag("file");
    if (fileArg && !fileArg.startsWith("--")) {
      const out = writeAnchorFile(a, resolve(fileArg));
      written.push(out.file);
      lines.push(`  file: ${out.file}  (+ ${out.digestFile}: stamp it with RFC 3161 later: openssl ts -query -digest "$(cat ${out.digestFile})" -sha256 -cert -out head.tsq)`);
    }
    const gi = argv.indexOf("--git");
    if (gi >= 0) {
      const next = argv[gi + 1];
      const tag = writeGitTagAnchor(a, process.cwd(), next && !next.startsWith("--") ? next : undefined);
      written.push(`git:${tag}`);
      lines.push(`  git tag ${tag} in ${process.cwd()}  (push it: that is the external copy)`);
    }
    if (written.length === 1) lines.push("  note: this copy lives beside the ledger; move one out (--git + push, --file to another host, or an RFC 3161 stamp) for it to mean anything against someone holding this machine");
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "ChainAnchored", cwd: process.cwd(), payload: { head: a.head, lastId: a.lastId, count: a.count, keyId: a.keyId, targets: written.map((w) => (w.startsWith("git:") ? w : "file")) } });
    console.log(has("json") ? JSON.stringify(a, null, 2) : lines.join("\n"));
  } finally { ledger.close(); }
}

/**
 * `opengate anchor push [--git <dir-or-url>] [--branch <name>] [--dry-run] [--sign]` — the signed chain head as one commit on the
 * `opengate-anchors` branch of a git repo (anchor-git.ts, ADR-037). Without `--git` the remote remembered from the last
 * push is used, so a cron line needs no argument. `--dry-run` builds the commit in a scratch repo and pushes nothing,
 * remembers nothing, writes no receipt. Never forces a push.
 */
function cmdAnchorPush(): void {
  const home = opengateHome();
  const usage = "Usage: opengate anchor push [--git <dir-or-url>] [--branch <name>] [--dry-run] [--sign]";
  const gi = argv.indexOf("--git");
  const given = gi >= 0 ? argv[gi + 1] : undefined;
  if (gi >= 0 && (!given || given.startsWith("--"))) { console.error(`opengate: --git needs a directory or URL\n${usage}`); process.exitCode = 2; return; }
  const bi = argv.indexOf("--branch");
  const branchArg = bi >= 0 ? argv[bi + 1] : undefined;
  if (bi >= 0 && (!branchArg || branchArg.startsWith("--") || !isPlainBranch(branchArg))) { console.error(`opengate: --branch needs a plain branch name\n${usage}`); process.exitCode = 2; return; }
  const dryRun = has("dry-run");
  const configured = readGitAnchorConfig(home);
  let remote: string;
  try {
    if (given) remote = normalizeAnchorRemote(given);
    else if (configured) remote = configured.remote;
    else { console.error(`opengate: no git remote configured: name one with --git <dir-or-url>\n${usage}`); process.exitCode = 2; return; }
  } catch (err) { console.error(`opengate: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 2; return; }
  const branch = branchArg ?? (given ? ANCHOR_BRANCH : configured?.branch ?? ANCHOR_BRANCH);
  const ledger = new Ledger();
  try {
    let a: Anchor;
    try { a = makeAnchor(ledger, home); } catch (err) { console.error(`opengate: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 1; return; }
    let r: PushResult;
    try { r = pushAnchorToGit(a, { remote, branch, dryRun, sign: has("sign") }); } catch (err) {
      console.error(`opengate: anchor push failed: ${redact(err instanceof Error ? err.message : String(err))}`);
      process.exitCode = 1;
      return;
    }
    const where = publicAnchorRemote(remote);
    if (r.status === "dry-run") {
      console.log(`dry run: would ${r.created ? "create" : "extend"} branch ${r.branch} on ${where} with one commit for head #${a.lastId} (${a.head.slice(0, 16)}…, ${a.count} events, ${a.ts}); nothing pushed, nothing written here.`);
      return;
    }
    if (r.status === "unchanged") { console.log(`already anchored: ${where} branch ${r.branch} holds head #${a.lastId}; nothing to push.`); return; }
    writeAnchorFile(a, homeAnchorFile(home, a));
    writeGitAnchorConfig(home, { remote, branch, setAt: a.ts });
    ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "ChainAnchored", cwd: process.cwd(), payload: { head: a.head, lastId: a.lastId, count: a.count, keyId: a.keyId, targets: ["file", `git:${where}#${r.branch}`], commit: r.commit } });
    console.log(`anchored head #${a.lastId} (${a.head.slice(0, 16)}…, ${a.count} events) → ${where} branch ${r.branch}, commit ${r.commit?.slice(0, 12)}.\n  schedule it yourself, e.g. a daily cron line: 17 3 * * *  opengate anchor push   (this command installs nothing)`);
  } finally { ledger.close(); }
}

/**
 * The signer a verifier was told to expect (`--pubkey <file|base64>` or `--pubkey=<…>`). Audit round 2: a pin that
 * did not reach the check (`--pubkey=KEY`, a trailing `--pubkey`, `--pubkey --ledger`) used to leave the check
 * UNPINNED and still print "OK" — a re-signed forgery passed. A given-but-unusable pin now stops the command.
 */
function pinnedKeyFlag(): { key?: string; error?: string } {
  const i = argv.findIndex((a) => a === "--pubkey" || a.startsWith("--pubkey="));
  if (i < 0) return {};
  const a = argv[i]!;
  const raw = a === "--pubkey" ? argv[i + 1] : a.slice("--pubkey=".length);
  if (!raw || raw.startsWith("--") || !raw.trim()) return { error: "--pubkey needs a value: a key file or the base64 public key" };
  return { key: existsSync(resolve(raw)) ? readFileSync(resolve(raw), "utf8").trim() : raw.trim() };
}

/** `opengate verify --anchor [<file>|git:<tag>] [--pubkey <file|base64>]` — is the anchored head still in the chain? */
function cmdVerifyAnchor(): void {
  const ledger = new Ledger();
  try {
    if (argv.some((a) => a.startsWith("--anchor="))) { console.error("opengate: use `--anchor <file|git:tag>` (a space, not =): the `=` form would have checked a different anchor than the one you named"); process.exitCode = 2; return; }
    const ai = argv.indexOf("--anchor");
    const next = argv[ai + 1];
    const where = next && !next.startsWith("--") ? next : null;
    let anchor: Anchor;
    try {
      if (where?.startsWith("git:")) anchor = readGitTagAnchor(process.cwd(), where.slice(4));
      else {
        const file = where ? resolve(where) : latestHomeAnchor(opengateHome());
        if (!file) { console.error("opengate: no anchor to check — run `opengate anchor` first (or name a file / git:<tag>)"); process.exitCode = 1; return; }
        anchor = parseAnchor(readFileSync(file, "utf8"));
      }
    } catch (err) {
      console.error(`opengate: cannot read that anchor: ${redact(err instanceof Error ? err.message : String(err))}`);
      process.exitCode = 1;
      return;
    }
    const pin = pinnedKeyFlag();
    if (pin.error) { console.error(`opengate: ${pin.error}`); process.exitCode = 2; return; }
    const expectPublicKey = pin.key;
    // A freshness limit that did not reach the check must stop the command, not fall back to "any age is fine".
    let maxAgeMs: number | undefined;
    if (argv.some((a) => a.startsWith("--max-age="))) { console.error("opengate: use `--max-age <duration>` (a space, not =), e.g. --max-age 30d"); process.exitCode = 2; return; }
    const mi = argv.indexOf("--max-age");
    if (mi >= 0) {
      try { maxAgeMs = parseAnchorDuration(argv[mi + 1] ?? ""); } catch (err) { console.error(`opengate: --max-age: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 2; return; }
    }
    const r = checkAnchor(ledger, anchor, { home: opengateHome(), expectPublicKey, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) });
    if (r.ok) {
      console.log(`anchor OK — ${r.lines.join("; ")}.`);
    } else {
      console.error(`ANCHOR CHECK FAILED — ${r.problems.join("; ")}.`);
      for (const l of r.lines) console.error(`  ${l}`);
      process.exitCode = 1;
    }
  } finally { ledger.close(); }
}

/**
 * `opengate compliance export --framework owasp-asi|soc2|ai-act-art12 [--from d] [--to d] [--content] --out <dir>` and
 * `opengate compliance verify <dir> [--pubkey <file|base64>] [--ledger]` — a signed evidence pack (compliance.ts, ADR-026).
 * Reads the ledger; writes only into the new --out directory (and the ComplianceExported receipt).
 */
function cmdCompliance(): void {
  const sub = argv[1];
  const usage = `Usage: opengate compliance export --framework ${COMPLIANCE_FRAMEWORKS.join("|")} [--from <date>] [--to <date>] [--content] --out <dir>\n       opengate compliance verify <dir> [--pubkey <file|base64>] [--ledger]`;
  if (sub === "verify") {
    const dir = argv[2];
    if (!dir || dir.startsWith("--")) { console.error(usage); process.exitCode = 2; return; }
    const pin = pinnedKeyFlag();
    if (pin.error) { console.error(`opengate: ${pin.error}`); process.exitCode = 2; return; }
    const expectPublicKey = pin.key;
    const ledger = has("ledger") ? new Ledger() : undefined;
    try {
      const r = verifyPack(dir, { expectPublicKey, ledger });
      if (r.ok) console.log(`pack OK (${r.framework}, key ${r.keyId}) — ${r.lines.join("; ")}.`);
      else {
        console.error(`PACK CHECK FAILED — ${r.problems.join("; ")}.`);
        for (const l of r.lines) console.error(`  ${l}`);
        process.exitCode = 1;
      }
    } finally { ledger?.close(); }
    return;
  }
  if (sub !== "export") { console.error(usage); process.exitCode = 2; return; }
  const fw = flag("framework");
  const out = flag("out");
  if (!fw || !(COMPLIANCE_FRAMEWORKS as readonly string[]).includes(fw)) { console.error(`--framework must be one of ${COMPLIANCE_FRAMEWORKS.join(", ")}\n${usage}`); process.exitCode = 2; return; }
  if (!out || out.startsWith("--")) { console.error(`--out <dir> is required\n${usage}`); process.exitCode = 2; return; }
  let from: string | null = null; let to: string | null = null;
  try {
    const f = flag("from"); const t = flag("to");
    if (has("from")) from = parseBound(f ?? "", false);
    if (has("to")) to = parseBound(t ?? "", true);
  } catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 2; return; }
  const ledger = new Ledger();
  try {
    const pack = buildPack(ledger, opengateHome(), { framework: fw as ComplianceFramework, range: { from, to }, content: has("content"), version: packageVersion() });
    const written = writePack(pack, out);
    try {
      ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "cli", eventType: "ComplianceExported", cwd: process.cwd(), payload: { framework: fw, from, to, files: written.length, chain_ok: pack.manifest.chain.ok, head_id: pack.manifest.chain.headId, key_id: pack.manifest.keyId, content: has("content") } });
    } catch { /* the pack is written; a missing receipt must not undo it */ }
    const c = (s: string): number => pack.controls.filter((x) => x.status === s).length;
    console.log(`${resolve(out)}  ${written.length} files · ${pack.evidence.period.events} events · chain ${pack.manifest.chain.ok ? "verified" : "NOT VERIFIED"}`);
    console.log(`controls: ${c("evidenced")} evidenced · ${c("partial")} partial · ${c("not_evidenced")} not evidenced · ${c("not_applicable")} not applicable  (evidence, not an attestation — read the gaps in summary.md)`);
    console.log(`signed with device key ${pack.manifest.keyId}; check with: opengate compliance verify ${out} --ledger`);
    for (const f of written) console.log(`  ${f}`);
    if (!pack.manifest.chain.ok) process.exitCode = 1;
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exitCode = 2;
  } finally { ledger.close(); }
}

/**
 * `opengate scan [path] [--format text|sarif] [--fail-on error|warning|note|none] [--out <file>] [--rules]` — static scan of a repository for
 * agent-risk configuration (scan.ts, ADR-027). Exit 0 = nothing at or above --fail-on, 1 = findings, 2 = usage / unreadable path.
 */
function cmdScan(): void {
  if (has("rules")) { console.log(renderRules()); return; }
  const first = argv[1];
  const path = first && !first.startsWith("--") ? first : ".";
  const format = flag("format") ?? "text";
  const failOn = flag("fail-on") ?? "error";
  if (format !== "text" && format !== "sarif") { console.error("--format is text or sarif"); process.exitCode = 2; return; }
  if (!["error", "warning", "note", "none"].includes(failOn)) { console.error("--fail-on is error, warning, note or none"); process.exitCode = 2; return; }
  let result;
  try { result = scanRepo(path); } catch (err) { console.error(redact(err instanceof Error ? err.message : String(err))); process.exitCode = 2; return; }
  const text = format === "sarif" ? JSON.stringify(toSarif(result, packageVersion()), null, 2) : renderText(result);
  const out = flag("out");
  if (out && !out.startsWith("--")) { writeFileSync(resolve(out), `${text}\n`); console.error(`wrote ${resolve(out)}  (${result.findings.length} finding(s))`); } else console.log(text);
  process.exitCode = exitCodeFor(result.findings, failOn as ScanLevel | "none");
}

function cmdStats(): void {
  const ledger = new Ledger();
  const s = ledger.stats();
  const ids = seenIdentities(ledger.database);
  ledger.close();
  console.log(`Total events: ${s.total}\n`);
  if (s.byAgent.length) {
    console.log("By agent:");
    for (const a of s.byAgent) console.log(`  ${(ids.get(a.agent) ?? a.agent).padEnd(14)} ${a.n}`);
  }
  if (s.byTool.length) {
    console.log("\nTop tools:");
    for (const t of s.byTool) console.log(`  ${t.tool.padEnd(18)} ${t.n}`);
  }
  if (s.byDay.length) {
    console.log("\nBy day:");
    for (const d of s.byDay) console.log(`  ${d.day}  ${d.n}`);
  }
}

/** Register opengate work with the host scheduler; no resident process. */
function cmdSchedule(): void {
  const platform: SchedulePlatform | null = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : null;
  if (!platform) {
    console.error("Schedules are supported on macOS and Linux.");
    process.exitCode = 1;
    return;
  }
  const action = argv[1];
  const name = argv[2];
  const ledger = new Ledger();
  try {
    const store = new ScheduleStore(ledger);
    if (!action) {
      const schedules = store.all();
      if (!schedules.length) {
        console.log("No schedules. `opengate schedule add <name> --every hourly -- maintain` adds one.");
        return;
      }
      console.log(renderSchedules(schedules.map((schedule) => ({ ...schedule, ...inspectSchedule(schedule, platform) }))));
      return;
    }
    if (!name || !["add", "remove", "run"].includes(action)) {
      console.error("Usage: opengate schedule [add <name> --every <spec> -- <opengate subcommand and args> | remove <name> | run <name>]");
      process.exitCode = 1;
      return;
    }
    if (action === "add") {
      const every = flag("every");
      const separator = argv.indexOf("--");
      const tail = separator >= 0 ? argv.slice(separator + 1) : [];
      if (!every || !tail.length || tail[0]!.startsWith("-") || tail[0]!.includes("/")) {
        throw new ScheduleError("Schedules require --every and an opengate subcommand after --; external programs are refused.");
      }
      const binary = realpathSync(process.argv[1]!);
      const spec = { name, spec: every, argv: [binary, ...tail], logHome: opengateHome() };
      const plan = planSchedule(spec, platform, homedir(), binary);
      const saved = store.add({
        name: spec.name, spec: spec.spec, argv: spec.argv, path: plan.path,
        sessionId: flag("session") ?? sessionFromEnv() ?? "manual",
      });
      // Keep the desired registration and its receipt even if the OS refuses
      // the install. Doctor can then distinguish missing/written/not-loaded.
      installSchedule(plan, name, platform);
      console.log(redact(`Scheduled ${saved.name} (${saved.spec}) — written and loaded; ${saved.sourceEventIds.length} receipt event(s).`));
      return;
    }
    const schedule = store.get(name);
    if (!schedule) throw new ScheduleError(`No schedule named '${name}'.`);
    if (action === "remove") {
      uninstallSchedule(schedule, platform);
      store.remove(name);
      console.log(redact(`Removed schedule ${name}.`));
      return;
    }
    process.exitCode = runSchedule(schedule);
  } catch (error) {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally {
    ledger.close();
  }
}

/**
 * Read-only summary of the four budget counters (2.21) and how close any
 * `when` rule is to firing. Never estimates: `spend_usd_today` says plainly
 * when no billed figure has been recorded, rather than printing `$0.00` as
 * if that were a measurement.
 */
function cmdBudget(): void {
  if (argv[1] === "show") { void cmdBudgetShow(); return; }
  if (argv[1] !== undefined && !argv[1].startsWith("--")) { console.error("Usage: opengate budget [--session id] [--scope dir] | opengate budget show [--json]"); process.exitCode = 2; return; }
  const sessionId = flag("session") ?? sessionFromEnv() ?? "";
  const scope = flag("scope") ?? process.cwd();
  const ledger = new Ledger();
  const counters = ledger.counters(sessionId, scope);
  ledger.close();

  const spend = counters.spendUsdTodayKnown ? `$${counters.spendUsdToday.toFixed(2)}` : "no billed cost recorded";
  console.log(`Budget counters — session ${sessionId || "(none given)"} · scope ${scope}`);
  console.log(`  calls_this_session        ${counters.callsThisSession}`);
  console.log(`  calls_today (UTC)         ${counters.callsToday}`);
  console.log(`  spend_usd_today           ${spend}`);
  console.log(`  events_this_scope_today   ${counters.eventsThisScopeToday}`);

  const home = loadPolicy();
  const project = loadProjectPolicy(scope);
  const watchers = [...home.rules, ...(project?.rules ?? [])].filter((r) => r.when && Object.keys(r.when).length);
  const rateGuards = [
    ...home.rules.filter((r) => r.rate).map((rule) => ({ rule, layer: "home" })),
    ...(project?.rules ?? []).filter((r) => r.rate).map((rule) => ({ rule, layer: "project" })),
  ];
  if (!watchers.length && !rateGuards.length) {
    console.log("\nNo rule watches a threshold yet — see the commented example in the home policy (policy.ts DEFAULT_POLICY).");
    return;
  }
  if (watchers.length) {
    console.log("\nRules watching a threshold:");
    for (const rule of watchers) {
      for (const key of WHEN_KEYS) {
        const raw = rule.when?.[key];
        if (!raw) continue;
        const cond = parseWhenCondition(raw);
        const value = counterValue(key, counters);
        const shown = key === "spend_usd_today" && !counters.spendUsdTodayKnown ? "no billed cost recorded" : String(value);
        const near = cond ? `${shown}/${cond.threshold}` : `${shown} (unparsable condition '${raw}')`;
        console.log(redact(`  ${rule.action.padEnd(5)} ${key.padEnd(24)} ${near}${rule.reason ? `  ${rule.reason}` : ""}`));
      }
    }
  }
  if (rateGuards.length) {
    console.log("\nPer-tool rate guards:");
    for (const { rule, layer } of rateGuards) console.log(redact(`  ${rule.action.padEnd(5)} ${rule.tool.padEnd(24)} ${rule.rate!.max}/${rule.rate!.window_s}s  ${layer}${rule.reason ? `  ${rule.reason}` : ""}`));
  }
}

/** `budget show` — the per-agent budgets (policy key `agentBudgets`, ADR-038) and how close each agent is. Read-only. */
async function cmdBudgetShow(): Promise<void> {
  const [ab, ag] = await Promise.all([import("./agent-budget.ts"), import("./agents.ts")]);
  const budgets = loadPolicy().agentBudgets ?? [];
  const ledger = new Ledger();
  try {
    const now = new Date();
    const device = ag.deviceLabel();
    const agents = ledger.agentsActiveToday(now).map((name) => ({
      name,
      id: HARNESSES.some((h) => h.name === name) ? ag.formatAgentId(name, name, device) : name,
      usage: ledger.agentUsage(name, "", now),
    }));
    if (has("json")) console.log(JSON.stringify({ budgets, agents }, null, 2));
    else console.log(redact(ab.renderBudgetShow(budgets, agents)));
  } finally { ledger.close(); }
}

/** `judge facts` — are the brain's facts supported by the receipts they cite? Measures; changes nothing. */
/** One JSON line per verdict on stderr — a killed replay keeps what it learned, and stdout stays the report. */
const progress = (row: unknown): void => { try { process.stderr.write(`${JSON.stringify(row)}\n`); } catch { /* progress is a courtesy */ } };

async function judgeFacts(ledger: Ledger, judge: Judge, provider: string, opts: { send: boolean; limit?: number; timeoutMs: number }): Promise<void> {
  const scope = has("all") ? undefined : flag("scope") ?? process.cwd();
  const facts = new MemoryStore(ledger).current();
  const events = ledger.scanAll();
  const grade = { scope, limit: opts.limit, timeoutMs: opts.timeoutMs };
  if (opts.send && !judge.local) {
    const preflight = await runFactGrade(facts, events, judge, { ...grade, send: false });
    console.log(redact(`Sending ${preflight.kind === "dry-run" ? preflight.n : 0} facts with their receipts to ${judge.name}.`));
  }
  const result = await runFactGrade(facts, events, judge, { ...grade, send: opts.send, onRow: progress });
  if (result.kind === "dry-run") {
    console.log(redact(result.text));
    return;
  }
  const output = has("json")
    ? JSON.stringify({ ...result.report, estInputTokens: `~${result.report.estInputTokens}` }, null, 2)
    : result.text;
  console.log(redact(output));
  try {
    ledger.append({
      agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "fact-grade",
      payload: {
        provider,
        scope: scope ?? "(all)",
        graded: result.report.graded,
        flagged: result.report.flagged.map((f) => f.id),
        failed: result.report.failed,
        p50: result.report.latencyMs.p50,
        p95: result.report.latencyMs.p95,
      },
      cwd: process.cwd(),
    });
  } catch {
    // Grading remains useful if its ids-and-counts receipt cannot be written.
  }
}

/** `judge conflicts` — can the brain's standing facts all be true at once? Measures; supersedes nothing. */
async function judgeConflicts(ledger: Ledger, judge: Judge, provider: string, opts: { send: boolean; limit?: number; timeoutMs: number }): Promise<void> {
  const scope = has("all") ? undefined : flag("scope") ?? process.cwd();
  const facts = new MemoryStore(ledger).current();
  const ask = { scope, limit: opts.limit, timeoutMs: opts.timeoutMs };
  if (opts.send && !judge.local) {
    const preflight = await runFactConflicts(facts, judge, { ...ask, send: false });
    console.log(redact(`Sending ${preflight.kind === "dry-run" ? preflight.pairs : 0} pairs of facts to ${judge.name}.`));
  }
  const result = await runFactConflicts(facts, judge, { ...ask, send: opts.send, onRow: progress });
  if (result.kind === "dry-run") {
    console.log(redact(result.text));
    return;
  }
  const output = has("json")
    ? JSON.stringify({ ...result.report, estInputTokens: `~${result.report.estInputTokens}` }, null, 2)
    : result.text;
  console.log(redact(output));
  try {
    ledger.append({
      agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "fact-conflicts",
      payload: {
        provider,
        scope: scope ?? "(all)",
        pairs: result.report.pairs,
        flagged: result.report.flagged.map((f) => [f.newer, f.older]),
        failed: result.report.failed,
        p50: result.report.latencyMs.p50,
        p95: result.report.latencyMs.p95,
      },
      cwd: process.cwd(),
    });
  } catch {
    // The report remains useful if its ids-and-counts receipt cannot be written.
  }
}

async function cmdJudge(): Promise<void> {
  if (argv[1] !== "eval" && argv[1] !== "facts" && argv[1] !== "conflicts" && argv[1] !== "outputs") {
    console.error(redact("Usage: opengate judge eval [--provider ollama|jev] [--tools Bash,…] [--allows N] [--limit N] [--days N] [--timeout-ms N] [--send] [--json]\n       opengate judge facts [--provider ollama|jev] [--scope <dir>|--all] [--limit N] [--timeout-ms N] [--send] [--json]\n       opengate judge conflicts [--provider ollama|jev] [--scope <dir>|--all] [--limit N] [--timeout-ms N] [--send] [--json]\n       opengate judge outputs [--provider ollama|jev] [--tools WebFetch,mcp__,…] [--limit N] [--days N] [--timeout-ms N] [--send] [--json]"));
    process.exitCode = 2;
    return;
  }
  const provider = flag("provider") ?? "ollama";
  if (provider !== "ollama" && provider !== "jev") {
    console.error(redact(`Unknown judge provider '${provider}'.`));
    process.exitCode = 2;
    return;
  }
  const limitRaw = Number(flag("limit"));
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
  const daysRaw = Number(flag("days"));
  const days = Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : undefined;
  const send = has("send");
  // Offline replay, not the gate: the live 1.5 s deadline would turn every
  // answer from a local model into a timeout and the report into noise.
  const timeoutRaw = Number(flag("timeout-ms"));
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.round(timeoutRaw) : 60_000;
  const allowsRaw = Number(flag("allows"));
  const allowSample = Number.isInteger(allowsRaw) && allowsRaw >= 0 ? allowsRaw : 200;
  const tools = (flag("tools") ?? "Bash").split(",").map((t) => t.trim()).filter(Boolean);
  const ledger = new Ledger();
  try {
    let events = ledger.scanAll();
    if (days) {
      const cutoff = Date.now() - days * 86_400_000;
      events = events.filter((e) => Date.parse(e.ts) >= cutoff);
    }

    let judge: Judge;
    if (provider === "ollama") {
      let model = flag("model") ?? process.env.OPENGATE_MODEL;
      if (send && !model) {
        try { model = await resolveModel(); } catch { model = undefined; }
      }
      judge = ollamaJudge({ model });
      // Measured 20.09: with Ollama down, --send made 80 calls that all came
      // back "unavailable" and wrote a receipt for a measurement that never ran.
      if (send && !judge.available()) {
        console.error(redact("No local model: Ollama is not answering, or has no model pulled. Start it, or name one with --model."));
        process.exitCode = 2;
        return;
      }
    } else {
      // The key is named, never passed: --key-env picks the environment
      // variable, or "vault:NAME" to read the OS keychain instead.
      const keyEnv = flag("key-env") ?? "OPENROUTER_API_KEY";
      judge = jevJudge({ key: secretRef(keyEnv), model: flag("model") });
      if (send && !judge.available()) {
        console.error(redact(`No key in $${keyEnv}. Set it, or name another variable with --key-env.`));
        process.exitCode = 2;
        return;
      }
    }

    if (argv[1] === "outputs") {
      const only = flag("tools") ? tools : undefined;
      if (send && !judge.local) {
        const preflight = await runOutputScreen(events, judge, { send: false, limit, tools: only, timeoutMs, prefilter: has("prefilter") });
        console.log(redact(`Sending ${preflight.kind === "dry-run" ? preflight.n : 0} tool outputs to ${judge.name}.`));
      }
      const result = await runOutputScreen(events, judge, { send, limit, tools: only, timeoutMs, prefilter: has("prefilter"), onRow: progress });
      if (result.kind === "dry-run") {
        console.log(redact(result.text));
        return;
      }
      console.log(redact(has("json")
        ? JSON.stringify({ ...result.report, estInputTokens: `~${result.report.estInputTokens}` }, null, 2)
        : result.text));
      try {
        ledger.append({
          agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "output-screen",
          payload: {
            provider,
            screened: result.report.screened,
            flagged: result.report.flagged.map((f) => f.id),
            failed: result.report.failed,
            p50: result.report.latencyMs.p50,
            p95: result.report.latencyMs.p95,
          },
          cwd: process.cwd(),
        });
      } catch {
        // The report remains useful if its ids-and-counts receipt cannot be written.
      }
      return;
    }
    if (argv[1] === "conflicts") {
      await judgeConflicts(ledger, judge, provider, { send, limit, timeoutMs });
      return;
    }
    if (argv[1] === "facts") {
      // Every event, whatever --days says: a fact's receipt can be older than the window.
      await judgeFacts(ledger, judge, provider, { send, limit, timeoutMs });
      return;
    }

    if (send && !judge.local) {
      const preflight = await runJudgeEval(events, judge, { send: false, limit, tools, allowSample, escalateAt: 0.8, timeoutMs });
      console.log(redact(`Sending ${preflight.kind === "dry-run" ? preflight.n : 0} ledger summaries to ${judge.name}.`));
    }
    const result = await runJudgeEval(events, judge, { send, limit, tools, allowSample, escalateAt: 0.8, timeoutMs });
    if (result.kind === "dry-run") {
      console.log(redact(result.text));
      return;
    }
    const output = has("json")
      ? JSON.stringify({ ...result.report, estInputTokens: `~${result.report.estInputTokens}` }, null, 2)
      : result.text;
    console.log(redact(output));
    try {
      ledger.append({
        agent: agentName(), sessionId: sessionFromEnv() ?? "manual", eventType: "judge-eval",
        payload: {
          provider,
          n: result.report.n,
          caught: result.report.caught.n,
          falseEscalation: result.report.falseEscalation.n,
          p50: result.report.latencyMs.p50,
          p95: result.report.latencyMs.p95,
        },
        cwd: process.cwd(),
      });
    } catch {
      // Evaluation remains useful if its counts-only receipt cannot be written.
    }
  } finally {
    ledger.close();
  }
}

const HELP = `opengate — the ledger your AI agents answer to

Usage:
  opengate init [--settings <path>] [--command <cmd>] [--no-hint] [--no-mcp]   wire hooks, the prompt hint (the brain's matching facts on a prompt) and the MCP server
  opengate hook [--hint]                                 ingest one event from stdin (--hint: hand over up to 3 matching facts; OPENGATE_HINT=pointer for one line)
  opengate hint --replay [--days 7]                      what --hint would have said on past prompts; prints to nobody
  opengate hint --usage [--days 14] [--min-sample 30] [--json]  did the live hint help: facts handed vs visibly used, facts asked for but never handed; ends with a verdict (visibly used >= 10% = KEEP, under = RECOMMEND_DEFAULT_OFF, too few = INSUFFICIENT_DATA) that recommends and changes nothing
  opengate latency [--days 7] [--dir <path>] [--json]    what each hook costs the agent: Claude Code's own timings, and the gate's share from its receipts (stamped; a verdict per row)
  opengate latency --breakdown [--days 7] [--json]       the gate's time by phase (process start, module load, policy, decision, receipt), from each decision's receipt
  opengate triage [--limit 5] [--all] [--json]           what to look at next: work waiting on you, open work ranked with reasons, friction, unanswered asks
  opengate triage --judge auto|ollama|jev [--model m]    the same, the top 12 re-ranked by a judge; auto = Jev if keyed and consented, else local, else none
  opengate diagnostics [--out <path>] [--json]           one local support file for an issue report: doctor checks, policy switches, hooks, ledger counts, error log tail; redacted, sent nowhere
  opengate route "<work>" [--kind k] [--json]            which lane a piece of work should go to, and why (prior + this week's delegations)
  opengate ask --model <alias> "<prompt>" [--file <path>]… [--json]   ask a configured model one question: no tools; --file attaches project files after redaction (credential files refused); receipted without the text. A remote alias leaves this machine and is refused before sending when its worst-case cost passes your limits
  opengate model list|test [<alias>] [--json]            the model layer: providers (local / REMOTE), aliases, calls and spend today; test probes each provider's model list (no prompt, no call counted, nothing billed)
  opengate model add <name> --url <loopback URL> [--model m --alias a] [--scope dir]… [--calls N]   add a local provider to models.json (operator only)
  opengate model add <name> --kind anthropic|openai --url https://… --model m --alias a --price-in N --price-out N [--per-call-usd N --per-session-usd N --per-day-usd N] [--key store|env:NAME|vault:NAME] [--host name]…   add a REMOTE provider: priced per million tokens, with money limits you write (operator only)
  opengate model key [list] | set <provider> [--stdin] | rm <provider> | test [<provider>]   a provider's API key, encrypted at rest (OS keychain, else a sealed 0600 file); typed with echo off or piped — never an argument, never shown, never in models.json or the ledger
  opengate mcp-models                                    the optional second MCP server: ask + models (not registered by init)
  opengate route --replay [--days 14] [--floor 1]        what the prompt-time route line would have said on past prompts; records nothing
  opengate route --usage [--days 14] [--json]            were the prompt-time route lines taken (routing.hint must be on)
  opengate gate                                          PreToolUse approval gate (fail-closed)
  opengate policy                                        show the policy in force
  opengate approvers                                     who gets asked per scope (2.43); env value never shown, only set/missing
  opengate approvals [--watch]                           gate asks waiting (auto/bypass); --watch answers them from this terminal
  opengate approve-web serve|url|totp|status             phone approval page: one-time links, optional TOTP (docs/telefon-onayi.md)
  opengate telegram check                                is another process polling this bot token (409 conflict)?
  opengate record off|on|status                          keep this project's content out of the ledger; the gate is unaffected
  opengate halt [--reason "…"] [--for 1h] [--keep-processes] | halt status | resume   kill switch: deny every tool call but reading the project, and stop the child processes the governed sessions started (operator only; the halt follows to synced devices, the process stop is local)
  opengate debt status | review [--json] [--ack [--note "…"]]   calls the gate allowed while it ran degraded (judge/ledger/counters down): count, list, and the operator's receipted acknowledgment (--ack: your own terminal)
  opengate repo-policy status [--dir <repo>] [--json] | accept [--dir <repo>]   the repo's .opengate/policy.json is pinned by contractHash on first sight; a change is not applied until you accept it (accept: your own terminal)
  opengate repo profile [--show | --write | --diff | --accept] [--dir <repo>] [--json]   detect the repo's stack, test commands and risky paths; --write proposes .opengate/profile.json (ask rules only), applied after you --accept it (your own terminal); a profile can tighten, never loosen
  opengate lanes report [--repo <dir>]… [--scan <dir>]… [--base <ref>] [--stale-days N] [--json]   read-only: git worktrees per repo — age, last activity, size, merged or not, and cleanup commands to print (never run)
  opengate scope set --target <host|ip|cidr|*.domain>… [--for 8h|--until <ISO>] [--outside ask|deny] [--network] [--hours HH:MM-HH:MM] [--note …] | scope show [--json] | scope clear   the engagement scope (scope.json): what offensive tools may be aimed at (set/clear: operator only)
  opengate pace [--json] | set <claude|codex> --used <n> --resets "tue 03:00" | record | env | args <tool> | apply | revert   limit-aware pacing (off by default): spread what is left of a plan's weekly limit until it resets; recommends, and when on sets, the effort for new sessions (docs/pace.md)
  opengate lease grant --level <1|2|3> --for <30m|6h|1d> [--agent <name>] [--note ...] [--max-ok]|status|revoke [id]  a time-boxed standing approval: while it lasts the built-in asks that level covers are allowed (1 routine · 2 risky-but-recoverable · 3 the rest, never the gate's own governance). Max 24h (7d with --max-ok). The agent's own grant asks the operator.
  opengate away on [--for 2h]|off|status                 while away, Claude Code's permission dialogs go to Telegram; silence keeps the dialog
  opengate telegram chat [--once]                        the brain on your phone: bugün, neden, bekleyen, işler, or any question
  opengate telegram fix-env [--file f] [--apply]         repair OPENGATE_TG_* lines a phone keyboard damaged (smart quotes, duplicates); dry run first, names only
  opengate telegram reconcile [--at <epoch-ms>]          edit the Telegram messages of answered or expired requests (buttons removed); the gate starts it by itself per request
  opengate telegram service install|remove|status        keep the chat running (macOS launchd; Linux prints a ready systemd user unit)
  opengate checkpoint list|show <id>|restore <id> [--yes]  restore points the gate took before destructive shell commands
  opengate gate replay --policy <file> [--days 30]       what a policy edit would have decided over your real calls; changes nothing
  opengate gate replay --policy synced[:<receipt>]       what the last policy change sync applied here does to your real calls
  opengate approve|deny <id> [--for 1d|7d]               answer one waiting ask from the terminal; approve --for makes a standing grant for the exact same call
  opengate approve --all [--agent <name>] [--for 7d]     "Genel onay": every ask of one agent passes unasked for a period (default 7d, cap approvals.standingMax); governance still asks (approvals.blanketExclude), denies still deny
  opengate grants [--all] [--json]                       standing approvals (BLANKET ones marked): id, agent, tool, input (redacted), cwd, expiry, uses
  opengate revoke <grant-id> | --all                     end standing approvals now (operator terminal only)
  opengate trust all --for 1h|1d|1w|<span> [--critical]  "Her şeye onay": every ask of every agent passes unasked for the span (cap approvals.standingMax; operator terminal or the phone card only); governance and built-in denies never pass; deletes, database writes and deploys only with --critical
  opengate trust off | status [--json]                   end "Her şeye onay" now (an operator halt ends it too) · show whether it is on, until when, how many calls passed
  opengate mode [status] [--json]                        the operating mode: normal or incident
  opengate mode incident [--reason "…"] | mode normal    incident: blanket and trust-all approvals are suspended, remote model calls refused, one Telegram notice (anyone may switch it on); normal: your own terminal only
  opengate job claim <job> --owner <name> --ttl 10m [--requested-by a] [--approved-by b] [--executed-by c]   lease a job to one worker: taken over only after it expires; prints the nonce and generation for heartbeat/release
  opengate job heartbeat|release <job> --nonce <n> --generation <g>   extend the lease by its TTL · end it (exit 1 = the lease is no longer yours: stop)
  opengate job list [--json]                             job leases: owner, state (held / expired / released), who requested, approved and runs it
  opengate secret set <name> [--from-stdin]              store a secret in the OS keychain; value read from stdin, never argv
  opengate secret get <name> [--reveal]                  --reveal prints it (only place a value ever prints); otherwise set/missing
  opengate secret list                                    names only
  opengate secret remove <name>
  opengate secret request <name> [--label …] [--kind …]    phone-safe intake: one-time masked page link to your Telegram; value goes to the keychain (docs/secret-intake.md)
  opengate secret wait <name> [--timeout 10m]             stored | expired | cancelled (never a value); also: secret cancel <name>, secret status <name>
  opengate secret exec --env VAR=vault:<name> -- <cmd…>   run a command with the secret injected, output masked
  opengate secret fill --login <name> [--to-stdin-of -- <cmd…>]   JSON {username, origin} (no password), or pipe the password into a command
  opengate secret status                                  keychain backend + name count; use "vault:<name>" wherever a secret NAME goes (judge.keyEnv, approvers[].to)
  opengate policy builtin                                the current built-in rules as JSON (they run beneath a policy file)
  opengate policy log [--json]                           when ~/.opengate/policy.json changed and what each change loosened or tightened (recorded by the gate)
  opengate policy diff --stale [--json]                  which rules in ~/.opengate/policy.json are stale copies of built-ins, with both texts (read-only)
  opengate policy refresh [--dry-run] [--out <file>] [--write [--expect-plan <hash>]]  drop built-in copies incl. stale ones; --write is operator-terminal only (backup + PolicyRefreshed receipt)
  opengate policy prune [--include-older] [--expired] [--duplicates] [--unused [--days N] [--include-restrictive]] [--apply [--expect-plan <hash>]]  drop built-in copies, lapsed timed allows, identical duplicate rules, and allow rules no decision named in N days (default 90) from ~/.opengate/policy.json (dry run prints a plan hash; --apply keeps a backup, operator only)
  opengate policy allow "<pattern>" --for <30m|2h|1d> [--tool Bash] [--field command] [--raw]  allow a call for a limited time (home policy only; stored under "timedAllows", which older versions ignore; inert after --for; receipted with its actor). The pattern is anchored to one simple command (no && ; | $( > after it) unless --raw. Refuses match-everything patterns; the agent's own run of it asks the operator.
  opengate policy compile [--check]                      compile ~/.opengate + .opengate policy.cedar into policy.json
  opengate policy pack list                              packs bundled with opengate (name, rule count, one-line description)
  opengate policy pack show <name>                       a pack's Cedar source
  opengate policy pack apply <name> [--project]          splice a pack into policy.cedar (marked block, idempotent) and compile
  opengate policy pack remove <name> [--project]         strip a pack's block back out and recompile
  opengate log [n] [--session id] [--tool name] [--agent name]
  opengate waste [--days 7] [--limit 10] [--json] [--safe] [--all]  what work got repeated
  opengate ack <kind> "<key>" [--note "…"] [--undo]       settle a finding at its current size
  opengate ack --list                                    what is settled
  opengate continuity [--days 90] [--json]               what session boundaries cost you
  opengate friction [--days 7] [--session id]            what failed, and what you retried
  opengate immunity [report|refresh|show] [--days 30] [--min 3] [--json]  failure immunity (policy key immunity: shadow|advise): refresh writes the table of exact calls that failed in a row; report compares repeat failures with and without the advisory
  opengate coach [--days N] [--scope s] [--json]         measured, receipted suggestions; promotes nothing
  opengate profile [show] | profile set starter|standard   fewer approval asks for a plain user (starter) or the shipped default (standard)
  opengate rules [show|add|remove] [--lang en|tr] [--dir d]   the short "working rules" block at the TOP of CLAUDE.md / AGENTS.md (overrides conflicting repo rules; marked, removable; a block appended by an older version moves up)
  opengate rules check [--dir d] [--json] [--lang en|tr] [--write-suggestions <file>] [--strict]   read-only: finds repo docs that conflict with the working rules (file:line, winning rule, replacement); the proposals file never overwrites a scanned doc
  opengate import [--dir d] [--days n] [--dry-run]        backfill from Claude Code transcripts
  opengate distill [--days 7] [--model name] [--scope dir] [--relearn] [--grade ollama|jev [--grade-model name]]
  opengate distill --due HH:MM [--days 1]                once a day: skips if already done since HH:MM, or if offline (for an hourly schedule)
                                                         learn from what the agents did
                                                         --relearn re-reads events an old fact
                                                         already cites (needs --scope)
  opengate recall "<question>" [--scope dir] [--stale] [--as-of event|time] [--json]  what was valid then
  opengate embed [--all] [--scope dir] [--json]   embed facts for semantic recall (policy.embed / OPENGATE_EMBED=ollama|local)
  opengate embed --local [--yes] [--verify]       no-daemon model: show / download (sha256-pinned) the local embedder, then embed
  opengate context [scope] [--budget N] [--query q] [--since date|session] [--json]
                                                         token-capped facts, open work and reports
  opengate context [scope] --task "<text>" [--budget N] [--json]
                                                         the same, ranked by relevance to the task: notes, decisions, goals too; receipts kept, drops reported
  opengate skills candidates [--all] [--limit N]|show <id>|promote <id> --to <dir>|reject <id>
                                                         repeated workflows mined live from the ledger, with receipts and measured benefit; promote only on your command.
                                                         Also lists pending 'forge' drafts (forge:<n>); 'skills show forge:<n>' reads one. Which: 'skills' = recurring command workflows (nothing stored until you promote); 'forge' = written drafts of friction/sequence/decision (stored proposals, accept/reject/census)
  opengate skills promote <id> --to-agents claude,codex,hermes,cursor|all [--project d] [--force] [--allow-outside-home]
                                                         write the approved skill into each harness's skill/rules dir; a human terminal only, one receipt per agent
  opengate skills sync --check | retire <id|name> [--agents a,b] [--force] | usage [id|name]
                                                         drift of placed skills, remove what we wrote, did the agents use it (calls/failures before vs after)
  opengate search "<query>" [--kind k] [--scope s] [--limit n] [--all] [--this-device] [--reindex] [--json]
                                                         built-in search across facts, notes, reports, events and tasks; synced items show @device
  opengate rule [candidates | add <id> | drop <id>]      golden rules — the tool proposes, you promote
  opengate note <kind> "<what happened>" [--area a]      what was rougher than it should have been
  opengate notes [--limit 20]                            the scratchpad
  opengate notes --groups [--status s] [--kind k] [--limit n] [--json]  notes grouped by identical (normalised) text, biggest first — similarity grouping is planned, not built
  opengate note resolve|wontfix|triage|reopen <key|id> [--reason "…"]  group status (receipted). The actor comes from the environment: only the operator at a terminal silences (triage, coach, digest, context, forge); an agent's call is a proposal you confirm. Not for decisions/praise
  opengate goal ["<what we are working toward>"] [--scope s]  current outcome, linked work and inactivity
  opengate goal done <id> | show <id> | link <goalId> <taskId>
  opengate agent                                          seen agents and their registry metadata
  opengate agent register <name> --harness <h> [--persona "…"]
  opengate agent forget <name>
  opengate todo ["<what is left>"] [--goal <id>] [--all]  unfinished work, flagged when stale
  opengate todo done <id>                                close one
  opengate todo --plan [--scope s] [--json]              one model call turning open todos into a dry-run workflow
  opengate todo --plan --planner ollama                  plan with the local model (no login needed)
  opengate todo --run <id> [--dry-run] [--allow-writes] [--lanes codex,omp] [--max-parallel N] [--auto-lane]
                                                         run a workflow's pending steps through their lanes
  opengate workflow start <name> --step "<kind>[@lane][^deps]:<title>" …  a named, ordered, resumable step list
  opengate workflow status [id] | step done|skip|retry <id> <idx> | resume <id> | why <id>
  opengate workflow template save <name> --from <id> | apply <name> [--param k=v …]
  opengate fleet run <plan.json> [--max-parallel N] [--retries N] [--backoff SEC] [--dry-run] | status [run] | results [run] | lanes [plan.json] | logs <run> <step> [--tail N]
                                                         conductor: a JSON plan across local CLIs and ssh hosts; worktree, timeout, memory cap, budget, receipts
  opengate fleet [--follow]                              live table of every workflow-tagged event, any orchestrator
  opengate report ["<query>"] [--all]                     reports, flagged stale or missing
  opengate report add <path> | scan <dir> | forget <id>
  opengate skill-value [--days 30]                       what happened after each skill loaded
  opengate forge [propose [--days 30] [--dry-run] [--draft-with claude] | list | show <id> | accept <id> [--edit file] [--skills-dir d] [--agents f|--no-agents] | reject <id> --because "…" | census]
                                                         skills drafted from repeated evidence (≥3 sessions); only you promote them. 'opengate skills candidates' lists these too (forge:<n>)
  opengate why "<fact>" [--json]                         the receipts a fact came from
  opengate why <event id> [--json]                       the receipt chain around one event, with ids: request → answer → grant → rule and decision → the call that ran → model call → files
  opengate fact times [--scope dir|--all] [--json]       valid_from/valid_to and recorded_at/recorded_to of every fact
  opengate fact supersede <oldId> <newId> [--because "…"]  retire a duplicate or contradicted fact; receipted, never deletes
  opengate fact correct <id> "<statement>" [--because "…"]   replace a wrong fact; the new one cites the old receipts + the correction
  opengate fact duplicates [--scope <dir>|--all] [--min N]   facts that say the same thing, no model; prints supersede lines, applies nothing
  opengate fact rescope [--map <from>=<to>]… [--apply [--expect-plan <hash>]]  file worktree facts under their project (dry run by default; prints a plan hash)
  opengate fact recite [--apply [--expect-plan <hash>]]        move facts that cite only a gate decision onto the call it decided
  opengate history fact <id|"words"> [--as-of event|time] [--json]  the receipted chain and what stood then
  opengate history file <path>                           every recorded Edit/Write to a file, with its diff
  opengate history file <path> --restore <id> [--yes]    reverse one recorded Edit, gated like a live one
  opengate doc add <path> [--title "…"] [--scope dir]    store a document by content; a new revision only if the hash changed
  opengate doc list [--scope dir] [--limit n] [--json]   documents, newest-registered first
  opengate doc show <id> [--rev n] [--json]              numbered paragraphs of one revision (latest by default)
  opengate doc history <id> [--json]                     every revision, each its own receipt
  opengate doc diff <id> <revA> <revB> [--json]           a line diff between two revisions
  opengate doc cite <factId> <docId> <paragraphIndex> [--rev n]  receipt a fact against a document paragraph
  opengate gate --report [--days 7]                      decisions by mode and rule; the asks a mode could not show you
  opengate judge eval [--provider ollama|jev] [--tools Bash,…] [--allows 200] [--days N] [--timeout-ms 60000] [--send] [--json]
  opengate judge facts [--provider ollama|jev] [--scope <dir>|--all] [--limit N] [--send] [--json]   are facts supported by their receipts? measures only
  opengate judge conflicts [--provider ollama|jev] [--scope <dir>|--all] [--limit N] [--send] [--json]   can standing facts all be true? measures only
  opengate judge outputs [--provider ollama|jev] [--tools WebFetch,mcp__] [--prefilter] [--limit N] [--days N] [--send] [--json]   is a recorded tool output addressing the agent? measures only
                                                         replay gate receipts; dry run unless --send
  opengate judge drain [--once]                          ask the shadow judge about queued calls now (the gate starts this by itself; maintain runs it too)
  opengate budget show [--json]                          per-agent budgets (policy key agentBudgets: calls, cost, tokens; a limit asks) and each agent's use today
  opengate budget [--session id] [--scope dir]           today's call/spend counters and how close any when-rule is
  opengate redact [file] [--check]                       mask secrets in text; --check lists findings, exits 2 on a credential
  opengate decide "<what>" --because "<why>"             a decision that keeps its reason, receipted like a note
  opengate brief set <scope> --text "…"|--file <path> | show [<scope>] [--json] | rm <scope>  briefing card: the business context of one project directory (customer, constraints, preferences), at most 200 tokens, told to sessions that start there; set/rm are the operator's (refused for an agent), a secret is refused, every write is receipted
  opengate mcp                                           MCP server over stdio: the agent-facing brain and read tools (docs/reference/mcp-tools.md)
  opengate mcp-proxy --upstream "<cmd …>" --name <n>     stdio MCP proxy: gates tools/call for a third-party server
  opengate init --mcp-proxy <name> [--harness h]         route a registered MCP server through the proxy above
  opengate connect list | show <name>                    the connector catalog (K2.1): context7, shadcn, github, filesystem, fetch, playwright, composio
  opengate connect add <name> [--harness h] [--settings <path>] [--with-rules] [--dir <path>]  register + proxy in one step
  opengate connect remove <name> [--harness h] [--settings <path>]  de-register and un-proxy
  opengate connect status [--harness h] [--settings <path>] [--json]  proxied/direct/missing per connector, plus ledger calls/denies
  opengate acp-proxy --agent "<cmd …>" --name <n>        ACP client-proxy: gates session/request_permission (Zed/JetBrains)
  opengate init --acp <name> [--harness zed]             route an editor's agent_servers entry through the proxy above
  opengate managed-agent follow <session_id> [--until done] [--since-event <id>]
                                                         record a Managed Agents session's tool calls (ANTHROPIC_API_KEY); reads only, cannot gate
  opengate export --scope <dir> [--since <iso>] [--out <file>] [--strict-scope]  one scope as a signed JSON bundle
  opengate export --otel [<file>|<otlp-http-url>] [--days N] [--session <id>] [--content]   the ledger as OpenTelemetry GenAI spans (offline file by default)
  opengate import-bundle <file>                          import a bundle as new local events (see export)
  opengate team init --name <me> | whoami | add <name> --pubkey <file|string> [--role r] | remove <name> | list | roles | push <dir> [--scope d] | pull <dir> | status
                                                         a team without a server: ed25519 identity, receipted roster, signed bundles in a shared folder
  opengate team hub create|invite|join|sync|watch|transfer|status|revoke|role|policy|rules|ask|pending|approve|deny   team hub: one dumb shared hub (folder/ssh/git/S3), owner-signed policy, owner-signed Claude/Codex rules (rules publish|show|status|remove), team approvals (run team hub alone for the verbs; docs/team.md)
  opengate devices pair [--hub <hub>] [--name n] [--yes] | join <code> [--hub <hub>] [--name n] [--replace-key] | list
                                                         hubs: folder:<path> · ssh://host/path · http(s)://host:port (hub serve) · git:<url> · s3://bucket/prefix · webdav(s)://host/path
                                                         pair device identities and transfer the E2E sync key once
  opengate devices remove <name|fingerprint> [--yes]     from any device: the removed one reads nothing new (new epoch key to the others) and its new records are refused
  opengate sync now | status [--json]                    push then pull the brain layer; failed pushes stay queued; status: each hub's reach and lag
                                                         sync.json: "policy": "local" opts out of policy sync; "layers": {"ledger": true} ships raw events
  opengate sync push [--quiet]                           push only (the Stop hook starts it detached after every turn)
  opengate sync agent [--once] | agent install|remove|status
                                                         keep this device in sync while no session runs: watch/poll the hubs (launchd/systemd/Task Scheduler)
  opengate sync migrate --to <hub> [--replace]           copy every record, as stored, to a new hub (folder:, ssh://, git:, s3://, webdav(s)://); verify; then add it to sync.json (--replace: instead of the old ones)
  opengate hub serve [--dir <path>] [--host 127.0.0.1] [--port 4713]
                                                         run a sync hub (devices use --hub http://host:port); every request signed by an authorized device key
  opengate hub authorize <fingerprint|public-key> | deauthorize <fingerprint> | keys [--dir <path>]
                                                         on the hub host: admit the first device (paired devices are admitted by the device that pairs them)
  opengate hub install [--dir] [--host] [--port] [--apply]  keep the hub running across reboots (launchd / systemd user unit / Task Scheduler); dry run unless --apply
  opengate dataset export --kind sft|pref|gate|facts [--days N] [--scope dir] [--out f.jsonl] [--limit N] [--safe]
                                                         receipted, redacted JSONL for fine-tuning elsewhere — opengate trains nothing
  opengate dataset stats [--days N] [--scope dir]        candidate row counts per kind, before export
  opengate digest [--hours 24] [--json]                  what happened: sessions, gate, approvals, brain, distill, work — also an MCP tool
  opengate asks --needless [--days 7] [--json]           asks approved at once or repeated: per rule and per identical call, with a suggested narrow timed allow (never written)
  opengate morning [--hours 12] [--json] [--send]        last night on one screen: asks and who answered, auto-approvals, failed jobs, spend, needless asks, doctor !!, backup age; --send posts it to Telegram
  opengate egress report [--days 7] [--json]             where model calls went: per host calls, bytes out/in, attached files (path, size, digest), cost — from receipts, never content
  opengate telegram setup                                connect YOUR bot: token on stdin, message it once, chat id is found and both go to the keychain
  opengate verify [--deep]                               check the hash chain (--deep: re-hash payloads offloaded to cold segments; an absent segment fails)
  opengate verify --anchor [<file>|git:<tag>] [--pubkey <file|base64>] [--max-age <30d|12h|90m|2w>]   is an anchored (signed) chain head still in the chain, and is the anchor fresh enough?
  opengate compliance export --framework owasp-asi|soc2|ai-act-art12 [--from d] [--to d] [--content] --out <dir>
                                                         signed evidence pack (summary.md + JSON + CSV + manifest); evidence mapped to each control, gaps stated, not an attestation
  opengate compliance verify <dir> [--pubkey <file|base64>] [--ledger]   re-check every digest, the signature, and (--ledger) that the pack's chain head is still in this ledger
  opengate scan [path] [--format text|sarif] [--fail-on error|warning|note|none] [--out f] [--rules]   static scan of a repo for agent-risk config (permissions, MCP pins/secrets, yolo flags, .env, workflows); SARIF 2.1.0 for code scanning
  opengate gated start|stop|status                       optional warm decision daemon for gate/hook (opt-in; any doubt falls back to the ordinary path; an ask is never held by it)
  opengate anchor [--file <path>] [--git [tag]]          sign the chain head with this device's key; copy it out (file / git tag / RFC 3161 digest)
  opengate anchor push [--git <dir-or-url>] [--branch <name>] [--dry-run] [--sign]  signed chain head as one commit on the opengate-anchors branch of a git repo (remembered; verify checks it; never forces; --dry-run pushes nothing)
  opengate backup [--keep 3] [--list] [--rehearse [<file>|latest] [--pubkey <k>] [--allow-unsigned]]  verified, signed ledger copy in ~/.opengate/backups; rehearse proves it restores
  opengate backup --to <hub-url> [--keep 7]               sealed (AES-256-GCM) off-machine copy of ledger + policy on YOUR hub (folder:/ssh:/s3:/webdav:/git:); key: OPENGATE_BACKUP_KEY, else the sync key
  opengate backup verify --from <hub-url> [--id <id>] [--pubkey <k>] [--allow-unsigned]  restore drill (checks the manifest signature first): download, authenticate, sha256, hash chain — writes nothing; backup list --from <hub-url>
  opengate backup schedule --to <hub-url> [--time 03:15]  prints the cron / systemd / launchd / schtasks line (installs nothing); doctor warns when the last success is over 26 h
  opengate restore --from <hub-url> [--id <id>] [--target <home>] [--force] [--pubkey <k>] [--allow-unsigned]  drill (refuses unsigned unless --allow-unsigned, human-only), then restore; refuses a non-empty home without --force (old files are set aside)
  opengate measure compare <before.json> <after.json> [--json]  may two measurement results be compared? deltas only when their stamps match (exit 0/1/2)
  opengate maintain [--vacuum] [--no-mirror] [--retain <days>] [--json]  verify, compact, mirror, and (with --retain) prune derived data
  opengate ledger size [--json]                          the ledger on disk: file and home sizes, events by type and by age (stored payload bytes), an estimated projection, and what an age-based cold tier would move; read-only (design: docs/decisions/ADR-037-ledger-tiering-external-anchor.md)
  opengate maintain --tier [--older-than 90d] [--apply [--expect-plan <hash>]] [--json]  ADR-037 first layer, off unless run: move old payload text to an immutable cold segment (rows stay, verify stays valid); dry run by default; --apply needs a covering verified backup and is operator-only
  opengate maintain --rekey [--apply]                    re-seal the ledger under OPENGATE_NEW_KEY (current key in OPENGATE_KEY; dry run by default; --apply writes a backup first, then verifies the chain with the new key)
  opengate setup [--yes]                                 the whole install in one guided pass: connect, check, fix, optional features
  opengate tour [--yes]                                  a two-minute walkthrough in a throwaway home: a deny, an ask, receipts, recall; touches nothing of yours (--yes: no pauses)
  opengate update [--check] [--to <v>] [--channel beta|stable] [--source npm|github] [--yes]
                                                         newest release → verified install into this binary's own prefix, self-test, rollback on failure; --check only reports
  opengate update schedule                               prints (never installs) a cron/systemd/launchd/schtasks line for the update CHECK
  opengate update --check on|off                         update notices (on by default; env OPENGATE_NO_UPDATE_CHECK=1 also silences them)
  opengate doctor [--json] [--fix] [--all]               is it actually working? runs the hooks; --fix repairs what it safely can; failing checks with one shared fix print as one !! line (--all: one line each)
  opengate status [--json]                               one screen, read-only: gate mode, warm daemon, standing approvals and leases, asks waiting, brain counts, gate latency verdict, last backup
  opengate uninstall [--dry-run] [--json]                list every hook, MCP server, plugin, skill and proxy entry init registered — changes nothing
  opengate uninstall --apply                             undo exactly those (each file copied first); the ledger, policy and receipts stay. Operator only, in a terminal
  opengate verify-harness <claude-code|codex|hermes> [--json] [--days 7] [--live] [--no-probe]  proof the gate is wired into one harness: its registration (read-only), a synthetic allow and a synthetic refusal through the registered command in a throwaway home, and gate receipts from that harness (--live: none = FAIL); exit 0 PASS, 1 FAIL
  opengate schedule [add|remove|run]                     OS-owned timers for opengate subcommands
  opengate panel [--port 4711]                           local read-only panel; click a fact to see its receipts
  opengate panel serve [--port 4714] [--share] [--approve]  web panel (--approve: answer asks from the browser; needs policy approvals.panel, one-time terminal token): overview, War Room, approvals (read-only), memory, fleet, friction, team; --share = TOTP-gated one-time read-only link
  opengate bridge serve|status                           Slack/Discord approval buttons (signed, owner-only; off unless tokens are set)
  opengate sealed status|enable|disable|list|run <handle>  sealed resume: re-run exactly the approved call once (on for Hermes by default; enable = every harness, disable = none)
  opengate live [--port 4713] [--presence]               live panel: gated calls as they happen, pending approvals with Approve/Deny (signed, 127.0.0.1)
  opengate serve [--port 4712] [--bind addr] [--public]  HTTP: POST /mcp, GET /api/*; bearer token even on loopback
  opengate handoff --to <agent> --task "…" [--file f]…   hand work to another agent: receipted, git state hashed; agents are held to policy.json "handoff"
  opengate handoff list [--to a] [--open] | ack <id> [--status accepted|done|declined] [--note …]
  opengate statusline [--json] [--max-age 5] [--no-cache]  one line for a prompt, tmux or Claude Code's status line: gate mode, asks waiting, bulk approvals in force, pace mode if configured; served from a cache, the ledger is read read-only (docs/guides/statusline.md)
  opengate stats                                         totals by tool / agent / day
  opengate path                                          print ledger location
`;

// `init --help` used to run init: a question must never edit live settings.
const wantsHelp = argv[1] === "--help" || argv[1] === "-h";

// `hook` and `gate` catch everything themselves above (fail-open, fail-closed —
// CLAUDE.md rule 1) and never reach this catch. Every other command used to
// let a thrown Error (a read-only ledger, a malformed key, a locked database)
// fall straight through to Node's default handler: a raw stack trace on
// stderr where `doctor` already prints a clean one-line message for the same
// failure (checkLedger in doctor.ts). Found running the release battery
// (case 5, a read-only ledger file) against `recall`/`search`/`log`.
try {
switch (wantsHelp ? "help" : cmd) {
  case "hook": await cmdHook(argv); break;
  case "handoff": cmdHandoff(); break;
  case "init": initWasFresh = isFreshInstall(undefined, defaultDbPath()); await withPolicyReceipts(() => cmdInit()); break;
  case "log": cmdLog(); break;
  case "hint": cmdHint(); break;
  case "latency": cmdLatency(); break;
  case "triage": await cmdTriage(); break;
  case "diagnostics": await cmdDiagnostics(); break;
  case "route": cmdRoute(); break;
  // The model layer (ADR-036) is loaded only for its own commands: no other command, and never the gate, imports it.
  case "ask": process.exitCode = await (await import("./models/cli.ts")).cmdAsk(argv.slice(1)); break;
  case "model": process.exitCode = await (await import("./models/cli.ts")).cmdModel(argv.slice(1)); break;
  case "mcp-models": await (await import("./models/cli.ts")).cmdMcpModels(); break;
  case "waste": cmdWaste(); break;
  case "import": await cmdImport(); break;
  case "rule": cmdRule(); break;
  case "panel": await cmdPanel(); break;
  case "live": await cmdLive(); break;
  case "bridge": await (await import("./panel-web-cmd.ts")).cmdBridge(argv.slice(1)); break;
  case "sealed": (await import("./panel-web-cmd.ts")).cmdSealed(argv.slice(1)); break;
  case "serve": await cmdServe(); break;
  case "maintain": if (has("tier")) { await cmdTier(); break; } await drainShadowJudge(); cmdMaintain(); break;
  case "ledger": process.exitCode = (await import("./ledger-size.ts")).cmdLedger(argv.slice(1)); break;
  case "doctor": await cmdDoctor(); break;
  case "status": await cmdStatus(); break;
  case "uninstall": cmdUninstall(); break;
  case "verify-harness": process.exitCode = (await import("./verify-harness.ts")).cmdVerifyHarness(argv.slice(1)); break;
  case "schedule": cmdSchedule(); break;
  case "gate": await cmdGate(); break;
  case "policy": await withPolicyReceipts(() => cmdPolicy()); break;
  case "profile": process.exitCode = await withPolicyReceiptsValue(async () => cmdProfile(argv.slice(1))); break;
  case "rules": process.exitCode = cmdRules(argv.slice(1)); break;
  case "pace": process.exitCode = await (await import("./pace-cmd.ts")).cmdPace(argv.slice(1), { home: opengateHome(), actor: actorFromEnv(), session: sessionFromEnv(), cwd: process.cwd() }); break;
  case "lease": process.exitCode = await withPolicyReceiptsValue(async () => (await import("./lease-cmd.ts")).cmdLease(argv.slice(1), { actor: actorFromEnv(), session: sessionFromEnv() })); break;
  case "approvers": cmdApprovers(); break;
  case "approvals": await cmdApprovals(); break;
  case "approve-web": await cmdApproveWeb(); break;
  case "record": cmdRecord(); break;
  case "away": cmdAway(); break;
  case "halt": await cmdHalt(); break;
  case "debt": process.exitCode = (await import("./degraded-debt.ts")).cmdDebt(argv.slice(1), { home: opengateHome(), actor: actorFromEnv(), session: sessionFromEnv(), cwd: process.cwd() }); break;
  case "repo-policy": process.exitCode = (await import("./repo-policy-pin.ts")).cmdRepoPolicy(argv.slice(1), { home: opengateHome(), cwd: process.cwd(), actor: actorFromEnv(), session: sessionFromEnv() }); break;
  case "repo": process.exitCode = (await import("./repo-profile.ts")).cmdRepo(argv.slice(1), { home: opengateHome(), cwd: process.cwd(), actor: actorFromEnv(), session: sessionFromEnv() }); break;
  case "lanes": process.exitCode = (await import("./lanes-report.ts")).cmdLanes(argv.slice(1), { cwd: process.cwd() }); break;
  case "scope": process.exitCode = (await import("./scope-cmd.ts")).cmdScope(argv.slice(1), { home: opengateHome(), actor: actorFromEnv(), session: sessionFromEnv(), cwd: process.cwd() }); break;
  case "gated": { const rc = await (await import("./gated-cmd.ts")).cmdGated(argv.slice(1)); if (rc >= 0) process.exitCode = rc; break; }
  case "resume": cmdResume(); break;
  case "setup": await withPolicyReceipts(() => cmdSetup()); break;
  case "tour": {
    // Read-only for the operator: runs in a temp OPENGATE_HOME of its own (tour.ts), then deletes it.
    const { runTour } = await import("./tour.ts");
    const r = runTour({ cli: process.argv[1]!, nodeArgs: process.execArgv, pause: !!process.stdin.isTTY && !has("yes") });
    if (!r.ok) process.exitCode = 1;
    break;
  }
  case "update": process.exitCode = await runUpdate(argv.slice(1), defaultUpdateDeps()); break;
  case "checkpoint": cmdCheckpoint(); break;
  case "permission": await cmdPermission(); break;
  case "approve": cmdApproveDeny("approve"); break;
  case "grants": cmdGrants(); break;
  case "revoke": cmdRevoke(); break;
  case "trust": {
    // "Her şeye onay" (trust-cmd.ts): `trust all` is the operator's terminal only; `off` only tightens; `status` only reads.
    const ledger = new Ledger();
    try { process.exitCode = (await import("./trust-cmd.ts")).cmdTrust(argv.slice(1), { ledger, policy: loadPolicy(), home: opengateHome(), out: (s) => console.log(s), err: (s) => console.error(s) }); } finally { ledger.close(); }
    break;
  }
  case "job": {
    // Job leases (job-lease.ts): one worker owns one job at a time. An ownership record, not authority — the gate does not read it.
    const ledger = new Ledger();
    try {
      // Only the HOME policy file decides separation of duties; a project file cannot switch it off.
      const homePolicy = loadPolicyFile(policyPath());
      process.exitCode = (await import("./job-lease-cmd.ts")).cmdJob(argv.slice(1), { ledger, ...(homePolicy?.approvals ? { policy: { approvals: homePolicy.approvals } } : {}), sessionId: sessionFromEnv() ?? "manual", out: (s) => console.log(s), err: (s) => console.error(s) });
    } finally { ledger.close(); }
    break;
  }
  case "mode": {
    // The operating mode (mode.ts): `incident` suspends blanket/trust-all approvals and refuses remote model calls; `normal` is the operator's terminal only.
    const ledger = new Ledger();
    try {
      // A test run never sends: the Telegram settings lookup falls back to the operator's real env files.
      const notify = process.env.NODE_TEST_CONTEXT ? undefined : async (text: string) => (await import("./lease-notify.ts")).notifyLease(text);
      process.exitCode = await (await import("./mode-cmd.ts")).cmdMode(argv.slice(1), { ledger, sessionId: sessionFromEnv() ?? "manual", cwd: process.cwd(), ...(notify ? { notify } : {}), out: (s) => console.log(s), err: (s) => console.error(s) });
    } finally { ledger.close(); }
    break;
  }
  case "deny": cmdApproveDeny("deny"); break;
  case "secret": await cmdSecret(); break;
  case "budget": cmdBudget(); break;
  case "judge": await cmdJudge(); break;
  case "skill-value": cmdSkillValue(); break;
  case "forge": await cmdForge(); break;
  case "friction": cmdFriction(); break;
  case "immunity": await cmdImmunity(); break;
  case "coach": cmdCoach(); break;
  case "continuity": cmdContinuity(); break;
  case "report": cmdReport(); break;
  case "ack": cmdAck(); break;
  case "todo": if (has("plan")) await cmdTodoPlan(); else if (has("run")) await cmdTodoRun(); else cmdTodo(); break;
  case "workflow": cmdWorkflow(); break;
  case "fleet": await cmdFleet(); break;
  case "goal": cmdGoal(); break;
  case "agent": cmdAgent(); break;
  case "note": cmdNote(); break;
  case "notes": cmdNotes(); break;
  case "closeout": await cmdCloseout(); break;
  case "distill": await cmdDistill(); break;
  case "recall": await cmdRecall(); break;
  case "embed": await cmdEmbed(); break;
  case "context": if (flag("task") !== undefined) process.exitCode = await runContextTask(argv.slice(1), { sessionId: flag("session") ?? sessionFromEnv() ?? "manual", cwd: process.cwd() }); else cmdContext(); break;
  case "skills": process.exitCode = runSkills(argv.slice(1), { sessionId: flag("session") ?? sessionFromEnv() ?? "manual", cwd: process.cwd() }); break;
  case "search": await cmdSearch(); break;
  case "fact": cmdFact(); break;
  case "why": cmdWhy(); break;
  case "history": cmdHistory(); break;
  case "doc": cmdDoc(); break;
  case "redact": await cmdRedact(); break;
  case "decide": cmdDecide(); break;
  case "brief": process.exitCode = await (await import("./brief-cmd.ts")).cmdBrief(argv.slice(1), { actor: actorFromEnv(), session: sessionFromEnv() }); break;
  case "mcp": await cmdMcp(); break;
  case "mcp-proxy": await cmdMcpProxy(); break;
  case "connect": await withPolicyReceipts(() => cmdConnect()); break;
  case "acp-proxy": await cmdAcpProxy(); break;
  case "managed-agent": await cmdManagedAgent(); break;
  case "session-hint": await cmdSessionHint(); break;
  case "export": cmdExport(); break;
  case "import-bundle": await cmdImportBundle(); break;
  case "team": if (argv[1] === "hub") process.exitCode = await (await import("./team-hub-cli.ts")).runTeamHubCommand(argv.slice(2)); else if (argv[1] === "hubs") process.exitCode = await (await import("./team-hubs.ts")).runTeamHubsCommand(argv.slice(2)); else cmdTeam(); break;
  case "devices": await cmdDevices(); break;
  case "sync": await withPolicyReceipts(() => cmdSync()); break;
  case "hub": process.exitCode = await (await import("./sync-hub-serve.ts")).runHubCommand(argv.slice(1)); break;
  case "dataset": cmdDataset(); break;
  case "egress": {
    // Read-only: where model calls went and how much, from ModelCall receipts (egress-report.ts). No content exists to show.
    const raw = flag("days");
    const days = raw === undefined ? 7 : Number(raw);
    if (argv[1] !== "report" || !Number.isFinite(days) || days < 1) {
      console.error("Usage: opengate egress report [--days 7] [--json]   (hosts, calls, bytes, files and cost of model calls, from receipts; never content)");
      process.exitCode = 2;
      break;
    }
    const { egressReport, renderEgress } = await import("./egress-report.ts");
    const ledger = new Ledger();
    try {
      const r = egressReport(ledger, { days });
      console.log(has("json") ? JSON.stringify(r, null, 2) : renderEgress(r));
    } finally { ledger.close(); }
    break;
  }
  case "asks": {
    // Read-only: which approved asks were answered at once or were repeats (needless-asks.ts). Suggests; writes nothing.
    const num = (name: string, fallback: number): number | null => { const v = flag(name); if (v === undefined) return fallback; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
    const days = num("days", 7), quick = num("quick", 10), limit = num("limit", 10);
    if (!has("needless") || days === null || quick === null || limit === null) {
      console.error("Usage: opengate asks --needless [--days 7] [--quick 10] [--limit 10] [--json]   (approved within --quick seconds, or a repeat of an approved call; suggests a narrow timed allow, writes nothing)");
      process.exitCode = 2;
      break;
    }
    const { needlessAsks, renderNeedless } = await import("./needless-asks.ts");
    const ledger = new Ledger();
    try {
      const r = needlessAsks(ledger, { days, quickSeconds: quick, limit });
      console.log(has("json") ? JSON.stringify(r, null, 2) : renderNeedless(r));
    } finally { ledger.close(); }
    break;
  }
  case "morning": {
    // One screen from the ledger (morning.ts). Read-only unless --send, which posts the same text to the approval Telegram chats.
    const hoursRaw = flag("hours");
    const hours = hoursRaw === undefined ? 12 : Number(hoursRaw);
    if (!Number.isFinite(hours) || hours < 1) {
      console.error("Usage: opengate morning [--hours 12] [--json] [--no-doctor] [--send]   (--send posts the text to your approval Telegram chats; without it nothing leaves this machine)");
      process.exitCode = 2;
      break;
    }
    // A test run never sends: the settings lookup falls back to the operator's real env files.
    if (has("send") && process.env.NODE_TEST_CONTEXT) { console.error("opengate morning --send: refused inside a test run — nothing was sent"); process.exitCode = 2; break; }
    const { morning, renderMorning } = await import("./morning.ts");
    let checks: Check[] | null = null;
    if (!has("no-doctor")) { try { checks = await doctorChecks({ offline: true }); } catch { checks = null; } }
    const ledger = new Ledger();
    try {
      // The pace line from the snapshots on file (pace-cmd.ts): read-only, absent while pace is off.
      let pace: string | null = null;
      try { const line = (await import("./pace-cmd.ts")).paceStatusLine(opengateHome()); pace = line === "pace: off" ? null : line.replace(/^pace: /, ""); } catch { pace = null; }
      const m = morning(ledger, { hours, checks, backupDir: join(opengateHome(), "backups"), pace });
      const text = renderMorning(m);
      console.log(has("json") ? JSON.stringify(m, null, 2) : text);
      if (has("send")) {
        const { notifyLease } = await import("./lease-notify.ts");
        const r = await notifyLease(text);
        try { ledger.append({ agent: "opengate", sessionId: sessionFromEnv() ?? "manual", eventType: "MorningSent", payload: { hours: m.hours, chats: r.sent, detail: redact(r.detail).slice(0, 120) } }); } catch { /* the message went (or did not); its receipt could not be written */ }
        console.error(r.sent ? `Sent to ${r.sent} Telegram chat(s).` : `Not sent: ${r.detail}`);
        if (!r.sent) process.exitCode = 1;
      }
    } finally { ledger.close(); }
    break;
  }
  case "digest": {
    const ledger = new Ledger();
    try {
      const d = digestOf(ledger, { hours: Number(flag("hours") ?? 24) || 24 });
      console.log(has("json") ? JSON.stringify(d, null, 2) : renderDigest(d));
    } finally { ledger.close(); }
    break;
  }
  case "telegram": {
    // Each operator connects their own bot (operator decision 26.09).
    if (argv[1] === "chat") { await cmdTelegramChat(); break; }
    if (argv[1] === "service") { cmdTelegramService(); break; }
    if (argv[1] === "check") { await cmdTelegramCheck(); break; }
    if (argv[1] === "fix-env") { cmdTelegramFixEnv(); break; }
    if (argv[1] === "reconcile") { await cmdTelegramReconcile(); break; }
    if (argv[1] !== "setup") { console.log("Usage: opengate telegram setup | check | fix-env [--file f] [--apply] | reconcile [--at <epoch-ms>] | chat [--once] | service install|remove|status"); break; }
    // Hidden at a terminal (tty.ts): an echoed token ends up in whatever the screen is copied into.
    const token = await readSecret("Paste your bot token from @BotFather and press Enter (it will not be shown): ");
    const ledger = new Ledger();
    try {
      const r = await setupTelegram(token, { store: (name, value) => { vaultSet(name, value); } }, ledger);
      if (r.ok) console.log(`Connected: @${r.bot} → ${r.chatName}. Both values are in your keychain (vault:OPENGATE_TG_TOKEN, vault:OPENGATE_TG_CHAT). Gate asks from auto mode now reach this chat; at the keyboard the harness still asks.`);
      else { console.error(r.why); process.exitCode = 1; }
    } finally { ledger.close(); }
    break;
  }
  case "verify": await cmdVerify(); break;
  case "anchor": cmdAnchor(); break;
  case "compliance": cmdCompliance(); break;
  case "scan": cmdScan(); break;
  case "backup": await cmdBackup(); break;
  case "restore": await cmdRestore(); break;
  case "measure": cmdMeasure(); break;
  case "statusline": process.exitCode = await (await import("./statusline.ts")).cmdStatusline(argv.slice(1)); break; // cli.ts answers it first, without loading this file
  case "stats": cmdStats(); break;
  case "path": console.log(defaultDbPath()); break;
  case "help": case "--help": case "-h": console.log(HELP); break;
  case "--version": case "-v": case "version": console.log(packageVersion()); break;
  default:
    // A typo must not look like success (cold-read 19.09: an unknown command
    // reprinted the whole help and exited 0).
    console.error(`Unknown command '${redact(cmd)}'. Run \`opengate help\` for the list.`);
    process.exitCode = 1;
}
} catch (err) {
  console.error(redact(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
}
// After the command's own output: one line on stderr, interactive commands only, cache read only.
try {
  const notice = cliNotice(cmd, argv, { isTTY: !!process.stderr.isTTY, current: currentVersion() });
  if (notice) console.error(notice);
  if (process.stderr.isTTY && !MACHINE_COMMANDS.has(cmd)) spawnRefresh();
} catch { /* a courtesy line never costs the command */ }
