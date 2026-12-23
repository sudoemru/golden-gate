import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wireHermes } from "./adapters.ts";
import { Ledger } from "./ledger.ts";
import {
  PROBE_ALLOW, PROBE_DENY, cmdVerifyHarness, codexMcpRegistered, hermesMcpRegistered, liveEvidence, ourHandlers, probeEnv,
  renderVerify, verifyHarness, type ProbeRunner, type Verifiable, type VerifyResult,
} from "./verify-harness.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
const posix = process.platform !== "win32";

/** A throwaway user home, removed when the test ends. */
function tmpHome(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "og-vh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The "installed binary" of a fixture home: one executable named `opengate` that runs THIS checkout's CLI, so the
 * registration names a real command line and the probe is a real gate process.
 */
function fakeBin(home: string): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const loader = join(dir, "opengate-cli.mjs");
  writeFileSync(loader, `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`);
  const bin = join(dir, "opengate");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${loader}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const hooksJson = (gate: string[], hook: string[], exec: boolean): string => {
  const handler = (argv: string[]) => (exec ? { type: "command", command: argv[0], args: argv.slice(1) } : { type: "command", command: argv.join(" ") });
  return JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/usr/bin/true" }] }, { matcher: "*", hooks: [handler(gate)] }],
      PostToolUse: [{ matcher: "*", hooks: [handler(hook)] }],
    },
  }, null, 2);
};

function fixture(harness: Verifiable, home: string, bin = fakeBin(home)): void {
  if (harness === "claude-code") {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), hooksJson([bin, "gate"], [bin, "hook", "--hint"], true));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { opengate: { command: bin, args: ["mcp"] } } }));
  } else if (harness === "codex") {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "hooks.json"), hooksJson([bin, "gate", "--harness", "codex"], [bin, "hook", "--harness", "codex"], false));
    writeFileSync(join(home, ".codex", "config.toml"), `model = "x"\n\n[hooks.state."k"]\ntrusted_hash = "sha256:00"\n\n[mcp_servers.opengate]\ncommand = "${bin}"\nargs = ["mcp"]\n`);
    // Trust recorded after the hooks were written, as after `/hooks`.
    const later = new Date(Date.now() + 5000);
    utimesSync(join(home, ".codex", "config.toml"), later, later);
  } else {
    const dir = join(home, ".hermes", "plugins", "opengate");
    mkdirSync(dir, { recursive: true });
    const w = wireHermes(bin);
    writeFileSync(join(dir, "__init__.py"), w.module);
    writeFileSync(join(dir, "plugin.yaml"), w.manifest);
    writeFileSync(join(home, ".hermes", "config.yaml"), "model: x\nplugins:\n  enabled:\n    - opengate\nmcp_servers:\n  other:\n    command: x\n  opengate:\n    command: opengate\n    args: [mcp]\n");
  }
}

/** Every file under a directory with its content hash: the "nothing was written" assertion. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

/** A ledger outside the fixture home holding gate receipts for the evidence check. */
function ledgerWith(t: { after: (fn: () => void) => void }, agents: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "og-vh-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path, {});
  try {
    for (const agent of agents) ledger.append({ agent, sessionId: "s1", eventType: "GateDecision", toolName: "Bash", cwd: "/x", payload: { decision: "allow" } });
    ledger.append({ agent: "someone-else", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: {} });
  } finally {
    ledger.close();
  }
  return path;
}

const status = (r: VerifyResult, name: string): string | undefined => r.checks.find((c) => c.name === name)?.status;
const fakeRun = (answers: Array<{ status: number; stdout?: string; stderr?: string }>, seen: Array<{ argv: string[]; stdin: string; env: Record<string, string> }> = []): ProbeRunner =>
  (argv, stdin, env) => {
    seen.push({ argv, stdin, env });
    const a = answers[seen.length - 1]!;
    return { status: a.status, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  };

const DENY_JSON = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "opengate: Formats a filesystem" } });

// ── the real round trip: each harness's registered command line, run as a real gate process ────────────────────

