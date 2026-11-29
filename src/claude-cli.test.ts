import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCliDistiller, describeCliFailure, findClaudeCli, DEFAULT_CLI_MODEL, DISTILL_MARKER, CALL_BUDGET_USD } from "./claude-cli.ts";
import { rmTree } from "./fs.testkit.ts";

const ok = (result: string, cost = 0.011, inTok = 5300, outTok = 150) =>
  JSON.stringify({
    result,
    total_cost_usd: cost,
    usage: { input_tokens: 10, cache_creation_input_tokens: inTok - 10, cache_read_input_tokens: 0, output_tokens: outTok },
  });

test("an empty PATH finds nothing rather than throwing", () => {
  assert.equal(findClaudeCli({ PATH: "" } as NodeJS.ProcessEnv), null);
  assert.equal(findClaudeCli({} as NodeJS.ProcessEnv), null);
});

test("the flags keep the harness out of the bill", async () => {
  // Measured: the default harness costs 28,368 input tokens for a trivial
  // prompt and --tools "" brings it to 5,302. This assertion is the only thing
  // standing between us and quietly paying that 5x again.
  let args: string[] = [];
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async (a) => { args = a; return ok("[]"); });
  await d("SYS", "USER");
  assert.ok(args.includes("--tools") && args[args.indexOf("--tools") + 1] === "");
  assert.ok(args.includes("--strict-mcp-config"));
  // --bare would look right here and breaks authentication.
  assert.ok(!args.includes("--bare"));
  assert.equal(args[args.indexOf("--model") + 1], DEFAULT_CLI_MODEL);
  assert.equal(args.at(-1), "SYS");
});

test("the batch goes over stdin, not argv", async () => {
  let stdin = "";
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async (a, s) => { stdin = s; return ok("[]"); });
  await d("SYS", "a 24kb batch");
  assert.equal(stdin, "a 24kb batch");
});

test("real usage and the CLI's own dollar figure accumulate", async () => {
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async () => ok("[]", 0.011, 5300, 150));
  await d("s", "u");
  await d("s", "u");
  assert.equal(d.usage.inputTokens, 10600);
  assert.equal(d.usage.outputTokens, 300);
  assert.equal(Math.round(d.usage.costUsd * 1000) / 1000, 0.022);
});

test("a logged-out CLI is an error with its reason, not an empty answer", async () => {
  // It answers with prose and charges $0. Silently treating that as "nothing to
  // learn" would report learned 0 with nowhere to look.
  const raw = JSON.stringify({ result: "Not logged in · Please run /login", total_cost_usd: 0, usage: {} });
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async () => raw);
  await assert.rejects(() => d("s", "u"), /not logged in/i);
});

test("unparseable output throws with what it actually said", async () => {
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async () => "command not found: claude");
  await assert.rejects(() => d("s", "u"), /could not parse/);
});

test("an overridden model is used verbatim", async () => {
  let args: string[] = [];
  const d = claudeCliDistiller({ OPENGATE_MODEL: "claude-sonnet-5" } as NodeJS.ProcessEnv,
    async (a) => { args = a; return ok("[]"); });
  await d("s", "u");
  assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5");
});

test("the recursion marker has a stable name", () => {
  // cli.ts's recorder checks this exact string; a rename in one file only is a
  // brain that quietly distils its own distillation runs.
  assert.equal(DISTILL_MARKER, "OPENGATE_DISTILLING");
});

test("thinking is turned down and a per-call budget is set", async () => {
  // Measured on a real run: 91-98% of output tokens were thinking, on a
  // mechanical extraction task, at the $5/MTok end of the bill.
  let args: string[] = [];
  const d = claudeCliDistiller({} as NodeJS.ProcessEnv, async (a) => { args = a; return ok("[]"); });
  await d("SYS", "USER");
  assert.equal(args[args.indexOf("--effort") + 1], "low");
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], String(CALL_BUDGET_USD));
});

test("a scheduled run's bare PATH still finds the CLI in the installer's own directory", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "og-cli-"));
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  // On Windows only claude.exe/claude.cmd start, and PATH is `;`-separated (findClaudeCli).
  const bin = join(home, ".local", "bin", process.platform === "win32" ? "claude.cmd" : "claude");
  writeFileSync(bin, "#!/bin/sh\n"); chmodSync(bin, 0o755);
  const { delimiter } = await import("node:path");
  const PATH = ["/usr/bin", "/bin"].join(delimiter);
  assert.equal(findClaudeCli({ PATH, HOME: home, USERPROFILE: home }), bin);
  assert.equal(findClaudeCli({ PATH, HOME: join(home, "nowhere"), USERPROFILE: join(home, "nowhere") }), null);
  assert.equal(findClaudeCli({ PATH, USERPROFILE: home }), bin, "Windows: USERPROFILE, with no HOME set");
});

test("a CLI failure is described by its exit and its stderr, never by our own command line", () => {
  assert.equal(describeCliFailure({ code: 1 }, "Not logged in. Run claude login."), "claude CLI exited 1 — Not logged in. Run claude login.");
  assert.equal(describeCliFailure({ code: 1 }, ""), "claude CLI exited 1 — no output (no network, or the machine was asleep?)");
  assert.equal(describeCliFailure({ killed: true, signal: "SIGTERM" }, ""), "claude CLI killed by SIGTERM — no output (no network, or the machine was asleep?)");
  assert.equal(describeCliFailure({ code: "ENOENT" }, ""), "claude CLI not found on PATH — no output (no network, or the machine was asleep?)");
  assert.ok(!describeCliFailure({ code: 1 }, "x".repeat(500)).includes("x".repeat(201)), "stderr is clipped");
});

test("on Windows the runnable Claude Code is claude.exe or claude.cmd, never the extension-less npm shell shim", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { findClaudeCli } = await import("./claude-cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "og-claudebin-"));
  writeFileSync(join(dir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(dir, "claude.cmd"), "@echo off\n", { mode: 0o755 });
  assert.equal(findClaudeCli({ PATH: dir, HOME: dir, USERPROFILE: dir }, "win32"), join(dir, "claude.cmd"));
  assert.equal(findClaudeCli({ PATH: dir, HOME: dir }, "darwin"), join(dir, "claude"));
  rmTree(dir);
});
