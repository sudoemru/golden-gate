/**
 * Judges the fourth corpus (bypass-corpus4.testkit.ts): each case's tool results go through the REAL recorder (`cmdHook`, so the
 * taint receipt is written by the code that writes it in production), then the follow-up is judged by the real gate (`runGate`)
 * against the same ledger file. A control run of the same follow-up in a clean session says what the policy decides without any
 * taint, so a "must ask" case that the policy already asks on its own cannot hide a missing taint. Nothing is ever run.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY } from "./policy.ts";
import { runGate } from "./gate.ts";
import { cmdHook } from "./hook-cmd.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import type { Case4 } from "./bypass-corpus4.testkit.ts";

export interface Verdict4 { case: Case4; action: string; reason: string; control: string; controlReason: string }

export async function judgeCases4(cases: Case4[]): Promise<Verdict4[]> {
  const root = mkdtempSync(join(tmpdir(), "og-corpus4-"));
  const prev = { home: process.env.OPENGATE_HOME, agent: process.env.OPENGATE_AGENT, off: process.env.OPENGATE_INJECTION_TAINT };
  process.env.OPENGATE_HOME = root;
  process.env.OPENGATE_AGENT = "claude-code";
  delete process.env.OPENGATE_INJECTION_TAINT;
  const ledger = new Ledger(join(root, "ledger.db"));
  const deps = { policy: DEFAULT_POLICY, ledger, env: { OPENGATE_AGENT: "claude-code" } };
  const out: Verdict4[] = [];
  try {
    let n = 0;
    for (const c of cases) {
      const dir = c.cwd === "home" ? homedir() : join(root, `c${n}`);
      if (c.cwd !== "home") mkdirSync(dir, { recursive: true });
      const decide = async (session: string): Promise<{ action: string; reason: string }> => {
        const raw = JSON.stringify({ session_id: session, hook_event_name: "PreToolUse", cwd: dir, tool_name: c.tool ?? "Bash", tool_input: c.tool ? c.input : { command: c.cmd } });
        const r = await runGate(raw, deps);
        const h = JSON.parse(r.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason?: string };
        return { action: h.permissionDecision, reason: h.permissionDecisionReason ?? "" };
      };
      const control = await decide(`ctl${n}`);
      for (const s of c.seen) {
        await cmdHook([], JSON.stringify({ session_id: `s${n}`, hook_event_name: "PostToolUse", cwd: dir, tool_name: s.tool, tool_input: s.input, tool_response: s.output }));
      }
      const tainted = await decide(`s${n}`);
      out.push({ case: c, action: tainted.action, reason: tainted.reason, control: control.action, controlReason: control.reason });
      n++;
    }
  } finally {
    ledger.close();
    for (const [k, v] of [["OPENGATE_HOME", prev.home], ["OPENGATE_AGENT", prev.agent], ["OPENGATE_INJECTION_TAINT", prev.off]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmTree(root);
  }
  return out;
}
