/**
 * `opengate update` — fake registry + fake GitHub release server on 127.0.0.1 inside the test.
 * Nothing here touches a real prefix, ~/.opengate or the network: every home/prefix is a temp dir,
 * the installer is a fake that records what it was asked to do.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdate, scheduleLines, type UpdateDeps } from "./update-cmd.ts";
import { layoutOf, safeUrl, writableProblem, parseSums, type Installer, UpdateError, findRelease } from "./self-update.ts";
import { cachedOffer, refreshUpdate, writeUpdateState } from "./update-check.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "og-su-"));
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const sha512 = (b: Buffer | string, enc: "hex" | "base64") => createHash("sha512").update(b).digest(enc);

type Rel = { v: string; pre?: boolean; body?: string; sums?: "ok" | "wrong" | "missing" | "nosums"; bytes?: Buffer };
type Fake = { base: string; hits: string[]; close: () => void; bytesOf: (v: string) => Buffer };

/** An npm-registry look-alike: dist-tags at /npm, version docs at /npm/<v>, tarballs at /tar, attestations at /att. */
async function fakeWorld(t: { after: (f: () => void) => void }, opts: { npm?: { v: string; tag?: string; integrity?: "ok" | "wrong" | "none"; att?: "ok" | "other" | "none" }[] } = {}): Promise<Fake> {
  const hits: string[] = [];
  const store = new Map<string, Buffer>();
  const bytesOf = (v: string) => { if (!store.has(v)) store.set(v, Buffer.from(`fake-tarball-${v}-${"x".repeat(200)}`)); return store.get(v)!; };
  let base = "";
  const srv: Server = createServer((req, res) => {
    const url = req.url ?? "";
    hits.push(url);
    const json = (o: unknown, code = 200) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    if (url === "/npm" || url === "/npm/") {
      const tags: Record<string, string> = {};
      for (const n of opts.npm ?? []) tags[n.tag ?? "latest"] = n.v;
      return json({ "dist-tags": tags });
    }
    const nm = /^\/npm\/(.+)$/.exec(url);
    if (nm) {
      const n = opts.npm?.find((x) => x.v === nm[1]); if (!n) return json({}, 404);
      const b = bytesOf(n.v);
      const dist: Record<string, unknown> = { tarball: `${base}/tar/sudoemru-open-gate-${n.v}.tgz` };
      if (n.integrity !== "none") dist.integrity = n.integrity === "wrong" ? `sha512-${Buffer.from("nope").toString("base64")}` : `sha512-${sha512(b, "base64")}`;
      if (n.att && n.att !== "none") dist.attestations = { url: `${base}/att/${n.v}` };
      return json({ version: n.v, dist });
    }
    const tm = /^\/tar\/sudoemru-open-gate-(.+)\.tgz$/.exec(url);
    if (tm) { res.end(bytesOf(tm[1]!)); return; }
    const am = /^\/att\/(.+)$/.exec(url);
    if (am) {
      const n = opts.npm!.find((x) => x.v === am[1])!;
      const digest = n.att === "other" ? sha512("other", "hex") : sha512(bytesOf(n.v), "hex");
      const payload = Buffer.from(JSON.stringify({ subject: [{ name: `pkg:npm/%40sudoemru/open-gate@${n.v}`, digest: { sha512: digest } }] })).toString("base64");
      return json({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }] });
    }
    json({}, 404);
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { base, hits, close: () => srv.close(), bytesOf };
}

const NOW = Date.parse("2026-11-01T10:00:00Z");

/** A fake installer that records every call. `bad` lists versions whose self-test fails. */
function fakeInstaller(o: { bad?: string[]; installFails?: string[]; packFails?: boolean } = {}) {
  const calls: string[] = [];
  let installed = "0.9.0-beta.2";
  const inst: Installer = {
    install(tgz, prefix) {
      const v = /sudoemru-open-gate-(.+)\.tgz$/.exec(tgz)![1]!;
      calls.push(`install ${v} -> ${prefix}`);
      if (o.installFails?.includes(v)) return { ok: false, detail: "npm exploded" };
      installed = v;
      return { ok: true, detail: "" };
    },
    packCurrent(_pkgDir, dest) {
      calls.push("pack");
      if (o.packFails) return null;
      mkdirSync(dest, { recursive: true });
      const p = join(dest, "sudoemru-open-gate-0.9.0-beta.2.tgz");
      writeFileSync(p, "previous-version-bytes");
      return p;
    },
    selfTest(_l, expected) {
      calls.push(`selftest ${expected} (installed ${installed})`);
      return o.bad?.includes(installed) ? { ok: false, detail: "boom" } : { ok: installed === expected, detail: `installed ${installed}` };
    },
  };
  return { inst, calls, installed: () => installed };
}

