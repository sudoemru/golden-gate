/**
 * Policy packs (P5-1 — docs/plans/2026-09-17-p5-policy-pack-brief.md).
 *
 * The vertical packs others ship (an agency pack, a solo crypto-operator pack) have
 * an equivalent here: a pack is a **traceable, reviewable policy template**
 * that ships IN the npm package (`packs/<name>/policy.cedar` +
 * `packs/<name>/README.md`, `package.json`'s `files`) and is applied by
 * writing its Cedar source into the operator's own policy.cedar, inside a
 * marked block, then running the same `opengate policy compile` that a
 * hand-written policy.cedar already goes through (`cedar.ts`'s
 * `runPolicyCompile`). Nothing here invents a second way to turn Cedar into
 * `Rule[]` — `applyPack`/`removePack` are text-splicing and receipts around
 * `cedar.ts`'s existing parse/compile/merge.
 *
 * Two invariants, both enforced here rather than trusted from the pack file:
 *
 *  - A pack can only tighten. `forbid` is the only effect this compiles to a
 *    `Rule` at all (cedar.ts: `forbid` -> `deny`, `permit` -> a warning, no
 *    rule) — but a pack containing so much as one `permit` statement is
 *    refused outright by `applyPack`, rather than silently compiling to
 *    nothing. A pack that intended to loosen something should not install
 *    "successfully" and quietly do nothing; it should fail loudly (ADR-005).
 *  - Re-applying (or removing) a pack touches ONLY the block this pack
 *    manages. The block is bounded by a `# pack:<name> vN` / `# end
 *    pack:<name>` marker pair — comments, as of this same change (cedar.ts's
 *    lexer) — so a hand-written policy.cedar around it, or another pack's
 *    block, is untouched. Idempotent: applying the same pack twice replaces
 *    the block rather than duplicating it.
 *
 * Known, accepted gap: the marker regex assumes a pack's OWN source never
 * contains a line that happens to read `# end pack:<name>` for its own name.
 * True for the three shipped packs (this file controls their content) and
 * cheap to keep true for any future one; the same kind of "this is not
 * adversarial input" boundary `mergeCedarIntoPolicy` already draws around
 * `source: "cedar"`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { EventInput } from "./ledger.ts";
import {
  cedarHomePath, cedarProjectPath, compileCedar, parseCedar,
  runPolicyCompile, type CompileTargetResult,
} from "./cedar.ts";

/** Raised for anything wrong with a PACK itself (missing, malformed, or
 * loosening) — separate from `CedarError` so callers can tell "this pack is
 * bad" from "the resulting policy.cedar file has a syntax error". */
export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackError";
  }
}

/** Where `packs/` lives relative to this module: `dist/policy-pack.js` (or
 * `src/policy-pack.ts` under `node --test`) is one level under the package
 * root, mirroring `skillInstallPlan`'s resolution of `skills/` in cli.ts. */
export const packsDir = (here: string = fileURLToPath(import.meta.url)): string => join(here, "..", "..", "packs");

function packFile(dir: string, name: string, file: string): string {
  return join(dir, name, file);
}

/** Every subdirectory of `dir` that actually has a `policy.cedar`, sorted —
 * a directory without one is not a pack, never an error. */
export function listPackNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(packFile(dir, e.name, "policy.cedar")))
    .map((e) => e.name)
    .sort();
}

function readPackFile(dir: string, name: string, file: string): string {
  const path = packFile(dir, name, file);
  if (!existsSync(path)) {
    const available = listPackNames(dir);
    throw new PackError(`unknown pack '${name}' — no ${file} at ${path}${available.length ? ` (available: ${available.join(", ")})` : ""}`);
  }
  return readFileSync(path, "utf8");
}

export const readPackSource = (dir: string, name: string): string => readPackFile(dir, name, "policy.cedar");

/** `# version: N` on any line of the pack's own source — a fact the pack
 * carries about itself, not a registry this module could drift out of sync
 * with. Missing or malformed defaults to "1", the same "broken thing is
 * skipped, never fatal" rule the rest of this codebase applies to policy. */
export function packVersion(source: string): string {
  const m = /^#\s*version:\s*(\S+)\s*$/m.exec(source);
  return m ? m[1]! : "1";
}

/** The first non-empty, non-heading line of the pack's README — the
 * one-line description `policy pack list` shows. */
export function packDescription(readme: string): string {
  for (const line of readme.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    return t;
  }
  return "";
}

export type PackInfo = { name: string; version: string; description: string; ruleCount: number };

/** Info for one pack: version, one-line description, and how many `Rule`s
 * its `forbid` statements compile to — computed the same way `apply` will,
 * so what `list` shows is never a separate guess from what gets installed. */
export function packInfo(dir: string, name: string): PackInfo {
  const source = readPackSource(dir, name);
  const readme = (() => { try { return readPackFile(dir, name, "README.md"); } catch { return ""; } })();
  const { rules } = compileCedar(source);
  return { name, version: packVersion(source), description: packDescription(readme), ruleCount: rules.length };
}

export const listPacks = (dir: string): PackInfo[] => listPackNames(dir).map((n) => packInfo(dir, n));

