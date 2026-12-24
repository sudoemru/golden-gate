/** `opengate team hub …` (ADR-028). Thin: every verb is a function of team-hub.ts. */
import { readFileSync, statSync } from "node:fs";
import { Ledger, opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { agentRefusal } from "./actor.ts";
import {
  answerApproval, createAcceptToken, createInviteOnHub, createTeam, joinTeam, loadState, openTeam, parseInvite, pendingAsks, publishPolicy, publishRules, readView, requestApproval, revokeMember,
  rulesSkipReason, rulesStatus, setOwnerApply, setRole, setRulesSkip, showRules, sync, transferOwnership, waitForApproval, withdrawRules, TEAM_ROLES, type Ctx, type QuorumConfig, type TeamRole,
} from "./team-hub.ts";
import { TEAM_RULES_MAX_BYTES, ownerAppliesRules, type RulesLang, type RulesPrecedence, type RulesTarget } from "./team-rules.ts";
import { rulesLangFromEnv } from "./working-rules.ts";
import { DEFAULT_HUB, hubHome, mapDir, unmapDir } from "./team-hub-map.ts";
import { bridgeAllHubs, hubForNamed, openHub, recordSync } from "./team-hubs.ts";
import { hubFromAddress } from "./sync-hub.ts";
import { bridge, type BridgeResult, type MirrorNotice } from "./team-bridge.ts";
import { notifyApproval } from "./approval-notify.ts";
import { telegramEnv } from "./approver-telegram.ts";
import { inboxLive } from "./telegram-inbox.ts";
import type { TeamRoute } from "./team-policy-layer.ts";

export const TEAM_HUB_USAGE = [
  "Usage: opengate team hub <verb>",
  "  create --hub <address> --name <me> [--device <label>]   start a team; you are the owner",
  "  invite [--role admin|member|viewer] [--ttl-hours N]         one-time signed invite code (owner)",
  "  join <code> --name <me> [--device <label>] [--hub <address>]",
  "  sync [--stats]                                          fetch, verify, decrypt, apply policy; owner admits joiners; mirrors asks you may answer into the local approvals (panel/Telegram/`opengate approve`) and sends your answers back",
  "  watch [--interval <sec>] [--once]                       sync in a loop (default 5s) so panel/Telegram answers reach the team quickly",
  "  transfer accept [--ttl-hours N]                         (successor) print a signed acceptance code to hand to the owner",
  "  transfer give <code> [--demote-to admin|member|viewer]      (owner) hand ownership over; your log freezes, the successor's signed log continues",
  "  status [--json]                                         members, devices, last sync, pending, approval latency",
  "  revoke <name|fingerprint> [--device <label>]            remove + re-key (owner)",
  "  role <name> <admin|member|viewer>                           (owner)",
  "  policy publish <file> [--quorum-default N] [--quorum <ruleId>=N]… [--route-all | --route-rule <id>… | --route-tool <T>…] [--route-local] [--on-unreachable deny|local]",
  "                                                          sign the next policy version (owner). A route sends matching `ask` rules to team approvers; default is team-only, fail-closed",
  "  policy show",
  "  rules publish <file.md> [--target user|project] [--precedence below-repo|above-repo] [--lang tr|en]   sign Claude/Codex working instructions (<=32 KB); each member's `sync` writes them into a marked block of ~/.claude/CLAUDE.md (+ ~/.codex/AGENTS.md if present), or, with project, of CLAUDE.md/AGENTS.md in a repo (owner)",
  "  rules show | status [--json] [--dir <repo>] | remove | skip on|off|status   the signed text and version · per-file applied version and sync state · withdraw (members' files come back as they were; remove is the owner's) · skip: this device takes no team rules into its files (your own terminal only) · owner-apply on|off|status: the OWNER's own device skips team rules by default; this opts in",
  "  sync --dir <repo>                                       also apply project-target team rules into that repository (remembered for later syncs)",
  "  ask --tool <T> --summary <text> [--rule <id>] [--wait <sec>]   ask the team's approvers",
  "  pending                                                 asks you can answer",
  "  approve <requestId> | deny <requestId>                  answer as approver/owner",
  "  api token | serve [--port N]                            (owner, your terminal) read-only loopback HTTP API: /v1/members /v1/policies /v1/approvals; bearer token in the keychain",
  "Several hubs in one home (one per client): add --hub-name <name> to ANY verb above to act on that hub; without it the implicit default hub is used, as before.",
  "  map <dir> --hub-name <name> | unmap <dir>               projects under <dir> also follow that hub's signed policy (an extra floor; unmapped = default hub only)",
  "  sync --all-hubs | watch --all-hubs [--interval <sec>] [--once]   every hub of this home in one pass: sync, mirror the asks you may answer (labelled [hub <name>] on the phone/panel), send your answers to the hub they came from",
  "All hubs on one screen: opengate team hubs list | status [--json] [--refresh] [--summary]   (read-only)",
].join("\n");

function parse(args: string[]): { pos: string[]; flags: Map<string, string[]> } {
  const pos: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const next = args[i + 1];
      const val = next === undefined || next.startsWith("--") ? "true" : (i++, next);
      flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), val]);
    } else pos.push(a);
  }
  return { pos, flags };
}