function world(base: string, over: Partial<UpdateDeps> & { gh?: boolean } = {}) {
  const dir = tmp();
  const prefix = join(dir, "prefix");
  mkdirSync(join(prefix, "lib", "node_modules", "@sudoemru", "open-gate", "dist"), { recursive: true });
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const entry = join(prefix, "lib", "node_modules", "@sudoemru", "open-gate", "dist", "cli.js");
  const home = join(dir, "home");
  mkdirSync(home);
  const log = { out: [] as string[], err: [] as string[], rec: [] as Array<[string, Record<string, unknown>]> };
  const d: UpdateDeps = {
    home, env: { OPENGATE_UPDATE_REGISTRY: `${base}/npm`, OPENGATE_UPDATE_GITHUB_API: `${base}/gh` },
    now: () => NOW, current: "0.9.0-beta.2", entry, isTTY: false, kind: "npm",
    out: (s) => log.out.push(s), err: (s) => log.err.push(s),
    confirm: async () => true,
    record: (t, p) => log.rec.push([t, p]),
    schedule: { remove: () => false },
    ...over,
  };
  return { d, log, dir, prefix, home, entry };
}

/** A GitHub-releases look-alike: API at /gh, per-release tarball and SHA256SUMS at /dl/<v>/{tgz,sums}. */
async function ghWorld(t: { after: (f: () => void) => void }, rels: Rel[]) {
  const hits: string[] = [];
  let base = "";
  const bytesOf = (r: Rel) => r.bytes ?? Buffer.from(`fake-tarball-${r.v}-${"x".repeat(200)}`);
  const sumsOf = (r: Rel) => {
    const real = sha256(bytesOf(r));
    const file = `sudoemru-open-gate-${r.v}.tgz`;
    if (r.sums === "wrong") return `${"0".repeat(64)}  ${file}\n`;
    if (r.sums === "missing") return `${real}  something-else.tgz\n`;
    return `${real}  ${file}\n${"a".repeat(64)}  install.sh\n`;
  };
  const srv = createServer((req, res) => {
    const url = req.url ?? ""; hits.push(url);
    const json = (o: unknown, code = 200) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    const rel = (r: Rel) => ({
      tag_name: `v${r.v}`, draft: false, prerelease: !!r.pre, body: r.body ?? `Notes for ${r.v}\n- change one\n- change two`,
      assets: [
        { name: `sudoemru-open-gate-${r.v}.tgz`, url: `${base}/dl/${r.v}/tgz`, browser_download_url: `${base}/dl/${r.v}/tgz` },
        ...(r.sums === "nosums" ? [] : [{ name: "SHA256SUMS", url: `${base}/dl/${r.v}/sums`, browser_download_url: `${base}/dl/${r.v}/sums` }]),
      ],
    });
    let m: RegExpExecArray | null;
    if ((m = /^\/gh\/releases\/tags\/v(.+)$/.exec(url))) { const r = rels.find((x) => x.v === m![1]); return r ? json(rel(r)) : json({}, 404); }
    if (url.startsWith("/gh/releases")) return json(rels.map(rel));
    if ((m = /^\/dl\/(.+)\/(tgz|sums)$/.exec(url))) {
      const r = rels.find((x) => x.v === m![1]); if (!r) { res.statusCode = 404; return res.end(); }
      return void res.end(m[2] === "tgz" ? bytesOf(r) : sumsOf(r));
    }
    if (url.startsWith("/npm")) { res.statusCode = 404; return res.end(); }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { base, hits, bytesOf };
}

// ---------------------------------------------------------------------------------------------

test("github: --check reports current vs latest with a changelog excerpt and changes nothing", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }, { v: "0.9.0-beta.2", pre: true }]);
  const w = world(g.base);
  const inst = fakeInstaller();
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--check"], w.d), 0);
  const out = w.log.out.join("\n");
  assert.match(out, /0\.9\.0-beta\.2 → 0\.9\.0-beta\.3/);
  assert.match(out, /Notes for 0\.9\.0-beta\.3\n- change one/);
  assert.match(out, /opengate update$/m);
  assert.deepEqual(inst.calls, [], "check never installs");
  assert.ok(!existsSync(join(w.home, "update-cache")), "check downloads nothing");
  assert.ok(!g.hits.some((h) => h.startsWith("/dl/")), "no asset was fetched");
  assert.ok(!w.log.rec.some((r) => r[0] === "GateUpdated"));
  // `--check --yes` is still only a check
  assert.equal(await runUpdate(["--check", "--yes"], w.d), 0);
  assert.deepEqual(inst.calls, []);
  rmTree(w.dir);
});

