import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Ledger } from "./ledger.ts";
import { doctor, duplicateHooksLine, duplicateHookSets, renderDoctor, type Check, type DoctorInput, type Runner } from "./doctor.ts";
import { indexPending } from "./search.ts";
import type { Harness, AcpEditor } from "./adapters.ts";
import { harnessByName } from "./adapters.ts";
import { DEFAULT_POLICY, type Policy, type Rule } from "./policy.ts";
import { ScheduleStore } from "./schedule.ts";
import type { ExecFn, VaultDeps } from "./vault.ts";
import { rmTree } from "./fs.testkit.ts";

const TAILS = ["hook", "session-hint", "closeout", "gate"] as const;

/** A fake keychain that reports "available" but never finds anything, with
 * its names-only index confined to this test's own temp dir — every
 * existing test here predates the vault (K2.2) and wants "not configured"
 * behaviour without a real `security`/`secret-tool` call or touching the
 * operator's actual ~/.opengate/vault-index.json. */
const missExec: ExecFn = () => { throw new Error("not found (fake vault, doctor.test.ts default)"); };
const fakeVault = (dir: string): VaultDeps => ({ platform: "darwin", hasBinary: () => true, exec: missExec, indexPath: join(dir, "vault-index.json") });

/**
 * A whole fake installation in a temp dir: a harness config, a binary that
 * exists, a ledger with one event, an MCP registration, a policy. Every test
 * starts from "all green" and breaks exactly one thing.
 */
function install() {
  const dir = mkdtempSync(join(tmpdir(), "og-doc-"));
  const bin = join(dir, "opengate");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);

  const settings = join(dir, "settings.json");
  const hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>> = {};
  const wire = (event: string, tail: string) => {
    (hooks[event] ??= []).push({ hooks: [{ type: "command", command: `${bin} ${tail}` }] });
  };
  wire("PostToolUse", "hook"); wire("SessionStart", "session-hint"); wire("Stop", "closeout"); wire("PreToolUse", "gate");
  writeFileSync(settings, JSON.stringify({ hooks }));

  const ledgerPath = join(dir, "ledger.db");
  const ledger = new Ledger(ledgerPath);
  ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { a: 1 } });
  ledger.close();

  const mcp = join(dir, "claude.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { opengate: { command: bin, args: ["mcp"] } } }));

  const harness: Harness = {
    name: "fake",
    configPath: () => settings,
    detect: () => true,
    capabilities: { record: true, gate: true },
  };
  const policy: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "rm" }, action: "ask" }] };

  const calls: string[][] = [];
  const runner: Runner = (argv) => { calls.push(argv); return { ok: true, detail: "exit 0" }; };

  // A fake, empty, confined keychain by default (see fakeVault): "backend
  // available, 0 names, nothing found" — so `vault`/`smtp` checks read as
  // "not configured" the way every pre-K2.2 test here expects, without a
  // real `security`/`secret-tool` call or the operator's real index file.
  const input: DoctorInput = { expectedTails: TAILS, ledgerPath, mcpConfigPath: mcp, policy, runner, harnesses: [harness], vault: fakeVault(dir) };
  return {
    dir, bin, settings, ledgerPath, mcp, hooks, input, calls,
    rewrite: () => writeFileSync(settings, JSON.stringify({ hooks })),
    cleanup: () => rmTree(dir),
  };
}

const failed = (checks: Check[]) => checks.filter((c) => !c.ok).map((c) => c.name);
const byName = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

test("a healthy installation passes every check", () => {
  const f = install();
  const checks = doctor(f.input);
  assert.deepEqual(failed(checks), [], JSON.stringify(checks, null, 1));
  assert.match(renderDoctor(checks), /Everything checks out/);
  f.cleanup();
});

