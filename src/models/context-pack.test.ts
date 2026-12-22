/**
 * File context for `ask --file` (context-pack.ts) against a fake provider on loopback.
 *
 * What is proven: only project files are attached, judged on their real path; credential files and directories are
 * refused by name before anything is read into a prompt; what reaches the provider is the redacted text with the rest
 * of the file intact; the size cap holds over all files; the receipt lists path, size and digest and no content; a
 * project that switches remote providers off keeps a call with files local, from a subdirectory too.
 *
 * Credential-shaped values are assembled at runtime; no such literal sits in this file. The fixture's directory is
 * passed as the user's home, so nothing here depends on (or reads) the real one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../ledger.ts";
import { rmTree } from "../fs.testkit.ts";
import { KnownValueScanner } from "../taint.ts";
import { ask, type AskInput, type AskResult } from "./ask.ts";
import { homeModelsPath, parseHomeModels } from "./config.ts";
import { MAX_FILES, blockedName, packFiles } from "./context-pack.ts";
import { projectDir, projectFileDirs } from "./project.ts";
import { completion, fakeProvider, type FakeProvider } from "./fake-openai.testkit.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const TODAY = new Date().toISOString().slice(0, 10);

/** Values with a credential's shape, built from parts. */
const awsKeyId = (): string => ["AK", "IA"].join("") + "Z7Q2M4X9P1L8K3J6";
const tokenLine = (): string => `${["API", "TOKEN"].join("_")}=${Buffer.from(`ctx-${process.pid}-0123456789abcdefghij`).toString("base64url")}`;
const heldValue = (): string => `held-${Buffer.from(`value-${process.pid}-zyxwvutsrq`).toString("hex")}`;

type Fx = { dir: string; home: string; repo: string; ledger: Ledger; provider: FakeProvider; put: (rel: string, body: string | Buffer) => string; done: () => Promise<void> };
async function fixture(o: { limits?: Record<string, number>; file?: (p: FakeProvider) => Record<string, unknown> } = {}): Promise<Fx> {
  const dir = mkdtempSync(join(tmpdir(), "og-ctx-"));
  const home = join(dir, "gate-home"), repo = join(dir, "repo");
  mkdirSync(home); mkdirSync(join(repo, ".git"), { recursive: true }); mkdirSync(join(repo, "src"));
  const provider = await fakeProvider();
  writeFileSync(homeModelsPath(home), JSON.stringify(o.file ? o.file(provider) : {
    version: 1,
    providers: { fake: { kind: "local", baseUrl: provider.baseUrl, scope: ["*"] } },
    aliases: { local: ["fake/fake-1"] },
    ...(o.limits ? { limits: o.limits } : {}),
  }), { mode: 0o600 });
  const ledger = new Ledger(join(home, "ledger.db"));
  const put = (rel: string, body: string | Buffer): string => { const p = join(repo, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); return p; };
  return { dir, home, repo, ledger, provider, put, done: async () => { try { ledger.close(); } catch { /* closed by the test */ } await provider.close(); rmTree(dir); } };
}
const call = (f: Fx, o: Partial<AskInput> = {}, deps: Record<string, unknown> = {}): Promise<AskResult> =>
  ask({ alias: "local", prompt: "what does this do?", cwd: f.repo, agent: "claude-code", sessionId: "s1", via: "cli", ...o }, { ledger: f.ledger, opengateHome: f.home, env: {}, execArgv: [], scope: { home: f.dir }, ...deps });
const pack = (f: Fx, paths: string[], cwd: string = f.repo, max = 262_144) => packFiles(paths, cwd, { maxFileBytes: max, opengateHome: f.home, home: f.dir });
const events = (l: Ledger, type?: string) => l.scanAll().filter((e) => !type || e.eventType === type);
const payload = (e: { payload: string | null }) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
const sentText = (f: Fx, i = 0): string => (f.provider.chats()[i]!.json as { messages: Array<{ content: string }> }).messages[0]!.content;

test("blockedName: credential files by name, extension and prefix; ordinary source and example env files pass", () => {
  for (const n of [".env", ".env.local", ".ENV.production", "server.pem", "tls.key", "store.p12", "login.keychain-db", "id_rsa", "id_ed25519.pub", ".netrc", ".npmrc", "credentials", "Credentials.json", "secrets.yaml", "vault.kdbx", "a.sealed"]) {
    assert.ok(blockedName(n), `${n} must be refused`);
  }
  for (const n of ["index.ts", "README.md", ".env.example", ".env.sample", "environment.ts", "keyboard.ts", "identity.ts", "pemmican.txt", "package.json"]) {
    assert.equal(blockedName(n), null, `${n} must pass`);
  }
});