test("github: update verifies SHA256SUMS, keeps the previous version, installs, self-tests, records GateUpdated", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  const w = world(g.base);
  const inst = fakeInstaller();
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 0, w.log.err.join("\n"));
  assert.deepEqual(inst.calls, ["pack", `install 0.9.0-beta.3 -> ${w.prefix}`, "selftest 0.9.0-beta.3 (installed 0.9.0-beta.3)"]);
  const ev = w.log.rec.find((r) => r[0] === "GateUpdated")!;
  assert.deepEqual(ev[1], { from: "0.9.0-beta.2", to: "0.9.0-beta.3", source: "github", sha256: sha256(g.bytesOf({ v: "0.9.0-beta.3" })) });
  assert.deepEqual(readFileSync(join(w.home, "update-cache", "sudoemru-open-gate-0.9.0-beta.3.tgz")), g.bytesOf({ v: "0.9.0-beta.3" }));
  assert.ok(existsSync(join(w.home, "update-cache", "previous", "sudoemru-open-gate-0.9.0-beta.2.tgz")), "previous tarball is kept in the cache dir");
  assert.match(w.log.out.join("\n"), /sha256 matches SHA256SUMS/);
  assert.match(w.log.out.join("\n"), /re-run `opengate init`/);
  rmTree(w.dir);
});

test("update prints the duplicate-hook-set hint after a successful install, and stays quiet without one", async (t) => {
  for (const hint of ["Note: duplicate Opengate hook sets (claude-code: 6 entries of an older/other set) — x", null]) {
    const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
    const w = world(g.base);
    w.d.installer = fakeInstaller().inst;
    w.d.duplicateHooks = () => hint;
    assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 0, w.log.err.join("\n"));
    assert.equal(w.log.out.some((l) => /duplicate Opengate hook sets/.test(l)), hint !== null);
    rmTree(w.dir);
  }
});

test("checksum mismatch → refuse: nothing installed, nothing kept, no GateUpdated", async (t) => {
  for (const sums of ["wrong", "missing", "nosums"] as const) {
    const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true, sums }]);
    const w = world(g.base);
    const inst = fakeInstaller();
    w.d.installer = inst.inst;
    assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 1, sums);
    assert.deepEqual(inst.calls, [], `${sums}: installer untouched`);
    assert.match(w.log.err.join("\n"), sums === "wrong" ? /checksum mismatch/ : /SHA256SUMS/);
    assert.ok(!existsSync(join(w.home, "update-cache", "sudoemru-open-gate-0.9.0-beta.3.tgz")), `${sums}: the bad tarball is not left behind`);
    assert.ok(!w.log.rec.some((r) => r[0] === "GateUpdated"));
    rmTree(w.dir);
  }
});