test("judge doctor checks configured, key presence, reachability, remote disclosure, and project ignore", () => {
  const f = install();
  const home: Policy = { ...f.input.policy, judge: { provider: "jev", mode: "shadow", keyEnv: "JUDGE_KEY", timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"] } };
  const available = { name: "jev:test", local: false, available: () => true, ask: async () => ({ ok: false as const, why: "error" as const, ms: 0 }) };
  let checks = doctor({ ...f.input, policy: home, env: { JUDGE_KEY: "value-never-printed" }, judge: available });
  assert.equal(byName(checks, "judge configured").ok, true);
  assert.match(byName(checks, "judge key").detail, /JUDGE_KEY is set/);
  assert.equal(byName(checks, "judge provider reachable").ok, true);
  assert.match(byName(checks, "judge data boundary").detail, /command text leaves this machine, redacted/);
  assert.doesNotMatch(JSON.stringify(checks), /value-never-printed/);

  checks = doctor({ ...f.input, policy: home, env: {}, judge: { ...available, available: () => false } });
  assert.equal(byName(checks, "judge key").ok, false);
  assert.match(byName(checks, "judge key").detail, /missing — so jev is unavailable/);
  // One cause, one failing line: the unreachable provider is said on the key line, not as a second problem.
  assert.equal(checks.some((c) => c.name === "judge provider reachable"), false);
  // A key that IS set with a provider that still does not answer is its own failure.
  const keyed = doctor({ ...f.input, policy: home, env: { JUDGE_KEY: "value-never-printed" }, judge: { ...available, available: () => false } });
  assert.equal(byName(keyed, "judge key").ok, true);
  assert.equal(byName(keyed, "judge provider reachable").ok, false);

  const project: Policy = { ...f.input.policy, judge: { provider: "ollama", mode: "enforce", model: "test", timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"] } };
  checks = doctor({ ...f.input, projectPolicy: project });
  assert.equal(byName(checks, "project policy judge").ok, false);
  assert.match(byName(checks, "project policy judge").detail, /ignored/);
  f.cleanup();
});

// ── at-rest encryption ──────────────────────────────────────────────────────

test("encryption check reports absent when OPENGATE_KEY is unset", () => {
  const f = install();
  const checks = doctor({ ...f.input, env: {} });
  const c = byName(checks, "encryption");
  assert.equal(c.ok, true);
  assert.match(c.detail, /absent/);
  f.cleanup();
});

test("encryption check reports present, never the key value, when OPENGATE_KEY is valid", () => {
  const f = install();
  const key = "e5".repeat(32);
  const checks = doctor({ ...f.input, env: { OPENGATE_KEY: key } });
  const c = byName(checks, "encryption");
  assert.equal(c.ok, true);
  assert.match(c.detail, /present/);
  assert.doesNotMatch(JSON.stringify(checks), new RegExp(key));
  f.cleanup();
});

test("encryption check fails, by name, on a malformed OPENGATE_KEY — and never leaks it", () => {
  const f = install();
  const bad = "definitely-not-a-key";
  const checks = doctor({ ...f.input, env: { OPENGATE_KEY: bad } });
  const c = byName(checks, "encryption");
  assert.equal(c.ok, false);
  assert.match(c.detail, /malformed/);
  assert.ok(c.fix);
  assert.ok(failed(checks).includes("encryption"));
  assert.doesNotMatch(JSON.stringify(checks), new RegExp(bad));
  f.cleanup();
});

test("doctor reports search lag without treating it as a failure", () => {
  const f = install();
  let checks = doctor(f.input);
  const behind = byName(checks, "search index");
  assert.equal(behind.ok, true);
  assert.equal(behind.detail, "1 behind (runs on next search)");
  assert.match(renderDoctor(checks), /search index: 1 behind \(runs on next search\)/);

  const ledger = new Ledger(f.ledgerPath);
  indexPending(ledger.database);
  ledger.close();
  checks = doctor(f.input);
  assert.equal(byName(checks, "search index").detail, "0 behind (runs on next search)");
  f.cleanup();
});

test("doctor reports an unstarted mirror as a warning, not a failure", () => {
  const f = install();
  const mirror = byName(doctor(f.input), "mirror");
  assert.equal(mirror.ok, true);
  assert.equal(mirror.detail, "not started — opengate maintain");
  f.cleanup();
});

test("doctor reports how many events the mirror is behind", () => {
  const f = install();
  mkdirSync(join(f.dir, "mirror"));
  const ledger = new Ledger(f.ledgerPath);
  ledger.database.prepare("INSERT INTO mirror_state (kind, last_id, updated_at) VALUES ('events', 0, ?)").run(new Date().toISOString());
  ledger.close();
  const mirror = byName(doctor(f.input), "mirror");
  assert.equal(mirror.ok, true);
  assert.equal(mirror.detail, "1 behind");
  f.cleanup();
});

test("doctor distinguishes loaded, written-not-loaded, and missing schedule files", () => {
  const f = install();
  const loadedPath = join(f.dir, "loaded.plist");
  const stoppedPath = join(f.dir, "stopped.plist");
  writeFileSync(loadedPath, "plist");
  writeFileSync(stoppedPath, "plist");
  const ledger = new Ledger(f.ledgerPath);
  const schedules = new ScheduleStore(ledger);
  for (const [name, path] of [["loaded", loadedPath], ["stopped", stoppedPath], ["missing", join(f.dir, "missing.plist")]]) {
    schedules.add({ name: name!, spec: "hourly", argv: [f.bin, "maintain"], path: path!, sessionId: "manual" });
  }
  ledger.close();
  const runner: Runner = (args) => args[0] === "launchctl" && args.at(-1) === "com.opengate.loaded"
    ? { ok: true, detail: "listed" }
    : { ok: args[0] !== "launchctl", detail: "not loaded" };
  const checks = doctor({ ...f.input, runner, platform: "darwin" });
  assert.equal(byName(checks, "schedule:loaded").detail, "loaded · never ran yet");
  assert.equal(byName(checks, "schedule:loaded").ok, true);
  assert.equal(byName(checks, "schedule:stopped").detail, "written-not-loaded");
  assert.equal(byName(checks, "schedule:stopped").ok, false);
  assert.equal(byName(checks, "schedule:missing").detail, "missing file");
  assert.equal(byName(checks, "schedule:missing").ok, false);
  f.cleanup();
});

test("a broken search state cannot make doctor itself fail", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  ledger.database.exec("DROP TABLE search_state");
  ledger.close();
  assert.doesNotThrow(() => doctor(f.input));
  const c = byName(doctor(f.input), "search index");
  assert.equal(c.ok, true);
  assert.match(c.detail, /unavailable/);
  f.cleanup();
});

test("a hook that is only found is not enough — it has to have been RUN", () => {
  // The whole point. "Installed" and "working" are different states and this
  // project has been bitten by the gap four times.
  const f = install();
  doctor(f.input);
  assert.equal(f.calls.length, 1, "one distinct binary, run once");
  assert.deepEqual(f.calls[0], [f.bin, "path"]);
  f.cleanup();
});

test("a hook binary that fails to execute is reported, with its error", () => {
  const f = install();
  const checks = doctor({ ...f.input, runner: () => ({ ok: false, detail: "ENOENT" }) });
  const c = byName(checks, "harness:fake hook executes");
  assert.equal(c.ok, false);
  assert.match(c.detail, /ENOENT/);
  f.cleanup();
});

test("a missing hook is named, with the command that fixes it", () => {
  const f = install();
  delete f.hooks.PreToolUse;
  f.rewrite();
  const c = byName(doctor(f.input), "harness:fake hooks wired");
  assert.equal(c.ok, false);
  assert.match(c.detail, /missing: gate/);
  assert.match(c.fix!, /opengate init --harness fake/);
  f.cleanup();
});

test("a hook pointing at a path that no longer exists is a DEAD hook, and is not executed", () => {
  // The moved-checkout case: the operator's own tooling lost a weekly trigger
  // this way for four days. Worse than "not wired", because every tool call
  // pays for a hook that fails.
  const f = install();
  f.hooks.PreToolUse = [{ hooks: [{ type: "command", command: `${f.dir}/gone/opengate gate` }] }];
  f.rewrite();
  const checks = doctor(f.input);
  const dead = byName(checks, "harness:fake no dead hooks");
  assert.equal(dead.ok, false);
  assert.match(dead.detail, /1 hook\(s\) point at a path that does not exist/);
  // The dead one must not be run; only the live binary is. Both halves, or
  // [].every() passes a doctor that executed nothing at all.
  assert.equal(f.calls.length, 1, JSON.stringify(f.calls));
  assert.deepEqual(f.calls[0], [f.bin, "path"]);
  f.cleanup();
});

test("two Opengate hook sets side by side (dev build next to the install) are flagged, and the file is not touched", () => {
  const f = install();
  const dev = join(f.dir, "og-int", "opengate");
  mkdirSync(dirname(dev), { recursive: true });
  writeFileSync(dev, "#!/bin/sh\nexit 0\n");
  chmodSync(dev, 0o755);
  for (const [event, tail] of [["PostToolUse", "hook"], ["Stop", "closeout"], ["PreToolUse", "gate"]] as const) {
    f.hooks[event]!.push({ hooks: [{ type: "command", command: `${dev} ${tail}` }] });
  }
  f.rewrite();
  const before = readFileSync(f.settings, "utf8");
  const c = byName(doctor(f.input), "harness:fake no duplicate hook sets");
  assert.equal(c.ok, false);
  assert.match(c.detail, /2 different Opengate hook sets/);
  assert.ok(c.detail.includes(f.bin) && c.detail.includes(dev), c.detail);
  assert.match(c.fix!, /doctor does not edit .*delete these 3 entries/s);
  assert.equal(readFileSync(f.settings, "utf8"), before, "doctor must not edit the harness config");
  f.cleanup();
});

/** The layout measured on the owner's host (#358): ONE command string `node --flag <script> <tail>`, a dev checkout whose path has no "opengate" and no longer exists. */
function twoScriptLayout() {
  const f = install();
  const node = "/opt/node/bin/node --disable-warning=ExperimentalWarning";
  const devScript = "/nonexistent/work/og-int/dist/cli.js"; // adds no "opengate"/"open-gate" to the path
  const instDir = join(f.dir, "lib", "node_modules", "@sudoemru", "open-gate", "dist");
  mkdirSync(instDir, { recursive: true });
  const instScript = join(instDir, "cli.js");
  writeFileSync(instScript, "");
  const layout: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>> = {};
  const add = (event: string, script: string, tail: string, matcher?: string) =>
    (layout[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: `${node} ${script} ${tail}` }] });
  for (const script of [devScript, instScript]) {
    add("PostToolUse", script, "hook", "*"); add("SessionStart", script, "hook"); add("SessionStart", script, "session-hint");
    add("Stop", script, "hook"); add("Stop", script, "closeout"); add("PreToolUse", script, "gate", "*");
    add("PermissionRequest", script, "permission", "*");
  }
  writeFileSync(f.settings, JSON.stringify({ hooks: layout }));
  return { f, devScript, instScript };
}

test("#358: two script paths with the same subcommands are two sets, even when one path never says opengate", () => {
  const { f, devScript, instScript } = twoScriptLayout();
  const before = readFileSync(f.settings, "utf8");
  const c = byName(doctor(f.input), "harness:fake no duplicate hook sets");
  assert.equal(c.ok, false, c.detail);
  assert.match(c.detail, /2 different Opengate hook sets/);
  assert.ok(c.detail.includes(devScript) && c.detail.includes(instScript), c.detail);
  // the fix names every entry of the set to drop (7 of 14 here), keeps the one that exists on disk
  assert.match(c.fix!, /delete these 7 entries/);
  for (const line of ["PostToolUse", "SessionStart", "Stop", "PreToolUse", "PermissionRequest"]) assert.ok(c.fix!.includes(`${line}: `), line);
  assert.equal((c.fix!.match(/og-int\/dist\/cli\.js/g) ?? []).length, 7, "every dev-path entry is listed once");
  assert.ok(!c.fix!.split("\n").slice(1).some((l) => l.includes(instScript)), "the kept set is not listed for removal");
  assert.match(c.fix!, /doctor does not edit/);
  assert.equal(readFileSync(f.settings, "utf8"), before, "doctor must not edit the harness config");
  f.cleanup();
});

test("#358: a single set, or someone else's dist/cli.js, is not a duplicate", () => {
  const { f, devScript, instScript } = twoScriptLayout();
  // drop the dev set: one set left
  const cfg = JSON.parse(readFileSync(f.settings, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  for (const ev of Object.keys(cfg.hooks)) cfg.hooks[ev] = cfg.hooks[ev]!.filter((g) => !g.hooks[0]!.command.includes(devScript));
  assert.equal(duplicateHookSets(cfg, TAILS).sets.length, 1);
  // a foreign tool's dist/cli.js (readable package.json, other name) with a `hook` subcommand
  const other = join(f.dir, "other-tool", "dist");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "cli.js"), "");
  writeFileSync(join(f.dir, "other-tool", "package.json"), JSON.stringify({ name: "husky-like" }));
  cfg.hooks.PostToolUse!.push({ hooks: [{ command: `node ${join(other, "cli.js")} hook` }] });
  const d = duplicateHookSets(cfg, TAILS, instScript);
  assert.equal(d.sets.length, 1, JSON.stringify(d.sets));
  assert.deepEqual(d.remove, []);
  f.cleanup();
});

test("#358: the running CLI's set is the one kept; the repeated-only case lists no removals by set", () => {
  const { f, devScript, instScript } = twoScriptLayout();
  const cfg = JSON.parse(readFileSync(f.settings, "utf8"));
  assert.ok(duplicateHookSets(cfg, TAILS, instScript).keep!.includes(instScript));
  assert.ok(duplicateHookSets(cfg, TAILS, devScript).keep!.includes(devScript), "the entry hint wins over liveness");
  f.cleanup();
});

test("#358: `opengate update` gets a one-line hint only when a harness config has two sets", () => {
  const { f } = twoScriptLayout();
  const h: Harness = { name: "fake", configPath: () => f.settings, detect: () => true, homeDir: "~/x", capabilities: { record: true, gate: true } };
  const line = duplicateHooksLine([h], TAILS);
  assert.match(line ?? "", /duplicate Opengate hook sets \(fake: 7 entries of an older\/other set\)/);
  assert.ok(!line!.includes("\n"), "one line");
  writeFileSync(f.settings, JSON.stringify({ hooks: {} }));
  assert.equal(duplicateHooksLine([h], TAILS), null);
  f.cleanup();
});

test("the same hook wired twice for one event is flagged; a single set is ok", () => {
  const f = install();
  assert.equal(byName(doctor(f.input), "harness:fake no duplicate hook sets").ok, true);
  f.hooks.PreToolUse!.push({ hooks: [{ type: "command", command: `${f.bin} gate` }] });
  f.rewrite();
  const c = byName(doctor(f.input), "harness:fake no duplicate hook sets");
  assert.equal(c.ok, false);
  assert.match(c.detail, /more than once: PreToolUse → gate/);
  f.cleanup();
});

test("a config that is not JSON is reported rather than thrown on", () => {
  const f = install();
  writeFileSync(f.settings, "{ not json");
  const c = byName(doctor(f.input), "harness:fake config");
  assert.equal(c.ok, false);
  assert.match(c.detail, /not valid JSON/);
  f.cleanup();
});

test("no harness on the machine is a finding, not a crash", () => {
  const f = install();
  const checks = doctor({ ...f.input, harnesses: [] });
  assert.equal(byName(checks, "harness detected").ok, false);
  f.cleanup();
});

test("a missing ledger says how it gets created", () => {
  const f = install();
  const c = byName(doctor({ ...f.input, ledgerPath: join(f.dir, "nope.db") }), "ledger exists");
  assert.equal(c.ok, false);
  assert.match(c.fix!, /first event creates it/);
  f.cleanup();
});

// ── T-18: a public tunnel is a doctor warning for 24h ───────────────────────

test("doctor warns when a public tunnel was opened in the last 24h", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  ledger.append({
    agent: "opengate", sessionId: "s", eventType: "ServeStarted", cwd: null,
    payload: { bind: "127.0.0.1", public: true, token_set: true, url: "https://example.trycloudflare.com" },
  });
  ledger.close();
  const checks = doctor(f.input);
  const tunnel = byName(checks, "public tunnel");
  assert.equal(tunnel.ok, false);
  assert.match(tunnel.detail, /is it still needed\?/);
  assert.ok(failed(checks).includes("public tunnel"));
  f.cleanup();
});

test("doctor says nothing about a private serve start", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  ledger.append({
    agent: "opengate", sessionId: "s", eventType: "ServeStarted", cwd: null,
    payload: { bind: "127.0.0.1", public: false, token_set: true },
  });
  ledger.close();
  const checks = doctor(f.input);
  assert.equal(checks.some((c) => c.name === "public tunnel"), false);
  f.cleanup();
});

test("a tampered ledger fails the chain check and names the row", () => {
  const f = install();
  const l = new Ledger(f.ledgerPath);
  l.database.exec("UPDATE events SET payload = '{\"a\":2}' WHERE id = 1");
  l.close();
  const c = byName(doctor(f.input), "hash chain intact");
  assert.equal(c.ok, false);
  assert.match(c.detail, /broken at event 1/);
  f.cleanup();
});

test("an MCP registration pointing at a dead path is reported with the fix", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: { opengate: { command: `${f.dir}/gone/node`, args: [`${f.dir}/gone/cli.js`, "mcp"] } } }));
  const c = byName(doctor(f.input), "mcp registered");
  assert.equal(c.ok, false);
  assert.match(c.detail, /does not exist/);
  assert.match(c.fix!, /claude mcp remove opengate/);
  f.cleanup();
});

test("no MCP registration at all is reported", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: {} }));
  const c = byName(doctor(f.input), "mcp registered");
  assert.equal(c.ok, false);
  assert.match(c.detail, /no `opengate` server/);
  f.cleanup();
});

// ── MCP proxy (P4) ───────────────────────────────────────────────────────────

test("a policy.mcpUpstreams name that is actually proxied reports ok", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({
    mcpServers: { context7: { command: f.bin, args: ["mcp-proxy", "--upstream", "npx -y @upstash/context7-mcp", "--name", "context7"] } },
  }));
  const harness: Harness = { ...f.input.harnesses![0]!, mcpConfigPath: () => f.mcp };
  const policy: Policy = { ...f.input.policy, mcpUpstreams: { context7: ["npx", "-y", "@upstash/context7-mcp"] } };
  const c = byName(doctor({ ...f.input, harnesses: [harness], policy }), "mcp-proxy:fake:context7");
  assert.equal(c.ok, true);
  assert.equal(c.detail, "proxied; pins=0 pending=0 changed=0 added=0 missing=0");
  f.cleanup();
});

