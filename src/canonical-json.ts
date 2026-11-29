/**
 * Recursively sort object keys; arrays deliberately retain their order.
 *
 * Keys are defined, never assigned: JSON.parse turns `"__proto__"` into an
 * ordinary own key, and `out[key] = v` would instead replace `out`'s prototype,
 * silently dropping that subtree from the canonical text (and from every hash
 * or signature computed over it).
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      Object.defineProperty(out, key, {
        value: canonicalize((value as Record<string, unknown>)[key]),
        enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  }
  return value;
}

/** Stable JSON: equal content is byte-identical regardless of object insertion order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}