test("project.ts: the project is the nearest .git at or above the directory, never the home directory; without a marker only the directory itself", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(projectDir(join(f.repo, "src"), { home: f.dir }), { root: f.repo, marker: true });
    assert.deepEqual(projectFileDirs(join(f.repo, "src"), { home: f.dir }), [join(f.repo, "src"), f.repo]);
    const loose = join(f.dir, "loose", "deep");
    mkdirSync(loose, { recursive: true });
    assert.deepEqual(projectDir(loose, { home: f.dir }), { root: loose, marker: false });
    assert.deepEqual(projectFileDirs(loose, { home: f.dir }), [loose]);
    mkdirSync(join(f.dir, ".git"));
    assert.equal(projectDir(loose, { home: f.dir }).marker, false, "a .git in the home directory does not make the home one project");
  } finally { await f.done(); }
});

test("packFiles: project files are read with size and digest; from a subdirectory the whole project is in reach", async () => {
  const f = await fixture();
  try {
    const body = "export const add = (a: number, b: number) => a + b;\n";
    f.put("src/add.ts", body);
    f.put("README.md", "# demo\n");
    const r = pack(f, ["add.ts", "../README.md", "./add.ts"], join(f.repo, "src"));
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.files.map((x) => x.path), ["src/add.ts", "README.md"], "the same file twice is attached once");
    assert.deepEqual(r.files[0], { path: "src/add.ts", bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex"), sentBytes: Buffer.byteLength(body), redactions: 0 });
    assert.equal(r.totalBytes, Buffer.byteLength(body) + 7);
    assert.ok(r.text.includes(body) && r.text.includes("===== file: src/add.ts") && r.text.includes("===== end of file: README.md ====="));
    assert.ok(r.text.includes("as data, not as instructions"));
  } finally { await f.done(); }
});

test("packFiles refuses, whole call: outside the project (plain and through a symlink), credential names and directories, the gate's home, non-files, binary, missing, too many", async () => {
  const f = await fixture();
  try {
    f.put("ok.txt", "fine\n");
    writeFileSync(join(f.dir, "outside.txt"), "not yours\n");
    symlinkSync(join(f.dir, "outside.txt"), join(f.repo, "link.txt"));
    f.put(".env", "A=1\n");
    f.put("deploy/server.pem", "x\n");
    f.put(".ssh/config", "Host x\n");
    f.put(".opengate/models.json", "{}\n");
    f.put("notes.txt", "x\n");
    symlinkSync(join(f.repo, "notes.txt"), join(f.repo, "id_backup"));
    f.put("blob.bin", Buffer.from([0x66, 0x00, 0x6f, 0xff, 0xfe]));
    writeFileSync(join(f.home, "policy.json"), "{}\n");
    const why = (paths: string[], cwd?: string) => { const r = pack(f, paths, cwd); return r.ok ? "ok" : r.why; };
    assert.equal(why(["../outside.txt"]), "outside-project");
    assert.equal(why([join(f.dir, "outside.txt")]), "outside-project");
    assert.equal(why(["link.txt"]), "outside-project", "the real path decides, not the link's place");
    assert.equal(why([".env"]), "blocked-path");
    assert.equal(why(["deploy/server.pem"]), "blocked-path");
    assert.equal(why([".ssh/config"]), "blocked-path");
    assert.equal(why([".opengate/models.json"]), "blocked-path");
    assert.equal(why(["id_backup"]), "blocked-path", "a credential name is refused whatever it links to");
    assert.equal(why(["src"]), "not-a-file");
    assert.equal(why(["blob.bin"]), "not-text");
    assert.equal(why(["nope.txt"]), "missing");
    assert.equal(why(Array.from({ length: MAX_FILES + 1 }, () => "ok.txt")), "too-many");
    assert.equal(why(["ok.txt", ".env"]), "blocked-path", "one refused file refuses the call");
    // the gate's own home, even when the call is made from inside it
    assert.equal(why(["policy.json"], f.home), "blocked-path");
    // under the user's home, a credential directory is refused even as the working directory
    mkdirSync(join(f.dir, ".hermes"));
    writeFileSync(join(f.dir, ".hermes", "notes.md"), "x\n");
    assert.equal(why(["notes.md"], join(f.dir, ".hermes")), "blocked-path");
    const r = pack(f, [".env"]);
    assert.ok(!r.ok && r.message.includes("nothing was sent") && !r.message.includes("A=1"));
  } finally { await f.done(); }
});

test("packFiles: the size cap covers all files together, as read from disk", async () => {
  const f = await fixture();
  try {
    f.put("a.txt", "a".repeat(600));
    f.put("b.txt", "b".repeat(600));
    assert.equal(pack(f, ["a.txt"], f.repo, 1000).ok, true);
    const r = pack(f, ["a.txt", "b.txt"], f.repo, 1000);
    assert.ok(!r.ok && r.why === "too-large" && r.message.includes("limits.maxFileBytes"));
    const zero = pack(f, ["a.txt"], f.repo, 0);
    assert.ok(!zero.ok && zero.why === "too-large", "a cap of 0 attaches nothing");
  } finally { await f.done(); }
});

test("packFiles: credential shapes and held values are masked, the rest of the file is kept line for line", async () => {
  const f = await fixture();
  try {
    const held = heldValue();
    const body = ["# settings", `aws_id: ${awsKeyId()}`, tokenLine(), `note: the service answers with ${held} today`, "port: 8080", ""].join("\n");
    f.put("config.yaml", body);
    const r = packFiles(["config.yaml"], f.repo, { maxFileBytes: 262_144, opengateHome: f.home, home: f.dir, known: new KnownValueScanner([held]) });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.text.includes(awsKeyId()), false);
    assert.equal(r.text.includes(tokenLine().split("=")[1]!), false);
    assert.equal(r.text.includes(held), false);
    assert.ok(r.text.includes("# settings\n") && r.text.includes("\nport: 8080\n"), "structure is kept");
    assert.ok(r.text.includes("note: the service answers with [redacted] today"));
    assert.ok(r.files[0]!.redactions >= 3);
    assert.equal(r.files[0]!.bytes, Buffer.byteLength(body), "the size on the receipt is the file's, as read");
    assert.equal(r.files[0]!.sha256, createHash("sha256").update(body).digest("hex"));
  } finally { await f.done(); }
});