test("self-test failure → rollback to the previous tarball, UpdateRolledBack recorded, exit 1", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  const w = world(g.base);
  const inst = fakeInstaller({ bad: ["0.9.0-beta.3"] });
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 1);
  assert.deepEqual(inst.calls, [
    "pack", `install 0.9.0-beta.3 -> ${w.prefix}`, "selftest 0.9.0-beta.3 (installed 0.9.0-beta.3)",
    `install 0.9.0-beta.2 -> ${w.prefix}`, "selftest 0.9.0-beta.2 (installed 0.9.0-beta.2)",
  ]);
  assert.equal(inst.installed(), "0.9.0-beta.2");
  assert.ok(!w.log.rec.some((r) => r[0] === "GateUpdated"), "a failed update is not a version change");
  const rb = w.log.rec.find((r) => r[0] === "UpdateRolledBack")!;
  assert.equal(rb[1].restored, true);
  assert.equal(rb[1].to, "0.9.0-beta.3");
  assert.match(w.log.err.join("\n"), /Rolled back: 0\.9\.0-beta\.2 is installed again/);
  rmTree(w.dir);
});

test("npm install failure also rolls back; a failed rollback says where the old tarball is", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  let w = world(g.base);
  let inst = fakeInstaller({ installFails: ["0.9.0-beta.3"] });
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 1);
  assert.match(w.log.err.join("\n"), /npm exploded/);
  assert.equal(inst.installed(), "0.9.0-beta.2");
  rmTree(w.dir);
  w = world(g.base);
  inst = fakeInstaller({ installFails: ["0.9.0-beta.3", "0.9.0-beta.2"] });
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 1);
  assert.match(w.log.err.join("\n"), /ROLLBACK ALSO FAILED[^\n]*previous[^\n]*sudoemru-open-gate-0\.9\.0-beta\.2\.tgz/);
  assert.equal(w.log.rec.find((r) => r[0] === "UpdateRolledBack")![1].restored, false);
  rmTree(w.dir);
});

test("no rollback copy → no update (the previous version could not be saved)", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  const w = world(g.base);
  const inst = fakeInstaller({ packFails: true });
  w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 1);
  assert.deepEqual(inst.calls, ["pack"]);
  assert.match(w.log.err.join("\n"), /rollback/);
  rmTree(w.dir);
});

test("unwritable prefix → refuse before downloading anything", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  // (a) the prefix directories do not exist
  let w = world(g.base);
  rmTree(join(w.prefix, "lib"));
  let inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 1);
  assert.match(w.log.err.join("\n"), /Not updating: .*does not exist/);
  rmTree(w.dir);
  // (b) read-only node_modules (skipped as root: root can write anywhere)
  if (typeof process.getuid === "function" && process.getuid() !== 0 && process.platform !== "win32") {
    w = world(g.base);
    const nm = join(w.prefix, "lib", "node_modules");
    chmodSync(nm, 0o555);
    inst = fakeInstaller(); w.d.installer = inst.inst;
    const hitsBefore = g.hits.length;
    try {
      assert.equal(await runUpdate(["--yes"], w.d), 1);
      assert.match(w.log.err.join("\n"), /not writable by this user\. opengate update never uses sudo/);
      assert.deepEqual(inst.calls, []);
      assert.ok(!g.hits.slice(hitsBefore).some((h) => h.startsWith("/dl/")), "no download before the writability check");
    } finally { chmodSync(nm, 0o755); }
    rmTree(w.dir);
  }
});

test("npm source: sha512 integrity + provenance subject binding; mismatches refuse", async (t) => {
  const g = await fakeWorld(t, { npm: [{ v: "0.9.0-beta.3", tag: "beta", integrity: "ok", att: "ok" }, { v: "0.9.0", tag: "latest", integrity: "ok", att: "none" }] });
  let w = world(g.base);
  let inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "npm", "--to", "0.9.0-beta.3"], w.d), 0, w.log.err.join("\n"));
  const out = w.log.out.join("\n");
  assert.match(out, /sha512 matches the registry's integrity/);
  assert.match(out, /provenance attestation subject matches the tarball \(Sigstore signature not verified here/);
  assert.equal(w.log.rec.find((r) => r[0] === "GateUpdated")![1].source, "npm");
  rmTree(w.dir);

  // no attestation published → said, not hidden
  w = world(g.base); inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "npm", "--channel", "stable"], w.d), 0, w.log.err.join("\n"));
  assert.match(w.log.out.join("\n"), /no provenance attestation published/);
  rmTree(w.dir);

  // wrong integrity, then an attestation that names another file
  for (const [spec, re] of [[{ v: "0.9.0-beta.3", tag: "beta", integrity: "wrong" as const }, /integrity mismatch/], [{ v: "0.9.0-beta.3", tag: "beta", integrity: "ok" as const, att: "other" as const }, /names a different tarball/]] as const) {
    const bad = await fakeWorld(t, { npm: [spec] });
    w = world(bad.base); inst = fakeInstaller(); w.d.installer = inst.inst;
    assert.equal(await runUpdate(["--yes", "--source", "npm"], w.d), 1);
    assert.match(w.log.err.join("\n"), re);
    assert.deepEqual(inst.calls, []);
    rmTree(w.dir);
  }
  // no integrity at all → refuse
  const none = await fakeWorld(t, { npm: [{ v: "0.9.0-beta.3", tag: "beta", integrity: "none" }] });
  w = world(none.base); inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "npm"], w.d), 1);
  assert.match(w.log.err.join("\n"), /no sha512 integrity/);
  rmTree(w.dir);
});

