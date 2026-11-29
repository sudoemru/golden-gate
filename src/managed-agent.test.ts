import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { followSession, parseSseFrames, type ManagedAgentEvent } from "./managed-agent.ts";
import { rmTree } from "./fs.testkit.ts";

// -- T1: SSE framing, no network at all --------------------------------------

async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  const enc = new TextEncoder();
  for (const p of parts) yield enc.encode(p);
}

test("parseSseFrames: two data: frames become two parsed objects", async () => {
  const out: unknown[] = [];
  for await (const e of parseSseFrames(chunks('data: {"type":"a"}\n\n', 'data: {"type":"b"}\n\n'), () => assert.fail("no malformed frame here"))) {
    out.push(e);
  }
  assert.deepEqual(out, [{ type: "a" }, { type: "b" }]);
});

test("parseSseFrames: a frame split across chunk boundaries still parses", async () => {
  const out: unknown[] = [];
  for await (const e of parseSseFrames(chunks('data: {"typ', 'e":"a"}\n\n'), () => assert.fail("no malformed frame here"))) {
    out.push(e);
  }
  assert.deepEqual(out, [{ type: "a" }]);
});

test("parseSseFrames: a malformed frame is skipped and counted, good ones still arrive", async () => {
  let malformed = 0;
  const out: unknown[] = [];
  for await (const e of parseSseFrames(chunks('data: {"type":"a"}\n\n', "data: not json at all\n\n", 'data: {"type":"b"}\n\n'), () => malformed++)) {
    out.push(e);
  }
  assert.equal(malformed, 1);
  assert.deepEqual(out, [{ type: "a" }, { type: "b" }]);
});

// -- A fake Managed Agents server: history endpoint + SSE stream endpoint ---

type FakeServerOpts = {
  history?: ManagedAgentEvent[];
  streamEvents: ManagedAgentEvent[];
  /** Destroy the connection after this many stream events instead of ending cleanly. */
  dropAfter?: number;
};

