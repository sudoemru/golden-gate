/**
 * Why a lane run failed, read from the lane's own output. Shared by `fleet run` (retry/fallback) and `todo --run` (the receipt).
 */
/** Why an attempt failed, read from the lane's own output. `usage-limit`, `auth` and `bad-model` are permanent for that lane (another try on it cannot help); `transient` and `unknown` are retried as before. */
export type FailureKind = "usage-limit" | "auth" | "bad-model" | "transient" | "unknown";
export const PERMANENT_FAILURES: ReadonlySet<FailureKind> = new Set<FailureKind>(["usage-limit", "auth", "bad-model"]);
/**
 * Read a failed attempt's output tail and say why. Conservative on purpose: only phrases the CLIs actually print.
 * Anything not recognised is `unknown`, which keeps the old behaviour (retry). Order matters: a usage limit often
 * mentions "rate limit", so the permanent classes are checked before `transient`.
 * Measured text: codex 0.x prints "The 'X' model is not supported when using Codex with a ChatGPT account"; the
 * claude and usage-limit phrases come from the CLIs' documented/observed messages and are not all live-verified.
 */
export function classifyFailure(text: string): FailureKind {
  const t = text.slice(-6000);
  if (/usage limit|hit your limit|out of (?:extra )?(?:credits|usage)|credit balance is too low|insufficient[_ ]quota|exceeded your current quota|quota exceeded|upgrade to (?:pro|plus)|try again (?:at|after) \d/i.test(t)) return "usage-limit";
  if (/not logged in|please run \/login|log ?in required|invalid api key|authentication[_ ](?:failed|error)|token (?:expired|has been invalidated)|refresh token (?:was )?(?:revoked|expired|reused)/i.test(t)) return "auth";
  if (/model[^\n]{0,80}(?:is not supported|not found|does not exist|may not exist|not available)|(?:unknown|invalid|unsupported) model|issue with the selected model|model_not_found/i.test(t)) return "bad-model";
  if (/\b429\b|rate[_ ]limit|overloaded|\b50[234]\b|econnreset|etimedout|econnrefused|enotfound|socket hang up|temporar(?:y|ily)|try again in \d/i.test(t)) return "transient";
  return "unknown";
}

