import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnPeer } from "./mcp-proxy.ts";
import { spawnAgent } from "./acp-proxy.ts";
import { policySecretNames, thirdPartyEnv } from "./child-env.ts";

// Fixtures are built by concatenation so no credential-shaped literal sits in the file.
const SECRET = "s3" + "cr3t-value";
const AMBIENT: Record<string, string | undefined> = {
  PATH: process.env.PATH, HOME: "/h", LANG: "C", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\U",
  HTTPS_PROXY: "http://p",
  ["OPENGATE" + "_KEY"]: SECRET, ["OPENGATE" + "_TG_TOKEN"]: SECRET, ["OPENGATE" + "_SMTP_PASS"]: SECRET,
  ["OPENGATE" + "_HOME"]: "/og", ["OPENGATE" + "_AGENT"]: "a",
  ["OPENROUTER" + "_API_KEY"]: SECRET, ["JEV" + "_TOKEN"]: SECRET,
  AWS_PROFILE: "dev", MY_SERVER_TOKEN: "explicit",
};
const STRIPPED = ["OPENGATE_KEY", "OPENGATE_TG_TOKEN", "OPENGATE_SMTP_PASS", "OPENROUTER_API_KEY", "JEV_TOKEN"];

test("thirdPartyEnv strips Golden Gate secrets, keeps runtime and other ambient vars", () => {
  const out = thirdPartyEnv(AMBIENT);
  for (const k of STRIPPED) assert.equal(k in out, false, k);
  for (const k of ["PATH", "HOME", "LANG", "SystemRoot", "USERPROFILE", "HTTPS_PROXY", "AWS_PROFILE", "MY_SERVER_TOKEN", "OPENGATE_HOME", "OPENGATE_AGENT"]) assert.ok(k in out, k);
  assert.equal(thirdPartyEnv({ opengate_key: "x" }).opengate_key, undefined, "case-insensitive (Windows)");
});

const DUMP = `process.stdout.write(JSON.stringify(Object.keys(process.env)) + "\\n"); process.stdin.resume();`;

test("mcp spawnPeer: a real child never sees OPENGATE_KEY / tokens, still gets PATH, explicit env and the tightening OPENGATE_OUTBOUND", async () => {
  const h = spawnPeer([process.execPath, "-e", DUMP], { ...AMBIENT, ["OPENGATE" + "_OUTBOUND"]: "strict", ["ANTHROPIC" + "_API_KEY"]: SECRET }, ["MY_JUDGE_KEY"]);
  let keys: string[] = [];
  for await (const line of h.peer.lines) { keys = JSON.parse(line); break; }
  h.kill();
  for (const k of STRIPPED) assert.equal(keys.includes(k), false, k);
  assert.equal(keys.includes("ANTHROPIC_API_KEY"), false);
  assert.ok(keys.includes("PATH"));
  assert.ok(keys.includes("MY_SERVER_TOKEN"));
  assert.ok(keys.includes("OPENGATE_OUTBOUND"), "a variable that tightens the gate is not a secret");
});

// #7-3: the ACP child is the user's own coding AGENT; it runs Golden Gate's hooks and must see
// exactly what it sees when launched directly (OPENGATE_OUTBOUND tightens its gate, OPENGATE_KEY
// seals its events, the approver tokens let its own hooks reach the operator).
test("acp spawnAgent: the first-party agent gets its environment unchanged", async () => {
  const env = { ...AMBIENT, ["OPENGATE" + "_OUTBOUND"]: "strict" };
  const h = spawnAgent([process.execPath, "-e", DUMP], env);
  let keys: string[] = [];
  for await (const line of h.peer.lines) { keys = JSON.parse(line); break; }
  h.kill();
  for (const k of [...STRIPPED, "OPENGATE_OUTBOUND", "OPENGATE_HOME", "PATH", "MY_SERVER_TOKEN"]) assert.ok(keys.includes(k), k);
});

// #7-4: secrets whose NAMES live in policy.
test("thirdPartyEnv: also strips secrets named by the policy and ANTHROPIC_API_KEY", () => {
  const env = { PATH: "/bin", MY_OPENROUTER_KEY: SECRET, WORK_TG_CHAT: SECRET, ["ANTHROPIC" + "_API_KEY"]: SECRET, KEEP: "x" };
  const out = thirdPartyEnv(env, ["MY_OPENROUTER_KEY", "work_tg_chat"]);
  for (const k of ["MY_OPENROUTER_KEY", "WORK_TG_CHAT", "ANTHROPIC_API_KEY"]) assert.equal(k in out, false, k);
  assert.ok("PATH" in out && "KEEP" in out);
  assert.equal("ANTHROPIC_API_KEY" in thirdPartyEnv(env), false, "ANTHROPIC_API_KEY is stripped even with no policy");
});

test("policySecretNames: judge/rerank/factGrade keyEnv and approver `to` names, with env:/vault: forms", () => {
  const names = policySecretNames({
    version: 1, default: "allow", rules: [],
    judge: { provider: "jev", mode: "shadow", keyEnv: "MY_OPENROUTER_KEY" },
    rerank: { provider: "jev", keyEnv: "env:RERANK_KEY", timeoutMs: 1 },
    factGrade: { provider: "jev", keyEnv: "vault:GRADE_KEY", timeoutMs: 1 },
    approvers: [{ scope: "/w", via: "telegram", to: "WORK_TG_CHAT" }, { scope: "/x", via: "none" }],
  } as never);
  assert.deepEqual([...names].sort(), ["GRADE_KEY", "MY_OPENROUTER_KEY", "RERANK_KEY", "WORK_TG_CHAT"]);
  assert.deepEqual([...policySecretNames({ version: 1, default: "allow", rules: [] } as never)], []);
});