test("channels: stable never sees a prerelease; beta does; --to pins an exact version (even a downgrade)", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0", pre: false }, { v: "0.10.0-beta.1", pre: true }, { v: "0.8.0", pre: false }]);
  let w = world(g.base, { current: "0.8.0" }); w.d.installer = fakeInstaller().inst;
  assert.equal(await runUpdate(["--check", "--source", "github"], w.d), 0);
  assert.match(w.log.out.join("\n"), /0\.8\.0 → 0\.9\.0 {2}\(stable channel, github\)/);
  rmTree(w.dir);
  w = world(g.base, { current: "0.8.0" });
  assert.equal(await runUpdate(["--check", "--source", "github", "--channel", "beta"], w.d), 0);
  assert.match(w.log.out.join("\n"), /0\.8\.0 → 0\.10\.0-beta\.1 {2}\(beta channel/);
  rmTree(w.dir);
  w = world(g.base, { current: "0.9.0" }); const inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "github", "--to", "0.8.0"], w.d), 0);
  assert.match(w.log.out.join("\n"), /DOWNGRADE/);
  assert.equal(inst.installed(), "0.8.0");
  rmTree(w.dir);
  w = world(g.base, { current: "0.9.0" });
  assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 0);
  assert.match(w.log.out.join("\n"), /nothing newer is published on the stable channel/);
  assert.equal(await runUpdate(["--channel", "nightly"], w.d), 1);
  assert.equal(await runUpdate(["--to", "latest"], w.d), 1);
  assert.equal(await runUpdate(["--source", "ftp"], w.d), 1);
  rmTree(w.dir);
});

test("auto source: npm first, GitHub when npm has nothing", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);   // /npm answers 404
  const w = world(g.base); w.d.installer = fakeInstaller().inst;
  assert.equal(await runUpdate(["--check"], w.d), 0);
  assert.match(w.log.out.join("\n"), /0\.9\.0-beta\.3 {2}\(beta channel, github\)/);
  rmTree(w.dir);
});

test("a non-terminal needs --yes; a declined prompt installs nothing", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  let w = world(g.base); let inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate([], w.d), 1);
  assert.match(w.log.err.join("\n"), /Not a terminal: run `opengate update --yes`/);
  assert.deepEqual(inst.calls, []);
  rmTree(w.dir);
  w = world(g.base, { isTTY: true, confirm: async () => false }); inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate([], w.d), 0);
  assert.deepEqual(inst.calls, []);
  rmTree(w.dir);
});

test("git checkout / npx cache are never modified (told what to run)", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  const w = world(g.base, { kind: "git" }); const inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes"], w.d), 0);
  assert.match(w.log.out.join("\n"), /git pull && npm run build/);
  assert.deepEqual(inst.calls, []);
  rmTree(w.dir);
});