/** Phone notice for a mirrored team ask: Telegram with signed buttons when configured; otherwise the panel/CLI show it. */
function phoneNotify(ledger: Ledger): ((n: MirrorNotice) => Promise<unknown>) | undefined {
  const tg = telegramEnv();
  const timeout: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
  return tg.token && tg.chat ? (n: MirrorNotice) => notifyApproval(n, { env: tg, ledger, fetch: timeout, inboxLive: inboxLive() }) : undefined;
}
async function bridgeOnce(c: Ctx, ledger: Ledger): Promise<BridgeResult> {
  const notify = phoneNotify(ledger);
  return bridge(c, { ...(notify ? { notify } : {}) });
}

export async function runTeamHubCommand(args: string[]): Promise<number> {
  const { pos, flags } = parse(args);
  const f = (n: string): string | undefined => flags.get(n)?.at(-1);
  const verb = pos[0];
  const out = (s: string): void => console.log(redact(s));
  if (!verb) { console.log(TEAM_HUB_USAGE); return 1; }
  const realHome = opengateHome();
  // `--hub-name <name>`: one of several hubs in this home (team-hub-map.ts); without it, the implicit default hub, exactly as before.
  const hubName = f("hub-name");
  let home: string;
  try {
    if (flags.has("hub-name") && (hubName === undefined || hubName === "true")) throw new Error("--hub-name needs a name");
    home = hubHome(realHome, hubName);
  } catch (err) { console.error(redact(`opengate team hub: ${(err as Error).message}`)); return 1; }
  const ledger = new Ledger();
  const hubImpl = (address: string | undefined) => (hubName && hubName !== DEFAULT_HUB && address ? hubForNamed(address, realHome, home) : undefined);
  try {
    switch (verb) {
      case "create": {
        if (!f("hub") || !f("name")) throw new Error("team hub create needs --hub <address> and --name <me>");
        const c = await createTeam(home, ledger, { hub: f("hub")!, name: f("name")!, device: f("device"), hubImpl: hubImpl(f("hub")), ...(hubName ? { roster: false } : {}) });
        out(`Team ${c.cfg.teamId} created${hubName ? ` as hub '${hubName}'` : ""}; you are the owner (${c.id.fingerprint}).\nNext: opengate team hub invite --role admin${hubName ? ` --hub-name ${hubName}` : ""}`);
        return 0;
      }
      case "join": {
        if (!pos[1] || !f("name")) throw new Error("team hub join <code> --name <me>");
        const c = await joinTeam(home, ledger, pos[1], { name: f("name")!, device: f("device"), hub: f("hub"), hubImpl: hubImpl(f("hub") ?? parseInvite(pos[1]).h), ...(hubName ? { roster: false } : {}) });
        out(`Join request sent to ${c.cfg.ownerName}'s team ${c.cfg.teamId}. The owner's next \`team hub sync\` admits you; then run \`team hub sync\` here.`);
        return 0;
      }
      case "map": {
        if (!pos[1] || !hubName) throw new Error("team hub map <dir> --hub-name <name>");
        const d = mapDir(realHome, pos[1], hubName);
        ledger.append({ agent: "opengate", sessionId: "team-hub", eventType: "TeamHubMapped", payload: { dir: d, hub: hubName } });
        out(`${d} (and below) now follows hub '${hubName}': its signed policy is applied there as an extra floor. Other directories are unchanged.`);
        return 0;
      }
      case "unmap": {
        if (!pos[1]) throw new Error("team hub unmap <dir>");
        const r = unmapDir(realHome, pos[1]);
        ledger.append({ agent: "opengate", sessionId: "team-hub", eventType: "TeamHubUnmapped", payload: { dir: r.dir, hub: r.was } });
        out(`${r.dir} no longer follows hub '${r.was}'.`);
        return 0;
      }
    }
    if ((verb === "sync" || verb === "watch") && flags.has("all-hubs")) {
      // Every hub of this home in one pass: sync, mirror the asks I may answer (labelled with the hub name), forward my answers.
      if (hubName) throw new Error("--all-hubs and --hub-name exclude each other");
      const every = Math.max(1, Number(f("interval") ?? 5)) * 1000;
      for (;;) {
        const b = await bridgeAllHubs(realHome, ledger, { sync: true, ...(phoneNotify(ledger) ? { notify: phoneNotify(ledger)! } : {}) });
        if (b.mirrored || b.forwarded || b.settled || verb === "sync") out(`${verb === "watch" ? `${new Date().toISOString()} ` : ""}team approvals (all hubs): mirrored ${b.mirrored}, forwarded ${b.forwarded}, settled ${b.settled}`);
        for (const e of b.errors) console.error(redact(`hub ${e}`));
        if (verb === "sync" || flags.has("once")) return b.errors.length ? 1 : 0;
        await new Promise((res) => setTimeout(res, every));
      }
    }
    const c = hubName ? openHub(realHome, hubName, ledger) : openTeam(home, ledger);
    switch (verb) {
      case "invite": {
        const role = (f("role") ?? "member") as TeamRole;
        if (!TEAM_ROLES.includes(role)) throw new Error("role must be admin, member or viewer (approver = admin)");
        console.log(await createInviteOnHub(c, { role, ttlHours: f("ttl-hours") ? Number(f("ttl-hours")) : undefined }));
        console.error("Send this code over a channel you trust (it carries a one-time key). Valid once, 48h by default.");
        return 0;
      }
      case "watch": {
        const every = Math.max(1, Number(f("interval") ?? 5)) * 1000;
        for (;;) {
          try { const r = await sync(c); recordSync(realHome, hubName ?? DEFAULT_HUB, { ok: true, at: new Date().toISOString() }); const b = await bridgeOnce(c, ledger); if (b.mirrored || b.forwarded || b.settled || r.admitted.length) out(`${new Date().toISOString()} mirrored ${b.mirrored} forwarded ${b.forwarded} settled ${b.settled}`); } catch (e) { recordSync(realHome, hubName ?? DEFAULT_HUB, { ok: false, at: new Date().toISOString(), error: (e as Error).message }); console.error(redact(`watch: ${(e as Error).message}`)); }
          if (flags.has("once")) return 0;
          await new Promise((res) => setTimeout(res, every));
        }
      }
      case "transfer": {
        if (pos[1] === "accept") { console.log(await createAcceptToken(c, { ttlHours: f("ttl-hours") ? Number(f("ttl-hours")) : undefined })); console.error("Give this code to the current owner over a channel you trust."); return 0; }
        if (pos[1] === "give") {
          if (!pos[2]) throw new Error("team hub transfer give <code>");
          const r = await transferOwnership(c, pos[2], { demoteTo: (f("demote-to") ?? "approver") as TeamRole });
          out(`ownership handed to ${r.to} (log seq ${r.seq}). Your owner log is frozen; ${r.to}'s next sync makes them the owner on their device, every other member adopts it on theirs.`);
          return 0;
        }
        throw new Error("team hub transfer accept | give <code>");
      }
      case "sync": {
        let r: Awaited<ReturnType<typeof sync>>;
        try { r = await sync(c, { stats: flags.has("stats"), ...(f("dir") ? { dir: f("dir")! } : {}) }); } catch (e) { recordSync(realHome, hubName ?? DEFAULT_HUB, { ok: false, at: new Date().toISOString(), error: (e as Error).message }); throw e; }
        recordSync(realHome, hubName ?? DEFAULT_HUB, { ok: true, at: new Date().toISOString() });
        const b = await bridgeOnce(c, ledger);
        if (b.mirrored || b.forwarded || b.settled) out(`team approvals: mirrored ${b.mirrored} (answer in the panel, Telegram or \`opengate approve\`), forwarded ${b.forwarded}, settled ${b.settled}`);
        for (const e of b.errors) out(`approval note: ${e}`);
        out(`members ${r.members}, epoch ${r.epoch}, keys ${r.keysHeld.join(",") || "none"}${r.admitted.length ? `, admitted ${r.admitted.join(",")}` : ""}${r.policyApplied ? `, policy v${r.policyApplied.version} applied (loosened ${r.policyApplied.loosened.length}, tightened ${r.policyApplied.tightened.length})` : ""}${r.pendingJoin ? " — waiting for the owner to admit you" : ""}`);
        if (Object.keys(r.refused).length) out(`refused records: ${JSON.stringify(r.refused)}`);
        if (r.rules) {
          for (const x of r.rules.files) {
            if (x.action === "added" || x.action === "updated") out(`team rules v${r.rules.version} applied: ${x.file}`);
            else if (x.action === "restored") out(`WARNING: team rules block in ${x.file} had been edited locally; restored to v${r.rules.version}`);
            else if (x.action === "removed") out(`team rules removed: ${x.file}`);
            else if (x.action === "failed") out(`WARNING: team rules not applied to ${x.file}: ${x.detail ?? "failed"}`);
          }
          if (r.rules.pendingProject) out("team rules v" + r.rules.version + " are for projects: run `opengate team hub sync --dir <repo>` in each repository");
          if (r.rules.refused === "rollback") out("WARNING: the hub shows an older team-rules version than this device already applied; refused (nothing changed)");
        }
        if (r.refused["bad-rules"]) out("WARNING: a team-rules record failed its owner signature or version check and was NOT applied");
        for (const g of r.gaps) out(`WARNING: ${g}`);
        return 0;
      }
      case "api": {
        // The Owner API (owner-api.ts): read-only, loopback, token in the OS keychain. The owner's terminal only.
        const refusal = agentRefusal("`team hub api` (it mints or serves the owner's read-only token)");
        if (refusal) { console.error(refusal); return 2; }
        const o = await import("./owner-api.ts");
        if (pos[1] === "token") {
          const token = o.provisionOwnerToken();
          out(`Stored in the keychain as '${o.OWNER_API_SECRET}' (replaces any earlier token). Shown once — give it to your own tooling as 'Authorization: Bearer <token>':\n${token}`);
          return 0;
        }
        if (pos[1] === "serve") {
          const token = o.readOwnerToken();
          if (!token) throw new Error("no Owner API token in the keychain — run `opengate team hub api token` first");
          const port = f("port") ? Number(f("port")) : o.OWNER_API_PORT;
          const h = await o.serveOwnerApi({ port, token, view: o.ownerView(c), ledger });
          out(`Owner API (read-only) on ${h.url} — GET /v1/ping /v1/members /v1/policies /v1/approvals /v1/roles. Ctrl-C to stop.`);
          await new Promise<void>((done) => { process.once("SIGINT", () => done()); process.once("SIGTERM", () => done()); });
          await h.close();
          return 0;
        }
        throw new Error("team hub api token | serve [--port N]");
      }
      case "status": {
        const v = readView(home);
        if (!v) { out("No synced view yet — run `opengate team hub sync`."); return 1; }
        if (flags.has("json")) { out(JSON.stringify(v, null, 2)); return 0; }
        const m = v.members as Array<{ name: string; device: string; role: string; lastSeen: string | null; policyVersion: number; me: boolean }>;
        out(`team ${(v.team as { id: string }).id} · epoch ${(v.team as { epoch: number }).epoch} · policy v${(v.policy as { version: number }).version}`);
        for (const x of m) out(`  ${x.me ? "*" : " "} ${x.name.padEnd(14)} ${x.device.padEnd(10)} ${x.role.padEnd(9)} last seen ${x.lastSeen ?? "—"}  policy v${x.policyVersion}`);
        const a = v.approvals as { total: number; approved: number; denied: number; latency: { n: number; p50Ms: number | null; p90Ms: number | null } };
        out(`approvals: ${a.total} asked, ${a.approved} approved, ${a.denied} denied; latency p50 ${a.latency.p50Ms ?? "—"} ms, p90 ${a.latency.p90Ms ?? "—"} ms (n=${a.latency.n})`);
        out(`pending: ${(v.pending as unknown[]).length}`);
        return 0;
      }
      case "revoke": {
        if (!pos[1]) throw new Error("team hub revoke <name|fingerprint>");
        const r = await revokeMember(c, pos[1], f("device"));
        out(`revoked ${r.name} (${r.device}); new key epoch ${r.epoch} wrapped to the remaining members; records after seq ${r.upTo} from that key are refused.`);
        return 0;
      }
      case "role": {
        if (!pos[1] || !pos[2]) throw new Error("team hub role <name> <admin|member|viewer>");
        await setRole(c, pos[1], pos[2] as TeamRole);
        out(`${pos[1]} is now ${pos[2]}`);
        return 0;
      }
      case "policy": {
        if (pos[1] === "publish") {
          if (!pos[2]) throw new Error("team hub policy publish <file>");
          const q: QuorumConfig = {};
          if (f("quorum-default")) q.default = Number(f("quorum-default"));
          for (const kv of flags.get("quorum") ?? []) { const [k, n] = kv.split("="); if (!k || !n) throw new Error("--quorum <ruleId>=N"); (q.rules ??= {})[k] = Number(n); }
          const route: TeamRoute = {};
          if (flags.has("route-all")) route.all = true;
          const rr = (flags.get("route-rule") ?? []).filter((x) => x !== "true"), rt = (flags.get("route-tool") ?? []).filter((x) => x !== "true");
          if (rr.length) route.rules = rr;
          if (rt.length) route.tools = rt;
          if (flags.has("route-local")) route.local = true;
          if (f("on-unreachable")) route.unreachable = f("on-unreachable") as "deny" | "local";
          const routed = route.all || route.rules || route.tools;
          const r = await publishPolicy(c, readFileSync(pos[2], "utf8"), q.default !== undefined || q.rules ? q : undefined, routed ? route : undefined);
          out(`team policy v${r.version} signed and published.${r.loosened.length ? `\nLOOSENED: ${r.loosened.join("; ")}` : ""}${r.tightened.length ? `\ntightened: ${r.tightened.join("; ")}` : ""}`);
          return 0;
        }
        const st = await loadState(c);
        out(st.policy ? `v${st.policy.version} ${st.policy.hash.slice(0, 12)}\n${JSON.stringify(st.policy.body.policy, null, 2)}\nquorum: ${JSON.stringify(st.policy.body.quorum ?? { default: 1 })}` : "no team policy published yet");
        return 0;
      }
      case "rules": {
        const sub = pos[1];
        if (sub === "publish") {
          if (!pos[2]) throw new Error("team hub rules publish <file.md> [--target user|project] [--precedence below-repo|above-repo] [--lang tr|en]");
          if (statSync(pos[2]).size > TEAM_RULES_MAX_BYTES * 4) throw new Error(`rules text is too large (max ${TEAM_RULES_MAX_BYTES / 1024} KB)`);
          const r = await publishRules(c, { text: readFileSync(pos[2], "utf8"), target: (f("target") ?? "user") as RulesTarget, precedence: (f("precedence") ?? "below-repo") as RulesPrecedence, lang: (f("lang") ?? rulesLangFromEnv()) as RulesLang });
          out(`team rules v${r.version} signed and published (${r.bytes} bytes, sha256 ${r.sha256.slice(0, 12)}). Members apply them on their next \`team hub sync\`.${f("precedence") === "above-repo" ? "\nabove-repo: these rules take precedence over each repository's own CLAUDE.md/AGENTS.md (a safety/approval gate is still never overridden)." : ""}`);
          return 0;
        }
        if (sub === "remove") {
          const r = await withdrawRules(c);
          out(`team rules withdrawn (v${r.version}). Members take the block out on their next \`team hub sync\`; their files come back as they were.`);
          return 0;
        }
        if (sub === "show") {
          const s = await showRules(c);
          if (!s) { out("no team rules published yet"); return 0; }
          out(`v${s.version}${s.withdrawn ? " (withdrawn)" : ""} signed by ${s.signer} at ${s.signedAt} · sha256 ${s.sha256.slice(0, 12)} · target ${s.target} · ${s.precedence} · ${s.lang}${s.withdrawn ? "" : `\n---\n${s.text.replace(/\s+$/, "")}`}`);
          return 0;
        }
        if (sub === "status") {
          const s = await rulesStatus(c, { dir: f("dir") });
          if (flags.has("json")) { out(JSON.stringify(s, null, 2)); return 0; }
          out(`team rules: hub v${s.hubVersion}, this device v${s.version}${s.withdrawn ? " (withdrawn)" : ""}${s.skipped ? (s.skipReason === "owner-default" ? " · SKIPPED on this owner device (default; rules owner-apply on to take them)" : " · SKIPPED on this device (rules skip off to resume)") : ""}${s.signer ? ` · signer ${s.signer}` : ""}${s.sha256 ? ` · sha256 ${s.sha256.slice(0, 12)}` : ""}${s.target ? ` · target ${s.target}, ${s.precedence}` : ""}`);
          for (const x of s.files) out(`  ${x.inSync ? "in sync " : "NOT in sync"}  v${x.appliedVersion ?? "—"}  ${x.file}`);
          if (!s.files.length) out(s.pendingProject ? "  project rules: run `opengate team hub sync --dir <repo>` once per repository" : "  no files");
          return 0;
        }
        if (sub === "skip") {
          const how = pos[2];
          if (how === "on" || how === "off") {
            const refusal = agentRefusal("`team hub rules skip` (it decides which instructions land in this device's agent files)");
            if (refusal) { console.error(refusal); return 2; }
            const r = setRulesSkip(c, how === "on");
            out(r.changed ? (r.skipped ? "this device now skips team rules: its files lose the team block on the next `team hub sync` (and stay as they were otherwise). Undo with `team hub rules skip off`." : "this device takes team rules again from the next `team hub sync`.") : `already ${r.skipped ? "skipping" : "taking"} team rules; nothing changed`);
            return 0;
          }
          if (how !== undefined && how !== "status") throw new Error("team hub rules skip on | off | status");
          const why = rulesSkipReason(c);
          out(why === "device" ? "this device skips team rules" : why === "owner-default" ? "this device skips team rules (owner's own device: default; `team hub rules owner-apply on` to take them)" : "this device takes team rules");
          return 0;
        }
        if (sub === "owner-apply") {
          const how = pos[2];
          if (how === "on" || how === "off") {
            const refusal = agentRefusal("`team hub rules owner-apply` (it decides which instructions land in this device's agent files)");
            if (refusal) { console.error(refusal); return 2; }
            const r = setOwnerApply(c, how === "on");
            out(r.changed ? (r.ownerApplies ? "this owner device now takes its own team rules from the next `team hub sync` (a `rules skip on` still wins). Undo with `team hub rules owner-apply off`." : "this owner device skips team rules again: the block comes out on the next `team hub sync`.") : `already ${r.ownerApplies ? "taking" : "skipping"} team rules on the owner device; nothing changed`);
            return 0;
          }
          if (how !== undefined && how !== "status") throw new Error("team hub rules owner-apply on | off | status");
          out(ownerAppliesRules(c.home) ? "owner device takes its own team rules" : "owner device skips its own team rules (default)");
          return 0;
        }
        throw new Error("team hub rules publish <file.md> | show | status [--json] | remove | skip on|off|status | owner-apply on|off|status");
      }
      case "ask": {
        if (!f("tool") || !f("summary")) throw new Error("team hub ask --tool <T> --summary <text>");
        const { requestId, needed } = await requestApproval(c, { toolName: f("tool")!, summary: f("summary")!, ruleId: f("rule") });
        out(`asked (need ${needed}): ${requestId}`);
        if (f("wait")) {
          const r = await waitForApproval(c, requestId, { timeoutMs: Number(f("wait")) * 1000 });
          out(`${r.state}${r.approvals.length ? ` by ${r.approvals.join(", ")}` : ""}${r.deniedBy ? ` (denied by ${r.deniedBy})` : ""}`);
          return r.state === "approved" ? 0 : 2;
        }
        return 0;
      }
      case "pending": {
        const rows = pendingAsks(await loadState(c), c.id.fingerprint, Date.now()).filter((a) => !a.mine);
        out(rows.length ? rows.map((a) => `${a.requestId}  ${a.requester.name} · ${a.toolName} · ${a.summary.slice(0, 100)} · ${a.have}/${a.needed}${a.answered ? " (you answered)" : ""}`).join("\n") : "nothing pending");
        return 0;
      }
      case "approve":
      case "deny": {
        if (!pos[1]) throw new Error(`team hub ${verb} <requestId>`);
        const r = await answerApproval(c, pos[1], verb === "approve");
        out(`${verb === "approve" ? "approved" : "denied"} — ask is now ${r.state} (${r.approvals.length}/${r.needed})`);
        return 0;
      }
      default:
        console.log(TEAM_HUB_USAGE);
        return 1;
    }
  } catch (err) {
    console.error(redact(`opengate team hub: ${(err as Error).message}`));
    return 1;
  } finally {
    ledger.close();
  }
}
