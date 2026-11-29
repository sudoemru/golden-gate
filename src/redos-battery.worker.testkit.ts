import { parentPort, workerData } from "node:worker_threads";
import { DEFAULT_POLICY, OUTBOUND_STRICT_RULES, decide, decideLayered, normaliseInput, type Policy } from "./policy.ts";
import { resolveHiddenCommands } from "./shell-resolve.ts";
import { canonCommand, canonPath } from "./path-guard.ts";
import { findings, redact, redactValue } from "./redact.ts";
import { approvalSummary } from "./approval-text.ts";
import { summarize } from "./gate.ts";
import { judgeState } from "./judge.ts";
import { destructiveKind, namedPaths } from "./checkpoint.ts";
import { cases, structuredCases } from "./redos-inputs.testkit.ts";

const STRICT: Policy = { ...DEFAULT_POLICY, outbound: "strict" };
const ALL_RULES = [...DEFAULT_POLICY.rules, ...OUTBOUND_STRICT_RULES];
const text = (i: unknown): string => {
  const o = (i ?? {}) as Record<string, unknown>;
  return String(o.command ?? o.content ?? o.file_path ?? o.url ?? JSON.stringify(i));
};

export const ENTRIES: Record<string, (toolName: string, input: unknown) => unknown> = {
  decide: (t, i) => decideLayered(STRICT, null, t, i),
  normalise: (_t, i) => normaliseInput(i),
  resolve: (_t, i) => resolveHiddenCommands(text(i)),
  canonCommand: (_t, i) => canonCommand(text(i)),
  canonPath: (_t, i) => canonPath(text(i)),
  redact: (_t, i) => redact(text(i)),
  findings: (_t, i) => findings(text(i)),
  approvalSummary: (t, i) => approvalSummary(t, i, ALL_RULES[0]),
  summarize: (t, i) => summarize(t, i),
  judgeState: (t, i) => judgeState(t, i),
  checkpointParse: (_t, i) => [destructiveKind(text(i)), namedPaths(text(i), "/p")],
  // Shapes redacted on the calling thread, outside the decision guard (#98): the JSON text of a call's
  // arguments (mcp-proxy's approval text for an unpinned tool) and a recorded ACP tool-call update,
  // whose object keys are the agent's too (redactValue tests every key against the secret-name patterns).
  redactJson: (_t, i) => redact(JSON.stringify(i) ?? ""),
  redactValue: (_t, i) => redactValue({ title: text(i), rawInput: i, locations: [{ path: text(i) }], [text(i)]: "a-value-of-some-length" }),
};
// One entry per built-in rule: a first match elsewhere would otherwise hide a slow pattern behind it.
ALL_RULES.forEach((rule, n) => {
  ENTRIES[`rule#${n}`] = (t, i) => decide({ version: 1, default: "allow", rules: [rule] }, t, i);
});

const data = (workerData ?? {}) as { size?: number; set?: "tokens" | "structured"; half?: boolean };
const size = data.size ?? 200_000;
// "structured": shapes whose expansion multiplies (redos-inputs.testkit.ts STRUCTURED); their size is their own.
const all = data.set === "structured" ? structuredCases(data.half ? 0.5 : 1) : cases(size);
parentPort?.on("message", (m: { entry: string; index: number }) => {
  const c = all[m.index]!;
  const t0 = performance.now();
  ENTRIES[m.entry]!(c.toolName, c.toolInput);
  parentPort!.postMessage({ ms: performance.now() - t0 });
});
parentPort?.postMessage({ ready: true, entries: Object.keys(ENTRIES), cases: all.map((c) => c.name) });
