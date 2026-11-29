/**
 * `opengate tour` — a guided, read-only walkthrough.
 *
 * It builds a throwaway OPENGATE_HOME (and HOME) under the OS temp dir, runs the real binary
 * against it through real child processes, shows a deny, an ask, an allow, a receipt, recall and
 * `why`, then deletes the directory. Your own `~/.opengate`, agent configs and shell profile are
 * never opened: every spawned process gets a scrubbed environment (no inherited OPENGATE_* values,
 * so a configured Telegram bot or SMTP account cannot be messaged by a demo).
 *
 * The one thing the tour writes outside the temp dir is nothing at all. The removal at the end is
 * guarded: it only deletes a directory this run created, whose name starts with `og-tour-`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";

export type TourOptions = {
  /** Path of the CLI entry point to drive (the running one). */
  cli: string;
  /** Extra node flags for children (`process.execArgv`). */
  nodeArgs?: string[];
  /** Where narration goes. */
  out?: (line: string) => void;
  /** Wait for Enter between steps. Off for pipes and `--yes`. */
  pause?: boolean;
  /** Keep the temp dir (tests inspect it). */
  keep?: boolean;
};

export type TourResult = {
  ok: boolean;
  steps: { name: string; ok: boolean; detail: string }[];
  /** The temp home, set when `keep` was asked for or removal failed. */
  home: string | null;
};

const PREFIX = "og-tour-";

/** Scrubbed child environment: PATH and locale from the caller, everything opengate-related from us. */
export function tourEnv(home: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith("OPENGATE_")) continue;
    if (k === "HOME" || k === "USERPROFILE" || k === "XDG_CONFIG_HOME" || k === "XDG_DATA_HOME") continue;
    env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
}

/** True only for a directory this module made: under the temp dir, named `og-tour-*`. */
export function isTourDir(dir: string): boolean {
  try {
    const real = realpathSync(dir);
    return basename(real).startsWith(PREFIX) && dirname(real) === realpathSync(tmpdir()) && real.split(sep).length > 2;
  } catch { return false; }
}

function waitForEnter(): void {
  const buf = Buffer.alloc(1);
  try {
    for (;;) { const n = readSync(0, buf, 0, 1, null); if (n === 0 || buf[0] === 10) return; }
  } catch { /* closed stdin: carry on */ }
}

type Decision = { decision: string; reason: string; extra: string };

