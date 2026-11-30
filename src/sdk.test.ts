import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as sdk from "./sdk.ts";
import type { EventInput, LedgerEvent } from "./sdk.ts";
import { rmTree } from "./fs.testkit.ts";

const runtimeExports = [
  "AgentStore",
  "GoalStore",
  "Ledger",
  "MemoryStore",
  "NoteStore",
  "ReportStore",
  "RuleStore",
  "TaskStore",
  "coach",
  "compileContext",
  "critical",
  "decisionContent",
  "defaultDbPath",
  "estTokens",
  "factHistory",
  "fileHistory",
  "findings",
  "indexPending",
  "maintain",
  "opengateHome",
  "recall",
  "redact",
  "redactValue",
  "search",
] as const;

test("the SDK exposes every documented contract as a function or class", () => {
  assert.deepEqual(Object.keys(sdk).sort(), [...runtimeExports].sort());
  for (const name of runtimeExports) assert.equal(typeof sdk[name], "function", name);

  const input: EventInput = { agent: "test", sessionId: "s", eventType: "test" };
  const event = null as LedgerEvent | null;
  assert.equal(input.agent, "test");
  assert.equal(event, null);
});

test("importing the SDK prints nothing and does not exit", () => {
  const child = spawnSync(
    process.execPath,
    ["-e", "process.exit = (code) => { throw new Error(`process.exit(${code})`) }; await import('./src/sdk.ts')"],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
});

test("an SDK-only flow preserves receipts from event through search and context", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-sdk-flow-"));
  const ledger = new sdk.Ledger(join(dir, "ledger.db"));
  try {
    const source = ledger.append({
      agent: "test",
      sessionId: "sdk-session",
      eventType: "PostToolUse",
      toolName: "Read",
      payload: { result: "quartz deployments require the release lock" },
      cwd: "/sdk-project",
    });
    const memories = new sdk.MemoryStore(ledger);
    const memory = memories.add({
      kind: "fact",
      content: "Quartz deployments require the release lock",
      scope: "/sdk-project",
      confidence: 0.95,
      sourceEventIds: [source.id],
    });

    assert.equal(sdk.indexPending(ledger.database), 2);
    const hits = sdk.search(ledger.database, "quartz", { kind: "memory", scope: "/sdk-project" });
    assert.deepEqual(hits.map((hit) => hit.id), [memory.id]);

    const context = sdk.compileContext(
      {
        store: memories,
        tasks: new sdk.TaskStore(ledger),
        reports: new sdk.ReportStore(ledger),
        events: ledger.scanAll(),
        db: ledger.database,
      },
      { scope: "/sdk-project", query: "quartz" },
    );
    assert.match(context.text, new RegExp(`\\[m#${memory.id}\\] Quartz deployments require the release lock`));
    assert.deepEqual(memories.sourcesOf(memory.id), [source.id]);
    assert.equal(ledger.verify().ok, true);
  } finally {
    ledger.close();
    rmTree(dir);
  }
});

test("a built file dependency resolves @sudoemru/open-gate/sdk with the curated exports", () => {
  // Build a COPY of the package, never the repo's own dist/. Measured 25.09:
  // `npm install -g .` links the global package to this repo, so building
  // dist/ here from a test silently deployed whatever was on disk — mid-merge
  // included — to the operator's live hooks on every `npm test`.
  const pkg = mkdtempSync(join(tmpdir(), "og-sdk-build-"));
  for (const entry of ["package.json", "tsconfig.json", "src", "skills", "packs", "README.md", "LICENSE", "CHANGELOG.md"]) {
    if (existsSync(join(process.cwd(), entry))) cpSync(join(process.cwd(), entry), join(pkg, entry), { recursive: true });
  }
  // A junction needs no admin rights on Windows; elsewhere the type is ignored.
  symlinkSync(join(process.cwd(), "node_modules"), join(pkg, "node_modules"), process.platform === "win32" ? "junction" : "dir"); // types + tsc, read-only use
  // tsc through node: node_modules/.bin/tsc is a shell script that Windows cannot start.
  const tsc = join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
  const build = spawnSync(process.execPath, [tsc, "-p", join(pkg, "tsconfig.json")], { cwd: pkg, encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const dir = mkdtempSync(join(tmpdir(), "og-sdk-package-"));
  try {
    const packageJson = {
      name: "opengate-sdk-consumer",
      private: true,
      type: "module",
      dependencies: { "@sudoemru/open-gate": `file:${pkg}` },
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson));
    // Windows: npm is npm.cmd, which only starts through a shell; the arguments are fixed, nothing to inject.
    const win = process.platform === "win32";
    const install = spawnSync(
      win ? "npm.cmd" : "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: dir, encoding: "utf8", shell: win },
    );
    assert.equal(install.status, 0, install.stderr || install.stdout);

    const imported = spawnSync(
      process.execPath,
      ["-e", "const sdk = await import('@sudoemru/open-gate/sdk'); console.log(JSON.stringify(Object.keys(sdk).sort()))"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.deepEqual(JSON.parse(imported.stdout), [...runtimeExports].sort());
    const installed = JSON.parse(readFileSync(join(dir, "node_modules/@sudoemru/open-gate/package.json"), "utf8")) as { bin: unknown };
    assert.deepEqual(installed.bin, { opengate: "./dist/cli.js" });
  } finally {
    rmTree(dir);
    rmTree(pkg);
  }
});
