/**
 * The panel's few writes — operator decision 24.09.2026: safe, receipted
 * actions from the window, never a console.
 *
 * Every action goes through the same store function the CLI uses, so the rules
 * the CLI enforces (a superseded fact cannot be superseded again, a correction
 * cites the fact it replaces, a decision keeps its reason) hold here too. Every
 * action also leaves a `PanelAction` event: the ledger records that the panel,
 * not an agent, did it. Nothing here deletes, and nothing touches the gate's
 * policy or the chain.
 *
 * What is NOT here, deliberately: approving a gate "ask" from the page. That
 * needs a pending-approval model and a threat-model change (PRODUCT.md).
 */
import type { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore, decisionContent, isKind } from "./notes.ts";
import { RuleStore } from "./rules.ts";
import { TaskStore } from "./tasks.ts";
import { correctFact, supersedeFact, type Who } from "./fact-ops.ts";
import { redact } from "./redact.ts";
import { decideApproval } from "./approver-panel.ts";
import { opengateHome } from "./ledger.ts";
import { mirrorOne } from "./team-bridge.ts";
import { loadConfig, readView, teamNonce } from "./team-hub.ts";
import { DEFAULT_HUB, HUB_NAME_RE, hubHome } from "./team-hub-map.ts";
import { ForgeStore, forgeTargets } from "./forge.ts";

export const ACTIONS = ["todo.close", "fact.correct", "fact.supersede", "rule.promote", "rule.demote", "note.add", "decide", "approval.decide", "team.decide", "forge.accept", "forge.reject"] as const;
export type ActionName = (typeof ACTIONS)[number];
export type ActionResult = { status: number; body: { ok: boolean; message: string; id?: number } };

const MAX_TEXT = 2000;
/** An edited SKILL.md is longer than a note; still well under the 32 KB body cap. */
const MAX_SKILL_TEXT = 16_000;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() && v.length <= MAX_TEXT ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
const bad = (message: string): ActionResult => ({ status: 400, body: { ok: false, message } });

