/**
 * The Streamable HTTP binding of the MCP surface (`opengate serve` → `/mcp`), as a pure function of
 * (body, headers) so the whole compat matrix is testable without a socket.
 *
 * Stateless by construction: no `Mcp-Session-Id` is ever minted (optional through 2025-11-25, removed in
 * 2026-07-28), every POST is answered with one JSON object (no SSE, no resumability), and there is no GET
 * stream to open. Authorization is the caller's bearer token (serve.ts) — the spec makes OAuth optional.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 */
import type { Ledger } from "./ledger.ts";
import type { MemoryStore } from "./memory.ts";
import { handle } from "./mcp.ts";
import { MODERN_VERSION, SUPPORTED_VERSIONS, UNSUPPORTED_PROTOCOL_VERSION, requestedVersion } from "./mcp-spec.ts";

/** Spec-reserved code for HeaderMismatchError (renumbered from -32001 in 2026-07-28). */
export const HEADER_MISMATCH = -32020;

export type HttpReply = { status: number; headers?: Record<string, string>; body: unknown };
type Msg = Parameters<typeof handle>[0];

const jsonError = (status: number, code: number, message: string, data?: unknown): HttpReply =>
  ({ status, body: { jsonrpc: "2.0", id: null, error: { code, message, ...(data !== undefined ? { data } : {}) } } });

function one(msg: Msg, headers: Record<string, string | undefined>, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv): HttpReply {
  const version = requestedVersion(msg.params);
  const header = headers["mcp-protocol-version"]?.trim() || undefined;
  if (version === undefined) {
    // Legacy: the header is absent on ≤2025-03-26 clients (assume 2025-03-26) and the negotiated version after that.
    if (header !== undefined && !(SUPPORTED_VERSIONS as readonly string[]).includes(header)) {
      return jsonError(400, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: [...SUPPORTED_VERSIONS], requested: header });
    }
    const res = handle(msg, store, ledger, env);
    return res === null ? { status: 202, body: null } : { status: 200, body: res };
  }
  // Modern: version, method and name are repeated in headers so a gateway can route without parsing the body.
  const id = msg.id ?? null;
  const mismatch = (message: string): HttpReply => ({ status: 400, body: { jsonrpc: "2.0", id, error: { code: HEADER_MISMATCH, message } } });
  if (header !== version) return mismatch(`MCP-Protocol-Version header (${header ?? "absent"}) must equal _meta protocolVersion (${version})`);
  if (headers["mcp-method"] !== msg.method) return mismatch(`Mcp-Method header (${headers["mcp-method"] ?? "absent"}) must equal the request method (${msg.method})`);
  if (msg.method === "tools/call") {
    const name = (msg.params as { name?: unknown } | undefined)?.name;
    if (typeof name === "string" && headers["mcp-name"] !== name) return mismatch(`Mcp-Name header (${headers["mcp-name"] ?? "absent"}) must equal params.name (${name})`);
  }
  const res = handle(msg, store, ledger, env);
  if (res === null) return { status: 202, body: null };
  const code = res.error?.code;
  const status = code === UNSUPPORTED_PROTOCOL_VERSION ? 400 : code === -32601 && version === MODERN_VERSION ? 404 : 200;
  return { status, body: res };
}

/** One POST (or a rejected GET/DELETE) on the MCP endpoint. Headers must be lower-cased. */
export function mcpHttp(
  body: unknown, headers: Record<string, string | undefined>, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv, method = "POST",
): HttpReply {
  if (method !== "POST") return { status: 405, headers: { allow: "POST" }, body: { error: "opengate: this endpoint is POST-only (no session stream, no sessions to end)" } };
  if (Array.isArray(body)) {
    // 2025-03-26 allowed batches; 2025-06-18 removed them. Answer one if sent, drop its notifications.
    const replies = body.map((m) => one(m as Msg, headers, store, ledger, env)).filter((r) => r.status !== 202).map((r) => r.body);
    return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
  }
  if (!body || typeof body !== "object") return jsonError(400, -32600, "Invalid Request");
  return one(body as Msg, headers, store, ledger, env);
}