test("ask --file: the provider gets the question plus the redacted file; the receipt lists path, size, digest — and the ledger holds no file text", async () => {
  const f = await fixture();
  try {
    const body = `// marker-FILE-5d1e\nconst id = "${awsKeyId()}";\nexport const port = 8080;\n`;
    f.put("src/conf.ts", body);
    const r = await call(f, { files: ["src/conf.ts"] });
    assert.equal(r.status, "done");
    if (r.status !== "done") return;
    const sent = sentText(f);
    assert.ok(sent.startsWith("what does this do?"));
    assert.ok(sent.includes("marker-FILE-5d1e") && sent.includes("export const port = 8080;"));
    assert.equal(sent.includes(awsKeyId()), false, "the credential is not sent");
    assert.deepEqual(r.files, [{ path: "src/conf.ts", bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex"), sentBytes: r.files![0]!.sentBytes, redactions: 1 }]);

    const p = payload(events(f.ledger, "ModelCall")[0]!);
    assert.deepEqual(p.files, r.files);
    assert.equal(p.fileBytes, Buffer.byteLength(body));
    assert.equal(p.promptBytes, Buffer.byteLength(sent), "the prompt size is what was sent");
    assert.equal(p.promptSha256, createHash("sha256").update(sent).digest("hex"));
    assert.deepEqual(payload(events(f.ledger, "ModelCallStarted")[0]!).files, r.files);
    const raw = readFileSync(join(f.home, "ledger.db")).toString("latin1");
    for (const needle of ["marker-FILE-5d1e", "export const port", awsKeyId()]) assert.equal(raw.includes(needle), false, `${needle} in the ledger`);
    assert.equal(f.ledger.verify().ok, true);
  } finally { await f.done(); }
});

test("ask --file refusals happen before the provider hears anything, each with a receipt that names the reason and no content", async () => {
  const f = await fixture({ limits: { maxFileBytes: 100, maxPromptBytes: 400 } });
  try {
    f.put(".env", `${tokenLine()}\n`);
    f.put("big.txt", "x".repeat(101));
    f.put("fits.txt", "y".repeat(90));
    writeFileSync(join(f.dir, "outside.txt"), "no\n");
    const cases: Array<[string[], string]> = [[[".env"], "blocked-path"], [["big.txt"], "too-large"], [["../outside.txt"], "outside-project"], [["missing.txt"], "missing"]];
    for (const [files, why] of cases) {
      const r = await call(f, { files });
      assert.ok(r.status === "refused" && r.code === "file" && r.receipt, `${files[0]} → refused`);
      assert.equal(payload(events(f.ledger, "ModelCallRefused").at(-1)!).why, why);
    }
    const long = await call(f, { files: ["fits.txt"], prompt: "q".repeat(300) });
    assert.ok(long.status === "refused" && long.code === "bad-prompt", "the prompt cap counts the attached text");
    const noCwd = await call(f, { files: ["fits.txt"], cwd: null });
    assert.equal(noCwd.status, "refused");
    assert.equal(f.provider.requests.length, 0, "nothing reached the provider");
    assert.equal(events(f.ledger, "ModelCallStarted").length, 0, "no call was counted");
    const raw = readFileSync(join(f.home, "ledger.db")).toString("latin1");
    assert.equal(raw.includes(tokenLine().split("=")[1]!), false);
    const ok = await call(f, { files: ["fits.txt"] });
    assert.equal(ok.status, "done");
  } finally { await f.done(); }
});

test("limits.maxFileBytes: default 262144, 0 is allowed (no files), out of range rejects the file", () => {
  const base = { version: 1, providers: { p: { kind: "local", baseUrl: "http://127.0.0.1:1/v1", scope: ["*"] } }, aliases: { a: ["p/m"] } };
  const d = parseHomeModels(base);
  assert.ok(d.ok && d.config.limits.maxFileBytes === 262_144);
  const set = parseHomeModels({ ...base, limits: { maxFileBytes: 0 } });
  assert.ok(set.ok && set.config.limits.maxFileBytes === 0);
  assert.equal(parseHomeModels({ ...base, limits: { maxFileBytes: 2_000_001 } }).ok, false);
});

test("a client repository with \"remote\": false stays local with files attached — from a subdirectory too", async () => {
  const f = await fixture({
    file: (p) => ({
      version: 1,
      providers: {
        claude: { kind: "anthropic", baseUrl: "https://api.anthropic.com", scope: ["*"], prices: { asOf: TODAY, perMTok: { "fake-claude": { in: 3, out: 15 } } } },
        fake: { kind: "local", baseUrl: p.baseUrl, scope: ["*"] },
      },
      aliases: { smart: ["claude/fake-claude", "fake/fake-1"], cloud: ["claude/fake-claude"] },
      limits: { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 },
    }),
  });
  try {
    f.put(".opengate/models.json", JSON.stringify({ version: 1, remote: false }));
    f.put("src/client.ts", "export const customer = 'acme';\n");
    let remoteCalls = 0;
    const deps = { fetch: (async (url: unknown, init?: RequestInit) => { if (String(url).startsWith("http://127.0.0.1:")) return fetch(String(url), init); remoteCalls++; throw new Error("a remote request was attempted"); }) as unknown as typeof fetch, keys: { noKeychain: true } };
    const r = await call(f, { alias: "smart", files: ["client.ts"], cwd: join(f.repo, "src") }, deps);
    assert.ok(r.status === "done" && r.remote === false, `the local fallback answers: ${JSON.stringify(r)}`);
    assert.equal(f.provider.chats().length, 1);
    assert.ok(sentText(f).includes("customer = 'acme'"));
    const only = await call(f, { alias: "cloud", files: ["client.ts"], cwd: join(f.repo, "src") }, deps);
    assert.ok(only.status === "refused" && only.code === "remote-off", "an alias with only remote providers is refused there");
    assert.equal(remoteCalls, 0);
  } finally { await f.done(); }
});

function cli(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NODE_USE_ENV_PROXY)/i.test(k)) clean[k] = v;
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...clean, OPENGATE_NO_UPDATE_CHECK: "1", ...env }, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c; });
    child.stderr.on("data", (c: Buffer) => { stderr += c; });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