export function runAction(ledger: Ledger, body: unknown): ActionResult {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const op = String(b.op ?? "");
  if (!(ACTIONS as readonly string[]).includes(op)) return bad(`unknown action '${op.slice(0, 40)}'`);
  const who = (because?: string | null): Who => ({ agent: "panel", sessionId: "panel", cwd: process.cwd(), ...(because ? { because } : {}) });
  const store = new MemoryStore(ledger);
  let result: ActionResult;

  switch (op as ActionName) {
    case "todo.close": {
      const id = int(b.id);
      if (!id) return bad("id must be a todo number");
      result = new TaskStore(ledger).close(id)
        ? { status: 200, body: { ok: true, message: `Closed todo #${id}.`, id } }
        : { status: 404, body: { ok: false, message: `No open todo #${id}.` } };
      break;
    }
    case "fact.correct": {
      const id = int(b.id), statement = text(b.statement);
      if (!id || !statement) return bad("a fact id and the corrected statement are both needed");
      const r = correctFact(ledger, store, id, statement, who(text(b.because)));
      result = r.ok
        ? { status: 200, body: { ok: true, message: `Fact #${id} corrected — the new fact #${r.newId} cites the old one's receipts.`, id: r.newId } }
        : { status: 409, body: { ok: false, message: r.why } };
      break;
    }
    case "fact.supersede": {
      const oldId = int(b.oldId), newId = int(b.newId);
      if (!oldId || !newId) return bad("both fact ids are needed: the one to retire and the one that replaces it");
      const r = supersedeFact(ledger, store, oldId, newId, who(text(b.because)));
      result = r.ok
        ? { status: 200, body: { ok: true, message: `Fact #${oldId} retired in favour of #${newId}.`, id: newId } }
        : { status: 409, body: { ok: false, message: r.why } };
      break;
    }
    case "rule.promote": {
      const id = int(b.id);
      if (!id) return bad("id must be a fact number");
      try {
        new RuleStore(ledger).promote(id, text(b.note));
        result = { status: 200, body: { ok: true, message: `Fact #${id} is now a golden rule — recall shows it first.`, id } };
      } catch (err) {
        result = { status: 409, body: { ok: false, message: String(err instanceof Error ? err.message : err) } };
      }
      break;
    }
    case "rule.demote": {
      const id = int(b.id);
      if (!id) return bad("id must be a fact number");
      result = new RuleStore(ledger).demote(id)
        ? { status: 200, body: { ok: true, message: `Fact #${id} is no longer a golden rule.`, id } }
        : { status: 404, body: { ok: false, message: `Fact #${id} was not a golden rule.` } };
      break;
    }
    case "note.add": {
      const kind = String(b.kind ?? "");
      const content = text(b.content);
      if (!isKind(kind) || kind === "decision") return bad("kind must be friction, bug, improvement, idea or praise");
      if (!content) return bad("the note is empty");
      const n = new NoteStore(ledger).add({ kind, content, sessionId: "panel" });
      result = { status: 200, body: { ok: true, message: `Noted (#${n.id}, ${kind}).`, id: n.id } };
      break;
    }
    case "approval.decide": {
      const nonce = typeof b.nonce === "string" && /^[0-9a-f]{8,64}$/.test(b.nonce) ? b.nonce : null;
      const decision = b.decision === "approve" || b.decision === "deny" ? b.decision : null;
      if (!nonce || !decision) return bad("a request id and approve or deny are needed");
      const r = decideApproval(ledger, nonce, decision);
      result = { status: r.ok ? 200 : 409, body: { ok: r.ok, message: r.message } };
      break;
    }
    case "team.decide": {
      // A team approval from the Team card. The click is recorded exactly like any other panel answer (same token/origin
      // protections as every write here); `opengate team hub sync|watch` signs it and sends it to the hub.
      const requestId = typeof b.requestId === "string" && /^[0-9a-f-]{8,64}$/.test(b.requestId) ? b.requestId : null;
      const decision = b.decision === "approve" || b.decision === "deny" ? b.decision : null;
      if (!requestId || !decision) return bad("a team request id and approve or deny are needed");
      const home = opengateHome();
      // `hub`: one of several named hubs (team-hub-map.ts); absent = the default hub, exactly as before.
      const hubName = typeof b.hub === "string" && b.hub !== "" && b.hub !== DEFAULT_HUB ? b.hub : undefined;
      if (hubName !== undefined && !HUB_NAME_RE.test(hubName)) return bad("that is not a hub name");
      const hh = hubHome(home, hubName);
      const cfg = loadConfig(hh);
      const view = readView(hh) as { pending?: Array<{ requestId: string; canAnswer?: boolean; requester: string; toolName: string; summary: string; needed: number; have: number; ts?: string; ttlSec?: number; ageSec?: number }> } | null;
      const ask = cfg ? view?.pending?.find((p) => p.requestId === requestId && p.canAnswer === true) : undefined;
      if (!cfg || !ask || !ask.ts || !ask.ttlSec) return { status: 409, body: { ok: false, message: "That team ask is not waiting for you here — sync first, or it was answered or ran out." } };
      mirrorOne(ledger, { cfg }, { requestId, requester: { name: ask.requester, fp: "" }, toolName: ask.toolName, summary: ask.summary, cwd: "", ruleId: "", ts: ask.ts, ttlSec: ask.ttlSec, hash: "", needed: ask.needed, have: ask.have, ageSec: ask.ageSec ?? 0, mine: false, answered: false }, hubName);
      const r = decideApproval(ledger, teamNonce(cfg.teamId, requestId), decision);
      result = { status: r.ok ? 200 : 409, body: { ok: r.ok, message: r.ok ? `${decision === "approve" ? "Approved" : "Denied"} for the team${hubName ? ` (hub ${hubName})` : ""}: ${ask.toolName}. It goes to the hub on the next team sync.` : r.message } };
      break;
    }
    case "forge.accept": {
      // The operator's click is the promotion — the same store call as the CLI,
      // so the one-owner refusals hold here too. An edited draft may come along.
      const id = int(b.id);
      if (!id) return bad("id must be a forge proposal number");
      const markdown = typeof b.markdown === "string" && b.markdown.trim() && b.markdown.length <= MAX_SKILL_TEXT ? b.markdown : null;
      if (b.markdown != null && markdown == null) return bad(`the edited skill must be text up to ${MAX_SKILL_TEXT} characters`);
      try {
        const p = new ForgeStore(ledger).accept(id, { targets: forgeTargets(), editedMarkdown: markdown, who: { sessionId: "panel", agent: "panel", cwd: process.cwd() } });
        result = { status: 200, body: { ok: true, message: `Skill '${p.name}' accepted and written — its use is measured from now on.`, id } };
      } catch (err) {
        result = { status: 409, body: { ok: false, message: redact(String(err instanceof Error ? err.message : err)) } };
      }
      break;
    }
    case "forge.reject": {
      const id = int(b.id), because = text(b.because);
      if (!id || !because) return bad("a rejection needs the proposal id and the reason — the reason stops it being argued again");
      try {
        new ForgeStore(ledger).reject(id, because, { sessionId: "panel", agent: "panel", cwd: process.cwd() });
        result = { status: 200, body: { ok: true, message: `Proposal #${id} rejected; it will not be proposed again.`, id } };
      } catch (err) {
        result = { status: 409, body: { ok: false, message: redact(String(err instanceof Error ? err.message : err)) } };
      }
      break;
    }
    case "decide": {
      const what = text(b.what), because = text(b.because);
      if (!what || !because) return bad("a decision needs what was decided and why — the reason is the point");
      const n = new NoteStore(ledger).add({ kind: "decision", content: decisionContent(what, because), sessionId: "panel" });
      result = { status: 200, body: { ok: true, message: `Decided (#${n.id}).`, id: n.id } };
      break;
    }
  }

  // The receipt: the panel did this, with these arguments (redacted, capped).
  if (result.body.ok) {
    try {
      const args: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(b)) if (k !== "op") args[k] = typeof v === "string" ? redact(v).slice(0, 300) : v;
      ledger.append({ agent: "panel", sessionId: "panel", eventType: "PanelAction", cwd: process.cwd(), payload: { op, args, result: result.body.message } });
    } catch { /* the action stands; its own store already recorded it */ }
  }
  return result;
}