// ── the marked block a pack occupies inside a shared policy.cedar ────────

const escapeForRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function markerBegin(name: string, version: string): string {
  return `# pack:${name} v${version}`;
}
function markerEnd(name: string): string {
  return `# end pack:${name}`;
}

/** The block this pack would occupy: begin marker, its Cedar source
 * verbatim, end marker — each on its own line. */
function buildBlock(name: string, version: string, source: string): string {
  return `${markerBegin(name, version)}\n${source.trimEnd()}\n${markerEnd(name)}\n`;
}

/** Strip whatever block THIS pack (by name, any version) currently occupies
 * in `text`. Absent entirely, `text` comes back unchanged. */
function stripBlock(text: string, name: string): string {
  const n = escapeForRegex(name);
  const re = new RegExp(`^# pack:${n} v.*\\n[\\s\\S]*?^# end pack:${n}[ \\t]*\\n?`, "m");
  return text.replace(re, "");
}

function readCedarFile(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function writeCedarFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

export type PackScope = "home" | "project";

export type ApplyResult = {
  pack: string;
  version: string;
  rules: number;
  scope: PackScope;
  cedarPath: string;
  compile: CompileTargetResult[];
};

/**
 * `opengate policy pack apply <name> [--project]`'s whole job, minus argv/
 * printing: verify the pack is forbid-only, splice its block into the
 * target policy.cedar (replacing any previous block from this same pack —
 * idempotent), compile (reusing `runPolicyCompile`, which also handles
 * whichever OTHER scope's cedar file exists), and record one
 * `PolicyPackApplied` receipt naming exactly what this pack contributed.
 *
 * Throws `PackError` (unknown pack, or a pack containing `permit`) or
 * `CedarError` (the pack's own source fails to parse — should not happen for
 * a shipped pack, but a hand-edited or third-party one might) BEFORE
 * touching any file. Nothing is written on a rejected apply.
 */
export function applyPack(opts: {
  dir: string;
  name: string;
  home?: string;
  cwd?: string;
  project?: boolean;
  ledger?: { append(e: EventInput): unknown };
}): ApplyResult {
  const source = readPackSource(opts.dir, opts.name);
  const nodes = parseCedar(source); // CedarError propagates: a broken pack is never partially applied
  if (nodes.some((n) => n.effect === "permit")) {
    throw new PackError(
      `pack '${opts.name}' contains a permit rule — a policy pack may only tighten (forbid), never loosen (ADR-005); refusing to apply it`,
    );
  }
  const version = packVersion(source);
  const { rules } = compileCedar(source);

  const scope: PackScope = opts.project ? "project" : "home";
  const cedarPath = opts.project ? cedarProjectPath(opts.cwd) : cedarHomePath(opts.home);
  const existing = stripBlock(readCedarFile(cedarPath), opts.name);
  const block = buildBlock(opts.name, version, source);
  const merged = existing.trim() ? `${existing.trimEnd()}\n\n${block}` : block;
  writeCedarFile(cedarPath, merged);

  const compile = runPolicyCompile({ home: opts.home, cwd: opts.cwd, ledger: opts.ledger });

  try {
    opts.ledger?.append({
      agent: "opengate",
      sessionId: "manual",
      eventType: "PolicyPackApplied",
      cwd: scope === "project" ? (opts.cwd ?? process.cwd()) : null,
      payload: { pack: opts.name, version, rules: rules.length, scope, cedarPath },
    });
  } catch { /* the apply already happened; a failed receipt must not undo it */ }

  return { pack: opts.name, version, rules: rules.length, scope, cedarPath, compile };
}

export type RemoveResult = { pack: string; removed: boolean; scope: PackScope; cedarPath: string; compile: CompileTargetResult[] };

/**
 * `opengate policy pack remove <name> [--project]`: strip this pack's block
 * (any version) out of the target policy.cedar and recompile. `removed:
 * false` (no file write, no compile, no receipt) when the block was never
 * there — removing an unapplied pack is a no-op, not an error.
 */
export function removePack(opts: {
  name: string;
  home?: string;
  cwd?: string;
  project?: boolean;
  ledger?: { append(e: EventInput): unknown };
}): RemoveResult {
  const scope: PackScope = opts.project ? "project" : "home";
  const cedarPath = opts.project ? cedarProjectPath(opts.cwd) : cedarHomePath(opts.home);
  const before = readCedarFile(cedarPath);
  const after = stripBlock(before, opts.name);
  if (after === before) return { pack: opts.name, removed: false, scope, cedarPath, compile: [] };

  writeCedarFile(cedarPath, after);
  const compile = runPolicyCompile({ home: opts.home, cwd: opts.cwd, ledger: opts.ledger });

  try {
    opts.ledger?.append({
      agent: "opengate",
      sessionId: "manual",
      eventType: "PolicyPackRemoved",
      cwd: scope === "project" ? (opts.cwd ?? process.cwd()) : null,
      payload: { pack: opts.name, scope, cedarPath },
    });
  } catch { /* the removal already happened; a failed receipt must not undo it */ }

  return { pack: opts.name, removed: true, scope, cedarPath, compile };
}
