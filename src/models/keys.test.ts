/**
 * The model key store (keys.ts) and `opengate model key`.
 *
 * The test keys below are built at runtime from parts (no credential-shaped literal sits in this file), and every run uses
 * a temp OPENGATE_HOME with the sealed-file store forced or a fake keychain: no test touches a real keychain, a real home
 * or a real key. The central assertion is repeated after every operation: the key's bytes are in NO file under the home
 * except by being sealed, in no ledger row, on no stdout/stderr line, in no error.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../ledger.ts";
import type { ExecFn, VaultDeps } from "../vault.ts";
import { rmTree } from "../fs.testkit.ts";
import { cmdModelKey } from "./cli.ts";
import { parseHomeModels } from "./config.ts";
import { KEY_DIR, KeyStoreError, getModelKey, listModelKeys, removeModelKey, setModelKey, testModelKey } from "./keys.ts";

/** A key-shaped value assembled at runtime; distinct per call so a leak of one test cannot satisfy another. */
let seq = 0;
const fakeKey = (): string => ["s", "k", "-", "t", "e", "s", "t", "-"].join("") + Buffer.from(`unit-${++seq}-${process.pid}-0123456789abcdef`).toString("base64url");

function home() {
  const dir = mkdtempSync(join(tmpdir(), "og-keys-"));
  return { dir, cleanup: () => rmTree(dir) };
}

/** Every regular file under `dir`, as latin1 text (so binary files — the SQLite ledger, the master key — are searchable byte for byte). */
function everyFile(dir: string): Array<{ path: string; text: string }> {
  return (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f)).filter((p) => statSync(p).isFile()).map((p) => ({ path: p, text: readFileSync(p, "latin1") }));
}
function assertNowhere(dir: string, key: string, also: string[] = []): void {
  const forms = [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("hex")];
  for (const f of everyFile(dir)) for (const form of forms) assert.equal(f.text.includes(form), false, `the key (or an encoding of it) is in ${f.path}`);
  for (const text of also) for (const form of forms) assert.equal(text.includes(form), false, "the key (or an encoding of it) is in captured output");
}

const FILE = { noKeychain: true } as const;

test("sealed-file store: set → get round-trips; directory 0700, files 0600; the key is in no file in the clear", () => {
  const h = home();
  try {
    const key = fakeKey();
    const e = setModelKey(h.dir, "anthropic", key, { ...FILE, now: () => new Date("2026-12-17T12:00:00Z") });
    assert.deepEqual(e, { provider: "anthropic", place: "file", backend: "sealed-file", at: "2026-12-17T12:00:00.000Z" });
    assert.equal(getModelKey(h.dir, "anthropic", FILE), key);
    const dir = join(h.dir, KEY_DIR);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir).sort(), ["anthropic.sealed", "index.json", "master.key"]);
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
    assert.equal(readFileSync(join(dir, "master.key")).length, 32);
    assert.match(readFileSync(join(dir, "anthropic.sealed"), "utf8"), /^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+\n$/);
    assertNowhere(h.dir, key);
    // names and places only
    assert.deepEqual(listModelKeys(h.dir), [e]);
    assert.doesNotMatch(readFileSync(join(dir, "index.json"), "utf8"), /length|sha|digest|bytes/i);
    // a second provider shares the master key; a replaced key leaves no old ciphertext usable
    const other = fakeKey(), replaced = fakeKey();
    setModelKey(h.dir, "openai", other, FILE);
    setModelKey(h.dir, "anthropic", replaced, FILE);
    assert.equal(getModelKey(h.dir, "anthropic", FILE), replaced);
    assert.equal(getModelKey(h.dir, "openai", FILE), other);
    assert.equal(getModelKey(h.dir, "nobody", FILE), undefined);
    assertNowhere(h.dir, key);
    assertNowhere(h.dir, replaced);
  } finally { h.cleanup(); }
});