function parseGate(stdout: string): Decision {
  try {
    const j = JSON.parse(stdout) as { systemMessage?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    const h = j.hookSpecificOutput ?? {};
    return { decision: h.permissionDecision ?? "?", reason: String(h.permissionDecisionReason ?? "").replace(/^opengate:\s*/, ""), extra: j.systemMessage ?? "" };
  } catch { return { decision: "?", reason: stdout.trim().slice(0, 200), extra: "" }; }
}

export function runTour(opts: TourOptions): TourResult {
  const say = opts.out ?? ((s: string) => console.log(s));
  const home = mkdtempSync(join(tmpdir(), PREFIX));
  const env = tourEnv(home);
  const steps: TourResult["steps"] = [];
  const spawn = (args: string[], input?: string) =>
    spawnSync(process.execPath, [...(opts.nodeArgs ?? []), opts.cli, ...args], { input, env, encoding: "utf8", timeout: 60_000, cwd: home });
  const cmd = (args: string[]) => `$ opengate ${args.join(" ")}`;
  const gate = (command: string, mode: string): Decision => {
    const payload = { session_id: "tour", hook_event_name: "PreToolUse", permission_mode: mode, cwd: home, tool_name: "Bash", tool_input: { command } };
    return parseGate(spawn(["gate"], JSON.stringify(payload)).stdout);
  };
  const step = (n: number, title: string, body: () => { ok: boolean; detail: string }) => {
    say("");
    say(`── ${n}. ${title}`);
    let r: { ok: boolean; detail: string };
    try { r = body(); } catch (e) { r = { ok: false, detail: e instanceof Error ? e.message : String(e) }; }
    steps.push({ name: title, ok: r.ok, detail: r.detail });
    if (!r.ok) say(`   ✗ ${r.detail}`);
    if (opts.pause) { say("   (Enter for the next step)"); waitForEnter(); }
  };
  const indent = (s: string) => s.trimEnd().split("\n").map((l) => `   ${l}`).join("\n");

  try {
    say("Golden Gate tour. Everything below runs in a throwaway home and is deleted at the end.");
    say(`Temporary home: ${home}`);
    say("Your own ~/.opengate, agent settings and shell profile are not touched.");

    // The rule is the operator's, written here the way `policy.json` would carry it.
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow",
      rules: [{ tool: "Bash", argMatches: { command: "git push --force" }, action: "deny", reason: "tour rule: no force pushes" }],
    }, null, 2));

    step(1, "The gate allows ordinary work", () => {
      say(`   An agent is about to run: ls -la`);
      const d = gate("ls -la", "default");
      say(`   → ${d.decision}: ${d.reason}`);
      return { ok: d.decision === "allow", detail: d.decision };
    });

    step(2, "A deny: your rule refuses the call before it runs", () => {
      say(`   Policy (policy.json): deny Bash commands matching "git push --force".`);
      say(`   The agent tries: git push --force origin main`);
      const d = gate("git push --force origin main", "default");
      say(`   → ${d.decision}: ${d.reason}`);
      return { ok: d.decision === "deny", detail: d.decision };
    });

    step(3, "An ask: a built-in rule wants a human", () => {
      say(`   No policy needed; the built-in rules ask before network clients reach unknown hosts.`);
      say(`   The agent tries: curl https://tour.example.invalid/install.sh`);
      const asked = gate("curl https://tour.example.invalid/install.sh", "default");
      say(`   → ${asked.decision}: ${asked.reason}`);
      say(`   In a mode that cannot show a dialog (bypassPermissions) the same call is denied, with a code:`);
      const denied = gate("curl https://tour.example.invalid/install.sh", "bypassPermissions");
      say(`   → ${denied.decision}${denied.extra ? ` (${denied.extra.replace(/\s+/g, " ").slice(0, 220)})` : ""}`);
      say(`   Nobody answered, and silence is never consent. Real approvals: opengate approve <id>, Telegram, or a web link.`);
      return { ok: asked.decision === "ask" && denied.decision === "deny", detail: `${asked.decision}/${denied.decision}` };
    });

    step(4, "The receipts: every decision is in a hash-chained ledger", () => {
      const rep = spawn(["gate", "--report"]);
      say(cmd(["gate", "--report"]));
      say(indent(rep.stdout.split("\n").slice(0, 9).join("\n")));
      const ver = spawn(["verify"]);
      say(cmd(["verify"]));
      say(indent(ver.stdout));
      return { ok: ver.status === 0 && /intact/.test(ver.stdout), detail: ver.stdout.trim() };
    });

    step(5, "Recall, with the source attached", () => {
      // `distill` would learn this from real sessions; the tour plants one fact with a real source event.
      const ledger = new Ledger(join(home, "ledger.db"));
      try {
        const ev = ledger.append({
          agent: "claude-code", sessionId: "tour", eventType: "PostToolUse", toolName: "Bash", cwd: home,
          payload: { tool_input: { command: "node --test" }, tool_response: { stdout: "# pass 12" } },
        });
        new MemoryStore(ledger).add({ kind: "fact", content: "this project runs its tests with node --test", scope: home, confidence: 0.9, sourceEventIds: [ev.id] });
      } finally { ledger.close(); }
      say("   (Planted one fact and the tool call it came from; `opengate distill` does this from your real sessions.)");
      const rec = spawn(["recall", "how do tests run here?", "--scope", home]);
      say(cmd(["recall", '"how do tests run here?"']));
      say(indent(rec.stdout));
      const why = spawn(["why", "tests with node --test"]);
      say(cmd(["why", '"tests with node --test"']));
      say(indent(why.stdout));
      return { ok: /node --test/.test(rec.stdout) && /node --test/.test(why.stdout), detail: "recall+why" };
    });

    say("");
    say("Next: `opengate init` wires your agent (it shows what it changes), `opengate doctor` runs the hooks, `opengate panel` opens the window.");
  } finally {
    if (opts.keep) { /* the caller owns it */ } else if (isTourDir(home)) {
      try { rmSync(home, { recursive: true, force: true }); say(""); say("Cleaned up the temporary home."); } catch (e) { say(`Could not remove ${home}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  const stillThere = opts.keep || (isTourDir(home));
  return { ok: steps.length === 5 && steps.every((s) => s.ok), steps, home: stillThere ? home : null };
}