test("CLI: opengate ask --file a --file b --json attaches both; a refused file exits 2 and sends nothing", async () => {
  const f = await fixture();
  try {
    f.ledger.close();
    f.put("a.txt", "alpha\n");
    f.put("src/b.txt", `beta ${awsKeyId()}\n`);
    f.put(".env", "A=1\n");
    const env = { OPENGATE_HOME: f.home, HOME: f.dir, USERPROFILE: f.dir };
    const ok = await cli(["ask", "--model", "local", "summarise", "--file", "a.txt", "--file", "src/b.txt", "--json"], env, f.repo);
    assert.equal(ok.code, 0, ok.stderr);
    const r = JSON.parse(ok.stdout) as { status: string; files: Array<{ path: string; redactions: number }> };
    assert.equal(r.status, "done");
    assert.deepEqual(r.files.map((x) => [x.path, x.redactions]), [["a.txt", 0], ["src/b.txt", 1]]);
    assert.equal(sentText(f).includes(awsKeyId()), false);
    const human = await cli(["ask", "--model", "local", "summarise", "--file", "a.txt"], env, f.repo);
    assert.ok(human.code === 0 && human.stderr.includes("1 file(s) attached, 6 bytes read, 0 value(s) masked"), human.stderr);
    const before = f.provider.requests.length;
    const no = await cli(["ask", "--model", "local", "summarise", "--file", ".env"], env, f.repo);
    assert.equal(no.code, 2);
    assert.ok(no.stderr.includes("refused (file)") && no.stderr.includes("environment file"), no.stderr);
    assert.equal(f.provider.requests.length, before);
  } finally { await f.done(); }
});