for (const harness of ["claude-code", "codex", "hermes"] as const) {
  test(`verify-harness ${harness}: a wired fixture home passes with a real gate process, and nothing in it is written`, { skip: posix ? false : "the fixture binary is a POSIX shell script" }, (t) => {
    const home = tmpHome(t);
    fixture(harness, home);
    const ledgerPath = ledgerWith(t, [harness]);
    const before = snapshot(home);
    const ledgerBefore = createHash("sha256").update(readFileSync(ledgerPath)).digest("hex");
    const scratch = mkdtempSync(join(tmpdir(), "og-vh-probe-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));

    const r = verifyHarness({ harness, home, ledgerPath, tmp: scratch });

    assert.equal(r.verdict, "PASS", renderVerify(r));
    assert.deepEqual(r.checks.filter((c) => c.status !== "pass"), [], renderVerify(r));
    assert.equal(r.probe.ran, true);
    for (const name of ["gate hook registered", "recorder hook registered", "gate entry point exists", "mcp server registered", "synthetic call allowed", "synthetic refusal blocks", "decisions leave receipts", "seen live"]) {
      assert.equal(status(r, name), "pass", `${name}\n${renderVerify(r)}`);
    }
    assert.ok(r.gateCommand?.includes("gate"));
    if (harness !== "claude-code") assert.deepEqual(r.gateCommand?.slice(-2), ["--harness", harness]);
    // Read-only against the harness's files and the real ledger; the throwaway probe home is gone.
    assert.deepEqual(snapshot(home), before);
    assert.equal(createHash("sha256").update(readFileSync(ledgerPath)).digest("hex"), ledgerBefore);
    assert.deepEqual(readdirSync(scratch), []);
  });
}

test("verify-harness: the CLI prints JSON and exits 1 on a home where the harness is not installed", (t) => {
  const home = tmpHome(t);
  const out: string[] = [];
  const code = cmdVerifyHarness(["codex", "--json", "--home", home], (l) => out.push(l), () => {});
  assert.equal(code, 1);
  const r = JSON.parse(out.join("\n")) as VerifyResult;
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.harness, "codex");
  assert.equal(r.checks[0]!.name, "harness installed");
  assert.match(r.checks[0]!.fix ?? "", /opengate init --harness codex/);
  assert.equal(r.probe.ran, false);
  assert.deepEqual(readdirSync(home), []);
});

test("verify-harness: usage errors exit 2 and name the three harnesses", () => {
  const err: string[] = [];
  assert.equal(cmdVerifyHarness([], () => {}, (l) => err.push(l)), 2);
  assert.match(err.join("\n"), /claude-code\|codex\|hermes/);
  assert.equal(cmdVerifyHarness(["cursor"], () => {}, (l) => err.push(l)), 2);
  assert.match(err.at(-1)!, /'cursor' is not a harness this command can verify/);
  assert.equal(cmdVerifyHarness(["codex", "--days", "0"], () => {}, () => {}), 2);
  assert.equal(cmdVerifyHarness(["codex", "--fix"], () => {}, () => {}), 2);
  const out: string[] = [];
  assert.equal(cmdVerifyHarness(["--help"], (l) => out.push(l), () => {}), 0);
  assert.match(out.join("\n"), /Exit 0 = PASS, 1 = FAIL/);
});

// ── registration failures, each with its fix (no process started: an injected runner) ───────────────────────────

const always = (): boolean => true;

test("verify-harness claude-code: no gate hook fails with the init fix and runs no probe", (t) => {
  const home = tmpHome(t);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "/opt/opengate hook" }] }] } }));
  const seen: Array<{ argv: string[]; stdin: string; env: Record<string, string> }> = [];
  const r = verifyHarness({ harness: "claude-code", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([], seen) });
  assert.equal(r.verdict, "FAIL");
  assert.equal(status(r, "gate hook registered"), "fail");
  assert.equal(r.checks.find((c) => c.name === "gate hook registered")!.fix, "opengate init --harness claude-code");
  assert.equal(status(r, "recorder hook registered"), "pass");
  assert.equal(status(r, "synthetic decision"), "skip");
  assert.equal(status(r, "mcp server registered"), "warn");
  assert.equal(seen.length, 0);
});

