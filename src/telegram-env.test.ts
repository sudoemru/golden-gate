import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  describeTelegramFinding, fixTelegramEnvText, scanTelegramEnvText, scanTelegramEnvVars, telegramEnvFiles,
  telegramServiceInstructions, telegramUnit, telegramValueIssue,
} from "./telegram-env.ts";
import { doctor } from "./doctor.ts";
import { DEFAULT_POLICY } from "./policy.ts";

// The "secret" below is a fixed fake. The tests assert it never appears in any finding or doctor line.
const FAKE = "123456789:AAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0";

test("a value in smart quotes, with invisible characters, masked or empty is named - by line, never by value", () => {
  const env = [
    "HERMES_X=1",
    `OPENGATE_TG_TOKEN=\u201C${FAKE}\u201D`,
    "OPENGATE_TG_CHAT=\u2018-100123\u2019",
    "OPENGATE_TG_USERS=111\u00A0",
    "OPENGATE_TG_API_BASE=***",
    "OPENGATE_TG_EMPTY=",
  ].join("\n");
  const found = scanTelegramEnvText(env);
  assert.deepEqual(found.map((f) => [f.key, f.line, f.issue]), [
    ["OPENGATE_TG_TOKEN", 2, "smart-quotes"],
    ["OPENGATE_TG_CHAT", 3, "smart-quotes"],
    ["OPENGATE_TG_USERS", 4, "invisible-character"],
    ["OPENGATE_TG_API_BASE", 5, "placeholder"],
    ["OPENGATE_TG_EMPTY", 6, "empty"],
  ]);
  const text = JSON.stringify(found) + found.map(describeTelegramFinding).join("\n");
  assert.ok(!text.includes(FAKE) && !text.includes("AAFAKE"), "no value in any finding");
});

test("plain values, plain quotes, comments and other keys are left alone", () => {
  const ok = [`# OPENGATE_TG_TOKEN="old"`, `OPENGATE_TG_TOKEN=${FAKE}`, `OPENGATE_TG_CHAT="-100123"`, `OPENGATE_TG_USERS='1,2'`, "OTHER=\u201Cx\u201D"].join("\n");
  assert.deepEqual(scanTelegramEnvText(ok), []);
  assert.equal(telegramValueIssue(FAKE), null);
});

test("duplicated keys and an export prefix are reported with every line number", () => {
  const f = scanTelegramEnvText([`OPENGATE_TG_TOKEN=${FAKE}`, "A=1", `export OPENGATE_TG_TOKEN=${FAKE}x`, `OPENGATE_TG_CHAT=1`].join("\n"));
  assert.ok(f.some((x) => x.issue === "duplicate" && x.key === "OPENGATE_TG_TOKEN" && x.lines?.join() === "1,3"));
  assert.ok(f.some((x) => x.issue === "export-prefix" && x.line === 3));
  assert.match(describeTelegramFinding(f.find((x) => x.issue === "duplicate")!), /lines 1, 3.*keeps the LAST/);
});

test("process environment values are checked the same way (name only)", () => {
  const f = scanTelegramEnvVars({ OPENGATE_TG_TOKEN: `\u201C${FAKE}\u201D`, OPENGATE_TG_CHAT: "-100123", PATH: "\u201C" });
  assert.deepEqual(f.map((x) => [x.key, x.issue]), [["OPENGATE_TG_TOKEN", "smart-quotes"]]);
});

test("fix: smart quotes stripped, export dropped, earlier duplicate removed, placeholders reported not invented", () => {
  const src = [
    "KEEP=1",
    `OPENGATE_TG_TOKEN=old-value`,
    `export OPENGATE_TG_TOKEN=\u201C${FAKE}\u201D`,
    "OPENGATE_TG_CHAT=\u2018-100123\u2019",
    "OPENGATE_TG_API_BASE=***",
    "",
  ].join("\n");
  const r = fixTelegramEnvText(src);
  assert.equal(r.text, ["KEEP=1", `OPENGATE_TG_TOKEN=${FAKE}`, "OPENGATE_TG_CHAT=-100123", "OPENGATE_TG_API_BASE=***", ""].join("\n"));
  assert.deepEqual(r.unresolved.map((x) => [x.key, x.issue]), [["OPENGATE_TG_API_BASE", "placeholder"]]);
  assert.deepEqual(scanTelegramEnvText(r.text).map((x) => x.issue), ["placeholder"]);
  assert.equal(fixTelegramEnvText(r.text).text, r.text, "idempotent");
});

test("env files: the unit's EnvironmentFile (with %h and the optional dash) and Hermes's .env, only those that exist", () => {
  const home = "/h";
  const files: Record<string, string> = {
    "/h/.config/systemd/user/opengate-telegram.service": "[Service]\nEnvironmentFile=-%h/.hermes/.env\nEnvironmentFile=/etc/og.env\n",
    "/h/.hermes/.env": "A=1",
  };
  assert.deepEqual(telegramEnvFiles(home, (p) => files[p] ?? null), ["/h/.hermes/.env"]);
  files["/etc/og.env"] = "B=1";
  assert.deepEqual(telegramEnvFiles(home, (p) => files[p] ?? null), ["/h/.hermes/.env", "/etc/og.env"]);
});

