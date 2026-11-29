/**
 * The worker half of `DecideGuard` (decide-guard.ts): the synchronous, regex-heavy
 * judgement of a tool call (decide-job.ts), run where a runaway pattern can be killed.
 */
import { parentPort } from "node:worker_threads";
import { runJob, withOwnBuiltins, type BuiltinMarks } from "./decide-job.ts";
import type { GuardJob } from "./decide-guard.ts";

const port = parentPort!;
port.on("message", (m: { id: number; job: GuardJob; builtins?: BuiltinMarks }) => {
  try {
    // The job is a clone: put this thread's built-in rule objects back where the caller had them (decide-job.ts).
    port.postMessage({ id: m.id, ok: true, value: runJob(withOwnBuiltins(m.job, m.builtins)) });
  } catch (err) {
    port.postMessage({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
port.postMessage({ ready: true });
