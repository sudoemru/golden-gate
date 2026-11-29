import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { indexPending } from "./search.ts";
import { EmbeddingStore, unit, type Embedder } from "./embed.ts";
import { RECALL_DEADLINE_MS, WARM_THROTTLE_MS, interactiveEmbedder, warmEmbedder, withDeadline } from "./embed-deadline.ts";
import { degradedLine, recallPoolMaybeHybrid, waited } from "./recall-hybrid.ts";
import { searchHybrid } from "./search-semantic.ts";
import { rmTree } from "./fs.testkit.ts";
import { startSlowOllama } from "./slow-ollama.testkit.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const vec = (): Float32Array => unit([1, 0, 0, 0]);

/** A cold model: every call answers only after `ms`. */
const cold = (ms: number): Embedder & { calls: number } => {
  const e = {
    model: "bge-m3", calls: 0,
    embed(texts: string[]) { e.calls++; return new Promise<Float32Array[]>((r) => { const t = setTimeout(() => r(texts.map(vec)), ms); t.unref(); }); },
  };
  return e;
};

test("withDeadline: a call that outlasts the shared deadline rejects at it, once-only onSlow, later calls reject at once", async () => {
  let slow = 0;
  const e = withDeadline(cold(5000), 150, () => { slow++; });
  const t0 = performance.now();
  await assert.rejects(e.embed(["a"], "query"), /deadline/);
  const took = performance.now() - t0;
  assert.ok(took >= 120 && took < 1000, `cut at ~150 ms, took ${took}`);
  const t1 = performance.now();
  await assert.rejects(e.embed(["b"], "document"), /deadline/);
  assert.ok(performance.now() - t1 < 50, "past the deadline a call does not even wait");
  assert.equal(slow, 1);
});

test("withDeadline: the embedder's own timeout counts as slow (warm), a refused connection does not (nothing to warm)", async () => {
  let slow = 0;
  const timesOut: Embedder = { model: "bge-m3", embed: () => Promise.reject(new Error("embed: timeout")) };
  await assert.rejects(withDeadline(timesOut, 5000, () => { slow++; }).embed(["a"], "query"), /timeout/);
  assert.equal(slow, 1);
  const refused: Embedder = { model: "bge-m3", embed: () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:11434")) };
  await assert.rejects(withDeadline(refused, 5000, () => { slow++; }).embed(["a"], "query"), /ECONNREFUSED/);
  assert.equal(slow, 1, "Ollama not running is not a cold model");
});

test("withDeadline: a warm model passes through untouched and onSlow never fires", async () => {
  let slow = 0;
  const e = withDeadline(cold(5), 500, () => { slow++; });
  const [v] = await e.embed(["a"], "query");
  assert.deepEqual([...v!], [...vec()]);
  assert.equal(slow, 0);
});

test("withDeadline: an abandoned call that fails later is not an unhandled rejection; dispatch is kept", async () => {
  const unhandled: unknown[] = [];
  const on = (x: unknown): void => { unhandled.push(x); };
  process.on("unhandledRejection", on);
  try {
    const failing: Embedder = {
      model: "bge-m3",
      embed: () => new Promise((_, no) => setTimeout(() => no(new Error("late ECONNRESET")), 120)),
      dispatch: () => ({ sent: Promise.resolve(), done: new Promise((_, no) => setTimeout(() => no(new Error("late")), 120)) }),
    };
    const e = withDeadline(failing, 30);
    assert.ok(e.dispatch, "dispatch survives wrapping");
    await assert.rejects(e.embed(["a"], "query"), /deadline/);
    await assert.rejects(e.dispatch!(["a"], "query").done, /deadline/);
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(unhandled, []);
  } finally { process.off("unhandledRejection", on); }
});

test("warmEmbedder: starts once, throttles a burst, skips the in-process model, never throws", () => {
  const home = mkdtempSync(join(tmpdir(), "og-warm-"));
  try {
    const started: string[] = [];
    const cfg = { provider: "ollama" as const, model: "bge-m3", timeoutMs: 1500 };
    let now = 1_000_000;
    const deps = { home, now: () => now, start: (h: string, m: string) => { started.push(`${h} ${m}`); } };
    assert.equal(warmEmbedder(cfg, { OPENGATE_OLLAMA_HOST: "http://127.0.0.1:9" }, deps), "started");
    assert.deepEqual(started, ["http://127.0.0.1:9 bge-m3"]);
    assert.equal(warmEmbedder(cfg, {}, deps), "throttled");
    now += WARM_THROTTLE_MS - 1;
    assert.equal(warmEmbedder(cfg, {}, deps), "throttled");
    now += 2;
    assert.equal(warmEmbedder(cfg, {}, deps), "started");
    assert.equal(started.length, 2);
    assert.equal(warmEmbedder({ provider: "local", model: "x", timeoutMs: 8000 }, {}, deps), "skipped");
    const fresh = mkdtempSync(join(tmpdir(), "og-warm2-"));
    try {
      assert.equal(warmEmbedder(cfg, {}, { home: fresh, now: () => 5, start: () => { throw new Error("spawn failed"); } }), "skipped", "a failing start is swallowed");
    } finally { rmTree(fresh); }
  } finally { rmTree(home); }
});

test("interactiveEmbedder: Ollama gets the deadline and a capped timeout; the in-process model is left alone", () => {
  const o = interactiveEmbedder({ provider: "ollama", model: "bge-m3", timeoutMs: 10_000 });
  assert.equal(o.deadlineMs, RECALL_DEADLINE_MS);
  assert.equal(typeof o.onSlow, "function");
  const l = interactiveEmbedder({ provider: "local", model: "x", timeoutMs: 8000 });
  assert.equal(l.deadlineMs, undefined);
});

function recallFixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-cold-rec-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const ev = ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: "/p/a.ts" } } });
  const store = new MemoryStore(ledger);
  store.add({ kind: "fact", content: "deploys with ops/deploy.sh on friday", scope: "/p", confidence: 0.8, sourceEventIds: [ev.id] });
  return { dir, ledger, store, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("recall with a cold embedder answers by words inside the deadline, says how long it waited, and warms once", async () => {
  const f = recallFixture();
  try {
    const embedder = cold(10_000);
    let slow = 0;
    const t0 = performance.now();
    const { pool, info } = await recallPoolMaybeHybrid(
      { store: f.store, events: f.ledger.scanAll(), query: "deploy friday" },
      { embedder, embeddings: new EmbeddingStore(f.ledger), deadlineMs: 300, onSlow: () => { slow++; } },
    );
    const took = performance.now() - t0;
    assert.ok(took < 1500, `answered in ${Math.round(took)} ms, not the model's 10 s`);
    assert.equal(pool.length, 1);
    assert.match(pool[0]!.content, /deploy\.sh/);
    assert.equal(pool[0]!.via, "lexical");
    assert.equal(info?.status, "unavailable");
    assert.ok(info!.ms >= 250 && info!.ms < 1500, `waited ${info!.ms}`);
    assert.equal(slow, 1, "one warm-up for the read, not one per call");
    const line = degradedLine(info)!;
    assert.match(line, /bge-m3 did not answer in \d{3} ms — these matched by words only/);
  } finally { f.cleanup(); }
});

test("a long-lived embedder gets a fresh clock for every read (MCP keeps one for hours)", async () => {
  const f = recallFixture();
  try {
    const semantic = { embedder: cold(10_000), embeddings: new EmbeddingStore(f.ledger), deadlineMs: 200 };
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now();
      const { info } = await recallPoolMaybeHybrid({ store: f.store, events: f.ledger.scanAll(), query: "deploy friday" }, semantic);
      // The 2nd read must also WAIT its own ~200 ms (a spent clock would reject instantly and report ~0).
      assert.ok(info!.ms >= 150, `read ${i + 1} waited ${info!.ms} ms`);
      assert.ok(performance.now() - t0 < 1500);
    }
  } finally { f.cleanup(); }
});

