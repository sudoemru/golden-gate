import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { WorkflowStore } from "./workflow.ts";
import { cachedEvidence, classify, DEFAULT_PRIORS, isMachinePrompt, laneEvidence, replayRoutes, routeHint, routeUsage, routingConfig, suggestLane } from "./route.ts";
import { readFileSync } from "node:fs";
import { rmTree } from "./fs.testkit.ts";

const NOW = Date.parse("2026-10-04T12:00:00.000Z");
let nextId = 1;
const bash = (command: string, response: unknown, o: { hours?: number; failure?: boolean } = {}): LedgerEvent => ({
  id: nextId++, ts: new Date(NOW - (o.hours ?? 1) * 3_600_000).toISOString(), agent: "claude-code", sessionId: "s", eventType: o.failure ? "PostToolUseFailure" : "PostToolUse",
  toolName: "Bash", payload: JSON.stringify({ tool_input: { command }, tool_response: response }), payloadBytes: 1, cwd: "/r", prevHash: "", hash: "",
});
const ok = (out = "done") => ({ stdout: out, stderr: "", interrupted: false });

test("classify names the kind of work from cues in either language, and says unknown rather than guess", () => {
  assert.equal(classify("hangi projelerde X var, tüm dosyaları tara ve envanter çıkar").class, "sweep");
  assert.equal(classify("who calls redact() — draw the call graph").class, "trace");
  assert.equal(classify("buraya kim ulaşıyor, çağrı grafiğini çıkar").class, "trace");
  assert.equal(classify("acil bu yayını izle").class, "unknown", "'izle' is watching a stream, measured 04.10");
  assert.equal(classify("kalan hepsine plan yaz, kararları listele").class, "unknown", "'listele' was a list of decisions, not a sweep");
  assert.equal(classify("decide the architecture for the sync hub").class, "judgment");
  assert.equal(classify("merhaba nasılsın").class, "unknown");
  assert.equal(classify("trace who calls it and scan every file").class, "unknown", "a tie is not a decision");
  assert.equal(classify("look at the parser", "diagnose").class, "trace", "a runner step's kind counts as a cue");
  assert.deepEqual(classify("tüm dosyaları tara").cues, ["tara", "tüm dosyalar"]);
});