test("a policy.mcpUpstreams name still pointing at the direct entry reports drift, with a fix", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } }));
  const harness: Harness = { ...f.input.harnesses![0]!, mcpConfigPath: () => f.mcp };
  const policy: Policy = { ...f.input.policy, mcpUpstreams: { context7: ["npx", "-y", "@upstash/context7-mcp"] } };
  const c = byName(doctor({ ...f.input, harnesses: [harness], policy }), "mcp-proxy:fake:context7");
  assert.equal(c.ok, false);
  assert.equal(c.detail, "direct; pins=0 pending=0 changed=0 added=0 missing=0");
  assert.match(c.fix!, /init --mcp-proxy context7/);
  f.cleanup();
});

test("a policy.mcpUpstreams name with no server registered at all reports not registered", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: {} }));
  const harness: Harness = { ...f.input.harnesses![0]!, mcpConfigPath: () => f.mcp };
  const policy: Policy = { ...f.input.policy, mcpUpstreams: { context7: ["npx", "-y", "@upstash/context7-mcp"] } };
  const c = byName(doctor({ ...f.input, harnesses: [harness], policy }), "mcp-proxy:fake:context7");
  assert.equal(c.ok, false);
  assert.equal(c.detail, "not registered; pins=0 pending=0 changed=0 added=0 missing=0");
  f.cleanup();
});

test("with no mcpUpstreams declared, the proxy check contributes nothing", () => {
  const f = install();
  const harness: Harness = { ...f.input.harnesses![0]!, mcpConfigPath: () => f.mcp };
  const checks = doctor({ ...f.input, harnesses: [harness] });
  assert.ok(!checks.some((c) => c.name.startsWith("mcp-proxy:")));
  f.cleanup();
});

// ── ACP proxy (P4) ───────────────────────────────────────────────────────────

test("a policy.acpAgents name that is actually proxied reports ok", () => {
  const f = install();
  const zedSettings = join(f.dir, "zed-settings.json");
  writeFileSync(zedSettings, JSON.stringify({
    agent_servers: { myagent: { command: f.bin, args: ["acp-proxy", "--agent", "/real/agent --flag", "--name", "myagent"] } },
  }));
  const editor: AcpEditor = { name: "zed", configPath: () => zedSettings, detect: () => true, homeDir: "~/.config/zed" };
  const policy: Policy = { ...f.input.policy, acpAgents: { myagent: ["/real/agent", "--flag"] } };
  const c = byName(doctor({ ...f.input, acpEditors: [editor], policy }), "acp-proxy:zed:myagent");
  assert.equal(c.ok, true);
  assert.equal(c.detail, "proxied");
  f.cleanup();
});

test("a policy.acpAgents name still pointing at the direct entry reports drift, with a fix", () => {
  const f = install();
  const zedSettings = join(f.dir, "zed-settings.json");
  writeFileSync(zedSettings, JSON.stringify({ agent_servers: { myagent: { command: "/real/agent", args: ["--flag"] } } }));
  const editor: AcpEditor = { name: "zed", configPath: () => zedSettings, detect: () => true, homeDir: "~/.config/zed" };
  const policy: Policy = { ...f.input.policy, acpAgents: { myagent: ["/real/agent", "--flag"] } };
  const c = byName(doctor({ ...f.input, acpEditors: [editor], policy }), "acp-proxy:zed:myagent");
  assert.equal(c.ok, false);
  assert.equal(c.detail, "direct");
  assert.match(c.fix!, /init --acp myagent --harness zed/);
  f.cleanup();
});

test("a policy.acpAgents name with no entry registered at all reports not registered", () => {
  const f = install();
  const zedSettings = join(f.dir, "zed-settings.json");
  writeFileSync(zedSettings, JSON.stringify({ agent_servers: {} }));
  const editor: AcpEditor = { name: "zed", configPath: () => zedSettings, detect: () => true, homeDir: "~/.config/zed" };
  const policy: Policy = { ...f.input.policy, acpAgents: { myagent: ["/real/agent"] } };
  const c = byName(doctor({ ...f.input, acpEditors: [editor], policy }), "acp-proxy:zed:myagent");
  assert.equal(c.ok, false);
  assert.equal(c.detail, "not registered");
  f.cleanup();
});

test("an ACP editor with a manualStep (JetBrains) is skipped — no file to check", () => {
  const f = install();
  const editor: AcpEditor = { name: "jetbrains", configPath: () => "", detect: () => true, homeDir: "~/.config/JetBrains", manualStep: "wire by hand" };
  const policy: Policy = { ...f.input.policy, acpAgents: { myagent: ["/real/agent"] } };
  const checks = doctor({ ...f.input, acpEditors: [editor], policy });
  assert.ok(!checks.some((c) => c.name.startsWith("acp-proxy:")));
  f.cleanup();
});

test("with no acpAgents declared, the ACP proxy check contributes nothing", () => {
  const f = install();
  const checks = doctor(f.input);
  assert.ok(!checks.some((c) => c.name.startsWith("acp-proxy:")));
  f.cleanup();
});

test("a policy rule with a broken regex is surfaced — it is silently skipped at runtime", () => {
  // The matcher skips it, which is right; leaving that unreported is not. A
  // skipped rule protects nothing while looking like it does.
  const f = install();
  const policy: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", argMatches: { command: "([" }, action: "deny" },
    { tool: "Bash", argMatches: { command: "rm" }, action: "ask" },
  ] };
  const c = byName(doctor({ ...f.input, policy }), "policy rules compile");
  assert.equal(c.ok, false);
  assert.match(c.detail, /1 rule\(s\) silently skipped/);
  assert.match(c.detail, /\(\[/);
  f.cleanup();
});

test("the report prints a fix line only under failures", () => {
  const f = install();
  delete f.hooks.Stop;
  f.rewrite();
  const out = renderDoctor(doctor(f.input));
  const fixLines = out.split("\n").filter((l) => l.includes("fix:"));
  assert.equal(fixLines.length, 1);
  assert.match(out, /1 problem\(s\)/);
  f.cleanup();
});

test("when no harness is found, the check says where it looked", () => {
  // Running `init --settings <path>` then `doctor` in a container printed
  // "wired 8 hooks" followed by "no supported harness found", which reads as a
  // contradiction until you know the two are looking at different files. A
  // check that leaves the reader guessing is half a check.
  const f = install();
  const c = byName(doctor({ ...f.input, harnesses: [] }), "harness detected");
  f.cleanup();

  assert.equal(c.ok, false);
  assert.match(c.detail, /~\/\.claude/);
  assert.match(c.detail, /~\/\.codex/);
  assert.ok(c.fix, "a failing check with no fix leaves the reader stuck");
});

function writeHermes(home: string, config: string): void {
  const plugin = join(home, ".hermes", "plugins", "opengate");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "plugin.yaml"), "name: opengate\nhooks:\n  - pre_tool_call\n");
  writeFileSync(join(plugin, "__init__.py"), "def register(ctx):\n    pass\n");
  writeFileSync(join(home, ".hermes", "config.yaml"), config);
}

test("doctor skips the Hermes check when ~/.hermes is absent", () => {
  const f = install();
  const checks = doctor({ ...f.input, home: f.dir, harnesses: undefined });
  assert.equal(checks.some((c) => c.name.startsWith("harness:hermes")), false);
  f.cleanup();
});

test("doctor warns when the Hermes plugin is written but not enabled", () => {
  const f = install();
  writeHermes(f.dir, "plugins:\n  enabled:\n    - something-else\n");
  const checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("hermes")!] });
  const enabled = byName(checks, "harness:hermes enabled");
  assert.equal(enabled.ok, false);
  assert.match(enabled.detail, /^written but not enabled — /);
  assert.match(enabled.detail, /plugins\.enabled/);
  f.cleanup();
});

// ── OpenClaw ─────────────────────────────────────────────────────────────────

function writeOpenclawPlugin(home: string): string {
  const plugin = join(home, ".openclaw", "plugins", "opengate");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: "opengate-openclaw", type: "module" }));
  const modulePath = join(plugin, "index.mjs");
  writeFileSync(modulePath, "export default function opengatePlugin(api) {}\n");
  return modulePath;
}

test("doctor skips the OpenClaw check when ~/.openclaw is absent", () => {
  const f = install();
  const checks = doctor({ ...f.input, home: f.dir, harnesses: undefined });
  assert.equal(checks.some((c) => c.name.startsWith("harness:openclaw")), false);
  f.cleanup();
});

test("doctor reports the OpenClaw plugin missing when init has not run", () => {
  const f = install();
  mkdirSync(join(f.dir, ".openclaw"));
  const checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("openclaw")!] });
  const plugin = byName(checks, "harness:openclaw plugin");
  assert.equal(plugin.ok, false);
  assert.match(plugin.detail, /missing: /);
  assert.match(plugin.fix ?? "", /opengate init --harness openclaw/);
  f.cleanup();
});

test("doctor warns when the OpenClaw plugin is written but not enabled in any candidate config", () => {
  const f = install();
  writeOpenclawPlugin(f.dir);
  const checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("openclaw")!] });
  const enabled = byName(checks, "harness:openclaw enabled");
  assert.equal(enabled.ok, false);
  assert.match(enabled.detail, /^written but not enabled — /);
  assert.match(enabled.detail, /plugins\.load\.paths/);
  const live = byName(checks, "harness:openclaw live-verified");
  assert.equal(live.ok, true);
  assert.match(live.detail, /written, not verified live/);
  f.cleanup();
});

test("doctor finds the OpenClaw plugin enabled when its path appears in any candidate config file", () => {
  const f = install();
  const modulePath = writeOpenclawPlugin(f.dir);
  writeFileSync(join(f.dir, ".openclaw", "config.yaml"), `plugins:\n  load:\n    paths:\n      - ${modulePath}\n`);
  const checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("openclaw")!] });
  const enabled = byName(checks, "harness:openclaw enabled");
  assert.equal(enabled.ok, true);
  assert.match(enabled.detail, /config\.yaml/);
  f.cleanup();
});

// ── Gemini / Copilot ─────────────────────────────────────────────────────────

test("a harness with its own wiredTails is only checked against that list, not the caller's full set", () => {
  // Gemini/Copilot only ever wire hook+gate — session-hint/closeout are
  // Claude Code's own habit. Without this, they would permanently show two
  // false "missing" findings even when perfectly wired.
  const f = install();
  const narrow: Harness = { ...f.input.harnesses![0]!, name: "gemini", wiredTails: ["hook", "gate"] as const };
  const checks = doctor({ ...f.input, harnesses: [narrow] });
  const wired = byName(checks, "harness:gemini hooks wired");
  assert.equal(wired.ok, true);
  assert.equal(wired.detail, "2 of 2");
  f.cleanup();
});

test("a tail followed by a harness flag (`gate --harness gemini`) is still recognised as `gate`", () => {
  const f = install();
  f.hooks.PreToolUse = [{ hooks: [{ type: "command", command: `${f.bin} gate --harness gemini` }] }];
  f.rewrite();
  const narrow: Harness = { ...f.input.harnesses![0]!, name: "gemini", wiredTails: ["hook", "gate"] as const };
  const checks = doctor({ ...f.input, harnesses: [narrow] });
  const wired = byName(checks, "harness:gemini hooks wired");
  assert.equal(wired.ok, true, JSON.stringify(wired));
  const dead = byName(checks, "harness:gemini no dead hooks");
  assert.equal(dead.ok, true);
  // "path" is run in place of whatever the original tail was — the flag must
  // not leak into argv, or the binary would be invoked with a bogus argument.
  assert.deepEqual(f.calls[0], [f.bin, "path"]);
  f.cleanup();
});