test("search with a cold embedder returns the word hits within the deadline and reports the wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cold-search-"));
  try {
    const ledger = new Ledger(join(dir, "ledger.db"));
    new NoteStore(ledger).add({ kind: "friction", content: "Telegram setup needs the operator's own bot", sessionId: "s" });
    indexPending(ledger.database);
    const t0 = performance.now();
    const r = await searchHybrid(ledger.database, "Telegram", {}, { embedder: cold(10_000), deadlineMs: 250 });
    assert.ok(performance.now() - t0 < 1500);
    assert.equal(r.hits.length, 1);
    assert.equal(r.info?.status, "unavailable");
    assert.match(degradedLine(r.info)!, /did not answer in \d{3} ms — these matched by words only/);
    ledger.close();
  } finally { rmTree(dir); }
});

test("waited() reads like a person would say it", () => {
  assert.equal(waited(3), "3 ms");
  assert.equal(waited(999), "999 ms");
  assert.equal(waited(1500), "1.5 s");
  assert.equal(waited(2004), "2.0 s");
  assert.equal(waited(-5), "0 ms");
});

test("opengate recall against a COLD Ollama answers in about the deadline, prints the wait, and warms the model in the background", async () => {
  const f = recallFixture();
  const srv = await startSlowOllama(30_000);
  try {
    writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, embed: { provider: "ollama", model: "bge-m3", timeoutMs: 10_000 } }));
    f.ledger.close();
    const t0 = performance.now();
    const out: { code: number | null; text: string } = await new Promise((res) => {
      const c = spawn(process.execPath, [CLI, "recall", "deploy friday"], {
        env: { ...process.env, OPENGATE_HOME: f.dir, OPENGATE_EMBED: "ollama", OPENGATE_OLLAMA_HOST: srv.url, OPENGATE_NO_UPDATE_CHECK: "1" },
      });
      let s = "";
      c.stdout.on("data", (d) => { s += d; });
      c.stderr.on("data", (d) => { s += d; });
      c.on("close", (code) => res({ code, text: s }));
    });
    const wall = performance.now() - t0;
    assert.equal(out.code, 0, out.text);
    assert.match(out.text, /deploy\.sh/);
    assert.match(out.text, /bge-m3 did not answer in [12]\.\d s — these matched by words only/);
    // The printed wait (<= ~2.x s) is the load-independent proof; the wall also holds CLI start-up, which is seconds on a loaded host.
    assert.ok(wall < 9000, `wall ${Math.round(wall)} ms (policy timeout was 10 s)`);
    // The query and the document batch were sent before the cut; the warm-up is the request AFTER it.
    const until = Date.now() + 5000;
    while (srv.requests.length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(srv.requests.length >= 3, `the background warm-up reached Ollama (${srv.requests.length} requests)`);
    assert.ok(existsSync(join(f.dir, "embed-warm.json")));
  } finally {
    await srv.close();
    rmTree(f.dir);
  }
});
