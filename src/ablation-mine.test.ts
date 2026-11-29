import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { copyLedgerOnly, cleanMined, inScope, LEDGER_FILES } from "./ablation-mine.ts";
import { rmTree } from "./fs.testkit.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const HOME = homedir();
// Node's tmpdir() reads TMPDIR on POSIX but TEMP/TMP on Windows
const tmpEnv = (d: string) => ({ TMPDIR: d, TEMP: d, TMP: d });
// other projects of the operator, assembled in pieces so this file names none of them
const FOREIGN = [["golf", "belek"], ["fe", "rit"], ["iel", "ts"], ["kk", "tc"], ["ser", "ai"], ["emru", "os"]].map((p) => p.join(""));
const MINE = join(repo, "scripts", "ablation", "mine.mjs");

test("inScope: the project root and its children only; null and look-alike siblings are out", () => {
  assert.equal(inScope("/p/opengate", ["/p/opengate"]), true);
  assert.equal(inScope("/p/opengate/src", ["/p/opengate"]), true);
  assert.equal(inScope("/p/opengate-other", ["/p/opengate"]), false);
  assert.equal(inScope("/p/other-project", ["/p/opengate"]), false);
  assert.equal(inScope(null, ["/p/opengate"]), false);
});

test("cleanMined folds the home path and masks secrets", () => {
  const out = cleanMined(`see ${HOME}/proj/x.ts and key sk-ant-api03-${"a".repeat(40)}`, HOME);
  assert.ok(!out.includes(HOME));
  assert.ok(out.includes("~/proj/x.ts"));
  assert.ok(!out.includes("sk-ant-api03-aaaa"));
});

test("copyLedgerOnly copies the ledger files and nothing else (no keys, no backups)", (t) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-mine-")));
  t.after(() => rmTree(d));
  const src = join(d, "src"), dst = join(d, "dst");
  mkdirSync(src);
  for (const f of [...LEDGER_FILES, "openrouter.key", "policy.json", "ledger.db.bak", "vault-index.json"]) writeFileSync(join(src, f), "x");
  const copied = copyLedgerOnly(src, dst);
  assert.deepEqual(copied.sort(), [...LEDGER_FILES].sort());
  assert.deepEqual(readdirSync(dst).sort(), [...LEDGER_FILES].sort());
});

function fixtureHome(root: string): { og: string; scope: string; foreign: string } {
  const og = join(root, "og");
  const scope = join(root, "proj-here"), foreign = join(root, "client-golf");
  const ledger = new Ledger(join(og, "ledger.db"));
  const ev = ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "x" } }, cwd: scope });
  const store = new MemoryStore(ledger);
  const add = (content: string, sc: string) => store.add({ kind: "fact", content, scope: sc, confidence: 0.9, sourceEventIds: [ev.id] }).id;
  for (let i = 0; i < 12; i++) add(`In this project the module number ${i} lives under src/mod${i}.ts and exports a function.`, scope);
  add(`The folded home fact: config sits at ${HOME}/proj-here/cfg.json and is read at start.`, scope);
  const fid = add("CLIENTSECRET the checkout.php of the golf client is called 78 times and fails to populate the fee field.", foreign);
  ledger.append({ agent: "t", sessionId: "s", eventType: "Recall", payload: { returned: [fid] }, cwd: scope });
  ledger.close();
  return { og, scope, foreign };
}

test("mine.mjs: a foreign-scope fact and a home path never reach the output; the copy is deleted", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-mine-")));
  t.after(() => rmTree(root));
  const { og, scope } = fixtureHome(root);
  const tmp = join(root, "tmp"); mkdirSync(tmp);
  const out = join(root, "out", "candidates.json"), dist = join(root, "out", "distractors.json");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MINE, "--home", og, "--scope", scope, "--out", out, "--distractors-out", dist],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, ...tmpEnv(tmp) } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const f of [out, dist]) {
    const text = readFileSync(f, "utf8");
    assert.ok(!text.includes("CLIENTSECRET"), `${f} carries a foreign-scope fact`);
    assert.ok(!text.includes("client-golf"), `${f} carries a foreign scope`);
    assert.ok(!text.includes(HOME), `${f} carries the home path`);
  }
  assert.ok(JSON.parse(readFileSync(dist, "utf8")).facts.length >= 12);
  assert.deepEqual(readdirSync(tmp), [], "scratch copy left behind");
  assert.match(r.stdout, /scratch copy deleted/);
});

// Windows has no SIGTERM delivery to handlers (kill() terminates the process outright), so the cleanup-on-signal path is POSIX-only.
test("mine.mjs: SIGTERM mid-run still deletes the scratch copy", { skip: process.platform === "win32" && "POSIX signals: Windows kill() cannot run signal handlers" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "og-abl-mine-")));
  t.after(() => rmTree(root));
  const { og, scope } = fixtureHome(root);
  const tmp = join(root, "tmp"); mkdirSync(tmp);
  const { spawn } = await import("node:child_process");
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MINE, "--home", og, "--scope", scope, "--out", join(root, "o.json"), "--distractors-out", join(root, "d.json"), "--hold-ms", "5000"],
    { env: { ...process.env, ...tmpEnv(tmp) }, stdio: ["ignore", "pipe", "pipe"] });
  let seen = ""; p.stdout.on("data", (b) => { seen += b; });
  for (let i = 0; i < 100 && !/copied/.test(seen); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(seen, /copied/);
  assert.ok(readdirSync(tmp).length > 0, "the copy exists while holding");
  p.kill("SIGTERM");
  await new Promise((r) => p.on("exit", r));
  assert.deepEqual(readdirSync(tmp), [], "SIGTERM left the scratch copy behind");
});

test("committed task files and author.mjs carry no home path, user name or foreign-project marker", { skip: !existsSync(join(repo, "docs", "tests", "ablation", "tasks")) && "no private task set here (public mirror or fresh clone)" }, () => {
  const dir = join(repo, "docs", "tests", "ablation");
  const files = [join(dir, "author.mjs"), ...readdirSync(join(dir, "tasks")).map((f) => join(dir, "tasks", f))];
  const user = HOME.split("/").pop()!;
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assert.ok(!text.includes(HOME), `${f} has the home path`);
    assert.ok(!new RegExp(`/Users/${user}\\b|claude-501|${FOREIGN.join("|")}`, "i").test(text), `${f} carries a foreign-project marker`);
  }
  assert.ok(!existsSync(join(dir, "candidates.json")) || /candidates\.json/.test(readFileSync(join(repo, ".gitignore"), "utf8")));
});