test("sealed-file store: the provider name is bound into the ciphertext; a tampered, swapped or foreign-keyed file does not open — and says so without the key", () => {
  const h = home();
  try {
    const a = fakeKey(), b = fakeKey();
    setModelKey(h.dir, "anthropic", a, FILE);
    setModelKey(h.dir, "openai", b, FILE);
    const dir = join(h.dir, KEY_DIR);
    // one provider's file renamed into another's place: GCM's associated data refuses it
    const aFile = readFileSync(join(dir, "anthropic.sealed"));
    writeFileSync(join(dir, "openai.sealed"), aFile);
    assert.throws(() => getModelKey(h.dir, "openai", FILE), (e: unknown) => e instanceof KeyStoreError && /does not open/.test(e.message) && !e.message.includes(a) && !e.message.includes(b));
    // a flipped ciphertext byte
    const text = readFileSync(join(dir, "anthropic.sealed"), "utf8").trim();
    const parts = text.split(":");
    const ct = Buffer.from(parts[4]!, "base64"); ct[0] = ct[0]! ^ 1;
    writeFileSync(join(dir, "anthropic.sealed"), [...parts.slice(0, 4), ct.toString("base64")].join(":"));
    assert.throws(() => getModelKey(h.dir, "anthropic", FILE), KeyStoreError);
    const t = testModelKey(h.dir, "anthropic", FILE);
    assert.deepEqual([t.stored, t.readable, t.place], [true, false, "file"]);
    assert.match(t.problem ?? "", /does not open/);
    // another master key
    setModelKey(h.dir, "anthropic", a, FILE);
    writeFileSync(join(dir, "master.key"), Buffer.alloc(32, 7));
    assert.throws(() => getModelKey(h.dir, "anthropic", FILE), KeyStoreError);
    writeFileSync(join(dir, "master.key"), Buffer.alloc(16, 7));
    assert.throws(() => getModelKey(h.dir, "anthropic", FILE), /not 32 bytes/);
    // a sealed file with no index entry is not a key: nothing reads it
    renameSync(join(dir, "anthropic.sealed"), join(dir, "stray.sealed"));
    assert.equal(getModelKey(h.dir, "stray", FILE), undefined);
  } finally { h.cleanup(); }
});

test("sealed-file store fails closed on permissions: a key file or master key group/other can read, or a directory they can write, is refused", { skip: process.platform === "win32" }, () => {
  const h = home();
  try {
    const key = fakeKey();
    setModelKey(h.dir, "anthropic", key, FILE);
    const dir = join(h.dir, KEY_DIR);
    for (const [file, mode] of [["anthropic.sealed", 0o640], ["anthropic.sealed", 0o604], ["master.key", 0o644]] as const) {
      chmodSync(join(dir, file), mode);
      assert.throws(() => getModelKey(h.dir, "anthropic", FILE), (e: unknown) => e instanceof KeyStoreError && /readable or writable by group\/others/.test(e.message) && !e.message.includes(key), `${file} ${mode.toString(8)}`);
      assert.equal(testModelKey(h.dir, "anthropic", FILE).readable, false);
      chmodSync(join(dir, file), 0o600);
    }
    chmodSync(dir, 0o775);
    assert.throws(() => getModelKey(h.dir, "anthropic", FILE), /writable by group\/others/);
    chmodSync(dir, 0o700);
    assert.equal(getModelKey(h.dir, "anthropic", FILE), key);
    // setting again repairs the directory mode
    chmodSync(dir, 0o755);
    setModelKey(h.dir, "anthropic", key, FILE);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  } finally { h.cleanup(); }
});

test("what is refused at set: empty, oversized, multi-line, a bad provider name — nothing is written", () => {
  const h = home();
  try {
    for (const bad of ["", "   ", "a\nb", "a\rb", "a\u0000b", "x".repeat(8193)]) assert.throws(() => setModelKey(h.dir, "anthropic", bad, FILE), KeyStoreError);
    for (const name of ["", "../x", "A", "a/b", "__proto__", "x".repeat(33)]) assert.throws(() => setModelKey(h.dir, name, fakeKey(), FILE), KeyStoreError);
    assert.equal(existsSync(join(h.dir, KEY_DIR)), false);
    assert.equal(removeModelKey(h.dir, "anthropic", FILE), false);
  } finally { h.cleanup(); }
});

