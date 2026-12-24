// #231: scripts/gate-e2e.py must never hand the operator's notifier environment to the CLI it drives,
// or a deferred-ask case sends a fake approval to the live phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const scripts = join(import.meta.dirname, "..", "scripts");

function scrubbed(extra: Record<string, string>): Record<string, string> {
  const code = "import json,sys,os; sys.path.insert(0, sys.argv[1]); from e2e_env import scrub_env; print(json.dumps(scrub_env(os.environ, '/scratch/h')))";
  const r = spawnSync("python3", ["-c", code, scripts], { env: { PATH: process.env.PATH ?? "", ...extra }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("no notifier, chat, provider or vault variable survives the scrub", () => {
  const leaks: Record<string, string> = {
    OPENGATE_TG_TOKEN: "x", OPENGATE_TG_CHAT: "1", OPENGATE_TG_CHAT_WORK: "2", OPENGATE_TG_USERS: "3", OPENGATE_TG_API_BASE: "http://live",
    OPENGATE_SLACK_BOT_TOKEN: "x", OPENGATE_DISCORD_WEBHOOK: "x", OPENGATE_APPROVE_URL: "http://live", OPENGATE_KEY: "x",
    TELEGRAM_BOT_CREDENTIAL: "x", KAPI_ONAY: "1", OPENROUTER_API_KEY: "x", ANTHROPIC_API_KEY: "x", HERMES_HOME: "/real",
  };
  const env = scrubbed({ ...leaks, HOME: "/home/real", OPENGATE_HOME: "/home/real/.opengate" });
  for (const k of Object.keys(leaks)) assert.equal(env[k], undefined, `${k} leaked`);
  assert.equal(env.HOME, "/scratch/h");
  assert.equal(env.OPENGATE_HOME, "/scratch/h");
  assert.ok(env.PATH, "PATH is kept so node and python still run");
});

test("gate-e2e.py builds its child env through the scrub, never from a raw os.environ copy", () => {
  const src = readFileSync(join(scripts, "gate-e2e.py"), "utf8");
  assert.doesNotMatch(src, /\{\s*\*\*os\.environ/);
  assert.match(src, /env = scrub_env\(os\.environ, HOME\)/);
  assert.match(src, /scrub_in_place\(HOME\)/);
});