test("Gemini, Copilot and Antigravity get an honest 'not verified live' note, and it is not a failure", () => {
  const f = install();
  for (const name of ["gemini", "copilot", "antigravity"]) {
    const h: Harness = { ...f.input.harnesses![0]!, name, wiredTails: ["hook", "gate"] as const };
    const checks = doctor({ ...f.input, harnesses: [h] });
    const note = byName(checks, `harness:${name} live-verified`);
    assert.equal(note.ok, true);
    assert.match(note.detail, /not verified live/);
    assert.deepEqual(failed(checks), []);
  }
  f.cleanup();
});

test("Cursor gets the same honest note: its wire contract ran at process level, never inside a live Cursor", () => {
  const f = install();
  const h: Harness = { ...f.input.harnesses![0]!, name: "cursor", wiredTails: ["gate"] as const };
  const checks = doctor({ ...f.input, harnesses: [h] });
  const note = byName(checks, "harness:cursor live-verified");
  assert.equal(note.ok, true);
  assert.match(note.detail, /not verified live/);
  assert.match(note.detail, /process level/);
  f.cleanup();
});

// ── Antigravity ──────────────────────────────────────────────────────────────

test("Antigravity's wiredTails includes closeout, unlike Gemini/Copilot's two-tail set", () => {
  const f = install();
  const narrow: Harness = { ...f.input.harnesses![0]!, name: "antigravity", wiredTails: ["hook", "gate", "closeout"] as const };
  const checks = doctor({ ...f.input, harnesses: [narrow] });
  const wired = byName(checks, "harness:antigravity hooks wired");
  assert.equal(wired.ok, true, JSON.stringify(wired));
  assert.equal(wired.detail, "3 of 3");
  f.cleanup();
});

// ── smtp approver (2.47): configured/not configured, never a secret ─────────

test("smtp check says not configured when the six variables are unset, and prints no secret", () => {
  const f = install();
  const checks = doctor({ ...f.input, env: {} });
  const c = byName(checks, "smtp");
  assert.equal(c.ok, true);
  assert.match(c.detail, /not configured/);
  f.cleanup();
});

test("smtp check says configured once all six are set, without ever printing them", () => {
  const f = install();
  const env = {
    OPENGATE_SMTP_HOST: "smtp.example.test",
    OPENGATE_SMTP_PORT: "587",
    OPENGATE_SMTP_USER: "bot",
    OPENGATE_SMTP_PASS: "a-real-looking-secret",
    OPENGATE_SMTP_FROM: "opengate@example.test",
    OPENGATE_SMTP_TO: "operator@example.test",
  };
  const checks = doctor({ ...f.input, env });
  const c = byName(checks, "smtp");
  assert.equal(c.ok, true);
  assert.match(c.detail, /^configured$/);
  assert.doesNotMatch(JSON.stringify(checks), /a-real-looking-secret/);
  f.cleanup();
});

test("smtp check stays not configured when only some of the six are set", () => {
  const f = install();
  const checks = doctor({ ...f.input, env: { OPENGATE_SMTP_HOST: "h", OPENGATE_SMTP_PORT: "587" } });
  assert.match(byName(checks, "smtp").detail, /not configured/);
  f.cleanup();
});

// ── vault (K2.2): backend availability + a name count, never a value ────────

test("vault check reports the backend and how many names it holds", () => {
  const f = install();
  const checks = doctor({ ...f.input, env: {}, vault: { platform: "darwin", hasBinary: () => true, exec: () => "", indexPath: join(f.dir, "vault-index.json") } });
  writeFileSync(join(f.dir, "vault-index.json"), JSON.stringify({ names: ["a", "b", "c"] }));
  const checks2 = doctor({ ...f.input, env: {}, vault: { platform: "darwin", hasBinary: () => true, exec: () => "", indexPath: join(f.dir, "vault-index.json") } });
  const c = byName(checks, "vault");
  assert.equal(c.ok, true);
  assert.match(c.detail, /macos-keychain|linux-secret-tool/);
  assert.match(c.detail, /0 name/);
  assert.match(byName(checks2, "vault").detail, /3 name/);
  f.cleanup();
});

test("no keychain and nothing stored in the vault is a fact of the machine, not a problem — a headless Linux CI runner is one (0.8.0-beta.1 tag run)", () => {
  const f = install();
  const c = byName(doctor({ ...f.input, vault: { platform: "linux", hasBinary: () => false, indexPath: join(f.dir, "vault-index.json") } }), "vault");
  assert.equal(c.ok, true);
  assert.match(c.detail, /no keychain on this machine/);
  assert.match(c.detail, /environment variables/);
  f.cleanup();
});

test("no keychain while the vault index holds names IS a problem: those secrets cannot be read", () => {
  const f = install();
  writeFileSync(join(f.dir, "vault-index.json"), JSON.stringify({ names: ["OPENGATE_TG_TOKEN", "OPENROUTER_API_KEY"] }));
  const c = byName(doctor({ ...f.input, vault: { platform: "linux", hasBinary: () => false, indexPath: join(f.dir, "vault-index.json") } }), "vault");
  assert.equal(c.ok, false);
  assert.match(c.detail, /no keychain available/);
  assert.match(c.detail, /2 name\(s\)/);
  f.cleanup();
});

test("vault check never runs a real `security`/`secret-tool` process — the fake exec proves it by throwing if called", () => {
  const f = install();
  const angry: ExecFn = () => { throw new Error("a real-looking call happened — doctor's vault check should never invoke exec at all"); };
  const checks = doctor({ ...f.input, vault: { platform: "darwin", hasBinary: () => true, exec: angry, indexPath: join(f.dir, "vault-index.json") } });
  assert.equal(byName(checks, "vault").ok, true);
  f.cleanup();
});

// ── per-scope approver (2.43): env presence, never a value; project ignored ──

test("a configured approver scope whose env var is set is healthy", () => {
  const f = install();
  const input: DoctorInput = { ...f.input, policy: { ...f.input.policy, approvers: [{ scope: "/p", via: "telegram", to: "OPENGATE_TG_CHAT_WORK" }] } };
  const checks = doctor({ ...input, env: { OPENGATE_TG_CHAT_WORK: "-100999" } });
  const c = byName(checks, "approver scope /p (telegram)");
  assert.equal(c.ok, true);
  assert.doesNotMatch(c.detail, /-100999/);
  f.cleanup();
});

test("a configured approver scope whose env var is missing warns, with a fix and no crash", () => {
  const f = install();
  const input: DoctorInput = { ...f.input, policy: { ...f.input.policy, approvers: [{ scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_OPS" }] } };
  const checks = doctor({ ...input, env: {} });
  const c = byName(checks, "approver scope /p (smtp)");
  assert.equal(c.ok, false);
  assert.match(c.detail, /not set/);
  assert.match(c.fix!, /OPENGATE_SMTP_TO_OPS/);
  f.cleanup();
});

test("an approver scope's `to` can name a vault entry (K2.2) — healthy when present, a `secret set` fix when missing", () => {
  const f = install();
  const vault: VaultDeps = { platform: "darwin", hasBinary: () => true, exec: () => "ops-chat-id\n", indexPath: join(f.dir, "vault-index.json") };
  const input: DoctorInput = { ...f.input, policy: { ...f.input.policy, approvers: [{ scope: "/p", via: "telegram", to: "vault:tg-chat-ops" }] } };
  const present = doctor({ ...input, env: {}, vault });
  const c = byName(present, "approver scope /p (telegram)");
  assert.equal(c.ok, true);
  assert.doesNotMatch(c.detail, /ops-chat-id/);

  const missVault: VaultDeps = { platform: "darwin", hasBinary: () => true, exec: missExec, indexPath: join(f.dir, "vault-index.json") };
  const absent = doctor({ ...input, env: {}, vault: missVault });
  const c2 = byName(absent, "approver scope /p (telegram)");
  assert.equal(c2.ok, false);
  assert.match(c2.fix!, /opengate secret set tg-chat-ops/);
  f.cleanup();
});

test("via:'none' is never checked — there is no env var for it to be missing", () => {
  const f = install();
  const input: DoctorInput = { ...f.input, policy: { ...f.input.policy, approvers: [{ scope: "/p", via: "none" }] } };
  const checks = doctor({ ...input, env: {} });
  assert.equal(checks.some((c) => c.name.includes("/p")), false);
  f.cleanup();
});

test("a scope naming a channel but no `to` warns rather than crashing", () => {
  const f = install();
  const input: DoctorInput = { ...f.input, policy: { ...f.input.policy, approvers: [{ scope: "/p", via: "telegram" }] } };
  const checks = doctor({ ...input, env: {} });
  const c = byName(checks, "approver scope /p (telegram)");
  assert.equal(c.ok, false);
  assert.match(c.detail, /no `to`/);
  f.cleanup();
});

test("a project policy declaring approvers is flagged as ignored, without doctor ever using it to decide anything", () => {
  const f = install();
  const checks = doctor({ ...f.input, projectPolicy: { version: 1, default: "allow", rules: [], approvers: [{ scope: "/p", via: "telegram", to: "X" }] } });
  const c = byName(checks, "project policy approvers");
  assert.equal(c.ok, false);
  assert.match(c.detail, /ignored/);
  f.cleanup();
});

test("no approvers configured at all means no approver-scope checks, and no false alarm", () => {
  const f = install();
  const checks = doctor(f.input);
  assert.equal(checks.some((c) => c.name.startsWith("approver scope")), false);
  assert.equal(checks.some((c) => c.name === "project policy approvers"), false);
  f.cleanup();
});

test("doctor flags a Hermes plugin that differs from this version's template (advisory), and stays quiet when current", async () => {
  const { wireHermes } = await import("./adapters.ts");
  const f = install();
  writeHermes(f.dir, "plugins:\n  enabled:\n    - opengate\n");
  const plugin = join(f.dir, ".hermes", "plugins", "opengate");
  const gen = wireHermes("/opt/og/bin/opengate");
  writeFileSync(join(plugin, "plugin.yaml"), gen.manifest);
  writeFileSync(join(plugin, "__init__.py"), gen.module);
  let checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("hermes")!] });
  assert.equal(checks.some((c) => c.name === "harness:hermes plugin version"), false, "current plugin: no noise");
  writeFileSync(join(plugin, "__init__.py"), gen.module.replace("_RESPONSE_LIMIT = 32768", "_RESPONSE_LIMIT = 100  # older template"));
  checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("hermes")!] });
  const stale = byName(checks, "harness:hermes plugin version");
  assert.equal(stale.ok, true, "advisory, never a failure");
  assert.match(stale.detail, /differs from this version's template/);
  assert.equal(stale.fix, "opengate init --harness hermes");
  f.cleanup();
});

test("doctor accepts only an opengate list item under plugins.enabled", () => {
  const f = install();
  writeHermes(f.dir, [
    "not_plugins:",
    "  enabled:",
    "    - opengate",
    "plugins:",
    "  disabled:",
    "    - opengate",
    "  enabled:",
    "    - other",
    "    - opengate # enabled deliberately",
  ].join("\n") + "\n");
  const checks = doctor({ ...f.input, home: f.dir, harnesses: [harnessByName("hermes")!] });
  assert.equal(byName(checks, "harness:hermes plugin").ok, true);
  assert.equal(byName(checks, "harness:hermes enabled").ok, true);
  assert.deepEqual(failed(checks), []);
  f.cleanup();
});

