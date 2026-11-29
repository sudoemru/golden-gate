import { createHash } from "node:crypto";

/**
 * Plan lock: a dry run prints the hash of its plan, and `--apply --expect-plan
 * <hash>` applies only when the plan recomputed now still has that hash. Devices
 * sync, so the state can change between the preview a person read and the
 * apply they run. One canonicalisation rule for every command: object keys
 * sorted, arrays kept in order unless their key is named in `unordered`
 * (then sorted by their canonical form).
 */
export function planHash(plan: unknown, opts: { unordered?: readonly string[] } = {}): string {
  const unordered = new Set(opts.unordered ?? []);
  const canon = (v: unknown, key?: string): string => {
    if (Array.isArray(v)) {
      const items = v.map((x) => canon(x));
      if (key !== undefined && unordered.has(key)) items.sort();
      return `[${items.join(",")}]`;
    }
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k], k)}`).join(",")}}`;
    }
    return JSON.stringify(v) ?? "null";
  };
  return createHash("sha256").update(canon(plan)).digest("hex").slice(0, 12);
}

/** The refusal text when the plan moved under the person's feet. */
export function planLockMessage(expected: string, current: string, command: string): string {
  return `Refused: the plan changed since you previewed it (expected ${expected}, now ${current}). Nothing was written. Run \`${command}\` without --apply to preview again.`;
}
