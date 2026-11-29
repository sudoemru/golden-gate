import { test } from "node:test";
import assert from "node:assert/strict";
import { hermeticEnv } from "./hermetic-env.testkit.ts";

test("hermeticEnv drops every inherited OPENGATE_* variable (approver / sync / bundle secrets) and pins the home", () => {
  const host = {
    PATH: "/usr/bin", OPENGATE_TG_TOKEN: "t", OPENGATE_TG_CHAT: "c", OPENGATE_SMTP_HOST: "h", OPENGATE_SYNC_KEY: "k",
    OPENGATE_HOME: "/real", HOME: "/real",
  };
  const env = hermeticEnv("/tmp/x", { OPENGATE_DECIDE_DEADLINE_MS: "1500" }, host);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp/x");
  assert.equal(env.OPENGATE_HOME, "/tmp/x");
  assert.equal(env.OPENGATE_DECIDE_DEADLINE_MS, "1500");
  for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_SMTP_HOST", "OPENGATE_SYNC_KEY"]) assert.equal(env[k], undefined, k);
});
