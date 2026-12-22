/**
 * K10 (ADR-036): the gate path never loads the model layer.
 *
 * Two proofs, because each alone can lie:
 *   1. STATIC — the import graph (static and dynamic edges, and `new URL("./x.ts", import.meta.url)` worker entries) from
 *      the gate's and recorder's modules reaches no file under src/models/.
 *   2. RUNTIME — a real cold `opengate gate` / `opengate hook` process, run from source with a loader hook that records
 *      every module it loads, loads none either (allow, ask-turned-deny and a recorder call). A control run of
 *      `opengate model list` DOES load them, so the detector is known to see what it claims not to see.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rmTree } from "../fs.testkit.ts";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (abs: string): string => relative(SRC, abs).replace(/\\/g, "/");

/** Relative specifiers a module imports: static (`from "./x.ts"`, `import "./x.ts"`), dynamic (`import("./x.ts")`), worker (`new URL("./x.ts", …)`). */
function edges(file: string): { static: string[]; lazy: string[] } {
  const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const to = (spec: string): string => resolve(dirname(file), spec);
  const stat = new Set<string>(), lazy = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/g)) {
    if (!/^\s*(?:import|export)\s+type\s/.test(m[0])) stat.add(to(m[1]!));
  }
  for (const m of text.matchAll(/\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) lazy.add(to(m[1]!));
  for (const m of text.matchAll(/new\s+URL\(\s*["'](\.{1,2}\/[^"']+\.(?:ts|js))["']\s*,\s*import\.meta\.url\s*\)/g)) lazy.add(to(m[1]!));
  // The same specifier computed for both builds: `import.meta.url.endsWith(".ts") ? "./x.ts" : "./x.js"`.
  for (const m of text.matchAll(/["'](\.{1,2}\/[A-Za-z0-9_./-]+\.ts)["']\s*:\s*["']\.{1,2}\/[A-Za-z0-9_./-]+\.js["']/g)) lazy.add(to(m[1]!));
  return { static: [...stat].filter(existsSync), lazy: [...lazy].filter(existsSync) };
}

function closure(roots: string[], o: { lazy: boolean; skip?: (from: string, to: string) => boolean }): Set<string> {
  const seen = new Set<string>();
  const queue = roots.map((r) => join(SRC, r));
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const e = edges(file);
    for (const next of [...e.static, ...(o.lazy ? e.lazy : [])]) if (!o.skip?.(file, next)) queue.push(next);
  }
  return seen;
}
const inModels = (files: Iterable<string>): string[] => [...files].map(rel).filter((f) => f.startsWith("models/")).sort();

/** The modules ADR-036 names, plus the thin commands and the worker the gate actually runs through. */
const GATE_PATH = ["gate.ts", "policy.ts", "ledger.ts", "hook.ts", "gate-cmd.ts", "hook-cmd.ts", "gate-io.ts", "decide-worker.ts", "decide-guard.ts", "gated.ts"].filter((f) => existsSync(join(SRC, f)));

test("STATIC: nothing on the gate path imports src/models — not statically, not lazily, not as a worker", () => {
  assert.ok(GATE_PATH.includes("gate.ts") && GATE_PATH.includes("policy.ts") && GATE_PATH.includes("ledger.ts") && GATE_PATH.includes("hook.ts"), "the four modules ADR-036 names exist");
  // The parser must see the edges it is asked about: these are known imports of this repository.
  assert.ok(edges(join(SRC, "gate.ts")).static.map(rel).includes("policy.ts"), "a static import is parsed");
  assert.ok(edges(join(SRC, "cli-main.ts")).lazy.map(rel).includes("models/cli.ts"), "a dynamic import is parsed");
  assert.ok(edges(join(SRC, "models/cli.ts")).static.map(rel).includes("models/ask.ts"));

  // The one edge that is not the gate path: the thin entry (cli.ts) falls back to the full CLI for every OTHER command.
  const notTheFullCli = (_from: string, to: string): boolean => rel(to) === "cli-main.ts";
  const reach = closure(GATE_PATH, { lazy: true, skip: notTheFullCli });
  assert.ok(reach.size > 20, `the closure is real (${reach.size} modules)`);
  assert.deepEqual(inModels(reach), [], "the gate path reaches the model layer");

  // The thin entry itself: everything it loads for `gate` / `hook`.
  assert.deepEqual(inModels(closure(["cli.ts"], { lazy: true, skip: notTheFullCli })), []);
  // The full CLI: the model layer is reachable ONLY through a dynamic import — no other command pays for it at start-up.
  assert.deepEqual(inModels(closure(["cli-main.ts"], { lazy: false })), [], "cli-main.ts must import src/models lazily, never statically");
  assert.ok(inModels(closure(["cli-main.ts"], { lazy: true })).includes("models/ask.ts"), "…and lazily it does reach it (the commands exist)");
  // doctor.ts, the core MCP server and the recorder's helpers do not import it either.
  for (const root of ["doctor.ts", "mcp.ts", "lane-spend.ts", "redact.ts"]) assert.deepEqual(inModels(closure([root], { lazy: true, skip: notTheFullCli })), [], root);
  // And the layer's own modules are all under src/models: nothing else in src/ imports it except cli-main.ts.
  const importers = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !/\.test\.ts$|\.testkit\.ts$/.test(f)).filter((f) => { const e = edges(join(SRC, f)); return inModels([...e.static, ...e.lazy]).length > 0; });
  assert.deepEqual(importers, ["cli-main.ts"]);
});

const canHook = typeof (nodeModule as { registerHooks?: unknown }).registerHooks === "function";

test("RUNTIME: a cold gate / recorder process loads no module under src/models; `model list` does (control)", { skip: !canHook && "node:module registerHooks is not available on this Node" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "og-isolation-"));
  try {
    const home = join(dir, "home");
    mkdirSync(home);
    // A models.json EXISTS: the layer is configured, and the gate still must not look at it.
    writeFileSync(join(home, "models.json"), JSON.stringify({ version: 1, providers: { p: { kind: "local", baseUrl: "http://127.0.0.1:9/v1", scope: ["*"] } }, aliases: { local: ["p/m"] } }), { mode: 0o600 });
    const hook = join(dir, "record-loads.mjs");
    writeFileSync(hook, [
      'import { registerHooks } from "node:module";',
      'import { writeFileSync } from "node:fs";',
      "const seen = [];",
      "registerHooks({ load(url, context, nextLoad) { seen.push(url); return nextLoad(url, context); } });",
      'process.on("exit", () => { try { writeFileSync(process.env.OG_LOADS, JSON.stringify(seen)); } catch {} });',
    ].join("\n"));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX_)/.test(k)) env[k] = v;
    const run = (args: string[], stdin: string, tag: string): { loads: string[]; status: number | null; stdout: string } => {
      const out = join(dir, `${tag}.json`);
      const r = spawnSync(process.execPath, ["--import", hook, join(SRC, "cli.ts"), ...args], { input: stdin, encoding: "utf8", cwd: dir, env: { ...env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_GATED: "0", OG_LOADS: out } });
      assert.ok(existsSync(out), `${tag}: the loader hook wrote its list (stderr: ${r.stderr.slice(0, 300)})`);
      return { loads: (JSON.parse(readFileSync(out, "utf8")) as string[]).filter((u) => u.startsWith("file:")).map((u) => rel(fileURLToPath(u))), status: r.status, stdout: r.stdout };
    };
    const pre = (command: string) => JSON.stringify({ session_id: "iso", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Bash", tool_input: { command } });
    const destructive = ["rm", "-rf", "build/"].join(" "); // a built-in ask; assembled so this file holds no rule probe

    const allow = run(["gate"], pre("ls -la"), "gate-allow");
    assert.equal(allow.status, 0, allow.stdout);
    const ask = run(["gate"], pre(destructive), "gate-ask");
    assert.equal(ask.status, 2, "nobody to ask in this harness: an ask is a deny (exit 2)");
    const record = run(["hook"], JSON.stringify({ session_id: "iso", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "x" } }), "hook");
    assert.equal(record.status, 0);
    for (const [tag, r] of [["gate allow", allow], ["gate ask", ask], ["hook", record]] as const) {
      assert.ok(r.loads.includes("cli.ts") && r.loads.some((f) => f === "policy.ts" || f === "hook.ts" || f === "ledger.ts"), `${tag}: the hook saw the process's own modules (${r.loads.length})`);
      assert.deepEqual(r.loads.filter((f) => f.startsWith("models/")), [], `${tag} loaded model-layer code`);
      assert.equal(r.loads.includes("cli-main.ts"), false, `${tag} stayed on the lean path`);
    }
    const control = run(["model", "list"], "", "model-list");
    assert.equal(control.status, 0, control.stdout);
    assert.ok(control.loads.includes("models/cli.ts") && control.loads.includes("models/config.ts"), "control: the same detector sees the model layer when it IS loaded");
  } finally { rmTree(dir); }
});
