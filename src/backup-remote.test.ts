import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REMOTE_BACKUP_STALE_HOURS, backupToHub, listHubBackups, readRemoteState, restoreFromHub, scheduleLines,
  sanitizeAddress, verifyHubBackup, writeRemoteState, type BackupKey,
} from "./backup-remote.ts";
import { doctor } from "./doctor.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { FolderHub, type SyncHub } from "./sync-hub.ts";
import { S3Hub } from "./sync-hub-s3.ts";
import { WebDavHub } from "./sync-hub-webdav.ts";
import { startFakeS3 } from "./sync-fake-s3.ts";
import { startFakeWebDav } from "./sync-fake-webdav.ts";

const KEY: BackupKey = { kdf: "passphrase", secret: Buffer.from("correct horse battery staple, long enough") };
const OTHER: BackupKey = { kdf: "passphrase", secret: Buffer.from("a completely different passphrase!!") };
const MARK = "SECRET-LEDGER-MARKER-d41d8c";
const at = (h: number, d = 27) => new Date(Date.UTC(2026, 9, d, h, 0, 0));

function home(events = 6) {
  const root = mkdtempSync(join(tmpdir(), "og-brem-"));
  const h = join(root, "home");
  mkdirSync(h, { recursive: true });
  const l = new Ledger(join(h, "ledger.db"), {});
  for (let i = 0; i < events; i++) l.append({ agent: "t", sessionId: "s", eventType: "Note", toolName: null, cwd: "/x", payload: { i, text: `${MARK}-${i}` } });
  l.close();
  writeFileSync(join(h, "policy.json"), JSON.stringify({ rules: [] }));
  return { root, h, db: join(h, "ledger.db"), hubDir: join(root, "hub") };
}
const up = (hub: SyncHub, f: { h: string; db: string }, extra: Record<string, unknown> = {}) =>
  backupToHub(hub, { home: f.h, ledgerPath: f.db, key: KEY, env: {}, now: at(3), chunkBytes: 4096, ...extra });

function allFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? allFiles(join(dir, e.name)) : [join(dir, e.name)]);
}

test("upload: nothing readable leaves the machine, several chunks, manifest lists the ledger head", async () => {
  const f = home(40);
  try {
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.ok(r.ok, !r.ok ? r.reason : "");
    if (!r.ok) return;
    assert.ok(r.manifest.chunks > 1, "multi-chunk at 4 KiB");
    assert.equal(r.manifest.ledger.events, 40);
    assert.equal(r.manifest.ledger.headId, 40);
    assert.match(r.manifest.plainSha256, /^[a-f0-9]{64}$/);
    for (const file of allFiles(f.hubDir)) {
      const bytes = readFileSync(file);
      assert.equal(bytes.includes(MARK), false, `plaintext in ${file}`);
      assert.equal(bytes.includes("SQLite format"), false, `sqlite header in ${file}`);
      assert.equal(bytes.includes("rules"), false);
      assert.ok(bytes.length <= 8 * 1024 * 1024);
      assert.equal(statSync(file).mode & 0o077, 0, "0600");
    }
    const l = await listHubBackups(hub, KEY);
    assert.equal(l.backups.length, 1);
    assert.equal(l.backups[0]!.id, r.manifest.id);
  } finally { rmTree(f.root); }
});

test("a wrong key opens nothing: list is empty-handed and verify refuses", async () => {
  const f = home();
  try {
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.ok(r.ok);
    const l = await listHubBackups(hub, OTHER);
    assert.equal(l.backups.length, 0);
    assert.equal(l.foreign, 1);
    const v = await verifyHubBackup(hub, OTHER, { env: {} });
    assert.equal(v.ok, false);
    assert.match(v.steps.at(-1)!.detail, /no backup|key/i);
  } finally { rmTree(f.root); }
});