test("the Linux unit is ready to save: EnvironmentFile, quoted ExecStart, restart, install target", () => {
  const unit = telegramUnit({ node: "/usr/bin/node", script: "/opt/og/dist/cli.js", envFile: "%h/.hermes/.env" });
  assert.match(unit, /^\[Unit\]\n/);
  assert.match(unit, /^EnvironmentFile=-%h\/\.hermes\/\.env$/m);
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/og\/dist\/cli\.js" telegram chat$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^\[Install\]\nWantedBy=default\.target$/m);
  const spaced = telegramUnit({ node: "/n/node", script: "/my dir/100%/cli.js", envFile: "/e/.env", opengateHome: "/og home" });
  assert.match(spaced, /ExecStart="\/n\/node" "\/my dir\/100%%\/cli\.js" telegram chat/);
  assert.match(spaced, /^Environment="OPENGATE_HOME=\/og home"$/m);
  const how = telegramServiceInstructions({ node: "/n/node", script: "/s/cli.js", envFile: "%h/.hermes/.env", unitPath: "~/.config/systemd/user/opengate-telegram.service" });
  assert.match(how, /daemon-reload/);
  assert.match(how, /enable --now opengate-telegram\.service/);
  assert.match(how, /journalctl --user -u opengate-telegram\.service/);
  assert.match(how, /opengate telegram fix-env/);
});

test("doctor: a smart-quoted, duplicated or masked Telegram env is a failure with the fix, and never prints the secret", () => {
  const root = mkdtempSync(join(tmpdir(), "og-tgenv-"));
  const envFile = join(root, ".env");
  writeFileSync(envFile, `OPENGATE_TG_TOKEN=\u201C${FAKE}\u201D\nOPENGATE_TG_CHAT=-100123\nOPENGATE_TG_CHAT=***\n`);
  const run = (telegramEnv: { files: string[] } | undefined, env: Record<string, string> = {}) => doctor({
    ledgerPath: join(root, "none.db"), expectedTails: [], mcpConfigPath: join(root, "none.json"), policy: DEFAULT_POLICY, env,
    runner: () => ({ ok: true, detail: "" }), harnesses: [], acpEditors: [], ...(telegramEnv ? { telegramEnv } : {}),
  }).find((c) => c.name === "telegram env");
  assert.equal(run(undefined), undefined, "not asked: silent");
  const bad = run({ files: [envFile] })!;
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /OPENGATE_TG_TOKEN \(line 1\).*smart quotes/);
  assert.match(bad.detail, /OPENGATE_TG_CHAT is set 2 times/);
  assert.match(bad.detail, /OPENGATE_TG_CHAT \(line 3\).*placeholder/);
  assert.match(bad.fix ?? "", /^opengate telegram fix-env/);
  assert.ok(!(bad.detail + (bad.fix ?? "")).includes("AAFAKE"));
  // The process environment is checked too.
  const proc = run({ files: [] }, { OPENGATE_TG_TOKEN: `\u201C${FAKE}\u201D` })!;
  assert.equal(proc.ok, false);
  assert.match(proc.detail, /OPENGATE_TG_TOKEN \(environment\).*smart quotes/);
  // Clean file: ok, one line, no values.
  writeFileSync(envFile, `OPENGATE_TG_TOKEN=${FAKE}\nOPENGATE_TG_CHAT=-100123\n`);
  const fine = run({ files: [envFile] })!;
  assert.equal(fine.ok, true);
  assert.match(fine.detail, /plain ASCII/);
  assert.ok(!fine.detail.includes("AAFAKE"));
});

test("`telegram fix-env`: dry run changes nothing; --apply keeps a private backup and repairs the file", () => {
  const root = mkdtempSync(join(tmpdir(), "og-tgfix-"));
  const file = join(root, ".env");
  const src = `OPENGATE_TG_TOKEN=\u201C${FAKE}\u201D\nOPENGATE_TG_CHAT=\u2018-100123\u2019\nKEEP=1\n`;
  writeFileSync(file, src, { mode: 0o600 });
  const home = join(root, "home");
  mkdirSync(home);
  const run = (...a: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "telegram", "fix-env", ...a], {
    encoding: "utf8", env: { ...process.env, HOME: home, OPENGATE_HOME: join(root, "og"), OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" },
  });
  const dry = run("--file", file);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /OPENGATE_TG_TOKEN \(line 1\)/);
  assert.match(dry.stdout, /dry run/i);
  assert.ok(!dry.stdout.includes("AAFAKE"));
  assert.equal(readFileSync(file, "utf8"), src, "dry run does not write");
  const done = run("--file", file, "--apply");
  assert.equal(done.status, 0, done.stderr);
  assert.ok(!done.stdout.includes("AAFAKE"));
  assert.equal(readFileSync(file, "utf8"), `OPENGATE_TG_TOKEN=${FAKE}\nOPENGATE_TG_CHAT=-100123\nKEEP=1\n`);
  const backups = readdirSync(root).filter((n) => n.startsWith(".env.bak-"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(root, backups[0]!), "utf8"), src);
  assert.match(done.stdout, /systemctl --user restart opengate-telegram\.service/);
});

test("`telegram service install` on Linux prints a ready unit, not a bare ExecStart hint", () => {
  if (process.platform === "darwin" || process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "og-tgunit-"));
  const home = join(root, "home");
  mkdirSync(home);
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "telegram", "service", "install"], {
    encoding: "utf8", env: { ...process.env, HOME: home, OPENGATE_HOME: join(root, "og"), OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\[Unit\]$/m);
  assert.match(r.stdout, /^EnvironmentFile=-.*\.env$/m);
  assert.match(r.stdout, /^ExecStart=".*" ".*cli\.(js|ts)" telegram chat$/m);
  assert.match(r.stdout, /enable --now opengate-telegram\.service/);
  assert.equal(readdirSync(home).length, 0, "nothing is written on the operator's behalf");
});