test("verify-harness claude-code: someone else's PreToolUse hook that merely ends in `gate` is not ours", () => {
  const cfg = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "/usr/local/bin/other-tool gate" }, { type: "command", command: "gate" }] }] } };
  assert.deepEqual(ourHandlers(cfg, "PreToolUse", "gate"), []);
  const dev = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "/usr/bin/node", args: ["/src/og-int/dist/cli.js", "gate"] }] }] } };
  assert.deepEqual(ourHandlers(dev, "PreToolUse", "gate"), [["/usr/bin/node", "/src/og-int/dist/cli.js", "gate"]]);
  assert.deepEqual(ourHandlers(null, "PreToolUse", "gate"), []);
  assert.deepEqual(ourHandlers({ hooks: { PreToolUse: "x" } }, "PreToolUse", "gate"), []);
});

test("verify-harness claude-code: a dead entry point fails and is not run", (t) => {
  const home = tmpHome(t);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), hooksJson(["/gone/opengate", "gate"], ["/gone/opengate", "hook"], false));
  const seen: Array<{ argv: string[]; stdin: string; env: Record<string, string> }> = [];
  const r = verifyHarness({ harness: "claude-code", home, ledgerPath: join(home, "none.db"), run: fakeRun([], seen) });
  assert.equal(status(r, "gate entry point exists"), "fail");
  assert.match(r.checks.find((c) => c.name === "gate entry point exists")!.detail, /\/gone\/opengate/);
  assert.equal(status(r, "synthetic decision"), "skip");
  assert.equal(seen.length, 0);
  assert.equal(r.verdict, "FAIL");
});

test("verify-harness codex: a gate hook without --harness codex, and hooks never trusted, both fail", (t) => {
  const home = tmpHome(t);
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "hooks.json"), hooksJson(["/opt/opengate", "gate"], ["/opt/opengate", "hook", "--harness", "codex"], false));
  const r = verifyHarness({ harness: "codex", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([]) });
  assert.equal(status(r, "gate hook registered"), "fail");
  assert.match(r.checks.find((c) => c.name === "gate hook registered")!.detail, /--harness codex/);
  assert.equal(status(r, "hooks trusted"), "fail");
  assert.match(r.checks.find((c) => c.name === "hooks trusted")!.fix ?? "", /\/hooks/);
  assert.equal(status(r, "mcp server registered"), "warn");
  assert.equal(r.verdict, "FAIL");
});

test("verify-harness codex: hooks.json rewritten after trust was recorded is a warning, not a pass", (t) => {
  const home = tmpHome(t);
  fixture("codex", home, "/opt/opengate");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(home, ".codex", "hooks.json"), later, later);
  const r = verifyHarness({ harness: "codex", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([{ status: 0 }, { status: 2, stdout: DENY_JSON, stderr: "opengate: Formats a filesystem" }]) });
  assert.equal(status(r, "hooks trusted"), "warn");
  assert.equal(r.verdict, "PASS");
});

test("verify-harness hermes: a written but not enabled plugin fails with the manual step; missing files fail with init", (t) => {
  const home = tmpHome(t);
  fixture("hermes", home, "/opt/opengate");
  writeFileSync(join(home, ".hermes", "config.yaml"), "plugins:\n  disabled:\n    - opengate\n");
  const run = fakeRun([{ status: 0 }, { status: 2, stdout: "opengate: Formats a filesystem" }]);
  const r = verifyHarness({ harness: "hermes", home, ledgerPath: join(home, "none.db"), exists: always, run });
  assert.equal(status(r, "plugin enabled"), "fail");
  assert.match(r.checks.find((c) => c.name === "plugin enabled")!.fix ?? "", /plugins\.enabled/);
  assert.equal(status(r, "mcp server registered"), "warn");
  assert.equal(status(r, "synthetic refusal blocks"), "pass");
  assert.equal(r.verdict, "FAIL");

  rmSync(join(home, ".hermes", "plugins", "opengate", "plugin.yaml"));
  const r2 = verifyHarness({ harness: "hermes", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([]) });
  assert.equal(status(r2, "plugin files"), "fail");
  assert.equal(r2.checks.find((c) => c.name === "plugin files")!.fix, "opengate init --harness hermes");
});

test("verify-harness hermes: a plugin whose pre hook no longer calls the gate fails", (t) => {
  const home = tmpHome(t);
  fixture("hermes", home, "/opt/opengate");
  const path = join(home, ".hermes", "plugins", "opengate", "__init__.py");
  writeFileSync(path, readFileSync(path, "utf8").replace('[_resolve_bin(), "gate", "--harness", "hermes"]', '[_BIN, "path"]'));
  const r = verifyHarness({ harness: "hermes", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([]) });
  assert.equal(status(r, "gate hook registered"), "fail");
  assert.equal(status(r, "synthetic decision"), "skip");
});

