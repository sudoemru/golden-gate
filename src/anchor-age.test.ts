import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { checkAnchor, makeAnchor, writeAnchorFile, parseDuration, anchorFreshness, ANCHOR_MAX_AGE_DAYS } from "./anchor.ts";
import { doctor } from "./doctor.ts";
import { buildPack } from "./compliance.ts";
import { rmTree } from "./fs.testkit.ts";

const DAY = 86_400_000;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "og-anchorage-"));
  const l = new Ledger(join(dir, "ledger.db"));
  l.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { a: 1 } });
  return { dir, l };
}

test("parseDuration: s/m/h/d/w, rejects garbage", () => {
  assert.equal(parseDuration("90m"), 90 * 60_000);
  assert.equal(parseDuration("12h"), 12 * 3_600_000);
  assert.equal(parseDuration("30d"), 30 * DAY);
  assert.equal(parseDuration("2w"), 14 * DAY);
  for (const bad of ["", "d", "-1d", "1.5d", "0d", "10", "1y", "NaN", "1d2h"]) assert.throws(() => parseDuration(bad), /duration/, bad);
});

test("checkAnchor with maxAge: fresh anchor passes, stale anchor fails and says how old", () => {
  const { dir, l } = setup();
  const a = makeAnchor(l, dir, new Date(Date.now() - 40 * DAY));
  const stale = checkAnchor(l, a, { home: dir, maxAgeMs: 30 * DAY });
  assert.equal(stale.ok, false);
  assert.match(stale.problems.join(";"), /stale.*40 d.*30 d/);
  assert.equal(checkAnchor(l, a, { home: dir, maxAgeMs: 60 * DAY }).ok, true);
  assert.equal(checkAnchor(l, a, { home: dir }).ok, true, "without --max-age behaviour is unchanged");
  l.close(); rmTree(dir);
});

test("checkAnchor with maxAge: an anchor dated in the future is not 'fresh'", () => {
  const { dir, l } = setup();
  const a = makeAnchor(l, dir, new Date(Date.now() + 5 * DAY));
  const r = checkAnchor(l, a, { home: dir, maxAgeMs: 30 * DAY });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(";"), /future/);
  l.close(); rmTree(dir);
});

test("anchorFreshness reads ChainAnchored receipts; external = more than the home copy", () => {
  const { dir, l } = setup();
  const t0 = new Date("2026-10-01T00:00:00Z");
  l.append({ agent: "opengate", sessionId: "cli", eventType: "ChainAnchored", payload: { lastId: 1, targets: ["file"] } }, { ts: t0.toISOString() });
  assert.deepEqual(anchorFreshness(l, t0.getTime() + DAY), { anyTs: t0.toISOString(), externalTs: null, externalCount: 0 });
  const t1 = new Date("2026-10-10T00:00:00Z");
  l.append({ agent: "opengate", sessionId: "cli", eventType: "ChainAnchored", payload: { lastId: 1, targets: ["file", "git:og-anchor-1"] } }, { ts: t1.toISOString() });
  const f = anchorFreshness(l, t1.getTime());
  assert.equal(f.externalTs, t1.toISOString());
  assert.equal(f.externalCount, 1);
  l.close(); rmTree(dir);
});

test("doctor warns when the latest external anchor is older than the limit; silent when fresh or never anchored", () => {
  const base = { expectedTails: [] as string[], ledgerPath: "/nonexistent/x.db", mcpConfigPath: "/nonexistent/c.json", policy: { version: 1 as const, default: "allow" as const, rules: [] }, runner: () => ({ ok: true, detail: "" }), harnesses: [], now: Date.parse("2026-11-03T00:00:00Z") };
  const find = (input: object) => doctor({ ...base, ...input } as never).find((c) => c.name === "chain anchor");
  assert.equal(find({}), undefined, "never anchored: not checked");
  const old = find({ anchorFreshness: { anyTs: "2026-09-01T00:00:00.000Z", externalTs: "2026-09-01T00:00:00.000Z", externalCount: 1 } })!;
  assert.equal(old.ok, false);
  assert.match(old.detail, /63 d/);
  assert.match(old.fix ?? "", /opengate anchor/);
  const fresh = find({ anchorFreshness: { anyTs: "2026-11-01T00:00:00.000Z", externalTs: "2026-11-01T00:00:00.000Z", externalCount: 1 } })!;
  assert.equal(fresh.ok, true);
  const custom = find({ anchorMaxAgeDays: 1, anchorFreshness: { anyTs: "2026-11-01T00:00:00.000Z", externalTs: "2026-11-01T00:00:00.000Z", externalCount: 1 } })!;
  assert.equal(custom.ok, false);
  const homeOnly = find({ anchorFreshness: { anyTs: "2026-11-02T00:00:00.000Z", externalTs: null, externalCount: 0 } })!;
  assert.equal(homeOnly.ok, false);
  assert.match(homeOnly.detail, /no external/);
  assert.ok(ANCHOR_MAX_AGE_DAYS >= 1);
});

test("compliance pack records anchor age", () => {
  const { dir, l } = setup();
  const a = makeAnchor(l, dir, new Date(Date.now() - 3 * DAY));
  const file = join(dir, "anchor", "heads", `anchor-${a.lastId}.json`);
  writeAnchorFile(a, file);
  const pack = buildPack(l, dir, { framework: "soc2", version: "t" });
  const ev = JSON.parse(pack.files.get("evidence.json")!.toString());
  assert.ok(ev.evidence.anchors.latest.ageDays >= 2.9 && ev.evidence.anchors.latest.ageDays < 3.5, String(ev.evidence.anchors.latest.ageDays));
  assert.match(pack.files.get("summary.md")!.toString(), /taken .* \(3 d old\)/);
  l.close(); rmTree(dir);
});

test("CLI: verify --anchor --max-age exits 1 on a stale anchor, 2 on a bad duration", () => {
  const { dir, l } = setup();
  const a = makeAnchor(l, dir, new Date(Date.now() - 40 * DAY));
  const file = join(dir, "old-anchor.json");
  writeAnchorFile(a, file);
  l.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" } });
  assert.equal(run("verify", "--anchor", file).status, 0);
  const stale = run("verify", "--anchor", file, "--max-age", "30d");
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /stale/);
  assert.equal(run("verify", "--anchor", file, "--max-age", "90d").status, 0);
  assert.equal(run("verify", "--anchor", file, "--max-age", "soon").status, 2);
  assert.equal(run("verify", "--anchor", file, "--max-age").status, 2, "trailing --max-age must not fall through to an unchecked pass");
  assert.equal(run("verify", "--anchor", file, "--max-age=30d").status, 2, "= form refused");
  assert.equal(run("verify", "--max-age", "30d").status, 2, "--max-age without --anchor is refused");
  rmTree(dir);
});
