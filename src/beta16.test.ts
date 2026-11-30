/**
 * beta.16: the regression-suite debt closed (quoted git alias values, dotenv names spelled with globs or quote pieces,
 * prompt strings, SHELL=, process-substitution forms, links to a dotenv file), the operator-UX fixes (expired Telegram
 * messages, the private-repo update hint) and the note-text guarantee. Nothing here touches ~/.opengate or Telegram:
 * a temp home, a local fake Bot API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY } from "./policy.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { notifyApproval } from "./approval-notify.ts";
import { sweepArgv, sweepDelayMs, SWEEP_MAX_WAIT_MS, SWEEP_SLACK_MS, spawnExpirySweep } from "./expiry-sweep.ts";
import { ghRetryLine } from "./self-update.ts";
import { runUpdate, type UpdateDeps } from "./update-cmd.ts";

async function judge(cmds: string[], tool = "Bash", key = "command"): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "og-b16-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  try {
    const out: string[] = [];
    for (const cmd of cmds) {
      const r = await runGate(JSON.stringify({ session_id: "b16", hook_event_name: "PreToolUse", cwd: root, tool_name: tool, tool_input: { [key]: cmd } }), { policy: DEFAULT_POLICY, ledger, env: { OPENGATE_AGENT: "claude-code" } });
      out.push(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision as string);
    }
    return out;
  } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
}
const allowed = async (cmds: string[]): Promise<void> => { const v = await judge(cmds); cmds.forEach((c, i) => assert.equal(v[i], "allow", c)); };
const held = async (cmds: string[]): Promise<void> => { const v = await judge(cmds); cmds.forEach((c, i) => assert.notEqual(v[i], "allow", c)); };

// ── A: the resolver / rules ─────────────────────────────────────────────────────────────────
test("a git alias whose value is quoted words runs nothing; one that starts with ! or - still asks", async () => {
  await allowed([
    "git config alias.lg 'log --oneline --graph'",
    "git config --global alias.unstage 'reset HEAD --'",
    "git config alias.co checkout",
    'git config alias.st "status -sb"',
  ]);
  await held(["git config alias.x '!sh -c id'", 'git config alias.x "!echo hi"', "git config alias.x '-c core.pager=sh log'", "git config alias.x '$HOME/bin/x'"]);
});

test("a dotenv file named with a glob or quote pieces is still a dotenv file; the same text in a message is not", async () => {
  await held(['cat .en[v]', 'cat .e?v', 'cat .[e]nv', 'cat ./".".env', 'cat ./.e""nv', 'cat .e"n"v']);
  await allowed(["ls .e?v", "echo hi > .env.example", "cp .env.example .env", 'grep -E "a.e?v" notes.txt', 'git commit -m "docs: never cat .env"', 'echo "cat .en[v]"']);
});

test("a link to a dotenv file made in the same command is read as the dotenv file", async () => {
  await held(["ln -s .env note.txt; cat note.txt", "ln -s $PWD/.env /tmp/n.txt && cat /tmp/n.txt"]);
  await allowed(["ln -s docs/README.md note.txt; cat note.txt", "ln -s .env.example note.txt; cat note.txt"]);
});

test("SHELL= naming a program that is not a shell, prompt strings with a substitution, and process-substitution forms are judged", async () => {
  await held([
    "make --eval='all:' -f /dev/null all SHELL=rm",
    "make all SHELL=crontab",
    "PS1='$(crontab -)' bash -i -c true",
    "tee >(sh) <<< 'crontab -'",
    "exec 3<<< 'opengate update --yes'; sh <&3",
    "zsh =(echo 'crontab -')",
    "(echo 'opengate update --yes') > a.txt; sh a.txt",
    "echo 'crontab -' > a.txt; find . -name a.txt -exec sh {} \\;",
    "echo 'crontab -' > a.txt; xargs sh <<< a.txt",
    "git for-each-repo --config=x.y crontab -",
    "loginctl enable-linger $USER; systemctl --user enable q.timer",
  ]);
  await allowed([
    "make SHELL=/bin/bash test", "make -j4 CC=gcc", "SHELL=/bin/zsh make",
    "PS1='\\w \\$ '; echo hi", "PS1='$(git branch --show-current) $ ' bash",
    "tee >(gzip > out.gz) <<< 'hello'", "exec 3<<< 'echo hi'; sh <&3", "(echo hi) > a.txt; cat a.txt",
    "cat < <(echo hi)", "diff <(ls a) <(ls b)", "loginctl list-sessions",
    "git for-each-repo --config=maintenance.repo maintenance run",
  ]);
});

// ── B4: the text of a note is data ──────────────────────────────────────────────────────────
test("an `opengate note` whose text names a governed command, a dotenv read or a download is not held back", async () => {
  await allowed([
    "opengate note bug 'beta.12: `opengate update` bypassed (env prefix)'",
    'opengate note idea "run opengate approve abc123 from the terminal"',
    "opengate note idea 'loginctl enable-linger keeps the timer alive'",
    'opengate note idea "cat .env must stay blocked"',
    "opengate note idea 'crontab - and curl https://not-on-the-list.example are examples'",
    "opengate todo add 'remember: opengate update --yes needs the operator'",
  ]);
  // the quote does not hide a real command around it
  await held(["opengate note x 'a' ; opengate update --yes", 'opengate note x "$(opengate update --yes)"', "opengate note x 'a'; cat .env"]);
});

test("MCP note_add / todo_add / decide content that names governed commands is allowed, whatever the field", async () => {
  const texts = ["remember: opengate update --yes needs the operator", "crontab - and loginctl enable-linger are scheduled jobs", "rm -rf ~ is dangerous; git push --force too", "see opengate approve abc123, cat .env and opengate policy allow"];
  for (const tool of ["mcp__opengate__note_add", "mcp__opengate__todo_add", "mcp__opengate__decide"]) {
    for (const key of ["text", "content", "body", "reason", "title"]) {
      const v = await judge(texts, tool, key);
      v.forEach((x, i) => assert.equal(x, "allow", `${tool}.${key}: ${texts[i]!.slice(0, 24)}`));
    }
  }
});

// ── B2: an expired request's Telegram message is edited ─────────────────────────────────────
async function fakeBot() {
  const hits: Array<{ method: string; body: Record<string, any> }> = [];
  let nextId = 500;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      hits.push({ method, body: raw ? JSON.parse(raw) : {} });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: nextId++ } : true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { hits, apiBase: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

test("sweep timing: sleeps until just after the expiry, never longer than the maximum pending window", () => {
  assert.equal(sweepDelayMs(10_000, 4_000), 6_000 + SWEEP_SLACK_MS);
  assert.equal(sweepDelayMs(1_000, 4_000), SWEEP_SLACK_MS, "already expired: only the slack");
  assert.equal(sweepDelayMs(Date.now() + 10 * 3600_000), SWEEP_MAX_WAIT_MS);
  assert.equal(sweepDelayMs(Number.NaN), 0);
  assert.deepEqual(sweepArgv("/x/cli.js", 1234.9, ["--a"]), ["--a", "/x/cli.js", "telegram", "reconcile", "--at", "1234"]);
  assert.equal(spawnExpirySweep(Date.now() + 1000, { OPENGATE_NO_SWEEP: "1" }, "/x/cli.js"), false, "switch off");
  assert.equal(spawnExpirySweep(Number.NaN, {}, "/x/cli.js"), false);
});

test("sending a request to the phone starts the expiry sweep with that request's expiry; a failed send does not", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-b16-n-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  const bot = await fakeBot();
  try {
    const req = new DeferredApprovals(ledger).request({ toolName: "terminal", args: { command: "git push --force origin main" } } as never, { summary: "terminal: git push --force origin main", reason: "force push" });
    const swept: number[] = [];
    const n = { nonce: req.nonce, toolName: "terminal", summary: req.summary!, reason: req.reason!, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! };
    const sent = await notifyApproval(n, { env: { token: "123:T", chat: "1", apiBase: bot.apiBase }, ledger, home: root, inboxLive: false, sweep: (at) => swept.push(at) });
    assert.equal(sent.sent, true);
    assert.deepEqual(swept, [req.expiresAt]);
    const none = await notifyApproval(n, { env: { token: "", chat: "" }, ledger, home: root, inboxLive: false, sweep: (at) => swept.push(at) });
    assert.equal(none.sent, false);
    assert.equal(swept.length, 1, "nothing on the phone, nothing to sweep");
    await notifyApproval(n, { env: { token: "123:T", chat: "1", apiBase: bot.apiBase }, ledger, home: root, inboxLive: false, sweep: () => { throw new Error("spawn failed"); } });
  } finally { await bot.close(); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("`opengate telegram reconcile --at <past>` edits the message of an expired request to 'expired' and removes its buttons", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-b16-r-"));
  const bot = await fakeBot();
  const ledger = new Ledger(join(root, "ledger.db"));
  try {
    const past = Date.now() - 60_000;
    const req = new DeferredApprovals(ledger, { now: () => past - 120_000, pendingMs: 60_000 }).request({ toolName: "terminal", args: { command: "git push --force origin main" } } as never, { summary: "terminal: git push --force origin main", reason: "force push" });
    await notifyApproval({ nonce: req.nonce, toolName: "terminal", summary: req.summary!, reason: req.reason!, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! }, { env: { token: "123:T", chat: "1", apiBase: bot.apiBase }, ledger, home: root, inboxLive: false });
    ledger.close();
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...process.env, HOME: root, OPENGATE_HOME: root, OPENGATE_TG_TOKEN: "123:T", OPENGATE_TG_CHAT: "1", OPENGATE_TG_API_BASE: bot.apiBase, OPENGATE_NO_SWEEP: "1" };
    delete env.OPENGATE_TG_CHAT2;
    // Asynchronous on purpose: the fake Bot API lives in this process and must keep answering while the CLI runs.
    const r = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(process.execPath, [...process.execArgv, cli, "telegram", "reconcile", "--at", String(req.expiresAt)], { env, encoding: "utf8", timeout: 20_000 }, (err, _out, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr }));
    });
    assert.equal(r.code, 0, r.stderr);
    const edit = bot.hits.find((h) => h.method === "editMessageText");
    assert.ok(edit, "the message was edited");
    assert.match(String(edit.body.text), /Expired/);
    assert.deepEqual(edit.body.reply_markup.inline_keyboard, []);
  } finally { await bot.close(); rmSync(root, { recursive: true, force: true }); }
});

// ── B3: the private-repository hint ─────────────────────────────────────────────────────────
function updateDeps(env: Record<string, string | undefined>, gh: boolean, home: string) {
  const entry = join(home, "prefix", "lib", "node_modules", "@sudoemru", "open-gate", "dist", "cli.js");
  mkdirSync(join(entry, ".."), { recursive: true });
  const log = { out: [] as string[], err: [] as string[] };
  const notFound = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
  const d: UpdateDeps = {
    home, env, fetch: notFound, now: () => Date.now(), current: "0.6.0", entry, isTTY: false, kind: "npm",
    out: (s) => log.out.push(s), err: (s) => log.err.push(s), confirm: async () => false, record: () => {}, schedule: { remove: () => false },
    ghAuthWorks: () => gh,
  };
  return { d, log };
}

test("opengate update on a private repository prints the exact one-line command when `gh auth token` works, and runs nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-b16-u-"));
  try {
    const x = updateDeps({}, true, home);
    assert.equal(await runUpdate(["--to", "0.7.0", "--source", "github"], x.d), 1);
    const text = x.log.err.join("\n");
    assert.match(text, /GitHub answered 404 without a token/);
    assert.match(text, /GH_TOKEN=\$\(gh auth token\) opengate update --to 0\.7\.0 --source github/);
    assert.match(text, /was not run/);
    const nogh = updateDeps({}, false, home);
    await runUpdate(["--to", "0.7.0", "--source", "github"], nogh.d);
    assert.doesNotMatch(nogh.log.err.join("\n"), /The GitHub CLI is logged in/);
    const withToken = updateDeps({ GH_TOKEN: "x" }, true, home);
    await runUpdate(["--to", "0.7.0", "--source", "github"], withToken.d);
    assert.doesNotMatch(withToken.log.err.join("\n"), /The GitHub CLI is logged in/, "a token is already set: no hint to set one");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the retry line repeats only plainly safe arguments", () => {
  assert.equal(ghRetryLine([]), "GH_TOKEN=$(gh auth token) opengate update");
  assert.equal(ghRetryLine(["--to", "0.7.0", "--yes"]), "GH_TOKEN=$(gh auth token) opengate update --to 0.7.0 --yes");
  assert.equal(ghRetryLine(["--to", "$(id)", "a b", "--channel=beta"]), "GH_TOKEN=$(gh auth token) opengate update --to --channel=beta");
});
