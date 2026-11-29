/** Child process for totp-race.test.ts: waits for a shared start instant, then tries to burn one TOTP code. Prints 1 (accepted) or 0. */
import { totpCheck } from "./totp.ts";

const [home, code, nowMs, startAt] = process.argv.slice(2) as [string, string, string, string];
const until = Number(startAt);
while (Date.now() < until) { /* spin: both processes leave this loop within microseconds of each other */ }
process.stdout.write(totpCheck(code, home, Number(nowMs)) ? "1" : "0");
