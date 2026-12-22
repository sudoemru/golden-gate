/**
 * Web panel v2 `/team`: every hub of this home (the default hub and each named hub), not only the default one:
 * name, members, pending asks. Read-only over the view each hub's last sync cached.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { serveWebPanel } from "./panel-web.ts";
import { _resetCaches } from "./panel-web-data.ts";
import { hubHome } from "./team-hub-map.ts";
import { teamConfigFile } from "./team-policy-layer.ts";
import { viewFile } from "./team-hub.ts";

const view = (teamId: string, hub: string, members: string[], asks: string[]) => ({
  team: { id: teamId, owner: "olga", hub, epoch: 1 },
  me: { name: "olga", device: "main", fingerprint: "aaaa", role: "owner" },
  members: members.map((name) => ({ name, device: "main", role: "admin", me: name === "olga", lastSeen: null, policyVersion: 1, events7d: null })),
  policy: { version: 1, appliedBy: [] },
  pending: asks.map((summary, i) => ({ requestId: `r${i}-${teamId}`, canAnswer: false, requester: "ali", toolName: "Bash", summary, needed: 1, have: 0, mine: false, answered: false })),
  approvals: { approved: 0, denied: 0, expired: 0 },
});
const put = (file: string, body: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(body)); };
const seedHub = (home: string, name: string | undefined, v: unknown) => {
  const hh = hubHome(home, name);
  put(teamConfigFile(hh), { v: 1, teamId: "t" });
  put(viewFile(hh), v);
};

test("/api/team lists the default hub and every named hub with members and pending asks; the page renders them all", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "og-webteam-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  seedHub(home, undefined, view("tdefault", "folder:/d", ["olga", "dina"], ["DEFAULT-ASK"]));
  seedHub(home, "himex", view("thimex", "https://hub.example.com/himex", ["olga", "ali", "alice2"], ["HIMEX-ASK-1", "HIMEX-ASK-2"]));
  seedHub(home, "acme", view("tacme", "https://hub.example.com/acme", ["olga", "bob"], []));
  const h = await serveWebPanel({ home, dbPath: join(home, "ledger.db"), port: 0 });
  t.after(async () => { await h.close(); ledger.close(); rmTree(home); });
  _resetCaches();
  const r = await fetch(`http://127.0.0.1:${h.port}/?t=${h.token}`, { redirect: "manual" });
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  const api = await (await fetch(`http://127.0.0.1:${h.port}/api/team`, { headers: { cookie } })).json() as { hub: { team: { id: string } } | null; hubs: Array<{ name: string; hub: { team: { id: string }; members: unknown[]; pending: unknown[] } }> };
  assert.equal(api.hub?.team.id, "tdefault", "the default hub keeps its place");
  assert.deepEqual(api.hubs.map((x) => x.name), ["acme", "himex"]);
  const himex = api.hubs.find((x) => x.name === "himex")!;
  assert.equal(himex.hub.members.length, 3);
  assert.equal(himex.hub.pending.length, 2);
  assert.equal(api.hubs.find((x) => x.name === "acme")!.hub.pending.length, 0);
  // the page's script renders one block per hub (name, members, pending asks)
  const js = await (await fetch(`http://127.0.0.1:${h.port}/assets/panel.js`, { headers: { cookie } })).text();
  assert.match(js, /d\.hubs/, "the /team view reads the named hubs");
  assert.match(js, /Hub · /, "and prints one block per hub, headed by its name");
});