test("verify drill: passes on an intact backup and never touches the home", async () => {
  const f = home(10);
  try {
    const hub = new FolderHub(f.hubDir);
    assert.ok((await up(hub, f)).ok);
    const before = readFileSync(f.db);
    const v = await verifyHubBackup(hub, KEY, { env: {} });
    assert.equal(v.ok, true, JSON.stringify(v.steps));
    assert.deepEqual(v.steps.map((s) => s.step), ["manifest", "download", "integrity", "chain", "head"]);
    assert.equal(v.events, 10);
    assert.deepEqual(readFileSync(f.db), before);
  } finally { rmTree(f.root); }
});

test("verify: a flipped byte in a chunk fails authentication", async () => {
  const f = home(30);
  try {
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.ok(r.ok);
    const chunk = allFiles(f.hubDir).filter((p) => !p.includes(`/${r.ok ? r.manifest.id : ""}/`)).sort()[2]!;
    const b = readFileSync(chunk);
    b[b.length - 20] = b[b.length - 20]! ^ 0xff;
    writeFileSync(chunk, b);
    const v = await verifyHubBackup(hub, KEY, { env: {} });
    assert.equal(v.ok, false);
    assert.equal(v.steps.find((s) => !s.ok)!.step, "download");
    assert.match(v.steps.find((s) => !s.ok)!.detail, /authenticat|tamper/i);
  } finally { rmTree(f.root); }
});

test("verify: a missing chunk is reported, not restored half-way", async () => {
  const f = home(30);
  try {
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.ok(r.ok);
    const chunk = allFiles(f.hubDir).filter((p) => !p.includes(`/${r.ok ? r.manifest.id : ""}/`)).sort()[3]!;
    const { unlinkSync } = await import("node:fs");
    unlinkSync(chunk);
    const v = await verifyHubBackup(hub, KEY, { env: {} });
    assert.equal(v.ok, false);
    assert.match(v.steps.find((s) => !s.ok)!.detail, /missing|expected/i);
    const target = join(f.root, "restored");
    const rr = await restoreFromHub(hub, KEY, { targetHome: target, force: false, env: {} });
    assert.equal(rr.ok, false);
    assert.equal(existsSync(join(target, "ledger.db")), false, "nothing written on failure");
  } finally { rmTree(f.root); }
});

test("a chunk copied from another backup does not open (position and backup are authenticated)", async () => {
  const f = home(30);
  try {
    const hub = new FolderHub(f.hubDir);
    const a = await up(hub, f, { now: at(3) });
    const b = await up(hub, f, { now: at(4) });
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    const dirs = readdirSync(f.hubDir).filter((d) => d !== a.manifest.id && d !== b.manifest.id);
    assert.equal(dirs.length, 2);
    const [d1, d2] = dirs as [string, string];
    writeFileSync(join(f.hubDir, d1, "2.ogr"), readFileSync(join(f.hubDir, d2, "2.ogr")));
    const v1 = await verifyHubBackup(hub, KEY, { id: a.manifest.id, env: {} });
    const v2 = await verifyHubBackup(hub, KEY, { id: b.manifest.id, env: {} });
    assert.ok(!v1.ok || !v2.ok, "one of them is damaged");
  } finally { rmTree(f.root); }
});

test("restore: into an empty home gives back the same ledger, chain intact", async () => {
  const f = home(12);
  try {
    const hub = new FolderHub(f.hubDir);
    assert.ok((await up(hub, f)).ok);
    const target = join(f.root, "new-home");
    const r = await restoreFromHub(hub, KEY, { targetHome: target, force: false, env: {} });
    assert.equal(r.ok, true, JSON.stringify(r));
    const l = new Ledger(join(target, "ledger.db"), {});
    try {
      const v = l.verify();
      assert.equal(v.brokenAtId, null);
      assert.equal(v.count, 12);
    } finally { l.close(); }
    assert.equal(readFileSync(join(target, "policy.json"), "utf8"), JSON.stringify({ rules: [] }));
    assert.equal(statSync(join(target, "ledger.db")).mode & 0o777, 0o600);
  } finally { rmTree(f.root); }
});