test("a loaded schedule whose last run died is reported as failed, from its own log", () => {
  // Measured 17.09: launchd said loaded, the log said `env: node: No such file or directory`.
  const f = install();
  const plist = join(f.dir, "nightly.plist");
  writeFileSync(plist, "plist");
  const ledger = new Ledger(f.ledgerPath);
  new ScheduleStore(ledger).add({ name: "nightly", spec: "hourly", argv: [f.bin, "maintain"], path: plist, sessionId: "manual" });
  ledger.close();
  const logs = join(dirname(f.ledgerPath), "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "schedule-nightly.log"), "env: node: No such file or directory\n");
  const runner: Runner = (args) => ({ ok: args[0] === "launchctl", detail: "listed" });
  const failed = byName(doctor({ ...f.input, runner, platform: "darwin" }), "schedule:nightly");
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /last run failed: env: node/);
  writeFileSync(join(logs, "schedule-nightly.log"), "mirror      +12 events\ndb          1.2 MB\n");
  const fine = byName(doctor({ ...f.input, runner, platform: "darwin" }), "schedule:nightly");
  assert.equal(fine.ok, true);
  assert.match(fine.detail, /last run: db/);
  f.cleanup();
});

test("codex hooks that were never trusted are reported as inert", () => {
  const f = install();
  const codex: Harness = { ...f.input.harnesses![0]!, name: "codex" };
  const c = byName(doctor({ ...f.input, harnesses: [codex] }), "harness:codex hooks trusted");
  f.cleanup();
  assert.equal(c.ok, false);
  assert.match(c.fix ?? "", /\/hooks/);
});

test("a trusted hook hash beside hooks.json satisfies the codex trust check", () => {
  const f = install();
  writeFileSync(join(f.dir, "config.toml"), '[hooks.state."x"]\ntrusted_hash = "abc"\n');
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(f.dir, "config.toml"), future, future);
  const codex: Harness = { ...f.input.harnesses![0]!, name: "codex" };
  const c = byName(doctor({ ...f.input, harnesses: [codex] }), "harness:codex hooks trusted");
  f.cleanup();
  assert.equal(c.ok, true);
});

test("codex trust recorded before hooks.json was rewritten is reported as stale", () => {
  const f = install();
  writeFileSync(join(f.dir, "config.toml"), '[hooks.state."x"]\ntrusted_hash = "abc"\n');
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(f.dir, "config.toml"), past, past);
  const codex: Harness = { ...f.input.harnesses![0]!, name: "codex" };
  const c = byName(doctor({ ...f.input, harnesses: [codex] }), "harness:codex hooks trusted");
  f.cleanup();
  assert.equal(c.ok, false);
  assert.match(c.detail, /rewritten after trust/);
});

test("a hooks.json newer than the trust record is fine when codex recorded events after it — the ledger is the proof", () => {
  const f = install();
  writeFileSync(join(f.dir, "config.toml"), '[hooks.state."x"]\ntrusted_hash = "abc"\n');
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(f.dir, "config.toml"), past, past);
  const ledger = new Ledger(f.input.ledgerPath);
  ledger.append({ agent: "codex", sessionId: "s", eventType: "SessionStart", payload: {} });
  ledger.close();
  const codex: Harness = { ...f.input.harnesses![0]!, name: "codex" };
  const c = byName(doctor({ ...f.input, harnesses: [codex] }), "harness:codex hooks trusted");
  f.cleanup();
  assert.equal(c.ok, true);
  assert.match(c.detail, /recorded 1 event\(s\) after it/);
});

test("cursor's flat hook entries are read, and only the gate is expected of it", () => {
  const f = install();
  const path = join(f.dir, "cursor-hooks.json");
  writeFileSync(path, JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: `${f.bin} gate --harness cursor`, failClosed: true }] } }));
  const cursor: Harness = { name: "cursor", configPath: () => path, detect: () => true, capabilities: { record: true, gate: true }, wiredTails: ["gate"] };
  const checks = doctor({ ...f.input, harnesses: [cursor] });
  f.cleanup();
  assert.equal(byName(checks, "harness:cursor hooks wired").ok, true);
});

test("an installed but unwired harness is a note, not a problem, when another harness works", () => {
  const f = install();
  const idle: Harness = { name: "cursor", configPath: () => join(f.dir, "absent.json"), detect: () => true, capabilities: { record: true, gate: true } };
  const c = byName(doctor({ ...f.input, harnesses: [...f.input.harnesses!, idle] }), "harness:cursor config");
  assert.equal(c.ok, true);
  assert.match(c.detail, /not wired — optional/);
  // …but alone, with nothing wired anywhere, it is still the problem.
  const alone = byName(doctor({ ...f.input, harnesses: [idle] }), "harness:cursor config");
  f.cleanup();
  assert.equal(alone.ok, false);
});

// ── brain freshness: installed is not fed ────────────────────────────────────

test("doctor says when the brain has gone unfed while the ledger kept growing", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  const old = new Date(Date.now() - 11 * 86_400_000).toISOString();
  ledger.database.prepare("INSERT INTO memories (kind, content, scope, confidence, created_at) VALUES ('fact', 'x', '/p', 0.8, ?)").run(old);
  ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { a: 2 } });
  ledger.close();
  const c = byName(doctor(f.input), "brain freshness");
  assert.equal(c.ok, false);
  assert.match(c.detail, /11 day/);
  assert.match(c.fix ?? "", /distill/);
  f.cleanup();
});

test("a fresh install is not a stale brain: nothing distilled yet is a note, not a problem", () => {
  const f = install();
  const c = byName(doctor(f.input), "brain freshness");
  assert.equal(c.ok, true);
  assert.match(c.detail, /not distilled yet/);
  assert.deepEqual(failed(doctor(f.input)), []);
  f.cleanup();
});

test("a brain fed recently is healthy, and says how many facts it holds", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  ledger.database.prepare("INSERT INTO memories (kind, content, scope, confidence, created_at) VALUES ('fact', 'x', '/p', 0.8, ?)").run(new Date().toISOString());
  ledger.close();
  const c = byName(doctor(f.input), "brain freshness");
  assert.equal(c.ok, true);
  assert.match(c.detail, /1 fact/);
  f.cleanup();
});

// ── recall rerank: a separate consent, stated as plainly ─────────────────────

test("doctor states the rerank data boundary: with a hosted provider the brain's facts leave the machine", () => {
  const f = install();
  const hosted: Policy = { ...f.input.policy, rerank: { provider: "jev", keyEnv: "RR_KEY", timeoutMs: 2000 } };
  let checks = doctor({ ...f.input, policy: hosted, env: { RR_KEY: "value-never-printed" } });
  assert.match(byName(checks, "recall rerank").detail, /jev/);
  assert.match(byName(checks, "recall rerank data boundary").detail, /recalled facts leave this machine, redacted/);
  assert.match(byName(checks, "recall rerank key").detail, /RR_KEY is set/);
  assert.doesNotMatch(JSON.stringify(checks), /value-never-printed/);

  checks = doctor({ ...f.input, policy: hosted, env: {} });
  assert.equal(byName(checks, "recall rerank key").ok, false);

  const local: Policy = { ...f.input.policy, rerank: { provider: "ollama", timeoutMs: 2000 } };
  checks = doctor({ ...f.input, policy: local });
  assert.equal(checks.some((c) => c.name === "recall rerank data boundary"), false);

  const project: Policy = { ...f.input.policy, rerank: { provider: "jev", timeoutMs: 2000 } };
  checks = doctor({ ...f.input, projectPolicy: project });
  assert.match(byName(checks, "project policy rerank").detail, /ignored/);
  assert.equal(doctor(f.input).some((c) => c.name.startsWith("recall rerank")), false, "not configured: says nothing");
  f.cleanup();
});

test("doctor states the write-time grading boundary: shadow always, and with a hosted provider facts AND their events leave the machine", () => {
  const f = install();
  const hosted: Policy = { ...f.input.policy, factGrade: { provider: "jev", keyEnv: "FG_KEY", timeoutMs: 60_000 } };
  let checks = doctor({ ...f.input, policy: hosted, env: { FG_KEY: "value-never-printed" } });
  assert.match(byName(checks, "fact grade at write").detail, /shadow/);
  assert.match(byName(checks, "fact grade data boundary").detail, /events it cites leave this machine, redacted/);
  assert.match(byName(checks, "fact grade key").detail, /FG_KEY is set/);
  assert.doesNotMatch(JSON.stringify(checks), /value-never-printed/);
  assert.equal(byName(doctor({ ...f.input, policy: hosted, env: {} }), "fact grade key").ok, false);

  const local: Policy = { ...f.input.policy, factGrade: { provider: "ollama", timeoutMs: 60_000 } };
  assert.equal(doctor({ ...f.input, policy: local }).some((c) => c.name === "fact grade data boundary"), false);
  assert.match(byName(doctor({ ...f.input, projectPolicy: hosted }), "project policy factGrade").detail, /ignored/);
  assert.equal(doctor(f.input).some((c) => c.name.startsWith("fact grade")), false, "not configured: says nothing");
  f.cleanup();
});

