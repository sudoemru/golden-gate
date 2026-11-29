/**
 * Which MCP protocol revisions Golden Gate speaks, and how a request says which one.
 *
 * Two eras (https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning):
 *  - legacy (2024-11-05 … 2025-11-25): an `initialize` handshake, then requests.
 *  - modern (2026-07-28): no handshake; every request carries its version in `_meta`.
 * This server is dual-era: how the client opens picks the era, per request, so a
 * stdio process can be probed with `server/discover` and still answer `initialize`.
 *
 * Only the tools surface is implemented. Resources, prompts, sampling, roots,
 * elicitation and tasks are not offered, so no revision's rules about them apply.
 */

/** Oldest first. The last one is what an unknown/future `initialize` is answered with. */
export const LEGACY_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;
export const MODERN_VERSION = "2026-07-28";
/** Newest first, the order the spec's own error example uses. */
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...[...LEGACY_VERSIONS].reverse()] as const;

export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** Spec-reserved JSON-RPC code for UnsupportedProtocolVersionError (renumbered from -32004 in 2026-07-28). */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** The version a legacy `initialize` is answered with: the client's if we speak it, else our newest legacy one. */
export function negotiateLegacy(requested: unknown): string {
  return typeof requested === "string" && (LEGACY_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LEGACY_VERSIONS[LEGACY_VERSIONS.length - 1]!;
}

/** The per-request protocol version, if the request declares one (that is what makes it modern). */
export function requestedVersion(params: unknown): string | undefined {
  const meta = (params as { _meta?: unknown } | null | undefined)?._meta;
  if (!meta || typeof meta !== "object") return undefined;
  const v = (meta as Record<string, unknown>)[META_VERSION];
  return typeof v === "string" ? v : undefined;
}
