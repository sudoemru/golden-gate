/**
 * The model subprocess environment is an allowlist (ADR-036 §6, T-27.6). The proof is a real child process printing what
 * it sees: nothing the operator did not mean to hand a model CLI.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { ALLOWED_ENV, carrierHomeProblem, droppedEnvNames, modelChildEnv } from "./env.ts";

// Credential-shaped values are assembled at run time so this file never holds one.
const fake = (...parts: string[]): string => parts.join("");
const HOSTILE: Record<string, string> = {
  AWS_ACCESS_KEY_ID: fake("AKIA", "IOSFODNN7", "EXAMPLE"),
  AWS_SECRET_ACCESS_KEY: fake("wJalrXUtnFEMI", "/K7MDENG/", "bPxRfiCYEXAMPLEKEY"),
  AWS_SESSION_TOKEN: fake("FwoGZXIvYXdz", "EXAMPLE"),
  GITHUB_TOKEN: fake("gh", "p_", "x".repeat(36)),
  GH_TOKEN: fake("gh", "o_", "y".repeat(36)),
  OPENAI_API_KEY: fake("s", "k-", "z".repeat(40)),
  ANTHROPIC_API_KEY: fake("s", "k-ant-", "q".repeat(40)),
  OPENROUTER_API_KEY: fake("s", "k-or-", "r".repeat(40)),
  DATABASE_URL: fake("postgres://app:", "hunter2", "@db.internal:5432/prod"),
  OPENGATE_KEY: "ledger-encryption-key",
  OPENGATE_TG_TOKEN: fake("123456:", "AA", "b".repeat(33)),
  OPENGATE_HOME: "/home/u/.opengate",
  OPENGATE_SYNC_KEY: "sync-key",
  HTTP_PROXY: "http://proxy.internal:3128", HTTPS_PROXY: "http://proxy.internal:3128", https_proxy: "http://proxy.internal:3128", ALL_PROXY: "socks5://p:1", NO_PROXY: "x",
  NODE_OPTIONS: "--require /tmp/evil.js", NODE_PATH: "/tmp/evil", NODE_USE_ENV_PROXY: "1",
  LD_PRELOAD: "/tmp/evil.so", LD_LIBRARY_PATH: "/tmp", DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
  GIT_SSH_COMMAND: "sh -c evil", GIT_ASKPASS: "/tmp/evil", GIT_DIR: "/elsewhere", GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
  SSH_AUTH_SOCK: "/tmp/agent.sock", KUBECONFIG: "/home/u/.kube/config", NPM_TOKEN: "npm_" + "t".repeat(36),
  CLAUDECODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "oauth", CODEX_API_KEY: "codex",
  BASH_ENV: "/tmp/evil.sh", ENV: "/tmp/evil.sh", PYTHONSTARTUP: "/tmp/evil.py", PERL5OPT: "-Mevil",
  LC_EVIL_but_lowercase: "x", "lc_all": "x", XDG_CONFIG_HOME: "/tmp/x", EDITOR: "vim", PWD: "/somewhere", OLDPWD: "/x",
};
const BASE: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/u", USER: "u", LOGNAME: "u", SHELL: "/bin/bash",
  LANG: "en_US.UTF-8", LANGUAGE: "en", LC_ALL: "C.UTF-8", LC_CTYPE: "tr_TR.UTF-8", TZ: "Europe/Istanbul",
  TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp", TERM: "xterm-256color",
};

test("only allowlisted names pass: none of the operator's other secrets, proxies or code-injection variables", () => {
  const out = modelChildEnv({ ...BASE, ...HOSTILE }, { platform: "linux" });
  assert.deepEqual(Object.keys(out).sort(), Object.keys(BASE).sort());
  assert.deepEqual(out, BASE, "values pass unchanged");
  for (const name of Object.keys(HOSTILE)) assert.equal(name in out, false, name);
  assert.deepEqual(droppedEnvNames({ ...BASE, ...HOSTILE }, { platform: "linux" }), Object.keys(HOSTILE).sort());
  assert.deepEqual(modelChildEnv({}, { platform: "linux" }), {});
  assert.deepEqual(modelChildEnv({ PATH: undefined, HOME: "/h", TERM: "a\u0000b" } as Record<string, string | undefined>, { platform: "linux" }), { HOME: "/h" }, "unset and NUL-carrying values are dropped");
  assert.ok(ALLOWED_ENV.every((n) => !/KEY|TOKEN|SECRET|PASS|PROXY|OPTIONS|PRELOAD/.test(n)));
});

test("a carrier's own home variable passes only when asked for and only when it looks like one; asking never widens the list", () => {
  const env = { ...BASE, ...HOSTILE, CODEX_HOME: "/home/u/.codex", CLAUDE_CONFIG_HOME: "/home/u/.claude", OTHER_HOME: "/x" };
  assert.equal("CODEX_HOME" in modelChildEnv(env, { platform: "linux" }), false, "not passed unless the carrier names it");
  const out = modelChildEnv(env, { platform: "linux", carrierHome: ["CODEX_HOME", "OPENGATE_HOME", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "PATH_HOME_", "home", "*", "LD_PRELOAD"] });
  assert.equal(out.CODEX_HOME, "/home/u/.codex");
  assert.deepEqual(Object.keys(out).sort(), [...Object.keys(BASE), "CODEX_HOME"].sort(), "refused names are simply not added");
  assert.equal(carrierHomeProblem("CODEX_HOME"), null);
  assert.equal(carrierHomeProblem("CLAUDE_CONFIG_HOME"), null);
  assert.match(carrierHomeProblem("OPENGATE_HOME")!, /never passed/);
  for (const bad of ["GITHUB_TOKEN", "HOME", "_HOME", "codex_home", "X_HOME ", "A=B_HOME", ""]) assert.notEqual(carrierHomeProblem(bad), null, bad);
});

test("Windows: names are case-insensitive and the variables a process needs to start pass; nothing else does", () => {
  const env = { Path: "C:\\Windows\\system32", SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe", USERPROFILE: "C:\\Users\\u", AppData: "C:\\Users\\u\\AppData\\Roaming", Temp: "C:\\Temp", "ProgramFiles(x86)": "C:\\PF86", GITHUB_TOKEN: HOSTILE.GITHUB_TOKEN!, Aws_Secret_Access_Key: "x", http_proxy: "http://p:1" };
  assert.deepEqual(Object.keys(modelChildEnv(env, { platform: "win32" })).sort(), ["AppData", "ComSpec", "Path", "ProgramFiles(x86)", "SystemRoot", "Temp", "USERPROFILE"]);
  assert.deepEqual(Object.keys(modelChildEnv(env, { platform: "linux" })).sort(), [], "on POSIX those spellings are other variables");
});

test("REAL CHILD PROCESS: started with the allowlisted environment, it sees no AWS_*, no GITHUB_TOKEN, no OPENGATE_*, no proxy, no NODE_OPTIONS", () => {
  const parent = { ...process.env, ...HOSTILE, CODEX_HOME: "/home/u/.codex" };
  delete (parent as Record<string, string | undefined>).NODE_OPTIONS; // the hostile value would break THIS spawn before the allowlist is even tested
  const env = modelChildEnv({ ...parent, NODE_OPTIONS: HOSTILE.NODE_OPTIONS }, { carrierHome: ["CODEX_HOME"] });
  const seen = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env, encoding: "utf8" })) as Record<string, string>;
  const names = Object.keys(seen);
  const leaked = names.filter((n) => /^(AWS_|GITHUB_|GH_|OPENGATE_|OPENAI_|ANTHROPIC_|OPENROUTER_|NPM_|GIT_|LD_|DYLD_|NODE_|CLAUDE|SSH_|KUBE)/i.test(n) || /PROXY|TOKEN|SECRET|PASSWORD|DATABASE_URL|API_KEY/i.test(n));
  assert.deepEqual(leaked, [], `leaked: ${leaked.join(", ")}`);
  const text = JSON.stringify(seen);
  for (const [name, value] of Object.entries(HOSTILE)) assert.equal(text.includes(value) && value.length > 8, false, `${name}'s value reached the child`);
  assert.equal(seen.CODEX_HOME, "/home/u/.codex");
  assert.ok(seen.PATH, "the child can still find programs");
  // Everything the child sees is on the allowlist (the OS may add a few of its own on some platforms — none of them ours).
  const extra = names.filter((n) => !(n in env));
  assert.ok(extra.every((n) => !/KEY|TOKEN|SECRET|PROXY/i.test(n)), `unexpected: ${extra.join(", ")}`);
});
