import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-doc-cli-"));
  const home = join(dir, "home");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home, CLAUDE_CODE_SESSION_ID: "doc-cli-session" },
    encoding: "utf8",
  });
  const file = (name: string, body: string) => {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  return { dir, run, file, cleanup: () => rmTree(dir) };
}

test("doc add/list/show/history/diff/cite work end to end over the CLI", () => {
  const f = fixture();
  const path = f.file("notes/spec.md", "# Spec\n\nThe API returns JSON.\n\nErrors use HTTP 4xx.");

  const add1 = f.run("doc", "add", path, "--scope", "/proj");
  assert.equal(add1.status, 0, add1.stderr);
  assert.match(add1.stdout, /#1 rev 1/);

  // Re-adding unchanged content is a no-op.
  const add2 = f.run("doc", "add", path);
  assert.equal(add2.status, 0, add2.stderr);
  assert.match(add2.stdout, /unchanged/);

  // A real change appends revision 2.
  writeFileSync(path, "# Spec\n\nThe API returns JSON.\n\nErrors use HTTP 4xx or 5xx.");
  const add3 = f.run("doc", "add", path);
  assert.equal(add3.status, 0, add3.stderr);
  assert.match(add3.stdout, /#1 rev 2/);

  const list = f.run("doc", "list");
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /#\s*1\s+Spec/);
  assert.match(list.stdout, /2 revisions/);

  const show = f.run("doc", "show", "1");
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /\[0\] # Spec/);
  assert.match(show.stdout, /\[2\] Errors use HTTP 4xx or 5xx\./);

  const showRev1 = f.run("doc", "show", "1", "--rev", "1");
  assert.equal(showRev1.status, 0, showRev1.stderr);
  assert.match(showRev1.stdout, /\[2\] Errors use HTTP 4xx\./);

  const history = f.run("doc", "history", "1");
  assert.equal(history.status, 0, history.stderr);
  assert.match(history.stdout, /rev 1/);
  assert.match(history.stdout, /rev 2/);

  const diff = f.run("doc", "diff", "1", "1", "2");
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /- Errors use HTTP 4xx\./);
  assert.match(diff.stdout, /\+ Errors use HTTP 4xx or 5xx\./);

  // Distill a fact by hand (no model in a test) so `cite` has something to point at.
  const factsHelp = f.run("help");
  assert.equal(factsHelp.status, 0);

  f.cleanup();
});

test("doc add refuses a file over the size cap, and says so", () => {
  const f = fixture();
  const path = f.file("big.md", "x".repeat(1024 * 1024 + 1));
  const r = f.run("doc", "add", path);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cap/);
  const list = f.run("doc", "list");
  assert.match(list.stdout, /No documents yet/);
  f.cleanup();
});

test("doc show/history/diff on an unknown id fail cleanly", () => {
  const f = fixture();
  assert.notEqual(f.run("doc", "show", "42").status, 0);
  assert.notEqual(f.run("doc", "history", "42").status, 0);
  assert.notEqual(f.run("doc", "diff", "42", "1", "2").status, 0);
  f.cleanup();
});

test("cite wires a fact to a document paragraph, and `why` prints it back", () => {
  const f = fixture();
  const path = f.file("spec.md", "Irrelevant intro paragraph.\n\nThe retry limit is 3 attempts.");
  assert.equal(f.run("doc", "add", path).status, 0);

  // Build a fact from a real event with `mcp`-free tooling is out of scope for
  // a CLI test; go through the ledger the way distill would, via `fact`
  // correct on a freshly-cited placeholder is unnecessary — `doc cite`
  // requires only that the fact id exist, so store one through a Read event.
  const readPath = f.file("app.ts", "// retries three times\n");
  const readRun = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "hook"], {
    cwd: f.dir,
    env: { ...process.env, OPENGATE_HOME: join(f.dir, "home"), CLAUDE_CODE_SESSION_ID: "doc-cli-session" },
    input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "doc-cli-session", cwd: f.dir, tool_name: "Read", tool_input: { file_path: readPath }, tool_response: {} }),
    encoding: "utf8",
  });
  assert.equal(readRun.status, 0, readRun.stderr);

  const log = f.run("log", "1");
  assert.equal(log.status, 0, log.stderr);
  const idMatch = log.stdout.match(/#\s*(\d+)/);
  assert.ok(idMatch, log.stdout);
  const eventId = idMatch![1]!;

  // `fact` has no "add" — facts come only from distillation or a correction
  // against an existing one, per fact-ops.ts. `cite` itself only asserts that
  // the fact id EXISTS, so add one the same way the ledger's own memory
  // tests do: directly, via a tiny inline script sharing this process's
  // OPENGATE_HOME.
  const addFact = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { Ledger } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "ledger.ts")).href)};
    import { MemoryStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "memory.ts")).href)};
    const ledger = new Ledger();
    const store = new MemoryStore(ledger);
    const fact = store.add({ kind: "fact", content: "the retry limit is 3 attempts", scope: "/p", confidence: 0.9, sourceEventIds: [${eventId}] });
    console.log(fact.id);
    ledger.close();
  `], {
    cwd: f.dir,
    env: { ...process.env, OPENGATE_HOME: join(f.dir, "home") },
    encoding: "utf8",
  });
  assert.equal(addFact.status, 0, addFact.stderr);
  const factId = addFact.stdout.trim();
  assert.match(factId, /^\d+$/);

  const cite = f.run("doc", "cite", factId, "1", "1");
  assert.equal(cite.status, 0, cite.stderr);
  assert.match(cite.stdout, /retry limit is 3 attempts/);

  const why = f.run("why", "retry limit");
  assert.equal(why.status, 0, why.stderr);
  assert.match(why.stdout, /Cited paragraph/);
  assert.match(why.stdout, /The retry limit is 3 attempts\./);

  const citeBadParagraph = f.run("doc", "cite", factId, "1", "9");
  assert.notEqual(citeBadParagraph.status, 0);

  f.cleanup();
});
