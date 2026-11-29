/**
 * Reduce a tool call to a stable key: "was this the same work as before?"
 *
 * One asymmetry governs every choice here. Merging two DIFFERENT calls under
 * one key inflates the waste number and destroys trust in the whole report;
 * splitting two IDENTICAL calls merely hides some waste. So when a call is
 * ambiguous it is classified `other` and never counted. Under-report, never
 * over-report.
 */
export type CallKind = "read" | "search" | "write" | "other";
export type Fingerprint = { kind: CallKind; key: string; target: string | null };

const READ_TOOLS = new Set(["Read", "NotebookRead"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * Shell commands that only observe. The trailing word boundary matters: without
 * it `catalog-build` matches `cat` and a build gets priced as a redundant read.
 */
const READONLY_SHELL = /^(cat|head|tail|less|wc|ls|stat|file|find|grep|rg|fd|tree|pwd|which|du)(\s|$)/;

/** Redirection, pipes and chaining mean the command does more than it says. */
const SIDE_EFFECTY = /[>|&;]|\$\(|`/;

function inputOf(payloadJson: string | null): Record<string, unknown> | null {
  if (!payloadJson) return null;
  try {
    const p = JSON.parse(payloadJson) as Record<string, unknown>;
    const i = p.tool_input;
    // A truncated tool_input is a marker object, not the real arguments — it
    // has no file_path to key on, so the checks below fall through to null.
    return i && typeof i === "object" && !Array.isArray(i) ? (i as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);

export function fingerprint(toolName: string | null, payloadJson: string | null): Fingerprint | null {
  if (!toolName) return null;
  const input = inputOf(payloadJson);
  if (!input) return null;

  if (READ_TOOLS.has(toolName)) {
    // offset/limit deliberately ignored: re-reading part of a file you already
    // read is the same knowledge being fetched twice.
    const path = str(input.file_path) ?? str(input.notebook_path);
    return path ? { kind: "read", key: `read:${path}`, target: path } : null;
  }

  if (WRITE_TOOLS.has(toolName)) {
    // The target must match the read key's target exactly — the waste engine
    // clears `read:<target>` on a write, and a mismatch would silently stop
    // writes from resetting anything.
    const path = str(input.file_path) ?? str(input.notebook_path);
    return path ? { kind: "write", key: `write:${path}`, target: path } : null;
  }

  if (SEARCH_TOOLS.has(toolName)) {
    const pattern = str(input.pattern);
    if (!pattern) return null;
    const path = str(input.path) ?? ".";
    return { kind: "search", key: `search:${pattern}:${path}`, target: `${pattern} in ${path}` };
  }

  if (toolName === "Bash") {
    const raw = str(input.command);
    if (!raw) return null;
    const cmd = raw.replace(/\s+/g, " ").trim();
    // Re-running `npm test` is not waste — the result may have changed. Only
    // commands that can do nothing but look are counted.
    if (SIDE_EFFECTY.test(cmd) || !READONLY_SHELL.test(cmd)) {
      return { kind: "other", key: "other:bash", target: null };
    }
    return { kind: "read", key: `sh:${cmd}`, target: cmd };
  }

  return { kind: "other", key: `other:${toolName}`, target: null };
}
