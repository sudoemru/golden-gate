import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { listBackups, makeBackup, rehearse } from "./backup.ts";
import { backupToHub, listHubBackups, restoreFromHub, verifyHubBackup, type BackupKey } from "./backup-remote.ts";
import { readSigningPublicKey } from "./anchor.ts";
import { checkSigned, signDoc } from "./backup-sign.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { FolderHub } from "./sync-hub.ts";
import { rmTree } from "./fs.testkit.ts";

const KEY: BackupKey = { kdf: "passphrase", secret: Buffer.from("correct horse battery staple, long enough") };
const at = (h: number) => new Date(Date.UTC(2026, 9, 27, h, 0, 0));

function home(events = 4) {
  const root = mkdtempSync(join(tmpdir(), "og-bsign-"));
  const h = join(root, "home");
  mkdirSync(h, { recursive: true });
  const db = join(h, "ledger.db");
  const l = new Ledger(db, {});
  for (let i = 0; i < events; i++) l.append({ agent: "t", sessionId: "s", eventType: "Note", toolName: null, cwd: "/x", payload: { i } });
  l.close();
  writeFileSync(join(h, "policy.json"), JSON.stringify({ rules: [] }));
  return { root, h, db, dir: join(h, "backups"), hubDir: join(root, "hub") };
}

test("signDoc / checkSigned: valid, edited, unsigned, wrong signer, unconfirmed", () => {
  const f = home();
  try {
    const doc = { v: 1, file: "x", n: 3 };
    const signed = { ...doc, signature: signDoc(f.h, doc) };
    const pub = readSigningPublicKey(f.h)!;
    assert.equal(checkSigned(signed, { expectPublicKey: pub }).status, "valid");
    assert.equal(checkSigned({ ...signed, n: 4 }, { expectPublicKey: pub }).status, "invalid");
    assert.equal(checkSigned(doc, { expectPublicKey: pub }).status, "unsigned");
    const other = home();
    const otherPub = (signDoc(other.h, doc), readSigningPublicKey(other.h)!);
    assert.equal(checkSigned(signed, { expectPublicKey: otherPub }).status, "invalid", "a different signer than expected is never accepted");
    assert.equal(checkSigned(signed, { expectPublicKey: null }).status, "unconfirmed");
    rmTree(other.root);
  } finally { rmTree(f.root); }
});

test("local backup: sidecar is signed with the device key; rehearse checks it", () => {
  const f = home();
  try {
    const r = makeBackup(f.db, f.dir, { now: at(1), env: {}, home: f.h });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.ok(r.sidecar.signature, "signed");
    const pub = readSigningPublicKey(f.h);
    const ok = rehearse(r.path, f.db, {}, { signature: { expectPublicKey: pub, allowUnsigned: false } });
    assert.equal(ok.ok, true, JSON.stringify(ok.steps));
    assert.ok(ok.steps.some((s) => s.step === "signature" && s.ok));
    // edit the sidecar (e.g. point head at another event): signature breaks, allow-unsigned does not rescue it
    const sc = JSON.parse(readFileSync(`${r.path}.json`, "utf8"));
    sc.events = 999;
    writeFileSync(`${r.path}.json`, JSON.stringify(sc));
    for (const allowUnsigned of [false, true]) {
      const bad = rehearse(r.path, f.db, {}, { signature: { expectPublicKey: pub, allowUnsigned } });
      assert.equal(bad.ok, false);
      assert.equal(bad.steps.find((s) => s.step === "signature")?.ok, false);
    }
  } finally { rmTree(f.root); }
});

test("local backup: an unsigned sidecar fails rehearse unless allowUnsigned", () => {
  const f = home();
  try {
    const r = makeBackup(f.db, f.dir, { now: at(1), env: {} }); // no home: legacy unsigned
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.sidecar.signature, undefined);
    const pub = "x";
    assert.equal(rehearse(r.path, f.db, {}, { signature: { expectPublicKey: pub, allowUnsigned: false } }).ok, false);
    assert.equal(rehearse(r.path, f.db, {}, { signature: { expectPublicKey: pub, allowUnsigned: true } }).ok, true);
    assert.equal(rehearse(r.path, f.db, {}).ok, true, "no signature option = old behaviour (library callers that predate signing)");
    assert.equal(listBackups(f.dir)[0]!.sidecar!.signature, undefined);
  } finally { rmTree(f.root); }
});

