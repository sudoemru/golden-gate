/**
 * Script taint (beta.14): a script the agent writes in one call and runs in a later one.
 *
 * `echo '…' > x.sh; sh x.sh` in ONE call is read by the resolver. Across calls the second call only says `sh x.sh`, and
 * the text of x.sh was judged — if at all — as file content, not as commands. So the gate remembers which script-like
 * files the agent wrote (the `Write`/`Edit` tools, or a shell redirection the resolver saw) in a small table of the ledger
 * database, and when a later call runs one of those paths it reads the file as it is NOW and judges its commands like
 * typed ones (policy.ts `withTaintedScripts`). The table only says "the agent wrote this"; a script that was in the
 * repository before keeps being the repository's business.
 *
 * Not covered, said plainly (docs/threat-model.md): a file written by a program the agent ran (`npm run gen > x.sh` is
 * remembered as written, but a script a build tool creates is not), a path reached through a different cwd than the
 * call that wrote it, a name assembled from variables, and anything outside this host's ledger.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { normaliseInput } from "./policy.ts";
import { manifestLikeName, scriptLikeName } from "./script-names.ts";

export { scriptLikeName };

const WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PATH_KEYS = ["file_path", "path", "filePath", "target_file", "notebook_path"] as const;
const CONTENT_KEYS = ["content", "file_text", "contents", "new_source"] as const;

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** Absolute path as typed, and its real path when the file exists (a symlinked name taints both). */
export function pathVariants(p: string, cwd: string | null): string[] {
  if (!isAbsolute(p) && !cwd) return [];
  const full = isAbsolute(p) ? p : resolve(cwd as string, p);
  const out = [full];
  try { const real = realpathSync(full); if (real !== full) out.push(real); } catch { /* not there yet */ }
  return out;
}

/** What a `Write`/`Edit` call taints: the script-like file it writes. `null` for any other tool or file. */
export function writeTaint(toolName: string, toolInput: unknown, cwd: string | null): { paths: string[]; sha256: string | null; bytes: number | null } | null {
  if (!WRITERS.has(toolName) || !toolInput || typeof toolInput !== "object") return null;
  const o = toolInput as Record<string, unknown>;
  const path = PATH_KEYS.map((k) => str(o[k])).find((v) => v !== null) ?? null;
  if (!path) return null;
  const content = CONTENT_KEYS.map((k) => str(o[k])).find((v) => v !== null) ?? null;
  // A new file body that starts with `#!` is a script whatever its name; otherwise only script-like names count.
  if (!manifestLikeName(path) && !(content?.startsWith("#!") ?? false)) return null;
  const paths = pathVariants(path, cwd);
  if (!paths.length) return null;
  return { paths, sha256: content === null ? null : createHash("sha256").update(content).digest("hex"), bytes: content === null ? null : Buffer.byteLength(content) };
}

/** Script-like files a shell command writes (the resolver saw the redirection), as absolute paths. */
export function shellWriteTaint(toolName: string, toolInput: unknown, cwd: string | null): string[] {
  if (toolName !== "Bash" || !toolInput || typeof toolInput !== "object") return [];
  const command = (toolInput as { command?: unknown }).command;
  // A cheap pre-check keeps the second read of an ordinary command free.
  if (typeof command !== "string" || !/>|\btee\b/.test(command)) return [];
  const writes = (normaliseInput(toolInput) as { script_writes?: string[] }).script_writes ?? [];
  return writes.flatMap((p) => pathVariants(p, cwd));
}