test("evidence counts delegations per lane from the tool calls themselves, failures included, quota text as a failure", () => {
  const ev = laneEvidence([
    bash('codex exec -m gpt "trace it" < /dev/null', ok()),
    bash('codex --search exec "look it up"', ok()),
    bash('lane izle "who reaches this"', ok()),
    bash('omp -p "inventory"', { stdout: "", stderr: "Error: usage limit reached", interrupted: false }, { hours: 3 }),
    bash('lane tara "scan"', ok(), { hours: 200 }),
    bash('git commit -m "mentions codex exec in prose"', ok()),
    bash("codex exec 'x'", "boom", { failure: true }),
    bash("codex exec 'bg'", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1" }),
    { ...bash("x", ok()), toolName: "Agent", payload: JSON.stringify({ tool_input: { subagent_type: "Explore", model: "haiku", prompt: "p" }, tool_response: { status: "completed" } }) },
  ], NOW);
  assert.deepEqual(ev.get("codex"), { lane: "codex", runs: 5, failed: 1, background: 1, quotaAt: null, okAt: new Date(NOW - 3_600_000).toISOString() });
  assert.equal(ev.get("omp")!.runs, 1, "the 200-hour-old run is outside the week");
  assert.equal(ev.get("omp")!.failed, 1);
  assert.ok(ev.get("omp")!.quotaAt, "usage limit text marks a quota hit");
  assert.equal(ev.get("claude")!.runs, 1);
});

test("a quota hit is the error at the end of a run, not a page of output that discusses rate limits", () => {
  const prose = "x".repeat(2000) + " the claim endpoint has a rate limit and a usage limit section in docs " + "y".repeat(2000);
  const ev = laneEvidence([
    bash('omp -p "review the limiter"', { stdout: prose, stderr: "", interrupted: false }),
    bash('codex exec "a"', { stdout: "hook: Stop\nERROR: Your workspace is out of credits. Ask your workspace owner to refill", stderr: "", interrupted: false }),
  ], NOW);
  assert.equal(ev.get("omp")!.quotaAt, null, "rate-limit prose in the middle of a review is not a quota hit");
  assert.equal(ev.get("omp")!.failed, 0);
  assert.ok(ev.get("codex")!.quotaAt, "the real error, at the end of stdout, is");
});

test("the suggestion follows the class's prior, skips a lane that hit its quota in the last day, and explains itself", () => {
  const evidence = laneEvidence([bash('omp -p "x"', { stdout: "out of credits", stderr: "", interrupted: false }, { hours: 2 }), bash("codex exec y", ok())], NOW);
  const s = suggestLane("tüm dosyaları tara ve envanter çıkar", { evidence, priors: DEFAULT_PRIORS, now: NOW })!;
  assert.equal(s.class, "sweep");
  assert.equal(s.lane, "codex", "omp is first for a sweep but out of quota");
  assert.match(s.why.join(" · "), /omp skipped: quota hit 2 h ago/);
  assert.match(s.why.join(" · "), /codex: 1 run in 7 d, 0 failed/);
  assert.equal(suggestLane("merhaba", { evidence, priors: DEFAULT_PRIORS, now: NOW }), null, "unknown work: no suggestion");
  const recovered = laneEvidence([
    bash('omp -p "x"', { stdout: "out of credits", stderr: "", interrupted: false }, { hours: 2 }),
    bash('omp -p "y"', ok(), { hours: 1 }),
  ], NOW);
  assert.equal(suggestLane("tüm dosyaları tara", { evidence: recovered, priors: DEFAULT_PRIORS, now: NOW })!.lane, "omp", "a run that worked after the quota hit clears it");
  const only = suggestLane("tüm dosyaları tara", { evidence, priors: DEFAULT_PRIORS, now: NOW, allowed: ["claude"] })!;
  assert.equal(only.lane, "claude", "only the lanes this run may use");
});

test("routing config comes from the home policy, invalid entries dropped, apply off unless said", () => {
  assert.deepEqual(routingConfig({ version: 1, default: "allow", rules: [] }), { priors: DEFAULT_PRIORS, apply: false, hint: false });
  const c = routingConfig({ version: 1, default: "allow", rules: [], routing: { priors: { sweep: ["claude", "nonsense"], trace: "codex" }, apply: true } } as never);
  assert.deepEqual(c.priors.sweep, ["claude"]);
  assert.deepEqual(c.priors.trace, DEFAULT_PRIORS.trace, "a malformed list keeps the default");
  assert.equal(c.apply, true);
});

test("`opengate todo --run --dry-run` shows planned and suggested lanes; --auto-lane changes only pending steps and leaves a receipt", () => {
  const home = mkdtempSync(join(tmpdir(), "og-route-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    // Each lane drains its stdin: a lane that exits without reading the brief (`true`) made the runner's write fail with EPIPE under a loaded full suite.
    const drain = [process.execPath, "-e", "process.stdin.resume()"];
    writeFileSync(join(og, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], lanes: { codex: drain, omp: drain, claude: drain, manual: null } }));
    const ledger = new Ledger(join(og, "ledger.db"));
    const wf = new WorkflowStore(ledger).start({ name: "t", sessionId: "s", steps: [
      { kind: "research", title: "tüm dosyaları tara, envanter çıkar", lane: "claude" },
      { kind: "change", title: "fix the parser", lane: "manual" },
    ] });
    ledger.close();
    const env = { ...process.env, HOME: home, OPENGATE_HOME: og };
    const cli = join(import.meta.dirname, "cli.ts");
    const run = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...a], { env, encoding: "utf8" });
    const dry = run("todo", "--run", String(wf.id), "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /step 1: planned claude → suggested omp \(sweep/);
    assert.match(dry.stdout, /step 2: planned manual → suggested codex .*manual stays manual/);
    const wouldBe = run("todo", "--run", String(wf.id), "--dry-run", "--auto-lane");
    assert.match(wouldBe.stdout, /would apply/);
    const applied = run("todo", "--run", String(wf.id), "--auto-lane");
    assert.equal(applied.status, 0, applied.stderr);
    const after = new Ledger(join(og, "ledger.db"));
    const steps = new WorkflowStore(after).get(wf.id)!.steps;
    const receipts = after.recent(20).filter((e) => e.eventType === "LaneApplied");
    after.close();
    assert.equal(steps[0]!.lane, "omp");
    assert.equal(steps[1]!.lane, "manual", "a human's lane is never overridden");
    assert.equal(receipts.length >= 1, true);
    assert.deepEqual(JSON.parse(receipts[0]!.payload!).from, "claude");
  } finally {
    rmTree(home);
  }
});

