/**
 * b21: a readable local script that scp / rsync uploads and a command runs on the host keeps its ask, and the reason names the host and
 * the file. `bash -n file` (syntax check) runs nothing and is allowed; the same file actually run is still held.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_POLICY } from "./policy.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

type Verdict = { action: string; reason: string };

async function judge(cmds: string[], files: Record<string, string>): Promise<Verdict[]> {
  const root = mkdtempSync(join(tmpdir(), "og-b21-up-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  try {
    const raw = (tool: string, input: unknown) => JSON.stringify({ session_id: "b21", hook_event_name: "PreToolUse", cwd: root, tool_name: tool, tool_input: input });
    const deps = { policy: DEFAULT_POLICY, ledger, env: { OPENGATE_AGENT: "claude-code" } };
    for (const [name, text] of Object.entries(files)) {
      const p = join(root, name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
      await runGate(raw("Write", { file_path: p, content: text }), deps);
    }
    const out: Verdict[] = [];
    for (const command of cmds) {
      const h = JSON.parse((await runGate(raw("Bash", { command }), deps)).stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason?: string };
      out.push({ action: h.permissionDecision, reason: h.permissionDecisionReason ?? "" });
    }
    return out;
  } finally { ledger.close(); rmTree(root); }
}

const HIDDEN = "#!/bin/bash\nset -e\nfor f in a b; do\n  $RUNNER \"$f\"\ndone\n";
const PLAIN = "#!/bin/bash\nset -e\nls -la\n";

test("an uploaded script that hides a command asks, and the reason names the host and the file", async () => {
  const [a, b, c] = await judge([
    `scp ./x.sh host:/root/x.sh && ssh -n host "bash /root/x.sh"`,
    `scp -P 2222 ./x.sh deploy@build.example.org:/srv/x.sh && ssh deploy@build.example.org bash /srv/x.sh`,
    `rsync -az ./x.sh root@10.0.0.5:/tmp/ && ssh root@10.0.0.5 bash /tmp/x.sh`,
  ], { "x.sh": HIDDEN });
  assert.notEqual(a!.action, "allow");
  assert.match(a!.reason, /Uploads and runs a script written in this session on host — review \S*x\.sh/);
  assert.doesNotMatch(a!.reason, /cannot be read, or that runs a command whose name is hidden/);
  assert.notEqual(b!.action, "allow");
  assert.match(b!.reason, /on build\.example\.org — review/);
  assert.notEqual(c!.action, "allow");
  assert.match(c!.reason, /on 10\.0\.0\.5 — review/);
});

test("the same script run here (not uploaded) keeps the earlier wording", async () => {
  const [v] = await judge(["bash x.sh"], { "x.sh": HIDDEN });
  assert.notEqual(v!.action, "allow");
  assert.match(v!.reason, /script written earlier/);
  assert.doesNotMatch(v!.reason, /Uploads and runs/);
});

test("twins: an uploaded script that is plain stays allowed; pulling a file down is untouched", async () => {
  const v = await judge([`scp ./y.sh host:/root/y.sh && ssh -n host "bash /root/y.sh"`, "scp host:/root/x.sh ./x.sh"], { "y.sh": PLAIN, "x.sh": HIDDEN });
  assert.equal(v[0]!.action, "allow", v[0]!.reason);
  assert.equal(v[1]!.action, "allow", v[1]!.reason);
});

test("bash -n is a syntax check and is allowed; running the same file is still held", async () => {
  const ok = ["bash -n x.sh", "bash -n ./x.sh", "sh -n x.sh", "bash -o noexec x.sh"];
  (await judge(ok, { "x.sh": HIDDEN })).forEach((v, i) => assert.equal(v.action, "allow", `${ok[i]}: ${v.reason}`));
  const held = ["bash x.sh", "bash -n x.sh && bash x.sh", "bash -n x.sh; sh x.sh", "bash -x x.sh", "bash -c 'bash -n x.sh' ; bash x.sh", "bash -n -- x.sh; . ./x.sh", "bash -e x.sh"];
  (await judge(held, { "x.sh": HIDDEN })).forEach((v, i) => assert.notEqual(v.action, "allow", held[i]));
});
