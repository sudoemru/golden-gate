/**
 * Distillation through the `claude` CLI the operator already has.
 *
 * This is the default path, and the reason is install friction rather than
 * quality. Every Claude Code user has `claude` on their PATH, already
 * authenticated. No API key to buy, no Ollama to pull, no model to choose. The
 * brain works on the first run for everybody, and each person's brain is built
 * by their own account — nothing routes through ours.
 *
 * The honest cost of that: unlike an API key, this DOES draw on the operator's
 * Claude Code quota — the same 5-hour and 7-day windows the brain exists to
 * protect. So the run is measured, reported in real numbers, and kept as cheap
 * as it can be (see FLAGS below). If it ever costs more than it saves, the
 * report says so; that is R-13 and it does not get softened.
 *
 * Set ANTHROPIC_API_KEY to move the cost off the subscription entirely.
 */
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Distiller } from "./distill.ts";

/**
 * Is the CLI reachable?
 *
 * PATH is scanned rather than shelled out to, because `opengate distill` is
 * meant to run from cron, where PATH is minimal and a shell that finds `claude`
 * interactively may not find it at all. Same lesson as the hook wiring, which
 * is why init writes absolute paths.
 */
/**
 * Where the CLI lives when PATH does not say. A scheduled run (cron, launchd)
 * gets a PATH of /usr/bin:/bin — measured 17.09 for node, and the same hole
 * would drop a nightly distillation from the operator's own CLI to the local
 * model without a word. These are the installer's own locations.
 */
const WELL_KNOWN_DIRS = (env: NodeJS.ProcessEnv): string[] => [
  // Windows sets USERPROFILE, usually not HOME; Claude's own installer puts claude.exe in %USERPROFILE%\.local\bin.
  ...[...new Set([env.HOME, env.USERPROFILE].filter((h): h is string => !!h))].map((h) => join(h, ".local", "bin")),
  "/opt/homebrew/bin",
  "/usr/local/bin",
];

export function findClaudeCli(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  // Windows: npm leaves an extension-less `claude` shell script beside the
  // runnable claude.cmd; only .exe/.cmd start there (measured 27.09 on a
  // friend's PC: init found nothing it could run and skipped the MCP step).
  const names = platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const dir of [...(env.PATH ?? "").split(delimiter), ...WELL_KNOWN_DIRS(env)]) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

/** Marks the subprocess so our own recorder skips it (see cli.ts cmdHook).
 *
 * Without this the brain records itself: every distillation run is a Claude
 * Code session, our hooks are installed globally, and the next run would distil
 * the noise of the last one. */
import { DISTILL_MARKER } from "./distill-marker.ts";
export { DISTILL_MARKER };

/**
 * Extraction from a fixed list of events. Cheap and strong enough; the failure
 * we are fixing is a 14B model inventing content, not a shortage of reasoning.
 */
export const DEFAULT_CLI_MODEL = "claude-haiku-4-5-20251001";

/**
 * Measured on this machine, one trivial prompt:
 *   no flags        28,368 input tokens   $0.0236
 *   --tools ""       5,302 input tokens   $0.0114
 * The default harness ships tool definitions we cannot use — `--tools ""` is
 * worth 81% of the bill. `--bare` looks like it should help and must NOT be
 * used: it skips settings loading, which includes credentials, and the run
 * fails with "Not logged in".
 */
const FLAGS = (model: string, budgetUsd: number) => [
  "-p",
  "--model", model,
  "--output-format", "json",
  "--tools", "",
  "--strict-mcp-config",
  // Measured on a real run: 91-98% of output tokens were thinking tokens, and
  // output is the expensive half. This is extraction from a fixed list, not a
  // problem to reason about. Worth ~20% of output on its own.
  "--effort", "low",
  // A hard stop on the operator's own quota. A runaway distillation — a prompt
  // that loops, a ledger far bigger than expected — must not be able to empty
  // the 5-hour window the brain exists to protect.
  "--max-budget-usd", String(budgetUsd),
  "--system-prompt", "You extract durable facts from logs and reply with JSON only.",
];

