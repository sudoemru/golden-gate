/** ADR-019: ledger -> OpenTelemetry GenAI semantic-convention spans (OTLP/JSON), file by default, OTLP/HTTP on request. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { SEMCONV, ledgerToOtlp, postOtlp } from "./otel-export.ts";
import { rmTree } from "./fs.testkit.ts";

const CLI = join(import.meta.dirname, "cli.ts");

function fixture() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "og-otel-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const gate = (decision: "allow" | "deny", tool: string, summary: string, extra: Record<string, unknown> = {}) =>
    ledger.append({ agent: "claude-code", sessionId: "sess-1", eventType: "GateDecision", toolName: tool, payload: { decision, policy_action: decision, reason: decision === "deny" ? "Reads the content of a dotenv file (secrets)" : "no rule matched", summary, tool_use_id: "toolu_1", ...extra } });
  const post = (tool: string, input: unknown, response: unknown) =>
    ledger.append({ agent: "claude-code", sessionId: "sess-1", eventType: "PostToolUse", toolName: tool, payload: { tool_input: input, tool_response: response } });
  gate("allow", "Bash", "Bash: ls -la");
  post("Bash", { command: "ls -la" }, { stdout: "total 0 token=sk-abcdefghijklmnopqrstuvwxyz123456" });
  gate("deny", "Bash", "Bash: cat .env");
  gate("allow", "Read", "Read: /tmp/x");
  ledger.append({ agent: "claude-code", sessionId: "sess-1", eventType: "PostToolUseFailure", toolName: "Read", payload: { tool_input: { file_path: "/tmp/x" }, error: "ENOENT" } });
  ledger.append({ agent: "claude-code", sessionId: "sess-1", eventType: "OutputFlagged", toolName: "WebFetch", payload: { event: 3, kind: "override" } });
  ledger.append({ agent: "hermes", sessionId: "sess-2", eventType: "GateDecision", toolName: "mcp:up.echo", payload: { decision: "allow", policy_action: "allow", reason: "x", summary: "mcp:up.echo: {}" } });
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

type Attr = { key: string; value: Record<string, unknown> };
const attrs = (span: { attributes: Attr[] }): Record<string, unknown> => Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
const spansOf = (doc: ReturnType<typeof ledgerToOtlp>) => doc.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));

test("semconv provenance is cited, with what was read", () => {
  assert.match(SEMCONV.source, /semantic-conventions-genai/);
  assert.equal(SEMCONV.core, "1.44.0");
  assert.equal(SEMCONV.status, "Development");
  assert.match(SEMCONV.readOn, /^2026-11-02$/);
});

test("one trace per session: invoke_agent root + one execute_tool span per gated call", () => {
  const f = fixture();
  const doc = ledgerToOtlp(f.ledger.scanAll(), { version: "9.9.9" });
  const spans = spansOf(doc);
  const root1 = spans.find((s) => s.name === "invoke_agent claude-code")!;
  assert.ok(root1);
  assert.equal(root1.kind, 1);
  assert.equal(root1.parentSpanId, "");
  const a = attrs(root1);
  assert.equal(a["gen_ai.operation.name"], "invoke_agent");
  assert.equal(a["gen_ai.agent.name"], "claude-code");
  assert.equal(a["gen_ai.conversation.id"], "sess-1");
  const tools = spans.filter((s) => s.name.startsWith("execute_tool ") && s.traceId === root1.traceId);
  assert.deepEqual(tools.map((s) => s.name), ["execute_tool Bash", "execute_tool Bash", "execute_tool Read"]);
  for (const t of tools) { assert.equal(t.parentSpanId, root1.spanId); assert.equal(t.kind, 1); assert.match(t.traceId, /^[0-9a-f]{32}$/); assert.match(t.spanId, /^[0-9a-f]{16}$/); }
  const other = spans.find((s) => s.name === "execute_tool mcp:up.echo")!;
  assert.notEqual(other.traceId, root1.traceId, "a second session is a second trace");
  f.cleanup();
});

test("execute_tool attributes follow the GenAI conventions; gate facts live under opengate.*", () => {
  const f = fixture();
  const spans = spansOf(ledgerToOtlp(f.ledger.scanAll(), { version: "1" }));
  const [ok, denied, failed] = spans.filter((s) => s.name.startsWith("execute_tool Bash") || s.name === "execute_tool Read");
  const ok_ = attrs(ok!), den = attrs(denied!), fail = attrs(failed!);
  assert.equal(ok_["gen_ai.operation.name"], "execute_tool");
  assert.equal(ok_["gen_ai.tool.name"], "Bash");
  assert.equal(ok_["gen_ai.tool.type"], "function");
  assert.equal(ok_["gen_ai.tool.call.id"], "toolu_1");
  assert.equal(ok_["opengate.decision"], "allow");
  assert.equal(ok!.status.code, 0);
  assert.equal(den["opengate.decision"], "deny");
  assert.equal(den["error.type"], "opengate.denied");
  assert.equal(denied!.status.code, 2);
  assert.match(String(den["opengate.reason"]), /dotenv/);
  assert.equal(fail["error.type"], "tool_error");
  assert.equal(failed!.status.code, 2);
  for (const k of Object.keys(ok_)) assert.ok(k.startsWith("gen_ai.") || k.startsWith("opengate.") || k === "error.type", k);
  f.cleanup();
});

test("a call's span runs from its gate decision to its result; ids and times are exact", () => {
  const f = fixture();
  const events = f.ledger.scanAll();
  const spans = spansOf(ledgerToOtlp(events, { version: "1" }));
  const first = spans.find((s) => s.name === "execute_tool Bash")!;
  const gate = events[0]!, post = events[1]!;
  assert.equal(first.startTimeUnixNano, String(BigInt(Date.parse(gate.ts)) * 1_000_000n));
  assert.equal(first.endTimeUnixNano, String(BigInt(Date.parse(post.ts)) * 1_000_000n));
  assert.equal(attrs(first)["opengate.event_id"], String(gate.id)); // OTLP/JSON carries int64 as a string
  f.cleanup();
});

test("ids are deterministic: exporting twice gives byte-identical output", () => {
  const f = fixture();
  const events = f.ledger.scanAll();
  assert.equal(JSON.stringify(ledgerToOtlp(events, { version: "1" })), JSON.stringify(ledgerToOtlp(events, { version: "1" })));
  f.cleanup();
});

test("no tool input or output leaves by default; --content adds them redacted and clipped", () => {
  const f = fixture();
  const events = f.ledger.scanAll();
  const plain = JSON.stringify(ledgerToOtlp(events, { version: "1" }));
  assert.equal(plain.includes("ls -la"), false);
  assert.equal(plain.includes("sk-abcdef"), false);
  const withContent = ledgerToOtlp(events, { version: "1", content: true });
  const a = attrs(spansOf(withContent).find((s) => s.name === "execute_tool Bash")!);
  assert.match(String(a["gen_ai.tool.call.arguments"]), /ls -la/);
  assert.equal(JSON.stringify(withContent).includes("sk-abcdefghijklmnopqrstuvwxyz123456"), false, "secrets are redacted even when content is on");
  assert.match(String(a["gen_ai.tool.call.result"]), /total 0/);
  f.cleanup();
});

test("flag and drift receipts ride on the session's root span as events", () => {
  const f = fixture();
  const root = spansOf(ledgerToOtlp(f.ledger.scanAll(), { version: "1" })).find((s) => s.name === "invoke_agent claude-code")!;
  assert.deepEqual(root.events.map((e) => e.name), ["OutputFlagged"]);
  f.cleanup();
});

test("the resource names the service and the conventions' provenance", () => {
  const f = fixture();
  const doc = ledgerToOtlp(f.ledger.scanAll(), { version: "9.9.9" });
  const res = Object.fromEntries(doc.resourceSpans[0]!.resource.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
  assert.equal(res["service.name"], "opengate");
  assert.equal(res["service.version"], "9.9.9");
  assert.equal(doc.resourceSpans[0]!.scopeSpans[0]!.scope.name, "opengate.export");
  assert.match(String(doc.resourceSpans[0]!.scopeSpans[0]!.scope.version), /9\.9\.9/);
  f.cleanup();
});

test("postOtlp sends OTLP/HTTP JSON to /v1/traces in batches, with OTEL_EXPORTER_OTLP_HEADERS", async () => {
  const f = fixture();
  const doc = ledgerToOtlp(f.ledger.scanAll(), { version: "1" });
  const got: Array<{ url: string; type: string | undefined; auth: string | undefined; spans: number }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const j = JSON.parse(body) as ReturnType<typeof ledgerToOtlp>;
      got.push({ url: req.url ?? "", type: req.headers["content-type"], auth: req.headers.authorization, spans: spansOf(j).length });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const r = await postOtlp(`http://127.0.0.1:${port}`, doc, { batch: 3, headers: "authorization=Bearer abc, x-team=gg" });
  server.close();
  assert.equal(r.posted, got.length);
  assert.ok(got.length >= 2, "split into batches");
  assert.ok(got.every((g) => g.url === "/v1/traces" && g.type === "application/json" && g.auth === "Bearer abc"));
  assert.equal(got.reduce((n, g) => n + g.spans, 0), spansOf(doc).length);
  f.cleanup();
});

test("postOtlp reports a refusing collector instead of pretending", async () => {
  const f = fixture();
  const doc = ledgerToOtlp(f.ledger.scanAll(), { version: "1" });
  const server = createServer((_q, res) => { res.writeHead(500).end("boom"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  await assert.rejects(postOtlp(`http://127.0.0.1:${port}/v1/traces`, doc, {}), /HTTP 500/);
  server.close();
  f.cleanup();
});

test("CLI: export --otel <file> writes an OTLP/JSON document offline and leaves a receipt", () => {
  const f = fixture();
  f.ledger.close();
  const out = join(f.dir, "o", "trace.json");
  const r = spawnSync(process.execPath, [CLI, "export", "--otel", out, "--days", "3650"], { cwd: f.dir, env: { ...process.env, OPENGATE_HOME: f.dir, OPENGATE_KEY: "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /6 span/);
  assert.ok(existsSync(out));
  const doc = JSON.parse(readFileSync(out, "utf8")) as ReturnType<typeof ledgerToOtlp>;
  assert.equal(spansOf(doc).length, 6, "2 roots + 4 tool spans");
  const l = new Ledger(join(f.dir, "ledger.db"));
  assert.ok(l.scanAll().some((e) => e.eventType === "OtelExported" && /"target":"file"/.test(e.payload ?? "")));
  l.close();
  rmTree(f.dir);
});

test("CLI: bare --otel writes the default file in the working directory", () => {
  const f = fixture();
  f.ledger.close();
  const r = spawnSync(process.execPath, [CLI, "export", "--otel", "--days", "3650"], { cwd: f.dir, env: { ...process.env, OPENGATE_HOME: f.dir, OPENGATE_KEY: "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /opengate-otel-.*\.json/);
  rmTree(f.dir);
});
