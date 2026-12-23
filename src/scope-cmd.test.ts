/**
 * `opengate scope set|show|clear` (scope-cmd.ts): what it writes is what the gate enforces; set/clear refuse an agent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { badTarget, cmdScope, scopeCheckLine, scopeDuration, scopeLines } from "./scope-cmd.ts";
import { judgeScope, readScope, scopePath } from "./engagement.ts";
import { doctor, type DoctorInput } from "./doctor.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

const OP = { env: {} as Record<string, string | undefined>, tty: true };
const AGENT = { env: { CLAUDECODE: "1" } as Record<string, string | undefined>, tty: true };

function home() {
  const dir = mkdtempSync(join(tmpdir(), "og-scope-"));
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = dir;
  const logs: string[] = [], errs: string[] = [];
  const ol = console.log, oe = console.error;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
  return {
    dir, logs, errs,
    run: (args: string[], who = OP, now?: number) => cmdScope(args, { home: dir, ...who, ...(now ? { now } : {}) }),
    done: () => { console.log = ol; console.error = oe; if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; rmTree(dir); },
  };
}

test("scope set writes a file the gate reads back and enforces; show prints it; clear removes it", () => {
  const h = home();
  try {
    assert.equal(h.run(["set", "--target", "10.0.0.0/24", "--target", "*.lab.example.com", "--for", "8h", "--outside", "deny", "--network", "--hours", "08:00-18:00", "--note", "lab pentest"], OP, Date.UTC(2026, 11, 23, 9, 0, 0)), 0, h.errs.join("\n"));
    const read = readScope(h.dir);
    assert.equal(read.kind, "ok");
    if (read.kind !== "ok") return;
    assert.deepEqual(read.scope.targets, ["10.0.0.0/24", "*.lab.example.com"]);
    assert.equal(read.scope.until, "2026-12-23T17:00:00Z");
    assert.equal(read.scope.outside, "deny");
    assert.equal(read.scope.network, true);
    assert.deepEqual(read.scope.hours, { from: 480, to: 1080 });
    // the gate's own judge sees it: in scope passes, outside is denied
    const at = Date.UTC(2026, 11, 23, 10, 0, 0);
    assert.equal(judgeScope("nmap -sV 10.0.0.7", read, at).verdict, null);
    assert.equal(judgeScope("nmap -sV 192.0.2.9", read, at).verdict?.action, "deny");
    h.logs.length = 0;
    assert.equal(h.run(["show"], OP, at), 0);
    assert.match(h.logs.join("\n"), /Scope in force: 2 target\(s\): 10\.0\.0\.0\/24, \*\.lab\.example\.com/);
    h.logs.length = 0;
    assert.equal(h.run(["show", "--json"], OP, at), 0);
    assert.equal(JSON.parse(h.logs[0]!).state, "ok");
    assert.equal(h.run(["clear"]), 0);
    assert.equal(existsSync(scopePath(h.dir)), false);
    assert.equal(readScope(h.dir).kind, "none");
    // receipts
    const l = new Ledger();
    try { const types = l.recent(10).map((e: { eventType: string }) => e.eventType); assert.ok(types.includes("ScopeSet") && types.includes("ScopeCleared"), types.join(",")); } finally { l.close(); }
  } finally { h.done(); }
});

test("set and clear refuse an agent identity and a non-terminal; show stays free for everyone", () => {
  const h = home();
  try {
    assert.equal(h.run(["set", "--target", "a.example.com"], AGENT), 2);
    assert.match(h.errs.join("\n"), /operator's call — refused for agent/);
    assert.equal(existsSync(scopePath(h.dir)), false, "nothing written");
    writeFileSync(scopePath(h.dir), JSON.stringify({ targets: ["a.example.com"] }));
    assert.equal(h.run(["clear"], AGENT), 2);
    assert.equal(h.run(["clear"], { env: {}, tty: false }), 2);
    assert.equal(existsSync(scopePath(h.dir)), true, "still there");
    assert.equal(h.run(["show"], AGENT), 0);
  } finally { h.done(); }
});

test("set validates: no target, a scope of everything, a too-wide CIDR, bad times, unknown flags — nothing is written", () => {
  const h = home();
  try {
    for (const args of [["set"], ["set", "--target", "*"], ["set", "--target", "10.0.0.0/4"], ["set", "--target", "*.com"], ["set", "--target", "a.example.com", "--for", "soon"],
      ["set", "--target", "a.example.com", "--until", "tomorrow"], ["set", "--target", "a.example.com", "--until", "2020-01-01T00:00:00Z"],
      ["set", "--target", "a.example.com", "--for", "1h", "--until", "2099-01-01T00:00:00Z"], ["set", "--target", "a.example.com", "--outside", "maybe"],
      ["set", "--target", "a.example.com", "--hours", "8-18"], ["set", "--target", "a.example.com", "--bogus"], ["set", "--target", "a b"], ["frobnicate"]]) {
      assert.equal(h.run(args), 2, args.join(" "));
      assert.equal(existsSync(scopePath(h.dir)), false, `${args.join(" ")}: nothing written`);
    }
  } finally { h.done(); }
});

test("positional and comma-separated targets work; the default outside is ask and the file has no end", () => {
  const h = home();
  try {
    assert.equal(h.run(["set", "A.example.com,b.example.com", "192.0.2.5"]), 0);
    const r = readScope(h.dir);
    assert.equal(r.kind === "ok" && r.scope.targets.join(" "), "a.example.com b.example.com 192.0.2.5");
    assert.equal(r.kind === "ok" && r.scope.outside, "ask");
    assert.equal(r.kind === "ok" && r.scope.until, null);
  } finally { h.done(); }
});

test("scopeCheckLine: nothing for none; ok for a live scope; failing for expired or unreadable", () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  assert.equal(scopeCheckLine({ kind: "none" }, now), null);
  const live = readScopeText({ targets: ["a.example.com"], until: "2026-12-24T00:00:00Z" });
  assert.equal(scopeCheckLine(live, now)?.ok, true);
  const dead = readScopeText({ targets: ["a.example.com"], until: "2026-12-23T00:00:00Z" });
  const d = scopeCheckLine(dead, now);
  assert.equal(d?.ok, false);
  assert.match(d!.detail, /EXPIRED/);
  assert.equal(scopeCheckLine({ kind: "corrupt" }, now)?.ok, false);
  assert.match(scopeLines({ kind: "none" })[0]!, /No scope file/);
});

test("doctor shows an 'engagement scope' line only when a scope file exists", () => {
  const h = home();
  try {
    const base = (scope: ReturnType<typeof readScope>): DoctorInput => {
      const ledgerPath = join(h.dir, "ledger.db");
      new Ledger(ledgerPath).close();
      return { expectedTails: ["hook"], ledgerPath, mcpConfigPath: join(h.dir, "none.json"), policy: { version: 1, default: "allow", rules: [] }, harnesses: [], home: h.dir, runner: () => ({ ok: true, detail: "x" }), scope };
    };
    assert.equal(doctor(base({ kind: "none" })).some((c) => c.name === "engagement scope"), false);
    h.run(["set", "--target", "a.example.com"]);
    const c = doctor(base(readScope(h.dir))).find((x) => x.name === "engagement scope");
    assert.ok(c && c.ok);
    assert.match(c.detail, /a\.example\.com/);
  } finally { h.done(); }
});

test("helpers: durations and target shapes", () => {
  assert.equal(scopeDuration("2d"), 172_800_000);
  assert.equal(scopeDuration("0h"), null);
  assert.equal(scopeDuration("x"), null);
  assert.equal(badTarget("10.1.2.0/24"), null);
  assert.equal(badTarget("*.lab.example.com"), null);
  assert.match(badTarget("0.0.0.0/0")!, /too wide/);
  assert.match(badTarget("; rm")!, /not a host/);
});

function readScopeText(doc: unknown): ReturnType<typeof readScope> {
  const dir = mkdtempSync(join(tmpdir(), "og-scope-t-"));
  try { writeFileSync(scopePath(dir), JSON.stringify(doc)); return readScope(dir); } finally { rmTree(dir); }
}