// ── the synthetic decision's own failure modes ──────────────────────────────────────────────────────────────────

test("verify-harness: a gate that lets the refused call through fails `synthetic refusal blocks`", (t) => {
  const home = tmpHome(t);
  fixture("claude-code", home, "/opt/opengate");
  const seen: Array<{ argv: string[]; stdin: string; env: Record<string, string> }> = [];
  const r = verifyHarness({ harness: "claude-code", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([{ status: 0 }, { status: 0 }], seen) });
  assert.equal(status(r, "synthetic call allowed"), "pass");
  assert.equal(status(r, "synthetic refusal blocks"), "fail");
  assert.equal(status(r, "decisions leave receipts"), "skip");
  assert.equal(r.verdict, "FAIL");
  // The probe ran the registered command line, with the two documented calls on stdin.
  assert.deepEqual(seen.map((s) => s.argv), [["/opt/opengate", "gate"], ["/opt/opengate", "gate"]]);
  const calls = seen.map((s) => JSON.parse(s.stdin) as { hook_event_name: string; tool_name: string; tool_input: { command: string }; session_id: string });
  assert.deepEqual(calls.map((c) => c.tool_input.command), [PROBE_ALLOW, PROBE_DENY]);
  assert.ok(calls.every((c) => c.hook_event_name === "PreToolUse" && c.tool_name === "Bash" && c.session_id.startsWith("verify-harness-claude-code-")));
});

test("verify-harness: a gate that blocks the harmless call, or a block in the wrong wire shape, fails", (t) => {
  const home = tmpHome(t);
  fixture("codex", home, "/opt/opengate");
  const base = { harness: "codex" as const, home, ledgerPath: join(home, "none.db"), exists: always };
  const blocked = verifyHarness({ ...base, run: fakeRun([{ status: 2, stdout: DENY_JSON, stderr: "opengate: no" }, { status: 2, stdout: DENY_JSON, stderr: "opengate: no" }]) });
  assert.equal(status(blocked, "synthetic call allowed"), "fail");
  // Codex reports stderr: an exit 2 without it is not Codex's block shape.
  const silent = verifyHarness({ ...base, run: fakeRun([{ status: 0 }, { status: 2, stdout: DENY_JSON }]) });
  assert.equal(status(silent, "synthetic refusal blocks"), "fail");
  assert.match(silent.checks.find((c) => c.name === "synthetic refusal blocks")!.detail, /stderr/);
  // Hermes reads the first stdout line.
  const h = tmpHome(t);
  fixture("hermes", h, "/opt/opengate");
  const hermes = verifyHarness({ harness: "hermes", home: h, ledgerPath: join(h, "none.db"), exists: always, run: fakeRun([{ status: 0 }, { status: 2, stdout: DENY_JSON }]) });
  assert.equal(status(hermes, "synthetic refusal blocks"), "fail");
  // An exit 1 (crash) is not a block.
  const crash = verifyHarness({ ...base, run: fakeRun([{ status: 0 }, { status: 1, stderr: "Error: boom" }]) });
  assert.match(crash.checks.find((c) => c.name === "synthetic refusal blocks")!.detail, /exit 1, expected 2/);
});

test("verify-harness: the probe environment names a throwaway home and carries no Opengate variable of the caller", () => {
  const env = probeEnv({ PATH: "/bin", HOME: "/home/real", OPENGATE_HOME: "/home/real/.opengate", OPENGATE_TG_TOKEN: "t", OPENGATE_TG_CHAT: "c", OPENGATE_AGENT: "codex", OPENGATE_KEY: "k", UNSET: undefined }, "/tmp/probe");
  assert.deepEqual(env, { PATH: "/bin", HOME: "/tmp/probe", USERPROFILE: "/tmp/probe", OPENGATE_HOME: join("/tmp/probe", "opengate"), OPENGATE_NO_UPDATE_CHECK: "1" });
});

