/** ADR-018: signed chain head + external anchor, and `verify --anchor`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Ledger } from "./ledger.ts";
import { chainHead, checkAnchor, deviceSigningKey, makeAnchor, readGitTagAnchor, verifyAnchorSig, writeAnchorFile, writeGitTagAnchor, type Anchor } from "./anchor.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture(events = 5) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "og-anchor-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (let i = 0; i < events; i++) ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { n: i } });
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}
const CLI = join(import.meta.dirname, "cli.ts");
const cli = (dir: string, args: string[], cwd = dir) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, OPENGATE_HOME: dir, OPENGATE_KEY: "" }, encoding: "utf8" });

test("an empty ledger has no head to anchor", () => {
  const f = fixture(0);
  assert.equal(chainHead(f.ledger), null);
  assert.throws(() => makeAnchor(f.ledger, f.dir), /empty/);
  f.cleanup();
});

test("the anchor names the chain head, is signed by a 0600 device key, and verifies", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir, new Date("2026-11-02T10:00:00Z"));
  const head = chainHead(f.ledger)!;
  assert.equal(a.head, head.hash);
  assert.equal(a.lastId, head.lastId);
  assert.equal(a.count, 5);
  assert.equal(a.ts, "2026-11-02T10:00:00.000Z");
  assert.match(a.sig, /^[A-Za-z0-9+/=]+$/);
  assert.equal(verifyAnchorSig(a), true);
  const key = deviceSigningKey(f.dir);
  assert.equal(key.keyId, a.keyId);
  assert.equal(statSync(join(f.dir, "anchor", "device-ed25519.key")).mode & 0o777, 0o600);
  assert.equal(deviceSigningKey(f.dir).publicKey, key.publicKey, "the device key is stable");
  f.cleanup();
});

test("a signature does not survive any edited field", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  for (const edit of [{ head: "0".repeat(64) }, { lastId: a.lastId + 1 }, { count: a.count + 1 }, { ts: "2020-01-01T00:00:00.000Z" }, { keyId: "ffffffffffffffff" }] as Array<Partial<Anchor>>) {
    assert.equal(verifyAnchorSig({ ...a, ...edit }), false, JSON.stringify(edit));
  }
  const other = fixture();
  const forged: Anchor = { ...a, publicKey: makeAnchor(other.ledger, other.dir).publicKey };
  assert.equal(verifyAnchorSig(forged), false, "another key's public half does not validate this signature");
  other.cleanup();
  f.cleanup();
});

test("checkAnchor: intact chain, later events are fine", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { later: true } });
  const r = checkAnchor(f.ledger, a, { home: f.dir });
  assert.equal(r.ok, true, r.problems.join("; "));
  assert.match(r.lines.join("\n"), /anchored head #5 .* still in the chain/);
  assert.match(r.lines.join("\n"), /1 event\(s\) written since/);
  f.cleanup();
});

test("checkAnchor: an edited row before the anchor is caught (chain verify)", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  f.ledger.database.prepare("UPDATE events SET payload = ? WHERE id = 2").run('{"n":999}');
  const r = checkAnchor(f.ledger, a, { home: f.dir });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("; "), /chain breaks at event #2/);
  f.cleanup();
});

test("checkAnchor: truncation is caught", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  f.ledger.database.prepare("DELETE FROM events WHERE id > 3").run();
  const r = checkAnchor(f.ledger, a, { home: f.dir });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("; "), /shorter than the anchor/);
  f.cleanup();
});

test("checkAnchor: a history REWRITTEN with recomputed hashes still fails against the anchor", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  // an attacker with write access rebuilds the whole chain with one payload changed: internally consistent...
  const events = f.ledger.scanAll();
  const dir2 = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "og-anchor-rw-"));
  const rewritten = new Ledger(join(dir2, "ledger.db"));
  events.forEach((e, i) => rewritten.append({ agent: e.agent, sessionId: e.sessionId, eventType: e.eventType, toolName: e.toolName, payload: i === 1 ? { n: "edited" } : JSON.parse(e.payload ?? "null") }));
  assert.equal(rewritten.verify().ok, true, "the forgery is internally consistent");
  const r = checkAnchor(rewritten, a, { home: f.dir });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("; "), /rewritten/);
  rewritten.close();
  rmTree(dir2);
  f.cleanup();
});

test("checkAnchor: signer must be this device's key (or the one named with --pubkey)", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  const elsewhere = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "og-anchor-home-"));
  const noKey = checkAnchor(f.ledger, a, { home: elsewhere });
  assert.equal(noKey.ok, false);
  assert.match(noKey.problems.join("; "), /signer not confirmed/);
  assert.equal(checkAnchor(f.ledger, a, { home: elsewhere, expectPublicKey: a.publicKey }).ok, true);
  deviceSigningKey(elsewhere); // a different device key now exists here
  const wrong = checkAnchor(f.ledger, a, { home: elsewhere });
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems.join("; "), /different key/);
  rmTree(elsewhere);
  f.cleanup();
});

test("a file target also writes the sha-256 digest an RFC 3161 timestamp request needs", () => {
  const f = fixture();
  const a = makeAnchor(f.ledger, f.dir);
  const out = writeAnchorFile(a, join(f.dir, "out", "a.json"));
  const text = readFileSync(out.file, "utf8");
  assert.deepEqual(JSON.parse(text), a);
  assert.equal(readFileSync(out.digestFile, "utf8").trim(), createHash("sha256").update(text).digest("hex"));
  f.cleanup();
});

test("a git tag carries the anchor and reads back", () => {
  const f = fixture();
  const repo = join(f.dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  const a = makeAnchor(f.ledger, f.dir);
  const tag = writeGitTagAnchor(a, repo, undefined, { name: "t", email: "t@t" });
  assert.equal(tag, `og-anchor-${a.lastId}`);
  assert.deepEqual(readGitTagAnchor(repo, tag), a);
  assert.throws(() => writeGitTagAnchor(a, repo, undefined, { name: "t", email: "t@t" }), /already exists/);
  assert.throws(() => readGitTagAnchor(repo, "nope"), /no tag/);
  assert.throws(() => writeGitTagAnchor(a, f.dir, "x"), /not a git repository/);
  f.cleanup();
});

test("CLI: anchor writes the home copy + receipt; verify --anchor passes, then catches tampering", () => {
  const f = fixture();
  f.ledger.close();
  const made = cli(f.dir, ["anchor"]);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /anchored head #5/);
  const file = readdirAnchors(f.dir)[0]!;
  assert.ok(existsSync(file));
  const ok = cli(f.dir, ["verify", "--anchor"]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /anchor OK/);
  // tamper with the anchored history
  const l = new Ledger(join(f.dir, "ledger.db"));
  l.database.prepare("UPDATE events SET payload = ? WHERE id = 3").run('{"n":"x"}');
  l.close();
  const bad = cli(f.dir, ["verify", "--anchor", file]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /chain breaks at event #3|TAMPERED/);
  rmTree(f.dir);
});

test("CLI: --file and --git targets, and verify --anchor git:<tag>", () => {
  const f = fixture();
  f.ledger.close();
  const repo = join(f.dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  const out = join(f.dir, "ext", "head.json");
  const made = spawnSync(process.execPath, [CLI, "anchor", "--file", out, "--git"], { cwd: repo, env: { ...process.env, OPENGATE_HOME: f.dir, OPENGATE_KEY: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  assert.ok(existsSync(out) && existsSync(`${out}.sha256`));
  assert.match(made.stdout, /git tag og-anchor-5/);
  const v = spawnSync(process.execPath, [CLI, "verify", "--anchor", "git:og-anchor-5"], { cwd: repo, env: { ...process.env, OPENGATE_HOME: f.dir, OPENGATE_KEY: "" }, encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr + v.stdout);
  const v2 = cli(f.dir, ["verify", "--anchor", out]);
  assert.equal(v2.status, 0, v2.stderr + v2.stdout);
  rmTree(f.dir);
});

test("CLI: verify --anchor with nothing anchored says so", () => {
  const f = fixture();
  f.ledger.close();
  const r = cli(f.dir, ["verify", "--anchor"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no anchor/);
  rmTree(f.dir);
});

function readdirAnchors(home: string): string[] {
  const dir = join(home, "anchor", "heads");
  return existsSync(dir) ? execFileSync("ls", [dir], { encoding: "utf8" }).split("\n").filter(Boolean).map((n) => join(dir, n)).filter((p) => p.endsWith(".json")) : [];
}
void writeFileSync;