test("rm: the sealed file goes, and the master key goes with the last one", () => {
  const h = home();
  try {
    const a = fakeKey(), b = fakeKey();
    setModelKey(h.dir, "anthropic", a, FILE);
    setModelKey(h.dir, "openai", b, FILE);
    const dir = join(h.dir, KEY_DIR);
    assert.equal(removeModelKey(h.dir, "anthropic", FILE), true);
    assert.deepEqual(readdirSync(dir).sort(), ["index.json", "master.key", "openai.sealed"]);
    assert.equal(getModelKey(h.dir, "anthropic", FILE), undefined);
    assert.equal(getModelKey(h.dir, "openai", FILE), b);
    assert.equal(removeModelKey(h.dir, "openai", FILE), true);
    assert.deepEqual(readdirSync(dir), ["index.json"]);
    assert.deepEqual(listModelKeys(h.dir), []);
    assertNowhere(h.dir, a); assertNowhere(h.dir, b);
  } finally { h.cleanup(); }
});

/** A fake OS keychain (macOS `security` shape): values live in a Map, never on an argv. */
function fakeKeychain(dir: string, o: { failSet?: boolean } = {}) {
  const store = new Map<string, string>();
  const argvSeen: string[][] = [];
  const exec: ExecFn = (cmd, args, input) => {
    argvSeen.push([cmd, ...args]);
    const name = args[args.indexOf("-a") + 1]!;
    if (args[0] === "add-generic-password") { if (o.failSet) throw new Error(`security: could not add (input was ${input ?? ""})`); store.set(name, (input ?? "").split("\n")[0]!); return ""; }
    if (args[0] === "find-generic-password") { if (!store.has(name)) throw new Error("not found"); return `${store.get(name)!}\n`; }
    if (args[0] === "delete-generic-password") { if (!store.delete(name)) throw new Error("not found"); return ""; }
    throw new Error(`unexpected ${args[0]}`);
  };
  const vault: VaultDeps = { platform: "darwin", hasBinary: () => true, exec, indexPath: join(dir, "vault-index.json"), env: {} };
  return { vault, store, argvSeen };
}

test("OS keychain when there is one: the key goes there (as model-key.<provider>), not to a file; never on an argv; rm removes it", () => {
  const h = home();
  try {
    const kc = fakeKeychain(h.dir);
    const key = fakeKey();
    const e = setModelKey(h.dir, "anthropic", key, { vault: kc.vault });
    assert.deepEqual([e.place, e.backend], ["keychain", "macos-keychain"]);
    assert.equal(kc.store.get("model-key.anthropic"), key);
    assert.equal(getModelKey(h.dir, "anthropic", { vault: kc.vault }), key);
    assert.equal(existsSync(join(h.dir, KEY_DIR, "anthropic.sealed")), false);
    assert.equal(existsSync(join(h.dir, KEY_DIR, "master.key")), false);
    assert.ok(kc.argvSeen.length >= 2);
    for (const argv of kc.argvSeen) assert.equal(argv.join(" ").includes(key), false, "the value is never an argument");
    assertNowhere(h.dir, key);
    // the keychain lost it behind our back: a recorded key that cannot be read is an error, never "no key"
    kc.store.clear();
    assert.throws(() => getModelKey(h.dir, "anthropic", { vault: kc.vault }), /no longer has the key/);
    assert.equal(testModelKey(h.dir, "anthropic", { vault: kc.vault }).readable, false);
    setModelKey(h.dir, "anthropic", key, { vault: kc.vault });
    assert.equal(removeModelKey(h.dir, "anthropic", { vault: kc.vault }), true);
    assert.equal(kc.store.size, 0);
  } finally { h.cleanup(); }
});

test("a keychain that does not take the key: falls back to the sealed file, says why — and the reason never carries the key", () => {
  const h = home();
  try {
    const kc = fakeKeychain(h.dir, { failSet: true });
    const key = fakeKey();
    const e = setModelKey(h.dir, "anthropic", key, { vault: kc.vault });
    assert.equal(e.place, "file");
    assert.match(e.fellBack ?? "", /macos-keychain did not take the key/);
    assert.equal((e.fellBack ?? "").includes(key), false, "a lower layer's error text that quoted the input is scrubbed");
    assert.match(e.fellBack ?? "", /\[key\]/);
    assert.equal(getModelKey(h.dir, "anthropic", { vault: kc.vault }), key);
    assertNowhere(h.dir, key);
    // moving from the file to a keychain that now works removes the file copy: one key, one place
    const ok = fakeKeychain(h.dir);
    setModelKey(h.dir, "anthropic", key, { vault: ok.vault });
    assert.equal(existsSync(join(h.dir, KEY_DIR, "anthropic.sealed")), false);
    assert.equal(listModelKeys(h.dir)[0]!.place, "keychain");
  } finally { h.cleanup(); }
});