test("the evidence cache reads only events newer than its last pass, keeps a week, and rebuilds from a broken file", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-route-cache-"));
  try {
    const ledger = new Ledger(join(dir, "ledger.db"));
    const cache = join(dir, "lane-evidence.json");
    const at = (hoursAgo: number) => ({ ts: new Date(Date.now() - hoursAgo * 3_600_000).toISOString() });
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: 'omp -p "a"' }, tool_response: { stdout: "ok", stderr: "" } } }, at(1));
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: 'omp -p "old"' }, tool_response: { stdout: "ok", stderr: "" } } }, at(24 * 9));
    assert.equal(cachedEvidence(ledger, cache, Date.now()).get("omp")!.runs, 1, "the nine-day-old run is outside the week");
    const first = JSON.parse(readFileSync(cache, "utf8")) as { lastId: number; runs: unknown[] };
    assert.equal(first.runs.length, 1);
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "codex exec b" }, tool_response: { stdout: "", stderr: "ERROR: Your workspace is out of credits" } } }, at(0));
    const second = cachedEvidence(ledger, cache, Date.now());
    assert.equal(second.get("omp")!.runs, 1);
    assert.equal(second.get("codex")!.failed, 1);
    assert.ok(second.get("codex")!.quotaAt);
    assert.ok((JSON.parse(readFileSync(cache, "utf8")) as { lastId: number }).lastId > first.lastId);
    writeFileSync(cache, "{not json");
    assert.equal(cachedEvidence(ledger, cache, Date.now()).get("codex")!.runs, 1, "a broken cache is rebuilt, not trusted");
    ledger.close();
  } finally {
    rmTree(dir);
  }
});

test("one word is one cue: 'taraması' does not count as both 'tarama' and 'taraması'", () => {
  assert.deepEqual(classify("kesit taraması bitince raporu ver").cues, ["taraması"]);
  assert.deepEqual(classify("tüm dosyaları tara").cues, ["tara", "tüm dosyalar"]);
});

test("prompts a machine wrote are not the operator's: tool-event dumps, continuation summaries, compiler inputs", () => {
  assert.equal(isMachinePrompt('Project: /Users/x [115] PostToolUse Bash {"tool_input":{"command":"ls"}}'), true);
  assert.equal(isMachinePrompt("This session is being continued from a previous conversation that ran out of context."), true);
  assert.equal(isMachinePrompt('notes: {"tool_input":{"a":1}} and {"tool_input":{"b":2}}'), true);
  assert.equal(isMachinePrompt("<task-notification>done</task-notification>"), true);
  assert.equal(isMachinePrompt("hangi projelerde redact var, tüm dosyaları tara"), false);
  const r = replayRoutes(["hangi projelerde redact var, tüm dosyaları tara", "kesit taraması bitince raporu ver"], { floor: 2 });
  assert.equal(r.byFloor[2], 1, "the status question has one cue, not two");
});