test("hub backup: manifest signed; verify passes, an unsigned manifest fails unless allowed; restore refuses unsigned", async () => {
  const f = home();
  try {
    const hub = new FolderHub(f.hubDir);
    const up = await backupToHub(hub, { home: f.h, ledgerPath: f.db, key: KEY, env: {}, now: at(3), chunkBytes: 4096 });
    assert.ok(up.ok);
    if (!up.ok) return;
    assert.ok(up.manifest.signature);
    const pub = readSigningPublicKey(f.h);
    const sig = { expectPublicKey: pub, allowUnsigned: false };
    const v = await verifyHubBackup(hub, KEY, { env: {}, signature: sig });
    assert.equal(v.ok, true, JSON.stringify(v.steps));
    assert.ok(v.steps.some((s) => s.step === "signature" && s.ok));

    // a backup uploaded by an older version: no signature
    const f2 = home();
    signDoc(f2.h, {}); // f2 has its own device key; the unsigned backup simply was not signed with it
    const hub2 = new FolderHub(f2.hubDir);
    const up2 = await backupToHub(hub2, { home: f2.h, ledgerPath: f2.db, key: KEY, env: {}, now: at(4), chunkBytes: 4096, unsigned: true });
    assert.ok(up2.ok);
    if (!up2.ok) return;
    assert.equal(up2.manifest.signature, undefined);
    const pub2 = readSigningPublicKey(f2.h);
    assert.equal((await verifyHubBackup(hub2, KEY, { env: {}, signature: { expectPublicKey: pub2, allowUnsigned: false } })).ok, false);
    assert.equal((await verifyHubBackup(hub2, KEY, { env: {}, signature: { expectPublicKey: pub2, allowUnsigned: true } })).ok, true);

    const target = join(f2.root, "restored");
    const refused = await restoreFromHub(hub2, KEY, { targetHome: target, force: false, env: {}, signature: { expectPublicKey: pub2, allowUnsigned: false } });
    assert.equal(refused.ok, false);
    assert.equal(existsSync(join(target, "ledger.db")), false, "nothing written when the signature check refuses");
    const allowed = await restoreFromHub(hub2, KEY, { targetHome: target, force: false, env: {}, signature: { expectPublicKey: pub2, allowUnsigned: true } });
    assert.equal(allowed.ok, true);

    // signed by someone else than the expected key: never restorable, allowUnsigned or not
    const wrong = await restoreFromHub(hub, KEY, { targetHome: join(f.root, "r2"), force: false, env: {}, signature: { expectPublicKey: pub2, allowUnsigned: true } });
    assert.equal(wrong.ok, false);
    rmTree(f2.root);
  } finally { rmTree(f.root); }
});

test("CLI: restore --allow-unsigned is the operator's call (refused without a terminal); backup --rehearse reports signature", () => {
  const f = home();
  try {
    const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { encoding: "utf8", input: "", env: { ...process.env, OPENGATE_HOME: f.h, OPENGATE_BACKUP_KEY: "cli-test-passphrase-0123456789", OPENGATE_SYNC_KEY: "", OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" } });
    const b = run("backup");
    assert.equal(b.status, 0, b.stderr);
    const re = run("backup", "--rehearse", "latest");
    assert.equal(re.status, 0, re.stdout + re.stderr);
    assert.match(re.stdout + re.stderr, /signature/);
    const r = run("restore", "--from", `folder:${f.hubDir}`, "--allow-unsigned");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /operator's call/);
  } finally { rmTree(f.root); }
});

test("policy: --allow-unsigned on restore/backup asks (governance); the plain verbs stay free", () => {
  const d = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
  for (const c of ["opengate restore --from folder:/x --allow-unsigned", "opengate backup verify --from folder:/x --allow-unsigned", "opengate restore --allow-unsigned --from folder:/x", "node dist/cli.js backup --rehearse latest --allow-unsigned"]) assert.equal(d(c), "ask", c);
  assert.notEqual(d("opengate backup --rehearse latest"), "ask");
  assert.notEqual(d("opengate backup verify --from folder:/x"), "ask");
});
