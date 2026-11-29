#!/usr/bin/env node
// Full ReDoS battery (every built-in rule chunk). `npm test` runs a representative subset of the same file.
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, ["--test", "--test-timeout=1800000", "src/redos-battery.test.ts"], {
  stdio: "inherit", env: { ...process.env, OPENGATE_REDOS: "full" },
});
process.exit(r.status ?? 1);
