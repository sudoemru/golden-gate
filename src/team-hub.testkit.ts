import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { FolderHub, type SyncHub } from "./sync-hub.ts";
import { decideLayered, loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { createInvite, createTeam, joinTeam, sync, type Ctx, type TeamRole } from "./team-hub.ts";

export type Person = { name: string; home: string; ledger: Ledger; ctx: Ctx };

export function world(makeHub?: (home: string) => SyncHub) {
  const root = mkdtempSync(join(tmpdir(), "og-teamhub-"));
  const hubDir = join(root, "hub");
  const people: Person[] = [];
  let clock = Date.parse("2026-11-02T10:00:00Z");
  const now = () => new Date(clock);
  const tick = (ms: number) => { clock += ms; };
  const mk = (name: string) => {
    const home = join(root, name);
    mkdirSync(home, { recursive: true });
    return { home, ledger: new Ledger(join(home, "ledger.db")) };
  };
  const hub = (home = root): SyncHub => (makeHub ? makeHub(home) : new FolderHub(hubDir));
  async function owner(name = "olga"): Promise<Person> {
    const { home, ledger } = mk(name);
    const ctx = await createTeam(home, ledger, { hub: `folder:${hubDir}`, name, hubImpl: hub(home), now });
    const p = { name, home, ledger, ctx };
    people.push(p);
    return p;
  }
  async function joinAs(o: Person, name: string, role: TeamRole): Promise<Person> {
    const { home, ledger } = mk(name);
    const code = createInvite(o.ctx, { role });
    const ctx = await joinTeam(home, ledger, code, { name, hubImpl: hub(home), now });
    const p = { name, home, ledger, ctx };
    people.push(p);
    await sync(o.ctx);
    await sync(ctx);
    return p;
  }
  return { root, hubDir, owner, join: joinAs, now, tick, mk, hub, cleanup: () => { for (const p of people) p.ledger.close(); rmTree(root); } };
}

export const hubText = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "utf8")).join("\n");
export const events = (p: Person, type: string) => p.ledger.ofTypeAfter(type, 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
export const POLICY = JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy-prod" }, action: "deny", reason: "no prod deploys" }] });
export const call = (p: Person, command: string, local?: object) => {
  if (local) writeFileSync(join(p.home, "policy.json"), JSON.stringify(local));
  const pol = loadPolicy({ home: p.home });
  return decideLayered(pol, null, "Bash", { command }, undefined, undefined, undefined, Date.now());
};