test("verify-harness: --no-probe starts nothing", (t) => {
  const home = tmpHome(t);
  fixture("claude-code", home, "/opt/opengate");
  const seen: Array<{ argv: string[]; stdin: string; env: Record<string, string> }> = [];
  const r = verifyHarness({ harness: "claude-code", home, ledgerPath: join(home, "none.db"), exists: always, noProbe: true, run: fakeRun([], seen) });
  assert.equal(seen.length, 0);
  assert.equal(status(r, "synthetic decision"), "skip");
  assert.equal(r.probe.ran, false);
  assert.equal(r.verdict, "PASS");
  assert.match(renderVerify(r), /No synthetic decision was run/);
});

// ── evidence ────────────────────────────────────────────────────────────────────────────────────────────────────

test("verify-harness: no receipt from the harness is a warning by default and a failure with --live", (t) => {
  const home = tmpHome(t);
  fixture("codex", home, "/opt/opengate");
  const ledgerPath = ledgerWith(t, ["hermes", "claude-code"]);
  const ok = [{ status: 0 }, { status: 2, stdout: DENY_JSON, stderr: "opengate: Formats a filesystem" }];
  const soft = verifyHarness({ harness: "codex", home, ledgerPath, exists: always, run: fakeRun(ok) });
  assert.equal(status(soft, "seen live"), "warn");
  assert.equal(soft.verdict, "PASS");
  const hard = verifyHarness({ harness: "codex", home, ledgerPath, exists: always, requireLive: true, run: fakeRun(ok) });
  assert.equal(status(hard, "seen live"), "fail");
  assert.equal(hard.verdict, "FAIL");
  assert.match(hard.checks.find((c) => c.name === "seen live")!.fix ?? "", /make one tool call in codex/);
  // No ledger at all: a skip, or a failure when evidence was demanded.
  assert.equal(status(verifyHarness({ harness: "codex", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun(ok) }), "seen live"), "skip");
});

test("verify-harness: evidence counts only this harness's gate receipts inside the window", (t) => {
  const ledgerPath = ledgerWith(t, ["codex", "codex", "hermes"]);
  const past = new Date(Date.now() - 3600_000).toISOString();
  assert.equal(liveEvidence(ledgerPath, "codex", past)!.count, 2);
  assert.equal(liveEvidence(ledgerPath, "hermes", past)!.count, 1);
  assert.equal(liveEvidence(ledgerPath, "claude-code", past)!.count, 0);
  assert.equal(liveEvidence(ledgerPath, "codex", new Date(Date.now() + 3600_000).toISOString())!.count, 0);
  assert.equal(liveEvidence(join(dirname(ledgerPath), "absent.db"), "codex", past), null);
  assert.ok(existsSync(ledgerPath));
});

// ── the two narrow config scans ─────────────────────────────────────────────────────────────────────────────────

test("verify-harness: MCP registration scans accept only a real opengate entry", () => {
  assert.equal(hermesMcpRegistered("mcp_servers:\n  opengate:\n    command: opengate\n"), true);
  assert.equal(hermesMcpRegistered("mcp_servers:\n  # opengate:\n  other:\n    opengate: nested\n"), false);
  assert.equal(hermesMcpRegistered("mcp_servers:\n  other:\n    command: x\nopengate:\n  x: 1\n"), false);
  assert.equal(hermesMcpRegistered("plugins:\n  enabled: [opengate]\n"), false);
  assert.equal(codexMcpRegistered('[mcp_servers.opengate]\ncommand = "opengate"\n'), true);
  assert.equal(codexMcpRegistered('[mcp_servers."opengate"]\n'), true);
  assert.equal(codexMcpRegistered('# [mcp_servers.opengate]\n[mcp_servers.opengate-old]\n'), false);
});

test("verify-harness: the text report marks every check and prints a fix only where one is needed", (t) => {
  const home = tmpHome(t);
  mkdirSync(join(home, ".codex"));
  const r = verifyHarness({ harness: "codex", home, ledgerPath: join(home, "none.db"), exists: always, run: fakeRun([]) });
  const text = renderVerify(r);
  assert.match(text, /^verify-harness codex — FAIL/);
  assert.match(text, /  PASS  harness installed/);
  assert.match(text, /  FAIL  hooks file: .*hooks\.json does not exist\n        fix: opengate init --harness codex/);
  assert.match(text, /\d+ passed · \d+ failed · \d+ warning\(s\) · \d+ skipped/);
});