test("doctor always states both approval clocks (request window, use window), and flags a project policy that declares approvals", () => {
  const f = install();
  const set: Policy = { ...f.input.policy, approvals: { ttl: "10m" } };
  assert.match(byName(doctor({ ...f.input, policy: set }), "approval validity").detail, /10m.*exact call, spent once/);
  assert.match(byName(doctor(f.input), "approval validity").detail, /usable for 2m \(the default/);
  const win = byName(doctor(f.input), "approval request window");
  assert.equal(win.ok, true);
  assert.match(win.detail, /answerable for 30m \(the default; default 30m, max 60m\), counted from the moment the agent asks/);
  assert.match(win.detail, /Yeniden iste/);
  assert.match(byName(doctor({ ...f.input, policy: { ...f.input.policy, approvals: { pending: "45m" } } }), "approval request window").detail, /answerable for 45m \(policy approvals\.pending/);
  const flagged = byName(doctor({ ...f.input, projectPolicy: set }), "project policy approvals");
  assert.equal(flagged.ok, false);
  assert.match(flagged.detail, /ignored; only the home policy/);
  f.cleanup();
});

test("doctor warns when approvals.pending is shorter than approvals.ttl, and explains both clocks", () => {
  const f = install();
  // The default request window is 30m now, so a 30m ttl no longer outlives it; a shorter explicit window still does.
  assert.equal(doctor({ ...f.input, policy: { ...f.input.policy, approvals: { ttl: "30m" } } }).some((x) => x.name === "approval pending shorter than ttl"), false);
  const longTtl: Policy = { ...f.input.policy, approvals: { ttl: "30m", pending: "10m" } };
  const c = byName(doctor({ ...f.input, policy: longTtl }), "approval pending shorter than ttl");
  assert.equal(c.ok, false);
  assert.match(c.detail, /EXPIRES after 10m/);
  assert.match(c.detail, /REQUEST window = approvals\.pending/);
  assert.match(c.detail, /USE window = approvals\.ttl 30m: it only starts once you approve/);
  assert.match(c.fix!, /approvals\.pending to at least 30m/);
  const explicit: Policy = { ...f.input.policy, approvals: { ttl: "30m", pending: "5m" } };
  assert.match(byName(doctor({ ...f.input, policy: explicit }), "approval pending shorter than ttl").detail, /EXPIRES after 5m/);
  for (const ok of [{ ttl: "30m", pending: "30m" }, { ttl: "10m" }, { ttl: "2m", pending: "1m" }, { pending: "5m" }] as const) {
    const names = doctor({ ...f.input, policy: { ...f.input.policy, approvals: ok } }).map((x) => x.name);
    assert.equal(names.includes("approval pending shorter than ttl"), ok.ttl === "2m" && ok.pending === "1m", JSON.stringify(ok));
  }
  assert.equal(doctor(f.input).some((x) => x.name === "approval pending shorter than ttl"), false, "default: says nothing");
  f.cleanup();
});

test("a distill schedule whose last run learned nothing and failed is a problem, with the reason", () => {
  const f = install();
  const ledger = new Ledger(f.input.ledgerPath);
  const path = join(f.dir, "Library", "LaunchAgents", "com.opengate.nightly.plist");
  mkdirSync(join(f.dir, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(path, "<plist/>");
  new ScheduleStore(ledger).add({ name: "nightly", spec: "daily@04:00", argv: [f.bin, "distill", "--days", "1"], path, sessionId: "manual" });
  mkdirSync(join(f.dir, "logs"), { recursive: true });
  writeFileSync(join(f.dir, "logs", "schedule-nightly.log"), "  cost       ~41k in · ~0k out (estimated tokens)\n");
  ledger.append({ agent: "t", sessionId: "s", eventType: "DistillRun", payload: { batches: 3, accepted: 0, failed: 3, failureReason: "claude CLI exited 1 — no output (no network, or the machine was asleep?)" } });
  ledger.close();
  const runner = (args: string[]) => (args[0] === "launchctl" ? { ok: true, detail: "" } : { ok: false, detail: "" });
  let check = byName(doctor({ ...f.input, platform: "darwin", runner }), "schedule:nightly");
  assert.equal(check.ok, false);
  assert.match(check.detail, /last run failed: 3 batch\(es\) failed — claude CLI exited 1/);
  assert.match(check.fix ?? "", /--every hourly -- distill --days 1 --due 09:30/);
  // A later run that learned something clears it.
  const again = new Ledger(f.input.ledgerPath);
  again.append({ agent: "t", sessionId: "s", eventType: "DistillRun", payload: { batches: 2, accepted: 5, failed: 0 } });
  again.close();
  check = byName(doctor({ ...f.input, platform: "darwin", runner }), "schedule:nightly");
  assert.equal(check.ok, true);
  f.cleanup();
});

test("doctor names the sync agent only where sync is configured, and never fails on it", () => {
  const f = install();
  assert.equal(doctor(f.input).find((c) => c.name === "sync agent"), undefined);
  const up = doctor({ ...f.input, syncAgent: { running: true, pid: 4242 } }).find((c) => c.name === "sync agent")!;
  assert.equal(up.ok, true);
  assert.match(up.detail, /running \(pid 4242\)/);
  const down = doctor({ ...f.input, syncAgent: { running: false, pid: null } }).find((c) => c.name === "sync agent")!;
  assert.equal(down.ok, true);
  assert.match(down.detail, /opengate sync agent install/);
  f.cleanup();
});

test("a policy file that copied the built-ins is told which current built-ins it is missing", () => {
  const f = install();
  const name = "policy file vs built-ins";
  // Copied all but the last two built-ins, then added one rule of its own.
  const rules = [...DEFAULT_POLICY.rules.slice(0, -2), { tool: "Bash", argMatches: { command: "mine" }, action: "ask" as const }];
  // Only a file that opted OUT of the built-ins can go stale now (Policy.extends).
  const stale = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", extends: "none", rules } }), name);
  assert.equal(stale.ok, false);
  assert.match(stale.detail, new RegExp(`${DEFAULT_POLICY.rules.length - 2} rule\\(s\\) copied .* 2 current built-in\\(s\\) missing`));
  assert.match(stale.fix ?? "", /extends/);
  // A complete copy with extends:none is reported, and fine.
  const fresh = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", extends: "none", rules: [...DEFAULT_POLICY.rules] } }), name);
  assert.equal(fresh.ok, true);
  // The default semantics: built-ins run beneath the file — ok, with the split shown.
  const mine = { tool: "Bash", argMatches: { command: "mine" }, action: "ask" as const };
  const own = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", rules: [mine, ...DEFAULT_POLICY.rules], builtinCount: DEFAULT_POLICY.rules.length } }), name);
  assert.equal(own.ok, true);
  assert.match(own.detail, new RegExp(`1 rule\\(s\\) from your file, then ${DEFAULT_POLICY.rules.length} current built-in\\(s\\) beneath them$`));
  // Copies in an extending file still decide first and freeze their built-in (03.10): not ok, prune is the fix.
  const merged = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", rules: [...rules, ...DEFAULT_POLICY.rules.slice(-2)], builtinCount: 2 } }), name);
  assert.equal(merged.ok, false);
  assert.match(merged.detail, new RegExp(`then 2 current built-in\\(s\\) beneath them: ${DEFAULT_POLICY.rules.length - 2} copy today's built-ins`));
  assert.match(merged.fix ?? "", /^opengate policy prune {3}\(dry run/);
  // An older copy (same tool, action, reason; other content) is named, and the fix asks for it explicitly.
  const exfil = DEFAULT_POLICY.rules.find((r) => r.reason === "Sends a secret off this machine")!;
  const old = { ...exfil, argMatches: { command: "id_[rd]sa-only" } };
  const older = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", rules: [old, ...DEFAULT_POLICY.rules], builtinCount: DEFAULT_POLICY.rules.length } }), name);
  assert.equal(older.ok, false);
  assert.match(older.detail, /1 look like older copies \(Sends a secret off this machine\)/);
  assert.match(older.fix ?? "", /--include-older/);
  // Copies that a looser rule of the operator's own follows cannot be pruned: ok, and said so.
  const deny = DEFAULT_POLICY.rules.find((r) => r.action === "deny")!;
  const allowMine = { tool: "Bash", argMatches: { command: "mine" }, action: "allow" as const };
  const pinned = byName(doctor({ ...f.input, policy: { version: 1, default: "allow", rules: [deny, allowMine, ...DEFAULT_POLICY.rules.filter((r) => r !== deny)], builtinCount: DEFAULT_POLICY.rules.length - 1 } }), name);
  assert.equal(pinned.ok, true);
  assert.match(pinned.detail, /1 copied built-in\(s\) stay where they are/);
  // An operator-authored extends:none set that copied nothing, and the built-in default itself: no such check.
  assert.equal(doctor({ ...f.input, policy: { ...f.input.policy, extends: "none" } }).find((c) => c.name === name), undefined);
  assert.equal(doctor({ ...f.input, policy: DEFAULT_POLICY }).find((c) => c.name === name), undefined);
  f.cleanup();
});

test("right after an import, doctor says no live session yet — not that the hooks are broken", () => {
  const f = install();
  // Replace the fixture's live event with only imported history (source_uuid set) and opengate's own receipts.
  const ledgerPath = join(f.dir, "imported.db");
  const l = new Ledger(ledgerPath);
  l.append({ agent: "claude-code", sessionId: "old", eventType: "PostToolUse", toolName: "Read", payload: {} }, { ts: "2026-09-01T00:00:00.000Z", sourceUuid: "u-1" });
  l.append({ agent: "opengate", sessionId: "cli", eventType: "DistillRun", payload: { accepted: 0, failed: 0 } });
  l.close();
  const c = byName(doctor({ ...f.input, ledgerPath }), "recording recently");
  assert.equal(c.ok, true);
  assert.match(c.detail, /no live agent session yet/);
  f.cleanup();
});

test("gate coverage: calls without a preceding gate decision are a problem per agent, with example ids", async () => {
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov.db");
  const l = new L(ledgerPath);
  for (let i = 0; i < 25; i++) {
    l.append({ agent: "gated", sessionId: "g", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow" } });
    l.append({ agent: "gated", sessionId: "g", eventType: "PostToolUse", toolName: "Bash", payload: {} });
    l.append({ agent: "ungated", sessionId: "u", eventType: "PostToolUse", toolName: "Bash", payload: {} });
  }
  l.close();
  const checks = doctor({ ...f.input, ledgerPath });
  const ok = checks.find((c) => c.name === "gate coverage:gated")!;
  const bad = checks.find((c) => c.name === "gate coverage:ungated")!;
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /^100\.0% of 25/);
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /^0\.0% of 25 .* e\.g\. #\d+/);
  assert.match(bad.fix ?? "", /opengate init --harness ungated/);
  f.cleanup();
});

test("gate coverage: a long-running call is matched to its decision by tool_use_id, however many events happened in between (beta.9)", async () => {
  // Measured 04.11: Hermes showed 96.6%. 243 of 246 'ungated' calls had their own decision in the same session, 50..357 events
  // earlier (a test run or `sleep 400` while other agents kept writing) - the old fixed 50-event window missed them.
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov-long.db");
  const l = new L(ledgerPath);
  for (let i = 0; i < 25; i++) {
    l.append({ agent: "h", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", tool_use_id: `quick-${i}` } });
    l.append({ agent: "h", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "x" }, tool_use_id: `quick-${i}` } });
  }
  // The slow call: decision first, 120 unrelated events from other sessions, then its result.
  l.append({ agent: "h", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", tool_use_id: "slow-1" } });
  for (let i = 0; i < 120; i++) l.append({ agent: "other", sessionId: "o", eventType: "SyncRan", payload: {} });
  l.append({ agent: "h", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "sleep 400" }, tool_use_id: "slow-1" } });
  // A real gap: a result with an id no decision ever carried, in a session whose only decision is far away.
  l.append({ agent: "h", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "y" }, tool_use_id: "never-gated" } });
  l.close();
  const c = doctor({ ...f.input, ledgerPath }).find((x) => x.name === "gate coverage:h")!;
  // 27 results, 26 covered: the slow one counts, the never-gated one does not (the old window said 25/27).
  assert.match(c.detail, /^96\.3% of 27 /);
  assert.match(c.detail, /1 matched by tool_use_id beyond the 50-event window/);
  f.cleanup();
});

test("gate coverage: a Hermes result whose decision never existed stays uncovered even with id-less neighbours (fail visible)", async () => {
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov-gap.db");
  const l = new L(ledgerPath);
  for (let i = 0; i < 30; i++) {
    l.append({ agent: "h", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "z" }, tool_use_id: `u-${i}` } });
  }
  l.close();
  const c = doctor({ ...f.input, ledgerPath }).find((x) => x.name === "gate coverage:h")!;
  assert.equal(c.ok, false);
  assert.match(c.detail, /^0\.0% of 30 /);
  f.cleanup();
});

test("gate coverage: Hermes write_file/patch/terminal/execute_code and MCP tool calls are counted (beta.10); a gap there is visible, other tools never raise a false alarm", async () => {
  // beta.9 counted only Bash/Write/Edit. The live ledger (04.11) holds Hermes calls under their own names: a plugin that
  // predates the tool map records `write_file`/`patch`/`execute_code` raw, a newer one maps terminal/write_file/patch.
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov-hermes.db");
  const l = new L(ledgerPath);
  const call = (agent: string, tool: string, i: number, gated = true) => {
    if (gated) l.append({ agent, sessionId: `${agent}-s`, eventType: "GateDecision", toolName: tool, payload: { decision: "allow", tool_use_id: `${tool}-${i}` } });
    l.append({ agent, sessionId: `${agent}-s`, eventType: "PostToolUse", toolName: tool, payload: { tool_input: {}, tool_use_id: `${tool}-${i}` } });
  };
  for (let i = 0; i < 25; i++) {
    for (const t of ["terminal", "write_file", "patch", "execute_code", "mcp__srv__lookup", "mcp_srv_lookup"]) call("hermes-ok", t, i);
    // tools the gate has no rules for are not part of the metric, however they are recorded
    for (const t of ["read_file", "skill_view", "mcp:srv.tool", "process_manage"]) call("hermes-ok", t, i, false);
  }
  for (let i = 0; i < 25; i++) call("hermes-gap", "execute_code", i, false); // none of them has a decision
  l.close();
  const checks = doctor({ ...f.input, ledgerPath });
  const ok = checks.find((c) => c.name === "gate coverage:hermes-ok")!;
  assert.equal(ok.ok, true, ok.detail);
  assert.match(ok.detail, /^100\.0% of 150 gated calls/, "6 counted tools x 25; the ungated read_file/skill_view/mcp:/process_manage rows are not in the count");
  const gap = checks.find((c) => c.name === "gate coverage:hermes-gap")!;
  assert.equal(gap.ok, false);
  assert.match(gap.detail, /^0\.0% of 25 /);
  assert.match(gap.detail, /e\.g\. #\d+ \(execute_code\)/);
  f.cleanup();
});

test("gate coverage: a decision recorded under the canonical name and its result under the Hermes name still pair (plugin upgraded mid-call)", async () => {
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov-mixed.db");
  const l = new L(ledgerPath);
  for (let i = 0; i < 25; i++) {
    l.append({ agent: "h", sessionId: "s", eventType: "GateDecision", toolName: "Write", payload: { decision: "allow", tool_use_id: `w-${i}` } });
    l.append({ agent: "h", sessionId: "s", eventType: "PostToolUse", toolName: "write_file", payload: { tool_input: {}, tool_use_id: `w-${i}` } });
  }
  l.close();
  const c = doctor({ ...f.input, ledgerPath }).find((x) => x.name === "gate coverage:h")!;
  assert.match(c.detail, /^100\.0% of 25 /, c.detail);
  f.cleanup();
});

test("gate coverage: a result that is the harness's own block message (gate callback timed out) is a blocked call, not a bypass - and a command that merely prints that text is still counted (beta.10)", async () => {
  // Measured 03.11 00:10 (results #47324/#47335/#47341): six sessions called at once while a gate benchmark ran, Hermes's
  // pre_tool_call callback timed out, the call was BLOCKED (never ran) and Hermes still reported a result - an error, with no decision.
  const { Ledger: L } = await import("./ledger.ts");
  const f = install();
  const ledgerPath = join(f.dir, "cov-blocked.db");
  const l = new L(ledgerPath);
  const BLOCK = '{"error": "pre_tool_call plugin callback timed out or is still running"}';
  const result = (sid: string, i: number, response: unknown) => l.append({ agent: "h", sessionId: sid, eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "echo hi" }, tool_use_id: `${sid}-${i}`, tool_response: response } });
  for (let i = 0; i < 30; i++) {
    l.append({ agent: "h", sessionId: "ok", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", tool_use_id: `ok-${i}` } });
    l.append({ agent: "h", sessionId: "ok", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "x" }, tool_use_id: `ok-${i}`, tool_response: '{"output": "fine", "exit_code": 0}' } });
  }
  for (let i = 0; i < 3; i++) result("blocked", i, BLOCK);
  result("blocked", 3, '{"error": "opengate: decision timed out after 8000ms"}');
  let c = doctor({ ...f.input, ledgerPath }).find((x) => x.name === "gate coverage:h")!;
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /^100\.0% of 30 /, "blocked calls are not executions");
  assert.match(c.detail, /4 blocked before running/);
  // a command that PRINTS the block text is an ordinary result: its output sits inside "output"
  result("forged", 0, JSON.stringify({ output: BLOCK, exit_code: 0 }));
  result("forged", 1, BLOCK + "\nextra");
  result("forged", 2, { error: "opengate: x", output: "ran" });
  c = doctor({ ...f.input, ledgerPath }).find((x) => x.name === "gate coverage:h")!;
  assert.match(c.detail, /^90\.9% of 33 /, c.detail);
  f.cleanup();
});

