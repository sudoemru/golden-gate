import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { CARDS, OFFER_GAP_DAYS, USED_WINDOW_DAYS, cardFunnel, pickCard, usesBetween } from "./cards.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-cards-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const mcp = (tool: string) => ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: `mcp__opengate__${tool}`, payload: {} });
  const shell = (command: string, response = "") => ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command }, tool_response: response } });
  const mark = (eventType: string, card: string) => ledger.append({ agent: "opengate", sessionId: "s", eventType, payload: { card } });
  return { ledger, mcp, shell, mark, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("with nothing used, the first card speaks; each used capability steps aside", () => {
  const f = fixture();
  assert.equal(pickCard(f.ledger.database)?.id, "recall");
  f.mcp("recall");
  assert.equal(pickCard(f.ledger.database)?.id, "why");
  f.shell("cd ~/p && opengate why 12");
  assert.equal(pickCard(f.ledger.database)?.id, "history");
  f.cleanup();
});

test("a use is the verb at a command position — not help text, not a grep, not a quoted mention", () => {
  const f = fixture();
  f.shell("opengate help", "  opengate why \"…\"      the receipts a fact came from");
  f.shell("grep -n 'opengate why' README.md");
  f.shell("git commit -m 'document opengate why'");
  assert.equal(usesBetween(f.ledger.database, "0000").get("why"), 0);
  f.shell("echo x; opengate why 3");
  assert.equal(usesBetween(f.ledger.database, "0000").get("why"), 1);
  f.cleanup();
});

test("a card offered in the last week, or ever dismissed, stays quiet; the restore-point card needs a restore point", () => {
  const f = fixture();
  f.mark("CardOffered", "recall");
  assert.equal(pickCard(f.ledger.database)?.id, "why", "recall was just offered");
  for (const c of ["why", "history", "decide", "context"]) f.mark("CardDismissed", c);
  assert.equal(pickCard(f.ledger.database), null, "checkpoint has nothing to point at yet");
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", checkpoint: { id: "x", kind: "rm" } } });
  assert.equal(pickCard(f.ledger.database)?.id, "checkpoint");
  f.cleanup();
});

test("the funnel counts an offer as taken up when the capability is used within the window after it", () => {
  const f = fixture();
  f.mark("CardOffered", "why");
  f.mcp("why");
  const row = cardFunnel(f.ledger.database).find((r) => r.id === "why")!;
  assert.deepEqual({ offered: row.offered, adopted: row.adopted, used: row.used }, { offered: 1, adopted: 1, used: 1 });
  assert.equal(CARDS.length, cardFunnel(f.ledger.database).length);
  f.cleanup();
});

/** pickCard as it was before the lazy, early-exit version: one full usesBetween pass. */
function referencePick(db: Ledger["database"], now: number) {
  const iso = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const ev = (type: string, since: string) => (db.prepare("SELECT payload FROM events WHERE event_type = ? AND ts >= ?").all(type, since) as Array<{ payload: string }>)
    .map((r) => (JSON.parse(r.payload) as { card: string }).card);
  const dismissed = new Set(ev("CardDismissed", "0000"));
  const recent = new Set(ev("CardOffered", iso(OFFER_GAP_DAYS)));
  const used = usesBetween(db, iso(USED_WINDOW_DAYS));
  for (const card of CARDS) {
    if (dismissed.has(card.id) || recent.has(card.id) || (used.get(card.id) ?? 0) > 0) continue;
    if (card.onlyIf && !card.onlyIf(db, iso(OFFER_GAP_DAYS))) continue;
    return card.id;
  }
  return null;
}

test("pickCard picks exactly the card a full usesBetween pass would, over many mixes of use", () => {
  const verbs = ["recall", "why", "history", "decide", "context", "checkpoint"];
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 40; round++) {
    const f = fixture();
    for (const verb of verbs) {
      const how = rnd(4);
      if (how === 1 && verb !== "checkpoint") f.mcp(verb);
      if (how === 2) f.shell(`cd /p && opengate ${verb} x`);
      if (how === 3) f.shell(`grep 'opengate ${verb}' README.md`);   // not a use
    }
    f.shell("echo no opengate verb here");
    if (rnd(3) === 0) f.mark("CardOffered", verbs[rnd(verbs.length)]!);
    if (rnd(4) === 0) f.mark("CardDismissed", verbs[rnd(verbs.length)]!);
    const now = Date.now();
    assert.equal(pickCard(f.ledger.database, now)?.id ?? null, referencePick(f.ledger.database, now), `round ${round}`);
    f.cleanup();
  }
});
