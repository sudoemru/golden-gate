/**
 * Pure helpers for scripts/ablation/mine.mjs — the privacy boundary of the D5 miner.
 *
 * The ledger holds every project the operator ever touched. A mined string may
 * leave the ledger only if (1) its scope is THIS project, (2) it went through
 * redact(), and (3) the operator's home path is folded. redact() alone is not a
 * scope filter: a fact about another client's code carries no secret pattern.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { critical, findings, redact } from "./redact.ts";

/** True when `scope` is the project root or sits under it. A null/empty scope is never in scope. */
export function inScope(scope: string | null | undefined, roots: string[]): boolean {
  if (!scope) return false;
  const s = resolve(scope);
  return roots.some((r) => {
    const root = resolve(r);
    return s === root || s.startsWith(root + sep);
  });
}

/** redact() plus the home-path fold: the user name and the home never leave. */
export function cleanMined(text: unknown, home: string): string {
  let out = redact(String(text ?? ""));
  if (home) out = out.split(home).join("~");
  return out;
}

/** The only files of a data home the miner may copy: the ledger and its WAL sidecars. */
export const LEDGER_FILES = ["ledger.db", "ledger.db-wal", "ledger.db-shm"] as const;

/** Copy ONLY the ledger files (never keys, backups or policy) from `srcHome` into `dstDir`. Returns what was copied. */
export function copyLedgerOnly(srcHome: string, dstDir: string): string[] {
  mkdirSync(dstDir, { recursive: true });
  const copied: string[] = [];
  for (const f of LEDGER_FILES) {
    const from = join(srcHome, f);
    if (!existsSync(from)) continue;
    copyFileSync(from, join(dstDir, f));
    copied.push(f);
  }
  return copied;
}

/** A mined fact is usable as a distractor: clean text of sane length with no critical finding. */
export function usableDistractor(text: string): boolean {
  return text.length >= 20 && text.length <= 400 && !critical(findings(text));
}
