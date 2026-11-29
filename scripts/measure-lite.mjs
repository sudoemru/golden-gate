// Lite vs full: files written, hooks wired, and per-hook wall time, measured with the real CLI in temp dirs.
// usage: node scripts/measure-lite.mjs [runs=15]   (writes nothing outside $TMPDIR; never touches ~/.opengate)
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = process.env.OG_CLI ?? join(fileURLToPath(import.meta.url), "..", "..", "src", "cli.ts"); // OG_CLI=<compiled cli.js> measures the shipped form
const runs = Number(process.argv[2] ?? 15);
const node = [process.execPath, "--disable-warning=ExperimentalWarning", cli];
const bin = node.join(" ");
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

const payloads = {
  PreToolUse: { hook_event_name: "PreToolUse", session_id: "m", cwd: "/tmp", tool_name: "Bash", tool_input: { command: "ls" } },
  PostToolUse: { hook_event_name: "PostToolUse", session_id: "m", cwd: "/tmp", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "a" } },
  SessionStart: { hook_event_name: "SessionStart", session_id: "m", cwd: "/tmp", source: "startup" },
  UserPromptSubmit: { hook_event_name: "UserPromptSubmit", session_id: "m", cwd: "/tmp", prompt: "hello" },
  Stop: { hook_event_name: "Stop", session_id: "m", cwd: "/tmp", stop_hook_active: true },
  PreCompact: { hook_event_name: "PreCompact", session_id: "m", cwd: "/tmp", trigger: "auto" },
  PermissionRequest: { hook_event_name: "PermissionRequest", session_id: "m", cwd: "/tmp", tool_name: "Bash", tool_input: { command: "ls" } },
};

const out = {};
for (const profile of ["full", "lite"]) {
  const dir = mkdtempSync(join(tmpdir(), `og-measure-${profile}-`));
  const home = join(dir, "home"), ledger = join(dir, "ledger");
  const env = { ...process.env, HOME: home, USERPROFILE: home, OPENGATE_HOME: ledger, OPENGATE_AGENT: "", CLAUDECODE: "" };
  for (const k of ["OPENGATE_AGENT", "CLAUDECODE"]) delete env[k];
  spawnSync("mkdir", ["-p", home, ledger]);
  const init = spawnSync(node[0], [...node.slice(1), "init", "--harness", "claude-code", "--profile", profile, "--no-mcp", "--bin", bin], { cwd: dir, env, encoding: "utf8" });
  if (init.status !== 0) { console.error(init.stderr); process.exit(1); }
  const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  const files = walk(dir).filter((f) => !f.endsWith("-wal") && !f.endsWith("-shm"));
  const bytes = files.reduce((n, f) => n + statSync(f).size, 0);
  const perEvent = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const times = [];
    for (const e of entries) for (const h of e.hooks) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        const t = process.hrtime.bigint();
        spawnSync("/bin/sh", ["-c", h.command], { cwd: dir, env, input: JSON.stringify(payloads[event] ?? {}), encoding: "utf8" });
        samples.push(Number(process.hrtime.bigint() - t) / 1e6);
      }
      times.push(median(samples));
    }
    perEvent[event] = { hooks: times.length, medianMsEach: times.map((x) => Math.round(x)) , sumMs: Math.round(times.reduce((a, b) => a + b, 0)) };
  }
  const hooks = Object.values(perEvent).reduce((n, e) => n + e.hooks, 0);
  const toolCall = (perEvent.PreToolUse?.sumMs ?? 0) + (perEvent.PostToolUse?.sumMs ?? 0);
  const once = (perEvent.SessionStart?.sumMs ?? 0) + (perEvent.UserPromptSubmit?.sumMs ?? 0) + (perEvent.Stop?.sumMs ?? 0);
  out[profile] = { hooks, fileList: files.map((f) => `${f.slice(dir.length + 1)} (${statSync(f).size})`), files: files.length, bytes, perEvent, msPerToolCall: toolCall, msPerSessionOverhead: once, ms20ToolSession: toolCall * 20 + once };
}
console.log(JSON.stringify({ runs, out }, null, 2));
