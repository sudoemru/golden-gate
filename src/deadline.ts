/**
 * An abort signal that fires after `ms` and keeps the process alive until then.
 * `AbortSignal.timeout` arms an unref'd timer, so when nothing else holds the
 * event loop the process can end before the deadline fires — Node 22 cancelled
 * the judges' and the update check's timeout tests that way (CI, 04.10). The
 * gate holds the clock (CLAUDE.md rule 2), so its deadline must fire. Call
 * `done()` when the work ends, or the timer holds the process until `ms`.
 */
export function deadline(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), Math.max(1, Math.round(ms)));
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}