test("the prompt-time line speaks only for a sweep or a trace, names the lane and its week, and stays silent otherwise", () => {
  const evidence = laneEvidence([bash('omp -p "x"', ok()), bash('omp -p "y"', ok())], NOW);
  const h = routeHint("kalan 22 videoyu tara", { evidence, priors: DEFAULT_PRIORS, now: NOW })!;
  assert.equal(h.lane, "omp");
  assert.match(h.line, /^Golden Gate: this looks like a sweep \(tara\) — the omp lane takes these \(2 runs this week, 0 failed\)/);
  assert.ok(h.line.length <= 200, `${h.line.length} chars`);
  assert.equal(routeHint("decide the architecture", { evidence, priors: DEFAULT_PRIORS, now: NOW }), null, "judgment stays in the main loop");
  assert.equal(routeHint("merhaba", { evidence, priors: DEFAULT_PRIORS, now: NOW }), null);
  assert.equal(routeHint('Project: /x [1] PostToolUse Bash {"tool_input":{}} {"tool_input":{}} tara', { evidence, priors: DEFAULT_PRIORS, now: NOW }), null, "a machine's prompt");
  assert.equal(routeHint("kalan 22 videoyu tara", { evidence, priors: DEFAULT_PRIORS, now: NOW, floor: 2 }), null, "one cue is under a floor of two");
});

test("route usage: a hint is taken when the agent hands work to that lane before the next prompt", () => {
  let id = 1000;
  const e = (sessionId: string, eventType: string, payload: unknown, toolName: string | null = null, agent = "claude-code"): LedgerEvent => ({
    id: id++, ts: new Date(NOW).toISOString(), agent, sessionId, eventType, toolName, payload: JSON.stringify(payload), payloadBytes: 1, cwd: "/r", prevHash: "", hash: "",
  });
  const u = routeUsage([
    e("s1", "UserPromptSubmit", { prompt: "kalan videoları tara" }),
    e("s1", "RouteHint", { class: "sweep", lane: "omp" }, null, "opengate"),
    e("s1", "PostToolUse", { tool_input: { command: 'omp -p "scan"' }, tool_response: { stdout: "ok", stderr: "" } }, "Bash"),
    e("s2", "UserPromptSubmit", { prompt: "arşivi tara" }),
    e("s2", "RouteHint", { class: "sweep", lane: "omp" }, null, "opengate"),
    e("s2", "PostToolUse", { tool_input: { command: "grep -rn x ." }, tool_response: { stdout: "", stderr: "" } }, "Bash"),
    e("s2", "UserPromptSubmit", { prompt: "next" }),
    e("s2", "PostToolUse", { tool_input: { command: 'omp -p "late"' }, tool_response: { stdout: "ok", stderr: "" } }, "Bash"),
  ]);
  assert.deepEqual(u, { hints: 2, taken: 1, otherLane: 0, byClass: { sweep: { hints: 2, taken: 1 } } });
});

test("with routing.hint on, the prompt hook prints the line and leaves a RouteHint receipt; off, it says nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "og-routehint-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    const env = { ...process.env, HOME: home, OPENGATE_HOME: og, OPENGATE_HINT: "pointer" };
    const cli = join(import.meta.dirname, "cli.ts");
    const prompt = (text: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "hook", "--hint"], {
      env, encoding: "utf8", input: JSON.stringify({ session_id: "s1", cwd: home, hook_event_name: "UserPromptSubmit", prompt: text }),
    });
    const off = prompt("kalan 22 videoyu tara");
    assert.equal(off.status, 0);
    assert.doesNotMatch(off.stdout, /looks like a sweep/);
    writeFileSync(join(og, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], routing: { hint: true } }));
    const on = prompt("kalan 22 videoyu tara");
    assert.equal(on.status, 0);
    assert.match(on.stdout, /Golden Gate: this looks like a sweep \(tara\) — the omp lane/);
    const ledger = new Ledger(join(og, "ledger.db"));
    const r = ledger.recent(10).find((x) => x.eventType === "RouteHint");
    ledger.close();
    assert.ok(r);
    assert.equal((JSON.parse(r!.payload!) as { lane: string }).lane, "omp");
  } finally {
    rmTree(home);
  }
});
