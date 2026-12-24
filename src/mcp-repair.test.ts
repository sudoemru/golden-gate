/**
 * A registered MCP server whose binary is gone: doctor must say so (the `--disable-warning=…` flag sits in args[0], so the
 * old check never looked at the script), and init / update repair it for every harness config, never touching other
 * entries. Runs against a scratch HOME only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpEntryProblem, mcpScriptOf, repairStaleMcp, staleMcpRegistrations } from "./mcp-repair.ts";
import { doctor, type DoctorInput } from "./doctor.ts";
import { Ledger } from "./ledger.ts";
import type { Policy } from "./policy.ts";

function world() {
  const home = mkdtempSync(join(tmpdir(), "og-mcprep-"));
  const lib = join(home, ".npm-global", "lib", "node_modules");
  const mk = (pkg: string): string => {
    const p = join(lib, pkg, "dist", "cli.js");
    mkdirSync(join(lib, pkg, "dist"), { recursive: true });
    writeFileSync(p, "#!/bin/sh\n"); chmodSync(p, 0o755);
    return p;
  };
  const current = mk("@sudoemru/open-gate");
  const old = join(lib, "open-gate", "dist", "cli.js"); // gone
  const node = process.execPath;
  const entry = { type: "stdio", command: node, args: ["--disable-warning=ExperimentalWarning", old, "mcp"], env: { K: "v" } };
  const put = (rel: string, body: string): string => { const f = join(home, rel); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, body); return f; };
  return { home, current, old, node, entry, put, done: () => rmSync(home, { recursive: true, force: true }) };
}

test("mcpScriptOf skips flags; mcpEntryProblem names the missing script", () => {
  const w = world();
  try {
    assert.equal(mcpScriptOf(w.entry), w.old);
    assert.match(mcpEntryProblem(w.entry)!, /does not exist/);
    assert.equal(mcpEntryProblem({ command: w.node, args: ["--x", w.current, "mcp"] }), null);
    assert.equal(mcpEntryProblem({ command: "opengate", args: [] }), null, "a bare command is PATH's business");
    assert.match(mcpEntryProblem({ command: "/gone/node", args: [w.current] })!, /\/gone\/node/);
  } finally { w.done(); }
});

test("repairStaleMcp: claude-code .claude.json is repointed, node + other keys + other servers kept", () => {
  const w = world();
  try {
    const f = w.put(".claude.json", JSON.stringify({ keep: 1, mcpServers: { opengate: w.entry, other: { command: "x", args: ["/nope/y.js"] } } }, null, 2) + "\n");
    assert.equal(staleMcpRegistrations(w.home).length, 1);
    const r = repairStaleMcp({ home: w.home, env: { PATH: "/usr/bin" } });
    assert.equal(r.length, 1);
    const j = JSON.parse(readFileSync(f, "utf8"));
    assert.deepEqual(j.mcpServers.opengate.args, ["--disable-warning=ExperimentalWarning", w.current, "mcp"]);
    assert.equal(j.mcpServers.opengate.command, w.node);
    assert.deepEqual(j.mcpServers.opengate.env, { K: "v" });
    assert.equal(j.keep, 1);
    assert.deepEqual(j.mcpServers.other.args, ["/nope/y.js"], "not ours: untouched");
    assert.equal(staleMcpRegistrations(w.home).length, 0);
    assert.deepEqual(repairStaleMcp({ home: w.home, env: { PATH: "/usr/bin" } }), [], "idempotent");
  } finally { w.done(); }
});

test("repairStaleMcp: the running install wins over the resolver; a missing node binary is replaced", () => {
  const w = world();
  try {
    const f = w.put(".cursor/mcp.json", JSON.stringify({ mcpServers: { opengate: { command: "/gone/node", args: [w.old, "mcp"] } } }));
    const r = repairStaleMcp({ home: w.home, running: w.current, execPath: w.node, env: { PATH: "/usr/bin" } });
    assert.equal(r[0]!.harness, "cursor");
    const e = JSON.parse(readFileSync(f, "utf8")).mcpServers.opengate;
    assert.equal(e.command, w.node);
    assert.deepEqual(e.args, [w.current, "mcp"]);
  } finally { w.done(); }
});

test("repairStaleMcp: codex config.toml and hermes config.yaml change only the dead path string", () => {
  const w = world();
  try {
    const toml = `model = "x"\n[mcp_servers.opengate]\ncommand = "${w.node}"\nargs = ["${w.old}", "mcp"]\n`;
    const yaml = `mcp_servers:\n  opengate:\n    command: ${w.node}\n    args: [${w.old}, mcp]\n`;
    const a = w.put(".codex/config.toml", toml), b = w.put(".hermes/config.yaml", yaml);
    assert.equal(staleMcpRegistrations(w.home).length, 2);
    const r = repairStaleMcp({ home: w.home, env: { PATH: "/usr/bin" } });
    assert.deepEqual(r.map((x) => x.harness).sort(), ["codex", "hermes"]);
    assert.equal(readFileSync(a, "utf8"), toml.replace(w.old, w.current));
    assert.equal(readFileSync(b, "utf8"), yaml.replace(w.old, w.current));
  } finally { w.done(); }
});

test("repairStaleMcp: nothing installed → no guess, file untouched; dryRun writes nothing", () => {
  const w = world();
  try {
    rmSync(join(w.home, ".npm-global"), { recursive: true });
    const body = JSON.stringify({ mcpServers: { opengate: w.entry } });
    const f = w.put(".claude.json", body);
    assert.deepEqual(repairStaleMcp({ home: w.home, env: { PATH: "/usr/bin" } }), []);
    assert.equal(readFileSync(f, "utf8"), body);
  } finally { w.done(); }
});

test("repairStaleMcp: dryRun lists but does not write", () => {
  const w = world();
  try {
    const body = JSON.stringify({ mcpServers: { opengate: w.entry } });
    const f = w.put(".claude.json", body);
    assert.equal(repairStaleMcp({ home: w.home, dryRun: true, env: { PATH: "/usr/bin" } }).length, 1);
    assert.equal(readFileSync(f, "utf8"), body);
  } finally { w.done(); }
});

test("doctor: `mcp registered` fails for a dead script behind a node flag, and names `opengate init`", () => {
  const w = world();
  try {
    const mcp = w.put(".claude.json", JSON.stringify({ mcpServers: { opengate: w.entry } }));
    w.put(".cursor/mcp.json", JSON.stringify({ mcpServers: { opengate: { command: w.node, args: [w.old, "mcp"] } } }));
    const ledger = new Ledger(join(w.home, "l.db"));
    try {
      const input = { ledger, policy: { rules: [] } as unknown as Policy, settingsPath: join(w.home, "s.json"), mcpConfigPath: mcp, mcpHome: w.home, home: w.home, harnesses: [], expectedTails: [] } as unknown as DoctorInput;
      const checks = doctor(input);
      const m = checks.find((c) => c.name === "mcp registered")!;
      assert.equal(m.ok, false);
      assert.match(m.fix ?? "", /opengate init/);
      const c = checks.find((x) => x.name === "mcp registered:cursor")!;
      assert.equal(c.ok, false);
      assert.match(c.fix ?? "", /opengate init/);
    } finally { ledger.close(); }
  } finally { w.done(); }
});