test("update schedule prints check-only lines for cron/systemd/launchd/schtasks and installs nothing", async () => {
  const dir = tmp();
  const out: string[] = [];
  const d = { home: dir, current: "1.0.0", entry: "/opt/og/lib/node_modules/@sudoemru/open-gate/dist/cli.js", isTTY: true, nodePath: "/usr/bin/node", out: (s: string) => out.push(s), err: () => {}, confirm: async () => true, record: () => assert.fail("no ledger write"), schedule: { remove: () => assert.fail("no timer touched") } } as UpdateDeps;
  assert.equal(await runUpdate(["schedule"], d), 0);
  const text = out.join("\n");
  for (const needle of ["crontab", "OnCalendar", "StartCalendarInterval", "schtasks /Create", "update --check"]) assert.ok(text.includes(needle), needle);
  assert.ok(!/update --yes|--auto/.test(text), "notification only, never an install line");
  assert.equal(text, scheduleLines("/usr/bin/node", d.entry));
  assert.equal(readdirSync(dir).length, 0, "nothing written");
  rmTree(dir);
});

test("--auto on is refused with a pointer to `update schedule`", async () => {
  const w = world("http://127.0.0.1:1");
  assert.equal(await runUpdate(["--auto", "on"], w.d), 1);
  assert.match(w.log.err.join("\n"), /update schedule/);
  rmTree(w.dir);
});

test("safeUrl: https only (plain http only to loopback); layout from the entry path; sums parser", () => {
  assert.equal(safeUrl("https://github.com/x"), "https://github.com/x");
  assert.equal(safeUrl("http://127.0.0.1:9/x"), "http://127.0.0.1:9/x");
  for (const bad of ["http://example.com/x", "ftp://x/y", "file:///etc/passwd", "javascript:1", "nope"]) assert.throws(() => safeUrl(bad), UpdateError, bad);
  assert.deepEqual(layoutOf("/home/u/.local/lib/node_modules/@sudoemru/open-gate/dist/cli.js"), { prefix: "/home/u/.local", pkgDir: "/home/u/.local/lib/node_modules/@sudoemru/open-gate" });
  assert.equal(layoutOf("/src/opengate/src/cli.ts"), null);
  // an install under the pre-beta.31 unscoped name is still ours; an unrelated scope is not
  assert.deepEqual(layoutOf("/home/u/.local/lib/node_modules/open-gate/dist/cli.js"), { prefix: "/home/u/.local", pkgDir: "/home/u/.local/lib/node_modules/open-gate" });
  assert.equal(layoutOf("/home/u/.local/lib/node_modules/@other/open-gate/dist/cli.js"), null);
  assert.equal(layoutOf("/x/lib/node_modules/other/dist/cli.js"), null);
  assert.equal(writableProblem({ prefix: "/definitely/not/here", pkgDir: "/definitely/not/here/lib/node_modules/@sudoemru/open-gate" })?.includes("does not exist"), true);
  const m = parseSums(`${"a".repeat(64)}  sudoemru-open-gate-1.0.0.tgz\n${"B".repeat(64)} *install.sh\ngarbage\n`);
  assert.equal(m.get("sudoemru-open-gate-1.0.0.tgz"), "a".repeat(64));
  assert.equal(m.get("install.sh"), "b".repeat(64));
});

test("a tarball URL on plain http to a non-loopback host is refused", async (t) => {
  const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
  const evil: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/releases?")) {
      return new Response(JSON.stringify([{ tag_name: "v0.9.0-beta.3", prerelease: true, assets: [
        { name: "sudoemru-open-gate-0.9.0-beta.3.tgz", browser_download_url: "http://evil.example/sudoemru-open-gate-0.9.0-beta.3.tgz" },
        { name: "SHA256SUMS", browser_download_url: "http://evil.example/SHA256SUMS" }] }]), { status: 200 });
    }
    if (url.includes("/releases/tags/")) {
      return new Response(JSON.stringify({ tag_name: "v0.9.0-beta.3", prerelease: true, assets: [
        { name: "sudoemru-open-gate-0.9.0-beta.3.tgz", browser_download_url: "http://evil.example/sudoemru-open-gate-0.9.0-beta.3.tgz" },
        { name: "SHA256SUMS", browser_download_url: "http://evil.example/SHA256SUMS" }] }), { status: 200 });
    }
    return fetch(input, init);
  };
  const w = world(g.base, { fetch: evil }); const inst = fakeInstaller(); w.d.installer = inst.inst;
  assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 1, JSON.stringify(w.log));
  assert.match(w.log.err.join("\n"), /refusing non-HTTPS URL/);
  assert.deepEqual(inst.calls, []);
  rmTree(w.dir);
});