test("a Claude Code recorder wired before failed calls were recorded is named, with the fix", () => {
  // Measured 26.09: the wiring predated PostToolUseFailure, so failures went
  // unrecorded while "hooks wired" said ok.
  const f = install();
  const cc: Harness = { ...f.input.harnesses![0]!, name: "claude-code" };
  const stale = byName(doctor({ ...f.input, harnesses: [cc] }), "harness:claude-code recorder events");
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /PostToolUseFailure/);
  assert.match(stale.fix!, /opengate init --harness claude-code/);
  for (const event of ["UserPromptSubmit", "SessionStart", "Stop", "PreCompact", "PostToolUseFailure", "PermissionDenied", "SubagentStop", "PostCompact"]) {
    (f.hooks[event] ??= []).push({ hooks: [{ type: "command", command: `${f.bin} hook` }] });
  }
  (f.hooks.PermissionRequest ??= []).push({ hooks: [{ type: "command", command: `${f.bin} permission` }] });
  f.rewrite();
  const after = doctor({ ...f.input, harnesses: [cc] });
  assert.equal(byName(after, "harness:claude-code recorder events").ok, true);
  assert.equal(byName(after, "harness:claude-code away approvals wired").ok, true);
  f.cleanup();
});

test("a bare hook command counts as present when it is on PATH (Windows wiring), a path when it exists on disk", async () => {
  const { binExists } = await import("./doctor.ts");
  assert.equal(binExists("opengate", () => true), true);
  assert.equal(binExists("opengate", () => false), false);
  assert.equal(binExists("/definitely/not/here/node", () => true), false);
  assert.equal(binExists("", () => true), false);
});

test("on Windows a missing keychain is reported as a platform fact, not a problem", () => {
  const f = install();
  const c = byName(doctor({ ...f.input, vault: { ...f.input.vault, platform: "win32", hasBinary: () => false } }), "vault");
  assert.equal(c.ok, true);
  assert.match(c.detail, /no PowerShell found for Windows DPAPI — set secrets as environment variables/);
  f.cleanup();
});

test("on Windows with PowerShell the vault is DPAPI (S2)", () => {
  const f = install();
  const c = byName(doctor({ ...f.input, vault: { ...f.input.vault, platform: "win32", hasBinary: (bin: string) => bin === "powershell" } }), "vault");
  assert.equal(c.ok, true);
  assert.match(c.detail, /^windows-dpapi, \d+ name\(s\)$/);
  f.cleanup();
});

test("an MCP server registered as the bare `opengate` command (Windows) is not reported dead", () => {
  const f = install();
  const onPath = join(f.dir, "bin");
  mkdirSync(onPath, { recursive: true });
  writeFileSync(join(onPath, "opengate"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: { opengate: { command: "opengate", args: ["mcp"] } } }));
  const path = process.env.PATH;
  process.env.PATH = `${onPath}${delimiter}${path ?? ""}`;
  try {
    // The PATH lookup is the subject; on win32 the shim rule (a bare command cannot start there) decides first.
    assert.equal(byName(doctor({ ...f.input, os: "darwin" }), "mcp registered").ok, true);
  } finally {
    process.env.PATH = path;
  }
  f.cleanup();
});

test("doctor reads exec-form hooks (Windows): wired, recorder events, alive, and runs the binary without a shell", () => {
  const f = install();
  const exe = f.bin; // a real file, standing in for node.exe
  const script = join(f.dir, "open-gate", "dist", "cli.js");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "");
  const hooks: Record<string, unknown[]> = {};
  const wire = (event: string, tail: string) => { (hooks[event] ??= []).push({ hooks: [{ type: "command", command: exe, args: ["--disable-warning=ExperimentalWarning", script, tail] }] }); };
  for (const e of ["PostToolUse", "UserPromptSubmit", "SessionStart", "Stop", "PreCompact", "PostToolUseFailure", "PermissionDenied", "SubagentStop", "PostCompact"]) wire(e, "hook");
  wire("SessionStart", "session-hint"); wire("Stop", "closeout"); wire("PreToolUse", "gate"); wire("PermissionRequest", "permission");
  writeFileSync(f.settings, JSON.stringify({ hooks }));
  const cc: Harness = { ...f.input.harnesses![0]!, name: "claude-code" };
  const checks = doctor({ ...f.input, harnesses: [cc] });
  for (const name of ["hooks wired", "recorder events", "away approvals wired", "no dead hooks"]) {
    assert.equal(byName(checks, `harness:claude-code ${name}`).ok, true, name);
  }
  assert.deepEqual(f.calls[0], [exe, "--disable-warning=ExperimentalWarning", script, "path"], "the path with spaces stays one argument");
  f.cleanup();
});

test("on Windows doctor refuses what Claude Code cannot start: a shim MCP server and shell-form hooks", () => {
  const f = install();
  writeFileSync(f.mcp, JSON.stringify({ mcpServers: { opengate: { command: "opengate", args: ["mcp"] } } }));
  const cc: Harness = { ...f.input.harnesses![0]!, name: "claude-code" };
  const checks = doctor({ ...f.input, harnesses: [cc], os: "win32" });
  const mcp = byName(checks, "mcp registered");
  assert.equal(mcp.ok, false);
  assert.match(mcp.detail, /CONNECTION_CLOSED/);
  assert.match(mcp.fix!, /opengate init/);
  const form = byName(checks, "harness:claude-code windows exec form");
  assert.equal(form.ok, false, "the fixture's hooks are shell command lines");
  assert.equal(checks.some((c) => c.name === "harness:claude-code windows exec form"), true);
  const mac = doctor({ ...f.input, harnesses: [cc], os: "darwin" });
  assert.equal(mac.some((c) => c.name.endsWith("windows exec form")), false, "not a check anywhere else");
  f.cleanup();
});