test("restore: refuses a non-empty home without --force; --force sets the old files aside, deletes nothing", async () => {
  const f = home(8);
  try {
    const hub = new FolderHub(f.hubDir);
    assert.ok((await up(hub, f)).ok);
    const before = readFileSync(f.db);
    const refused = await restoreFromHub(hub, KEY, { targetHome: f.h, force: false, env: {} });
    assert.equal(refused.ok, false);
    assert.match(!refused.ok ? refused.reason : "", /--force|not empty/);
    assert.deepEqual(readFileSync(f.db), before, "untouched");
    // the live ledger moves on; a forced restore returns to the backup and keeps the newer one aside
    const l = new Ledger(f.db, {});
    l.append({ agent: "t", sessionId: "s", eventType: "Later", toolName: null, cwd: null, payload: {} });
    l.close();
    const forced = await restoreFromHub(hub, KEY, { targetHome: f.h, force: true, env: {}, now: at(9) });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    const kept = readdirSync(f.h).filter((n) => n.startsWith("ledger.db.pre-restore-"));
    assert.equal(kept.length, 1);
    const now = new Ledger(f.db, {});
    try { assert.equal(now.verify().count, 8); } finally { now.close(); }
    const old = new Ledger(join(f.h, kept[0]!), {});
    try { assert.equal(old.verify().count, 9); } finally { old.close(); }
  } finally { rmTree(f.root); }
});

test("restore --id picks an older generation; default is the newest", async () => {
  const f = home(5);
  try {
    const hub = new FolderHub(f.hubDir);
    const a = await up(hub, f, { now: at(1) });
    const l = new Ledger(f.db, {});
    for (let i = 0; i < 4; i++) l.append({ agent: "t", sessionId: "s", eventType: "Later", toolName: null, cwd: null, payload: { i } });
    l.close();
    const b = await up(hub, f, { now: at(2) });
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    const listed = await listHubBackups(hub, KEY);
    assert.deepEqual(listed.backups.map((m) => m.id), [b.manifest.id, a.manifest.id]);
    const t1 = join(f.root, "t1");
    const t2 = join(f.root, "t2");
    assert.ok((await restoreFromHub(hub, KEY, { targetHome: t1, force: false, env: {} })).ok);
    assert.ok((await restoreFromHub(hub, KEY, { targetHome: t2, force: false, id: a.manifest.id, env: {} })).ok);
    const c = (p: string) => { const x = new Ledger(join(p, "ledger.db"), {}); try { return x.verify().count; } finally { x.close(); } };
    assert.equal(c(t1), 9);
    assert.equal(c(t2), 5);
  } finally { rmTree(f.root); }
});

test("retention keeps the N newest and purges the rest, chunks included", async () => {
  const f = home(20);
  try {
    const hub = new FolderHub(f.hubDir);
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await up(hub, f, { now: at(i), keep: 2 });
      assert.ok(r.ok);
      if (r.ok) ids.push(r.manifest.id);
      if (i === 4 && r.ok) assert.equal(r.pruned.length, 1);
    }
    const l = await listHubBackups(hub, KEY);
    assert.deepEqual(l.backups.map((m) => m.id), [ids[3], ids[2]]);
    assert.equal(readdirSync(f.hubDir).length, 4, "2 manifests + 2 chunk dirs, nothing orphaned");
    assert.ok(await verifyHubBackup(hub, KEY, { env: {} }).then((v) => v.ok));
  } finally { rmTree(f.root); }
});

test("retention on a hub that cannot delete: nothing is removed, and the result says so", async () => {
  const f = home();
  try {
    const inner = new FolderHub(f.hubDir);
    const hub: SyncHub = {
      address: inner.address, put: inner.put.bind(inner), heads: inner.heads.bind(inner), get: inner.get.bind(inner), list: inner.list.bind(inner),
      pairPut: inner.pairPut.bind(inner), pairGet: inner.pairGet.bind(inner),
    };
    await up(hub, f, { now: at(1), keep: 1 });
    const r = await up(hub, f, { now: at(2), keep: 1 });
    assert.ok(r.ok);
    if (r.ok) { assert.equal(r.pruned.length, 0); assert.match(r.note ?? "", /cannot delete/); }
    assert.equal((await listHubBackups(hub, KEY)).backups.length, 2);
  } finally { rmTree(f.root); }
});

