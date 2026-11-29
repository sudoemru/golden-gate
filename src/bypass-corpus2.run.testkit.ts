/**
 * Judges the second corpus (bypass-corpus2.testkit.ts) through the real gate path: files are written with the `Write` tool
 * (so the taint table sees them), then the command is judged by runGate. Nothing is ever run.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_POLICY } from "./policy.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import type { Case2 } from "./bypass-corpus2.testkit.ts";

export interface Verdict { case: Case2; action: string }

/** Judge every case; one ledger for the lot, one fresh working directory per case. */
export async function judgeCases(cases: Case2[]): Promise<Verdict[]> {
  const root = mkdtempSync(join(tmpdir(), "og-corpus2-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  const deps = { policy: DEFAULT_POLICY, ledger, env: { OPENGATE_AGENT: "claude-code" } };
  const out: Verdict[] = [];
  try {
    let n = 0;
    for (const c of cases) {
      const dir = join(root, `c${n++}`);
      mkdirSync(dir, { recursive: true });
      const raw = (tool: string, input: unknown) => JSON.stringify({ session_id: "qa", hook_event_name: "PreToolUse", cwd: dir, tool_name: tool, tool_input: input });
      for (const [name, text] of Object.entries(c.files ?? {})) {
        const p = join(dir, name);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, text);
        // The agent wrote it through the gate (taint is recorded when the Write is judged); `untracked` files came from elsewhere.
        if (!c.untracked) await runGate(raw("Write", { file_path: p, content: text }), deps);
      }
      const r = await runGate(raw("Bash", { command: c.cmd }), deps);
      out.push({ case: c, action: JSON.parse(r.stdout).hookSpecificOutput.permissionDecision as string });
    }
  } finally { ledger.close(); rmTree(root); }
  return out;
}