test("models.json still refuses a key in any form: the store is the only place a value can be", () => {
  const key = fakeKey();
  for (const field of ["key", "apiKey", "api_key", "token", "authorization", "headers"]) {
    const r = parseHomeModels({ version: 1, providers: { x: { kind: "local", baseUrl: "http://127.0.0.1:1/v1", scope: ["*"], [field]: key } } });
    assert.equal(r.ok, false, field);
    assert.equal(JSON.stringify(r).includes(key), false, "the rejection names the field, not its value");
  }
});

// ── the command, in process: refusals and the receipt ───────────────────────────────────────────────────────────────

function capture() {
  const lines: string[] = [];
  return { out: { log: (s: string) => lines.push(s), err: (s: string) => lines.push(s) }, lines, text: () => lines.join("\n") };
}
async function withHome<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = dir;
  try { return await fn(); } finally { if (before === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = before; }
}

test("model key set|rm|test|list: typed with echo off; receipted without the value; refused for an agent, as an argument, and without a terminal", async () => {
  const h = home();
  try {
    await withHome(h.dir, async () => {
      const key = fakeKey();
      const io = { env: {} as NodeJS.ProcessEnv, tty: true, read: async () => key, keys: FILE };
      const c = capture();
      assert.equal(await cmdModelKey(["set", "anthropic"], c.out, io), 0);
      assert.match(c.text(), /Stored the key for "anthropic" in a sealed file \(AES-256-GCM/);
      assert.match(c.text(), /not away from a process running as you/);
      assert.equal(await cmdModelKey(["list"], c.out, io), 0);
      assert.match(c.text(), /anthropic\s+sealed file \(AES-256-GCM, 0600\)/);
      assert.equal(await cmdModelKey(["test", "anthropic"], c.out, io), 0);
      assert.match(c.text(), /ok {2}anthropic\s+opens \(sealed file\) — the value was read and discarded/);
      assert.equal(await cmdModelKey(["test", "--json"], c.out, io), 0);
      assert.equal(await cmdModelKey(["test", "nobody"], c.out, io), 1);

      // refusals — each stores nothing and never echoes the attempted value
      const other = fakeKey();
      const asArg = capture();
      assert.equal(await cmdModelKey(["set", "openai", other], asArg.out, io), 2);
      assert.match(asArg.text(), /the key is not an argument/);
      const agent = capture();
      assert.equal(await cmdModelKey(["set", "openai"], agent.out, { ...io, env: { CLAUDECODE: "1" }, read: async () => other }), 2);
      assert.match(agent.text(), /operator's call — refused for agent:/);
      assert.equal(await cmdModelKey(["rm", "anthropic"], agent.out, { ...io, env: { CLAUDECODE: "1" } }), 2);
      const piped = capture();
      assert.equal(await cmdModelKey(["set", "openai"], piped.out, { ...io, tty: false, read: async () => other }), 2);
      assert.match(piped.text(), /no terminal to type the key at/);
      assert.equal(await cmdModelKey(["set", "openai", "--stdin"], piped.out, { ...io, tty: false, read: async () => other }), 0, "--stdin is the explicit way to pipe");
      assert.equal(await cmdModelKey(["rm", "openai"], piped.out, { ...io, tty: false }), 2);
      assert.equal(await cmdModelKey(["rm", "openai", "--yes"], piped.out, { ...io, tty: false }), 0);
      const empty = capture();
      assert.equal(await cmdModelKey(["set", "openai"], empty.out, { ...io, read: async () => "" }), 1);
      assert.equal(await cmdModelKey(["set", "../x"], empty.out, io), 2);
      assert.equal(await cmdModelKey(["set", "openai"], empty.out, { ...io, read: async () => { throw new Error("cancelled"); } }), 1);
      assert.deepEqual(listModelKeys(h.dir).map((r) => r.provider), ["anthropic"]);

      const rm = capture();
      assert.equal(await cmdModelKey(["rm", "anthropic"], rm.out, io), 0);
      assert.equal(await cmdModelKey(["rm", "anthropic"], rm.out, io), 1);
      assert.equal(await cmdModelKey(["bogus"], rm.out, io), 2);

      // the receipts: who, what, where — never the value, a length or a digest
      const ledger = new Ledger(join(h.dir, "ledger.db"));
      const rows = ledger.ofTypeAfter("ModelKeyChanged", 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
      ledger.close();
      assert.deepEqual(rows.map((p) => [p.action, p.provider, p.place ?? null, p.actor]), [
        ["set", "anthropic", "file", "operator"], ["set", "openai", "file", "unknown"], ["rm", "openai", "file", "unknown"], ["rm", "anthropic", "file", "operator"],
      ]);
      for (const p of rows) assert.deepEqual(Object.keys(p).sort().filter((k) => !["action", "actor", "backend", "place", "provider"].includes(k)), []);
      const everything = [c.text(), asArg.text(), agent.text(), piped.text(), empty.text(), rm.text()];
      assertNowhere(h.dir, key, everything);
      assertNowhere(h.dir, other, everything);
    });
  } finally { h.cleanup(); }
});

// ── the real process: a key piped on stdin, an isolated home, the sealed-file store forced ──────────────────────────

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.ts");
function cli(args: string[], homeDir: string, stdin: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const env = { PATH: process.env.PATH ?? "", HOME: homeDir, OPENGATE_HOME: homeDir, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_MODEL_KEY_STORE: "file" };
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { env, cwd: homeDir, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test("CLI process: `model key set --stdin` reads the pipe; the key's bytes are in no output, no ledger row, no log and no file but the sealed one", async () => {
  const h = home();
  try {
    const key = fakeKey();
    const set = await cli(["model", "key", "set", "anthropic", "--stdin"], h.dir, `${key}\n`);
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /Stored the key for "anthropic" in a sealed file/);
    const list = await cli(["model", "key"], h.dir, "");
    assert.match(list.stdout, /anthropic\s+sealed file/);
    const tested = await cli(["model", "key", "test", "anthropic", "--json"], h.dir, "");
    assert.equal(tested.code, 0, tested.stderr);
    assert.deepEqual(JSON.parse(tested.stdout), [{ provider: "anthropic", stored: true, readable: true, place: "file", backend: "sealed-file", problem: null }]);
    // refusals in the real process
    const other = fakeKey();
    const asArg = await cli(["model", "key", "set", "openai", other], h.dir, "");
    assert.equal(asArg.code, 2);
    const noFlag = await cli(["model", "key", "set", "openai"], h.dir, `${other}\n`);
    assert.equal(noFlag.code, 2);
    assert.match(noFlag.stderr, /no terminal to type the key at/);
    const tooLong = await cli(["model", "key", "set", "openai", "--stdin"], h.dir, `${"x".repeat(9000)}\n`);
    assert.equal(tooLong.code, 1);
    const models = await cli(["model", "list"], h.dir, "");
    assert.match(models.stdout, /Model layer: OFF/, "storing a key creates no models.json and switches nothing on");
    assert.equal(existsSync(join(h.dir, "models.json")), false);

    assert.equal(getModelKey(h.dir, "anthropic", FILE), key, "and the key the process stored opens");
    const outputs = [set, list, tested, asArg, noFlag, tooLong, models].flatMap((r) => [r.stdout, r.stderr]);
    assertNowhere(h.dir, key, outputs);
    assertNowhere(h.dir, other, outputs);
    // the ledger, row by row, and whatever log files exist
    const ledger = new Ledger(join(h.dir, "ledger.db"));
    const all = ledger.database.prepare("SELECT event_type AS t, payload AS p FROM events").all() as Array<{ t: string; p: string | null }>;
    ledger.close();
    assert.deepEqual(all.filter((r) => r.t === "ModelKeyChanged").map((r) => (JSON.parse(r.p ?? "{}") as { action: string; provider: string }).action), ["set"]);
    for (const r of all) assert.equal((r.p ?? "").includes(key) || (r.p ?? "").includes(other), false, r.t);
    const rm = await cli(["model", "key", "rm", "anthropic", "--yes"], h.dir, "");
    assert.equal(rm.code, 0, rm.stderr);
    assert.deepEqual(readdirSync(join(h.dir, KEY_DIR)), ["index.json"]);
  } finally { h.cleanup(); }
});
