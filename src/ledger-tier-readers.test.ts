/**
 * ADR-037 readers: `why`, `history`, `bundle`, `compliance`, `restore` and the backup segment listing must give the SAME
 * answer whether an old payload sits in the ledger row or in a cold segment. Every test builds two identical ledgers
 * (same events, same timestamps, therefore same hashes): `hot` stays as it is, `cold` is tiered. Output of the one is
 * compared to the output of the other; tiering adds exactly one receipt (`PayloadsTiered`, no cwd) to `cold`.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { makeBackup, rehearse } from "./backup.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { applyTier, attachCold, planTier, verifyTiers } from "./ledger-tier.ts";
import { exportBundle } from "./bundle.ts";
import { collectEvidence } from "./compliance-evidence.ts";
import { receiptChain, renderChain } from "./why-chain.ts";
import { explainEvent } from "./why-event.ts";
import { why, renderWhy } from "./why.ts";
import { factHistory, fileHistory, renderFactHistory, renderFileHistory } from "./history.ts";
import { restoreFile } from "./restore.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const NOW = new Date("2026-12-20T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (d: number): string => new Date(NOW.getTime() - d * DAY).toISOString();
const KEY = "0123456789abcdef".repeat(4);

type Side = { home: string; db: string; ledger: Ledger; file: string; ids: Record<string, number>; env: Record<string, string | undefined> };

function build(t: TestContext, env: Record<string, string | undefined>, file: string): Side {
  const home = mkdtempSync(join(tmpdir(), "og-tier-rd-"));
  const db = join(home, "ledger.db");
  const ledger = new Ledger(db, env);
  t.after(() => { try { ledger.close(); } catch { /* closed */ } rmSync(home, { recursive: true, force: true }); });
  const at = (days: number, e: { type: string; tool?: string; payload?: unknown; sid?: string }): number =>
    ledger.append({ agent: "t", sessionId: e.sid ?? "s1", eventType: e.type, toolName: e.tool ?? null, cwd: "/p", payload: e.payload }, { ts: ago(days) }).id;
  const ids: Record<string, number> = {};
  ids.gate = at(200, { type: "GateDecision", tool: "Bash", payload: { decision: "allow", summary: "make build", tool_use_id: "tu-1", call_fp: "fp1", rule: "r" } });
  ids.ran = at(200, { type: "PostToolUse", tool: "Bash", payload: { tool_use_id: "tu-1", tool_input: { command: "make build" }, tool_response: "ok ".repeat(80) } });
  ids.prompt = at(190, { type: "UserPromptSubmit", payload: { prompt: "please run the build ".repeat(10) } });
  ids.read = at(185, { type: "PostToolUse", tool: "Read", payload: { tool_input: { file_path: "/p/a.ts" } } });
  ids.edit = at(180, { type: "PostToolUse", tool: "Edit", payload: { tool_input: { file_path: file, old_string: "alpha", new_string: "beta" } } });
  ids.note = at(5, { type: "PostToolUse", tool: "Bash", payload: { tool_input: { command: "ls" } } });
  new MemoryStore(ledger).add({ kind: "fact", content: "the build uses make", scope: "/p", confidence: 0.9, sourceEventIds: [ids.edit!, ids.gate!] });
  return { home, db, ledger, file, ids, env };
}

