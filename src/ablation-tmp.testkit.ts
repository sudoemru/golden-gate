import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ancestorConfigs } from "./ablation.ts";

/**
 * The ablation harness refuses to run (correctly) when its temp root sits inside the operator's real
 * home or under an agent config such as ~/.codex — that is the isolation guarantee. A CI box or an
 * agent sandbox whose TMPDIR lives under $HOME therefore failed five ablation tests that had nothing
 * wrong with them. Tests that exercise a real run take their scratch base from here: the ambient
 * tmpdir() when it is a legal arena, else the system /tmp. If neither is legal the ambient one is
 * returned and the assertions fail honestly rather than being skipped.
 */
export function isLegalArena(dir: string): boolean {
  try {
    const real = realpathSync(dir), home = resolve(homedir());
    if (real === home || real.startsWith(home + sep)) return false;
    return ancestorConfigs(real + sep + "x").length === 0;
  } catch { return false; }
}

export function arenaTmp(): string {
  for (const c of [tmpdir(), "/tmp"]) if (isLegalArena(c)) return realpathSync(c);
  return tmpdir();
}

/** Env that points every child's tmpdir() at the legal arena (POSIX reads TMPDIR, Windows TEMP/TMP). */
export const arenaEnv = (d: string = arenaTmp()) => ({ TMPDIR: d, TEMP: d, TMP: d });