// ---- the gate path never touches the network ----
test("gate path: policy/gate/hook source never imports the updater or calls fetch", () => {
  for (const f of ["gate.ts", "hook.ts", "policy.ts", "decide-guard.ts", "decide-job.ts", "decide-worker.ts", "gate-io.ts"]) {
    const src = readFileSync(join(import.meta.dirname, f), "utf8");
    assert.ok(!/from "\.\/(?:self-update|update-cmd)\.ts"/.test(src), `${f} imports the updater`);
    assert.ok(!/\brefreshUpdate\b|\bspawnRefresh\b/.test(src), `${f} refreshes`);
    assert.ok(!/(?<![\w.])fetch\(/.test(src), `${f} calls fetch`);
  }
});

test("gate path: the cached read makes no request; a real `gate` call with a stale cache and both sources named makes none either", async (t) => {
  const g = await ghWorld(t, [{ v: "9.9.9", pre: false }]);
  const home = tmp();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network used on the hot path"); }) as unknown as typeof fetch;
  try {
    writeUpdateState({ checkedAt: new Date(NOW - 99 * 3_600_000).toISOString(), latest: "9.9.9" }, home); // stale on purpose
    assert.equal(cachedOffer("0.1.0", { home, env: {} })?.latest, "9.9.9");
  } finally { globalThis.fetch = realFetch; }
  const cli = join(import.meta.dirname, "cli.ts");
  const ev = JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: home, tool_name: "Read", tool_input: { file_path: "/etc/hostname" } });
  const env = { ...process.env, OPENGATE_HOME: home, HOME: home, OPENGATE_NO_UPDATE_CHECK: "", OPENGATE_UPDATE_REGISTRY: `${g.base}/npm`, OPENGATE_UPDATE_GITHUB_API: `${g.base}/gh` };
  for (const sub of ["gate", "hook"]) {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, sub], { input: ev, encoding: "utf8", env, timeout: 30_000 });
    assert.notEqual(r.status, null, `${sub} finished`);
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(g.hits, [], "gate/hook made no request to the release sources");
  rmTree(home);
});

test("agent-run `opengate update` asks (governance); report-only forms stay free", () => {
  const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
  for (const c of ["opengate update", "opengate update --yes", "opengate update --to 0.1.0 --yes", "opengate update --channel beta --source github --yes",
    "npx open-gate update --yes", "sudo opengate update", "env FOO=1 opengate update --yes", "cd /tmp && opengate update --yes", "opengate update --check on", "opengate update --check off", "opengate update --auto off",
    "node /usr/lib/node_modules/@sudoemru/open-gate/dist/cli.js update --yes", "bash -c 'opengate update --yes'"]) {
    const v = verdict(c);
    assert.equal(v.action, "ask", c);
    assert.equal(v.reason, "Changes the gate's own governance", c);
  }
  for (const c of ["opengate update --check", "opengate update --check --to 0.9.0", "opengate update schedule", "opengate update --refresh",
    "echo opengate update", "git commit -m 'opengate update --yes'", "grep -r 'opengate update' docs", "opengate updates", "opengate update-foo"]) {
    assert.notEqual(verdict(c).reason, "Changes the gate's own governance", c);
  }
});

test("update prints the stale Hermes plugin path line after a successful install, and stays quiet without one", async (t) => {
  for (const line of ["Hermes plugin: its registered path (/x/open-gate/dist/cli.js) is stale; run `opengate init --harness hermes`.", null]) {
    const g = await ghWorld(t, [{ v: "0.9.0-beta.3", pre: true }]);
    const w = world(g.base);
    w.d.installer = fakeInstaller().inst;
    w.d.stalePlugin = () => line;
    assert.equal(await runUpdate(["--yes", "--source", "github"], w.d), 0, w.log.err.join("\n"));
    assert.equal(w.log.out.some((l) => /Hermes plugin: its registered path/.test(l)), line !== null);
    rmTree(w.dir);
  }
});