function fakeManagedAgentsServer(opts: FakeServerOpts): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.includes("/events/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let i = 0;
      const send = () => {
        if (i >= opts.streamEvents.length) { res.end(); return; }
        if (opts.dropAfter !== undefined && i >= opts.dropAfter) { res.socket?.destroy(); return; }
        res.write(`data: ${JSON.stringify(opts.streamEvents[i])}\n\n`);
        i++;
        setImmediate(send);
      };
      send();
      return;
    }
    if (url.includes("/events")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: opts.history ?? [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        server,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function ledgerFixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-managed-agent-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

// -- T2: happy path -----------------------------------------------------------

test("followSession: records each tool_use as PostToolUse and stops at status_idle with --until done", async () => {
  const { ledger, cleanup } = ledgerFixture();
  const fake = await fakeManagedAgentsServer({
    streamEvents: [
      { type: "agent.tool_use", id: "sevt_1", name: "bash", input: { command: "ls" } },
      { type: "agent.tool_use", id: "sevt_2", name: "write", input: { path: "x.txt" } },
      { type: "agent.tool_use", id: "sevt_3", name: "bash", input: { command: "cat x.txt" } },
      { type: "session.status_idle" },
    ],
  });
  try {
    const result = await followSession({
      sessionId: "sesn_abcdefghijk",
      key: "test-key",
      ledger,
      untilDone: true,
      baseUrl: fake.url,
    });
    assert.equal(result.outcome, "done");
    assert.equal(result.recorded, 3);
    assert.equal(result.malformed, 0);
    assert.equal(result.lastEventId, "sevt_3"); // status_idle carries no id

    const rows = ledger.scanAll().filter((e) => e.eventType === "PostToolUse");
    assert.equal(rows.length, 3);
    for (const row of rows) assert.equal(row.agent, "managed:sesn_abc"); // session_id.slice(0, 8)
    assert.equal(rows[0]!.toolName, "bash");
    assert.equal(rows[1]!.toolName, "write");
  } finally {
    cleanup();
    await fake.close();
  }
});

test("followSession: a secret in tool input is redacted before it reaches the ledger", async () => {
  const { ledger, cleanup } = ledgerFixture();
  // Built at runtime, not written as one contiguous literal, on purpose: this
  // repo's own publish gate scans file content for exactly this shape.
  const fakeToken = "sk-ant-" + "abcdefghijklmnopqrstuvwxyz";
  const fake = await fakeManagedAgentsServer({
    streamEvents: [
      { type: "agent.tool_use", id: "sevt_1", name: "bash", input: { command: `curl -H 'Authorization: Bearer ${fakeToken}' https://example.com` } },
      { type: "session.status_idle" },
    ],
  });
  try {
    await followSession({ sessionId: "sesn_secrettest", key: "test-key", ledger, untilDone: true, baseUrl: fake.url });
    const rows = ledger.scanAll().filter((e) => e.eventType === "PostToolUse");
    assert.equal(rows.length, 1);
    assert.ok(rows[0]!.payload);
    assert.ok(rows[0]!.payload!.includes("[redacted]"), "secret should be masked");
    assert.ok(!rows[0]!.payload!.includes(fakeToken), "raw secret must not reach the ledger");
  } finally {
    cleanup();
    await fake.close();
  }
});

// -- T3: --since-event resume -------------------------------------------------

test("followSession: --since-event replays only events after the given id, once, from history", async () => {
  const { ledger, cleanup } = ledgerFixture();
  const history: ManagedAgentEvent[] = [
    { type: "agent.tool_use", id: "sevt_1", name: "bash" },
    { type: "agent.tool_use", id: "sevt_2", name: "bash" },
    { type: "agent.tool_use", id: "sevt_3", name: "bash" }, // <- sinceEventId
    { type: "agent.tool_use", id: "sevt_4", name: "bash" },
    { type: "agent.tool_use", id: "sevt_5", name: "bash" },
  ];
  const fake = await fakeManagedAgentsServer({ history, streamEvents: [] });
  try {
    const result = await followSession({
      sessionId: "sesn_resumetest",
      key: "test-key",
      ledger,
      sinceEventId: "sevt_3",
      baseUrl: fake.url,
    });
    assert.equal(result.outcome, "stream-ended");
    assert.equal(result.recorded, 2); // only sevt_4 and sevt_5
    assert.equal(result.lastEventId, "sevt_5");

    const rows = ledger.scanAll().filter((e) => e.eventType === "PostToolUse");
    assert.equal(rows.length, 2);
  } finally {
    cleanup();
    await fake.close();
  }
});

test("followSession: an unknown --since-event id skips catch-up honestly and still tails live", async () => {
  const { ledger, cleanup } = ledgerFixture();
  const fake = await fakeManagedAgentsServer({
    history: [{ type: "agent.tool_use", id: "sevt_1", name: "bash" }],
    streamEvents: [{ type: "agent.tool_use", id: "sevt_9", name: "bash" }],
  });
  try {
    const seenPhases: string[] = [];
    const result = await followSession({
      sessionId: "sesn_unknowncursor",
      key: "test-key",
      ledger,
      sinceEventId: "sevt_does_not_exist",
      baseUrl: fake.url,
      onEvent: (_e, phase) => seenPhases.push(phase),
    });
    assert.equal(result.outcome, "stream-ended");
    assert.equal(result.recorded, 1); // only the live event; history was never replayed
    assert.ok(seenPhases.includes("history")); // the "not found" notice
    assert.ok(seenPhases.includes("live"));
  } finally {
    cleanup();
    await fake.close();
  }
});

// -- T4: network error is fail-open, never fabricated ------------------------

test("followSession: a dropped connection reports network-error and keeps what was already recorded", async () => {
  const { ledger, cleanup } = ledgerFixture();
  const fake = await fakeManagedAgentsServer({
    streamEvents: [
      { type: "agent.tool_use", id: "sevt_1", name: "bash" },
      { type: "agent.tool_use", id: "sevt_2", name: "bash" },
      { type: "agent.tool_use", id: "sevt_3", name: "bash" },
    ],
    dropAfter: 2,
  });
  try {
    const result = await followSession({ sessionId: "sesn_dropped", key: "test-key", ledger, baseUrl: fake.url });
    assert.equal(result.outcome, "network-error");
    assert.ok(result.error);
    // What was seen before the drop stays recorded -- nothing is rolled back,
    // and nothing beyond what was actually seen is invented.
    const rows = ledger.scanAll().filter((e) => e.eventType === "PostToolUse");
    assert.equal(rows.length, 2);
    assert.equal(result.recorded, 2);
    assert.notEqual(result.lastEventId, "sevt_3");
  } finally {
    cleanup();
    await fake.close();
  }
});

test("followSession: an unreachable server reports network-error and writes nothing", async () => {
  const { ledger, cleanup } = ledgerFixture();
  try {
    const result = await followSession({ sessionId: "sesn_unreachable", key: "test-key", ledger, baseUrl: "http://127.0.0.1:1" });
    assert.equal(result.outcome, "network-error");
    assert.equal(result.recorded, 0);
    assert.equal(ledger.scanAll().length, 0);
  } finally {
    cleanup();
  }
});
