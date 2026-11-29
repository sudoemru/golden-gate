import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { runPlan } from "./fleet-conductor.ts";
import { serveWebPanel } from "./panel-web.ts";

const TOKEN = "t".repeat(48);

function open(port: number, path: string, headers: Record<string, string>, until: (t: string) => boolean, during?: () => void): Promise<{ status: number; type: string; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let text = "";
      const done = (): void => { req.destroy(); resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), text }); };
      if ((res.statusCode ?? 0) !== 200) { res.on("data", (c) => { text += c; }); res.on("end", done); return; }
      const timer = setTimeout(done, 8000);
      res.on("data", (c) => { text += c.toString("utf8"); if (until(text)) { clearTimeout(timer); done(); } });
      during?.();
    });
    req.on("error", (e) => { if ((e as { code?: string }).code !== "ECONNRESET") reject(e); });
    req.end();
  });
}

test("panel Fleet page: conductor runs stream over SSE, auth-gated, new runs arrive live", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-fleetpanel-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true }); mkdirSync(bin);
  const tool = join(bin, "lane");
  writeFileSync(tool, "#!/bin/sh\necho hi\n"); chmodSync(tool, 0o755);
  const dbPath = join(home, "ledger.db");
  const ledger = new Ledger(dbPath);
  const policy = loadPolicy({ home });
  const run = (name: string) => runPlan({ name, lanes: { fake: { command: [tool] } }, steps: [{ id: "s1", lane: "fake", prompt: "x" }] }, { ledger, home, policy, cwd: root });
  const first = await run("alpha");
  const h = await serveWebPanel({ port: 0, home, dbPath, token: TOKEN, pollMs: 50 });
  try {
    assert.equal((await open(h.port, "/api/fleet/stream", {}, () => true)).status, 401, "no cookie, no stream");
    const cookie = { cookie: `og_panel=${TOKEN}` };
    const snap = await open(h.port, "/api/fleet/runs", cookie, () => true);
    assert.equal(snap.status, 200);
    assert.ok(snap.text.includes(first.runId));
    let second = "";
    const live = await open(h.port, "/api/fleet/stream", cookie, (t) => second !== "" && t.includes(second), () => { void run("beta").then((s) => { second = s.runId; }); });
    assert.equal(live.type, "text/event-stream");
    assert.ok(live.text.includes(first.runId), "the existing run is in the first frame");
    assert.ok(second && live.text.includes(second), "a run started while connected is pushed");
    assert.equal((await open(h.port, "/fleet", cookie, () => true)).status, 200);
    const js = await open(h.port, "/assets/panel.js", cookie, () => true);
    assert.match(js.text, /\/api\/fleet\/stream/);
    // A conductor-only home must not claim there is "no delegated work": the empty text points at the runs below.
    assert.match(js.text, /plan runs of opengate fleet run are listed under Conductor runs/);
    assert.doesNotMatch(js.text, /No delegated work in the last 14 days/);
  } finally {
    await h.close();
    ledger.close();
    rmTree(root);
  }
});