/** hot = untouched; cold = same ledger after `maintain --tier`. */
function pair(t: TestContext, env: Record<string, string | undefined> = {}): { hot: Side; cold: Side; moved: number[] } {
  // One file path for both ledgers: it is in the payloads, so equal hashes need an equal path.
  const dir = mkdtempSync(join(tmpdir(), "og-tier-rf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "work.txt");
  const hot = build(t, env, file);
  const cold = build(t, env, file);
  assert.deepEqual(cold.ledger.scanAll().map((e) => e.hash), hot.ledger.scanAll().map((e) => e.hash), "the two ledgers start identical");
  const b = makeBackup(cold.db, join(cold.home, "backups"), { env, now: NOW });
  assert.ok(b.ok);
  const plan = planTier(cold.ledger, { now: NOW });
  assert.ok(plan.ids.includes(cold.ids.ran!) && plan.ids.includes(cold.ids.prompt!) && plan.ids.includes(cold.ids.read!), "the call that ran moves");
  const r = applyTier(cold.ledger, cold.home, { now: NOW, backupDir: join(cold.home, "backups"), expectPlan: plan.planHash });
  assert.ok(r.ok && r.applied, JSON.stringify(r));
  return { hot, cold, moved: plan.ids };
}

/** The fact store stamps wall-clock times (known/created): blank them, they are the same in both worlds only by luck. */
const wall = (text: string): string => text.replace(new RegExp(`${new Date().toISOString().slice(0, 10)}T[\\d:.]+Z`, "g"), "WALL");

const strip = (e: LedgerEvent): Omit<LedgerEvent, "offloadedTo"> => { const { offloadedTo: _o, ...rest } = e; return rest; };

for (const sealed of [false, true]) {
  const env = sealed ? { OPENGATE_KEY: KEY } : {};
  const label = sealed ? " (sealed ledger)" : "";

  test(`the event readers return tiered payloads once attachCold is set, and null + offloadedTo without it${label}`, (t) => {
    const { hot, cold, moved } = pair(t, env);
    const plain = cold.ledger.scanAll();
    for (const id of moved) {
      const e = plain.find((x) => x.id === id)!;
      assert.equal(e.payload, null);
      assert.ok(e.offloadedTo);
    }
    attachCold(cold.ledger, cold.home);
    const hydrated = cold.ledger.scanAll().filter((e) => e.eventType !== "PayloadsTiered");
    assert.deepEqual(hydrated.map((e) => strip(e)), hot.ledger.scanAll().map((e) => strip(e)), "every field but the marker is what it was before tiering");
    assert.deepEqual(cold.ledger.getMany(moved).map((e) => e.payload), hot.ledger.getMany(moved).map((e) => e.payload));
    assert.deepEqual(cold.ledger.recent(50).filter((e) => e.eventType !== "PayloadsTiered").map(strip), hot.ledger.recent(50).map(strip));
    assert.deepEqual(cold.ledger.eventsSince(ago(250)).filter((e) => e.eventType !== "PayloadsTiered").map(strip), hot.ledger.eventsSince(ago(250)).map(strip));
  });

  test(`why: the receipt chain, its rendering and the single-receipt explanation are identical${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    for (const id of [hot.ids.gate!, hot.ids.ran!]) {
      const a = receiptChain(hot.ledger, id);
      const b = receiptChain(cold.ledger, id);
      assert.deepEqual(b, a);
      assert.equal(renderChain(b), renderChain(a));
      assert.ok(a.nodes.some((n) => n.id === hot.ids.ran && /ran: Bash make build/.test(n.text)), "the call that ran is in the chain");
    }
    assert.equal(explainEvent((ids) => cold.ledger.getMany(ids), cold.ids.gate!), explainEvent((ids) => hot.ledger.getMany(ids), hot.ids.gate!));
    // `why "<fact>"` with the events the CLI passes in
    attachCold(cold.ledger, cold.home);
    const q = "the build uses make";
    assert.equal(wall(renderWhy(why(new MemoryStore(cold.ledger), cold.ledger.scanAll(), q))), wall(renderWhy(why(new MemoryStore(hot.ledger), hot.ledger.scanAll(), q))));
  });

  test(`history: fact and file history, with their renderings, are identical${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    attachCold(cold.ledger, cold.home);
    const f = (s: Side) => factHistory(new MemoryStore(s.ledger), s.ledger.scanAll(), "the build uses make");
    const a = f(hot), b = f(cold);
    assert.ok(a && b);
    assert.equal(wall(renderFactHistory(b!)), wall(renderFactHistory(a!)));
    assert.equal(renderFileHistory(hot.file, fileHistory(cold.ledger.scanAll(), cold.file).map((c) => c)).replaceAll(cold.file, "F"), renderFileHistory(hot.file, fileHistory(hot.ledger.scanAll(), hot.file)).replaceAll(hot.file, "F"));
  });

  test(`bundle: the exported events, hashes and payloads are identical${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    const norm = (s: Side): unknown => {
      const { bundle } = exportBundle(s.ledger, { scope: "/p" });
      const events = bundle.events.map((e) => ({ ...e }));
      return JSON.parse(wall(JSON.stringify({ events, memories: bundle.memories })));
    };
    const a = norm(hot), b = norm(cold);
    assert.deepEqual(b, a);
    const events = (b as { events: Array<{ id: number; payload: unknown }> }).events;
    assert.ok(events.find((e) => e.id === cold.ids.ran)!.payload !== null, "the offloaded payload is exported, not null");
    assert.ok(events.find((e) => e.id === cold.ids.prompt)!.payload !== null);
  });

  test(`compliance: collected evidence is identical apart from the one PayloadsTiered receipt${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    const range = { from: null, to: null };
    const ev = (s: Side) => JSON.parse(JSON.stringify(collectEvidence(s.ledger, s.home, range, { content: true, now: NOW.getTime() }))) as Record<string, any>;
    const a = ev(hot), b = ev(cold);
    assert.equal(b.period.events, a.period.events + 1, "the receipt is the only new event");
    assert.equal(b.chain.ok, true);
    assert.equal(b.chain.unopenablePayloads, a.chain.unopenablePayloads);
    for (const k of ["period", "chain", "anchors", "agents", "sessions", "retention", "backup"]) { delete a[k]; delete b[k]; }
    assert.deepEqual(b, a);
  });

  test(`restore: the plan and the result are identical${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    const run = (s: Side) => {
      writeFileSync(s.file, "line one\nbeta\nline three\n");
      attachCold(s.ledger, s.home);
      const r = restoreFile({ ledger: s.ledger, events: s.ledger.scanAll(), policy: DEFAULT_POLICY, projectPolicy: null, path: s.file, eventId: s.ids.edit!, yes: true, sessionId: "s1" });
      return { r: JSON.parse(JSON.stringify(r).replaceAll(s.file, "F")) as unknown, text: readFileSync(s.file, "utf8") };
    };
    const a = run(hot), b = run(cold);
    assert.deepEqual(b, a);
    assert.equal(b.text, "line one\nalpha\nline three\n");
  });

  test(`backup: the sidecar lists the segments by digest, rehearsal checks them, and a plain ledger is unchanged${label}`, (t) => {
    const { hot, cold } = pair(t, env);
    const a = makeBackup(hot.db, join(hot.home, "b2"), { env, now: new Date(NOW.getTime() + 60_000) });
    assert.ok(a.ok);
    if (!a.ok) return;
    assert.equal("segments" in a.sidecar, false, "no tiering, no segments key");
    const b = makeBackup(cold.db, join(cold.home, "b2"), { env, now: new Date(NOW.getTime() + 60_000) });
    assert.ok(b.ok);
    if (!b.ok) return;
    assert.equal(b.sidecar.segments?.length, 1);
    assert.match(b.sidecar.segments![0]!.file, /^payloads-\d+-\d+\.db$/);
    assert.match(b.sidecar.segments![0]!.sha256 ?? "", /^[0-9a-f]{64}$/);
    const ok = rehearse(b.path, cold.db, env);
    assert.equal(ok.ok, true, JSON.stringify(ok.steps));
    assert.ok(ok.steps.some((s) => s.step === "segments" && s.ok));
    // the restore point carries its own copy: a damaged LIVE segment does not matter to it ...
    const seg = join(cold.home, "cold", b.sidecar.segments![0]!.file);
    chmodSync(seg, 0o600);
    writeFileSync(seg, "not the segment");
    assert.equal(rehearse(b.path, cold.db, env).ok, true, "the backup's own cold/ copy covers it");
    // ... but a damaged or missing backup copy fails the rehearsal even while the live one exists
    const mine = join(cold.home, "b2", "cold", b.sidecar.segments![0]!.file);
    chmodSync(mine, 0o600);
    writeFileSync(mine, "also not the segment");
    const bad = rehearse(b.path, cold.db, env);
    assert.equal(bad.ok, false);
    assert.match(bad.steps.find((s) => s.step === "segments")!.detail, /digest differs/);
    rmSync(mine);
    assert.match(rehearse(b.path, cold.db, env).steps.find((s) => s.step === "segments")!.detail, /missing from the backup/);
    // a sidecar that leaves the segment out cannot make the rehearsal pass
    writeFileSync(`${b.path}.json`, JSON.stringify({ ...b.sidecar, segments: [] }));
    assert.match(rehearse(b.path, cold.db, env).steps.at(-1)!.detail, /sidecar lists \[none\]/);
    // the plain ledger's rehearsal has no segments step at all
    assert.equal(rehearse(a.path, hot.db, env).steps.some((s) => s.step === "segments"), false);
  });
}

test("CLI: why, history, export and verify --deep print the same for a tiered ledger as for the untiered twin", (t) => {
  const { hot, cold } = pair(t);
  hot.ledger.close(); cold.ledger.close();
  const run = (s: Side, ...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(SRC, "cli.ts"), ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: s.home, OPENGATE_HOME: s.home, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_SYNC_KEY: "" },
  });
  const same = (args: (s: Side) => string[], norm: (out: string, s: Side) => string = (o) => o): void => {
    const a = run(hot, ...args(hot)), b = run(cold, ...args(cold));
    assert.equal(b.status, a.status, `${args(cold).join(" ")}: ${b.stderr}`);
    assert.equal(wall(norm(b.stdout, cold)), wall(norm(a.stdout, hot)), args(cold).join(" "));
    assert.equal(b.stderr.replaceAll(cold.home, "H"), a.stderr.replaceAll(hot.home, "H"));
  };
  const home = (o: string, s: Side): string => o.replaceAll(s.home, "H");
  same((s) => ["why", `#${s.ids.gate}`], home);
  same((s) => ["why", `#${s.ids.gate}`, "--json"], home);
  same((s) => ["why", "the build uses make"], home);
  same((s) => ["history", "fact", "the build uses make"], home);
  same((s) => ["history", "file", s.file], home);

  const out = (s: Side) => join(s.home, "bundle.json");
  const exp = (s: Side) => { const r = run(s, "export", "--scope", "/p", "--out", out(s)); assert.equal(r.status, 0, r.stderr); const j = JSON.parse(readFileSync(out(s), "utf8")) as { events: unknown[] }; return wall(JSON.stringify(j.events).replaceAll(s.home, "H")); };
  assert.equal(exp(cold), exp(hot));

  const deep = run(cold, "verify", "--deep");
  assert.equal(deep.status, 0, deep.stderr + deep.stdout);
  assert.match(deep.stdout, /every hash recomputed/);
});

test("a sealed ledger's PayloadsTiered receipt is read through the key: verifyTiers passes, and without the key it says so instead of passing", (t) => {
  const env = { OPENGATE_KEY: KEY };
  const { cold } = pair(t, env);
  const v = verifyTiers(cold.ledger, cold.home, { deep: true });
  assert.equal(v.ok, true, v.lines.join("\n"));
  const keyless = new Ledger(cold.db, {});
  try { assert.equal(verifyTiers(keyless, cold.home).ok, false, "a receipt that cannot be opened covers nothing"); } finally { keyless.close(); }
});

test("re-keying a ledger with cold payloads is refused and changes nothing", (t) => {
  const env = { OPENGATE_KEY: KEY };
  const { cold } = pair(t, env);
  const before = cold.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE payload LIKE 'enc:v1:%'").get();
  assert.throws(() => cold.ledger.rekey(Buffer.alloc(32, 7), { apply: true }), /cold segments/);
  assert.deepEqual(cold.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE payload LIKE 'enc:v1:%'").get(), before);
});

test("a backup of a tiered ledger whose cold segment is gone is refused, not recorded as complete", (t) => {
  const { cold } = pair(t);
  const seg = readdirSync(join(cold.home, "cold")).find((f) => f.endsWith(".db"))!;
  chmodSync(join(cold.home, "cold", seg), 0o600);
  rmSync(join(cold.home, "cold", seg));
  const r = makeBackup(cold.db, join(cold.home, "b3"), { now: new Date(NOW.getTime() + 120_000) });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /cold payload segment/);
});