test("doctor --fix runs only what is safe unasked: re-wiring and the ledger; never policy, secrets or paid calls", async () => {
  const { autofixOf, fixPlan } = await import("./doctor.ts");
  const c = (name: string, fix: string, ok = false): Check => ({ name, ok, detail: "", fix });
  assert.deepEqual(autofixOf(c("harness:claude-code hooks wired", "opengate init --harness claude-code")), ["init", "--harness", "claude-code"]);
  assert.deepEqual(autofixOf(c("harness:claude-code no dead hooks", "opengate init --harness claude-code   (rewires with the current path)")), ["init", "--harness", "claude-code"]);
  assert.deepEqual(autofixOf(c("mcp registered", "claude mcp add opengate -- <bin> mcp")), ["init", "--harness", "claude-code"]);
  assert.deepEqual(autofixOf(c("ledger exists", "use your agent once; the first event creates it")), ["verify"]);
  assert.deepEqual(autofixOf(c("mcp-proxy:github", "opengate init --mcp-proxy github")), ["init", "--mcp-proxy", "github"]);
  // A person's call, never run unasked:
  assert.equal(autofixOf(c("policy file vs built-ins", "remove \"extends\": \"none\" from ~/.opengate/policy.json")), null);
  assert.equal(autofixOf(c("policy file vs built-ins", "opengate policy prune --include-older   (dry run; add --apply to write it, with a backup)")), null);
  assert.equal(autofixOf(c("brain freshness", "opengate distill --days 3   (then: opengate schedule add …)")), null);
  assert.equal(autofixOf(c("semantic search", "opengate embed --all")), null);
  assert.equal(autofixOf(c("rerank key", "export OPENROUTER_API_KEY=…")), null);
  assert.equal(autofixOf(c("odd", "opengate init --settings /etc/passwd")), null, "only re-wiring flags");
  assert.equal(autofixOf(c("fine", "opengate init", true)), null, "a passing check needs nothing");
  const plan = fixPlan([
    c("harness:claude-code hooks wired", "opengate init --harness claude-code"),
    c("harness:claude-code no dead hooks", "opengate init --harness claude-code   (rewires)"),
    c("ledger exists", "use your agent once"),
    c("policy file vs built-ins", "edit ~/.opengate/policy.json"),
  ]);
  assert.deepEqual(plan, [["init", "--harness", "claude-code"], ["verify"]], "each fix once, in order");
});

test("doctor reports expired timed rules, invalid expiries and ignored tightening expiries", () => {
  const f = install();
  const now = Date.parse("2026-10-04T12:00:00.000Z");
  const rule = (action: "allow" | "ask", expires: unknown): Rule => ({ tool: "Bash", argMatches: { command: "^git push" }, action, expires } as Rule);
  const policy: Policy = { version: 1, default: "ask", rules: [rule("allow", "2026-10-04T10:00:00Z"), rule("allow", "garbage"), rule("allow", "2999-01-01T00:00:00Z"), rule("ask", "2026-10-04T10:00:00Z")] };
  const c = byName(doctor({ ...f.input, policy, now }), "timed policy rules");
  assert.equal(c.ok, false);
  assert.match(c.detail, /2 expired/);
  assert.match(c.detail, /1 live/);
  assert.match(c.detail, /expiry ignored/);
  assert.match(c.fix ?? "", /policy prune --expired/);
  // rules that simply ran out are inert: a passing line with a tidy-up note, not a problem (plan v3 E23)
  const ranOut = byName(doctor({ ...f.input, policy: { ...policy, rules: [], timedAllows: [rule("allow", "2026-10-04T10:00:00Z"), rule("allow", "2026-10-01T00:00:00Z")] }, now }), "timed policy rules");
  assert.equal(ranOut.ok, true, ranOut.detail);
  assert.match(ranOut.detail, /0 live, 2 expired \(inert\), tidy: opengate policy prune --expired/);
  assert.equal(ranOut.fix, undefined);
  // an expiry the gate cannot read is a typo, not housekeeping: still a failure, alone
  const typo = byName(doctor({ ...f.input, policy: { ...policy, rules: [], timedAllows: [rule("allow", "garbage")] }, now }), "timed policy rules");
  assert.equal(typo.ok, false);
  assert.match(typo.detail, /unreadable expires/);
  // with only a live timed rule the check is a pass; with none it is absent
  const live = byName(doctor({ ...f.input, policy: { ...policy, rules: [], timedAllows: [rule("allow", "2026-10-10T00:00:00Z")] }, now }), "timed policy rules");
  assert.equal(live.ok, true, live.detail);
  assert.ok(!doctor({ ...f.input, now }).some((x) => x.name === "timed policy rules"));
  f.cleanup();
});

test("doctor: an expires on an allow inside `rules` warns that older readers treat it as permanent, and suggests timedAllows", () => {
  const f = install();
  const now = Date.parse("2026-10-04T12:00:00.000Z");
  const inRules: Rule = { tool: "Bash", argMatches: { command: "^deploy$" }, action: "allow", expires: "2026-10-05T00:00:00Z" };
  const c = byName(doctor({ ...f.input, policy: { version: 1, default: "ask", rules: [inRules] }, now }), "timed policy rules");
  assert.equal(c.ok, false);
  assert.match(c.detail, /older .*permanent/i);
  assert.match(c.fix ?? "", /timedAllows/);
  // the same rule under timedAllows is the supported place: no warning
  const ok = byName(doctor({ ...f.input, policy: { version: 1, default: "ask", rules: [], timedAllows: [inRules] }, now }), "timed policy rules");
  assert.equal(ok.ok, true, ok.detail);
  f.cleanup();
});

test("doctor: a live timed allow that expires beyond the CLI's 30-day cap is flagged", () => {
  const f = install();
  const now = Date.parse("2026-10-04T12:00:00.000Z");
  const far: Rule = { tool: "Bash", argMatches: { command: "^deploy$" }, action: "allow", expires: "2027-10-04T00:00:00Z" };
  const c = byName(doctor({ ...f.input, policy: { version: 1, default: "ask", rules: [], timedAllows: [far] }, now }), "timed policy rules");
  assert.equal(c.ok, false);
  assert.match(c.detail, /30 day/);
  f.cleanup();
});

// ── NA-009: how much of the week the gate ran with nobody to ask ─────────────

test("doctor counts gated calls that ran with no dialog, and the asks refused there", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  const gate = (mode: string, policy: string, decision: string) => ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: null,
    payload: { permission_mode: mode, policy_action: policy, decision },
  });
  gate("default", "allow", "allow");
  gate("auto", "allow", "allow");
  gate("auto", "ask", "deny");
  gate("bypassPermissions", "ask", "deny");
  gate("bypassPermissions", "allow", "allow");
  ledger.close();
  const c = byName(doctor(f.input), "unattended gate (7 d)");
  assert.equal(c.ok, true, "refusing an ask where no dialog exists is by design");
  assert.match(c.detail, /^4 of 5 gated call\(s\) ran with no dialog to ask in \((auto 2, bypassPermissions 2|bypassPermissions 2, auto 2)\); 2 ask\(s\) were refused there instead of shown$/);
  assert.match(c.fix!, /approvals --watch/);
  f.cleanup();
});

test("doctor flags an ask refused in a mode that could have asked", () => {
  const f = install();
  const ledger = new Ledger(f.ledgerPath);
  ledger.append({ agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: null, payload: { permission_mode: "default", policy_action: "ask", decision: "deny" } });
  ledger.close();
  const c = byName(doctor(f.input), "unattended gate (7 d)");
  assert.equal(c.ok, false);
  assert.match(c.detail, /1 ask\(s\) refused in a mode that CAN ask/);
  f.cleanup();
});

test("a Telegram 409 (another poller on the bot token) FAILS doctor with the dedicated-bot fix; a healthy channel set passes", () => {
  const f = install();
  const channel = (healthy: boolean) => [
    { id: "terminal", live: true, healthy: true, detail: "opengate approve <id>" },
    { id: "telegram", live: healthy, healthy, detail: healthy ? "chat loop listening" : "conflict: another poller", ...(healthy ? {} : { fix: "create a dedicated bot with @BotFather" }) },
  ];
  const bad = byName(doctor({ ...f.input, approvalChannels: channel(false) }), "approval:telegram");
  assert.equal(bad.ok, false);
  assert.match(bad.fix ?? "", /dedicated bot/);
  const good = doctor({ ...f.input, approvalChannels: channel(true) });
  assert.equal(byName(good, "approval:telegram").ok, true);
  assert.equal(good.some((c) => c.name === "approval:phone"), false, "a live phone channel: no warning");
  assert.ok(byName(doctor({ ...f.input, approvalChannels: [channel(true)[0]!] }), "approval:phone"), "no phone channel: say so");
  f.cleanup();
});

// ── noise (plan v3 E23): `opengate doctor | grep -c '^  !!'` is 0 on a healthy home, and a real failure is never hidden ──

const bangs = (text: string): number => text.split("\n").filter((l) => /^ {2}!!/.test(l)).length;

test("doctor noise: a healthy home with expired leases, expired timed allows and housekeeping prints no !! line", () => {
  const f = install();
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  const expiredAllow: Rule = { tool: "Bash", argMatches: { command: "^deploy$" }, action: "allow", expires: "2026-12-01T00:00:00Z" };
  const policy: Policy = {
    ...f.input.policy,
    timedAllows: [expiredAllow, { ...expiredAllow, expires: "2026-11-01T00:00:00Z" }],
    leases: [{ id: "aaaa1111", expires: "2026-12-10T00:00:00Z", level: 2, actor: "operator", created: "2026-12-09T00:00:00Z" }],
  };
  const checks = doctor({ ...f.input, policy, now });
  assert.deepEqual(failed(checks), [], JSON.stringify(checks.filter((c) => !c.ok), null, 1));
  const text = renderDoctor(checks);
  assert.equal(bangs(text), 0, text);
  assert.match(text, /Everything checks out/);
  // the housekeeping is still SAID, on passing lines
  assert.match(byName(checks, "lease").detail, /1 expired \(inert\) — tidy: opengate policy prune --expired/);
  assert.match(byName(checks, "timed policy rules").detail, /2 expired \(inert\)/);
  f.cleanup();
});

test("doctor noise: a real failure still prints !! and the exit-code input (ok:false) is untouched by the tidy-up notes", () => {
  const f = install();
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  const policy: Policy = { ...f.input.policy, leases: [{ id: "aaaa1111", expires: "2026-12-10T00:00:00Z", level: 2, actor: "operator", created: "2026-12-09T00:00:00Z" }] };
  rmSync(f.bin); // the hook binary is gone: every hook is dead
  const checks = doctor({ ...f.input, policy, now, runner: (argv) => ({ ok: false, detail: `cannot run ${argv[0]}` }) });
  assert.ok(failed(checks).length > 0);
  const text = renderDoctor(checks);
  assert.ok(bangs(text) >= 1, text);
  assert.match(text, new RegExp(`${failed(checks).length} problem\\(s\\)`));
  f.cleanup();
});

test("doctor noise: failing checks that share one fix render as one !! line, every one still named, the count unchanged; --all ungroups", () => {
  const c = (name: string, ok: boolean, fix?: string): Check => ({ name, ok, detail: `${name} detail`, ...(fix ? { fix } : {}) });
  const checks = [
    c("harness:x gate", false, "opengate init --harness x"),
    c("ledger exists", true),
    c("harness:x hook", false, "opengate init --harness x"),
    c("harness:x closeout", false, "opengate init --harness x"),
    c("policy file readable", false, "edit the file"),
    c("judge key", false),
    c("vault", false),
  ];
  const text = renderDoctor(checks);
  assert.equal(bangs(text), 4, text); // one per distinct fix (2) + one per fix-less failure (2)
  for (const x of checks) assert.ok(text.includes(`${x.name} detail`), `${x.name} is still shown`);
  assert.match(text, / {2}\.\. {2}harness:x hook/);
  assert.match(text, /one fix for the 3 lines above/);
  assert.equal((text.match(/fix: opengate init --harness x/g) ?? []).length, 1);
  assert.match(text, /6 problem\(s\)/, "the summary counts every failing check");
  // two failures WITHOUT a fix never fold into each other
  assert.match(text, / {2}!! {2}judge key/);
  assert.match(text, / {2}!! {2}vault/);
  const all = renderDoctor(checks, { all: true });
  assert.equal(bangs(all), 6);
  assert.doesNotMatch(all, /^ {2}\.\./m);
});
