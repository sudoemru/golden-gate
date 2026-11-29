/**
 * Environment for a spawned `opengate` process in a test.
 *
 * `{ ...process.env, HOME: tmp }` isolates the *files* but not the *environment*: the approver chain
 * (Telegram `OPENGATE_TG_TOKEN`/`OPENGATE_TG_CHAT`, SMTP `OPENGATE_SMTP_*`), the sync key and the bundle key are read
 * from env vars. On a machine that has them (the operator's, a CI runner with secrets) a test gate that meets an
 * `ask` would message the REAL chat and wait for the real answer (up to the 120 s approval TTL) — the test then
 * hits its own timeout. So: every inherited `OPENGATE_*` variable is dropped, and only what the test passes survives.
 */
export function hermeticEnv(home: string, extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith("OPENGATE_")) continue;
    out[k] = v;
  }
  return { ...out, HOME: home, USERPROFILE: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", ...extra };
}