export type CliUsage = { inputTokens: number; outputTokens: number; costUsd: number };
export type MeteredCliDistiller = Distiller & {
  readonly model: string;
  readonly kind: "claude-cli";
  usage: CliUsage;
};

/** Per-call ceiling. A batch that wants more than this is a bug, not a big job. */
export const CALL_BUDGET_USD = 0.5;

type Runner = (args: string[], stdin: string, timeoutMs: number) => Promise<string>;

const run: Runner = (args, stdin, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      findClaudeCli() ?? "claude",
      args,
      // A 24 KB batch can produce a long reply; the default 1 MB buffer is
      // ample, but the timeout is not optional — a hung child would hang the
      // whole run with no way to tell why.
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, [DISTILL_MARKER]: "1" } },
      (err, stdout, stderr) => {
        // A non-zero exit with a JSON body on stdout is the CLI telling us why
        // (`is_error: true`, e.g. an expired OAuth session — measured 17.09).
        // Hand that body to the parser so the reason reaches the operator
        // instead of a bare "Command failed" followed by our own prompt.
        if (err && stdout.trim().startsWith("{")) return resolve(stdout);
        if (err) return reject(new Error(describeCliFailure(err, stderr)));
        resolve(stdout);
      },
    );
    child.stdin?.end(stdin);
  });

/**
 * What to say when the CLI died without a JSON body. Never `err.message`:
 * execFile's message is "Command failed: <the whole argv>", and our argv
 * carries the system prompt — measured 23.09, the nightly log held 4 KB of
 * our own prompt and not one word about why (the machine had been asleep).
 */
export function describeCliFailure(err: { code?: number | string | null; signal?: string | null; killed?: boolean }, stderr: string): string {
  const how = err.killed || err.signal
    ? `killed by ${err.signal ?? "timeout"}`
    : err.code === "ENOENT" ? "not found on PATH" : `exited ${err.code ?? "with an error"}`;
  const said = stderr.trim().replace(/\s+/g, " ").slice(0, 200);
  return `claude CLI ${how}${said ? ` — ${said}` : " — no output (no network, or the machine was asleep?)"}`;
}

/** Null when the CLI is not installed, so the caller can fall back quietly. */
export function claudeCliDistiller(
  env: NodeJS.ProcessEnv = process.env,
  runner: Runner = run,
  timeoutMs = 120_000,
): MeteredCliDistiller {
  const model = env.OPENGATE_MODEL?.trim() || DEFAULT_CLI_MODEL;
  const usage: CliUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

  const call = async (system: string, user: string): Promise<string | null> => {
    // One process per batch, so the system prompt is passed as a flag and the
    // batch itself over stdin — a 24 KB batch is close enough to argv limits
    // on some platforms that relying on them would be a latent bug.
    const args = FLAGS(model, CALL_BUDGET_USD);
    args[args.length - 1] = system;
    const stdout = await runner(args, user, timeoutMs);

    let json: {
      result?: string;
      is_error?: boolean;
      total_cost_usd?: number;
      usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
    };
    try {
      json = JSON.parse(stdout);
    } catch {
      throw new Error(`claude CLI returned output we could not parse: ${stdout.slice(0, 200)}`);
    }

    const u = json.usage;
    // Every kind of input token was paid for, at different rates. The CLI's own
    // total_cost_usd already accounts for the rates, so the token count here is
    // for volume and the dollars come from the CLI.
    usage.inputTokens += (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
    usage.outputTokens += u?.output_tokens ?? 0;
    usage.costUsd += json.total_cost_usd ?? 0;

    // A logged-out CLI answers with prose and charges nothing. Treating that as
    // an empty batch would report "learned 0" with no reason, so it throws and
    // the reason reaches the report.
    if (json.is_error || (!json.total_cost_usd && /not logged in|\/login/i.test(json.result ?? ""))) {
      throw new Error(`claude CLI: ${json.result ?? "unknown error"}`);
    }
    return json.result ?? null;
  };

  return Object.assign(call, { model, kind: "claude-cli" as const, usage });
}