test("an interrupted upload (chunks but no manifest) is invisible and never restorable", async () => {
  const f = home(30);
  try {
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.ok(r.ok);
    if (!r.ok) return;
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(f.hubDir, r.manifest.id, "1.ogr"));
    assert.equal((await listHubBackups(hub, KEY)).backups.length, 0);
    const rr = await restoreFromHub(hub, KEY, { targetHome: join(f.root, "x"), force: false, env: {} });
    assert.equal(rr.ok, false);
  } finally { rmTree(f.root); }
});

test("a ledger whose chain is broken is not uploaded", async () => {
  const f = home(5);
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const d = new DatabaseSync(f.db);
    d.exec("UPDATE events SET hash = 'deadbeef' WHERE id = 2");
    d.close();
    const hub = new FolderHub(f.hubDir);
    const r = await up(hub, f);
    assert.equal(r.ok, false);
    assert.equal(allFiles(f.hubDir).length, 0);
  } finally { rmTree(f.root); }
});

test("s3 hub: round trip with retention (fake S3)", async (t) => {
  const f = home(25);
  const fake = await startFakeS3({ accessKeyId: "AKIDTESTKEY", secretAccessKey: "s3cr3t/test+key", bucket: "gate" });
  t.after(async () => { await fake.close(); rmTree(f.root); });
  const env = { AWS_ACCESS_KEY_ID: "AKIDTESTKEY", AWS_SECRET_ACCESS_KEY: "s3cr3t/test+key", AWS_REGION: "us-east-1", OPENGATE_S3_ENDPOINT: fake.url };
  const hub = new S3Hub("s3://gate/backups", { env });
  const a = await up(hub, f, { now: at(1), keep: 1 });
  const b = await up(hub, f, { now: at(2), keep: 1 });
  assert.ok(a.ok && b.ok);
  assert.equal((await listHubBackups(hub, KEY)).backups.length, 1);
  assert.equal(fake.objects.size, b.ok ? b.manifest.chunks + 2 : -1);
  for (const blob of fake.objects.values()) assert.equal(blob.includes(MARK), false);
  const target = join(f.root, "r");
  assert.ok((await restoreFromHub(hub, KEY, { targetHome: target, force: false, env: {} })).ok);
});

test("webdav hub: round trip with retention (fake WebDAV)", async (t) => {
  const f = home(25);
  const fake = await startFakeWebDav({ user: "gate", password: "pw", root: "/dav/gate" });
  fake.dirs.add("/dav");
  t.after(async () => { await fake.close(); rmTree(f.root); });
  const hub = new WebDavHub(`webdav://${fake.url}/dav/gate`, { env: { OPENGATE_WEBDAV_USER: "gate", OPENGATE_WEBDAV_PASSWORD: "pw" } });
  const a = await up(hub, f, { now: at(1), keep: 1 });
  const b = await up(hub, f, { now: at(2), keep: 1 });
  assert.ok(a.ok && b.ok);
  assert.equal((await listHubBackups(hub, KEY)).backups.length, 1);
  assert.equal([...fake.files.keys()].filter((k) => k.endsWith(".ogr")).length, b.ok ? b.manifest.chunks + 2 : -1);
  const v = await verifyHubBackup(hub, KEY, { env: {} });
  assert.equal(v.ok, true, JSON.stringify(v.steps));
});

test("schedule: exact lines per OS, no secrets, hub address shell-quoted", () => {
  const base = { to: "s3://my bucket/o'neil", time: "03:15", keep: 7, node: "/usr/bin/node", cli: "/opt/og/cli.ts", home: "/home/u/.opengate", user: "u" };
  const cron = scheduleLines({ ...base, os: "linux", format: "cron" });
  assert.match(cron.text, /^15 3 \* \* \* /m);
  assert.match(cron.text, /'\/usr\/bin\/node' '\/opt\/og\/cli\.ts' backup --to 's3:\/\/my bucket\/o'"'"'neil' --keep 7/);
  assert.match(cron.text, /backup\.log 2>&1/);
  const sd = scheduleLines({ ...base, os: "linux", format: "systemd" });
  assert.match(sd.text, /\[Timer\]/);
  assert.match(sd.text, /OnCalendar=\*-\*-\* 03:15:00/);
  assert.match(sd.text, /Persistent=true/);
  assert.match(sd.text, /EnvironmentFile=/);
  const mac = scheduleLines({ ...base, os: "darwin", format: "launchd" });
  assert.match(mac.text, /<key>StartCalendarInterval<\/key>/);
  assert.match(mac.text, /<integer>15<\/integer>/);
  const win = scheduleLines({ ...base, os: "win32", format: "schtasks" });
  assert.match(win.text, /schtasks \/Create \/SC DAILY \/ST 03:15 \/TN "OpenGate Backup"/);
  for (const s of [cron, sd, mac, win]) assert.doesNotMatch(s.text, /KEY=[^\s]{8,}|password|secret/i);
  assert.throws(() => scheduleLines({ ...base, os: "linux", format: "cron", time: "25:99" }), /time/);
  assert.equal(scheduleLines({ ...base, os: "linux" }).format, "cron");
  assert.equal(scheduleLines({ ...base, os: "darwin" }).format, "launchd");
  assert.equal(scheduleLines({ ...base, os: "win32" }).format, "schtasks");
});

test("sanitizeAddress drops credentials and query strings", () => {
  assert.equal(sanitizeAddress("https://user:pw@hub.example/path?token=abc"), "https://hub.example/path");
  assert.equal(sanitizeAddress("s3://bucket/x"), "s3://bucket/x");
  assert.equal(sanitizeAddress("ssh://me@host/srv/og"), "ssh://host/srv/og");
});

test("state file round trip + doctor: warns when a schedule exists and the last backup is older than 26 h", () => {
  const f = home();
  try {
    assert.equal(readRemoteState(f.h), null);
    writeRemoteState(f.h, { schedule: { to: "folder:/mnt/x", time: "03:15", recordedAt: at(0).toISOString() } });
    writeRemoteState(f.h, { lastOkAt: at(3).toISOString(), lastOkId: "abcd1234", lastTo: "folder:/mnt/x" });
    const s = readRemoteState(f.h)!;
    assert.equal(s.schedule?.to, "folder:/mnt/x");
    assert.equal(s.lastOkId, "abcd1234");
    const check = (now: number, state = readRemoteState(f.h)) => doctor({ ledgerPath: f.db, expectedTails: [], mcpConfigPath: join(f.root, "none.json"), policy: DEFAULT_POLICY, env: {}, now, runner: () => ({ ok: true, detail: "" }), harnesses: [], acpEditors: [], remoteBackup: state })
      .find((c) => c.name === "remote backup");
    assert.equal(check(at(3).getTime() + 20 * 3_600_000)!.ok, true);
    const stale = check(at(3).getTime() + (REMOTE_BACKUP_STALE_HOURS + 1) * 3_600_000)!;
    assert.equal(stale.ok, false);
    assert.match(stale.detail, /27 h|1 d/);
    assert.match(stale.fix ?? "", /backup --to/);
    // schedule configured, never succeeded
    writeRemoteState(f.h, { lastOkAt: null });
    const never = check(at(3).getTime())!;
    assert.equal(never.ok, false);
    assert.match(never.detail, /never/);
    // no schedule configured: silent
    assert.equal(check(at(3).getTime(), null), undefined);
  } finally { rmTree(f.root); }
});
