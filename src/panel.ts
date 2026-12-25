/**
 * The local panel: what a terminal cannot show.
 *
 * A report you scroll past is a report you stop reading, and the one thing the
 * CLI genuinely cannot do is let you FOLLOW a fact to the events behind it.
 * `opengate why` prints a receipt; the panel lets you click one. That drill-down
 * is the product's whole claim made visible, so it is the centre of this page
 * rather than a tab on it.
 *
 * Deliberately read-only (F4 plan: "read + approve", and approval waits for the
 * approver that does not exist yet). No editing, no settings UI — the plan names
 * scope creep as this component's main risk and the answer is to ship a window,
 * not a console.
 *
 * ZERO DEPENDENCIES, which shapes everything: node:http, one self-contained HTML
 * string, no framework, no build step, no CDN, no fonts. The page is ~9 KB and
 * fetches JSON from the same origin.
 *
 * TWO SECURITY DECISIONS, both because the ledger holds the operator's real work:
 *
 *  - It binds 127.0.0.1 ONLY. Never 0.0.0.0, never a --host flag. A ledger on
 *    the network is a different product with a different threat model.
 *  - Every request carries a per-run token. Localhost is not a boundary: any
 *    process on this machine can reach an open port, while the ledger file
 *    itself is 0600. Without a token the panel would be a hole in that.
 *
 * And every string that reaches the page passes redact(), the same as any other
 * output — the panel is not an exception to rule 4 just because it is local.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Ledger, opengateHome, type LedgerEvent } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { RuleStore } from "./rules.ts";
import { redact, redactValue } from "./redact.ts";
import { teamStatus } from "./team.ts";
import { readView } from "./team-hub.ts";
import { hubHome, namedHubs } from "./team-hub-map.ts";
import { ForgeStore, afterAcceptance, census, forgeTargets } from "./forge.ts";
import { factHistory, fileHistory } from "./history.ts";
import { gateReport } from "./gate-report.ts";
import { datasetStats } from "./dataset.ts";
import { summarize } from "./hook.ts";
import { effectiveCwd } from "./scope.ts";
import { events as eventLog, factList, live, overview, parseRange, runs, trace, work } from "./panel-data.ts";
import { panelConnectorsView } from "./connectors.ts";
import { DocStore, citationsFor, lineDiff, splitParagraphs } from "./docs.ts";
import { runAction } from "./panel-actions.ts";
import { markPresence, pendingApprovals, recentDecisions } from "./approver-panel.ts";
import { panelPage } from "./panel-page.ts";
import { recentPublicServe } from "./serve.ts";
import { replayView, statusView, supersededView, MAX_POLICY_BYTES } from "./panel-v2.ts";
import { vaultList, vaultStatus } from "./vault.ts";

export const DEFAULT_PORT = 4711;

/** Rows per view. The panel is a window, not an export. */
const LIMIT = 200;

export const newToken = (): string => randomBytes(24).toString("hex");

/** Constant-time compare, so the token cannot be guessed a character at a time. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export type Payload = { status: number; body: unknown };

/** A fact with the events that produced it, and whether they still hold. */
function facts(ledger: Ledger, scope?: string): Payload {
  const store = new MemoryStore(ledger);
  const golden = new RuleStore(ledger).goldenIds(scope);
  const current = store.current(scope);
  const ids = [...new Set(current.flatMap((m) => [m.validFromEvent, ...(m.invalidatedByEvent === null ? [] : [m.invalidatedByEvent])]))];
  const stamps = new Map(ledger.getMany(ids).map((event) => [event.id, event.ts]));
  const rows = current.slice(0, LIMIT).map((m) => ({
    id: m.id,
    kind: m.kind,
    content: redact(m.content),
    scope: m.scope,
    confidence: m.confidence,
    createdAt: m.createdAt,
    knownAt: m.createdAt,
    validFrom: { event: m.validFromEvent, ts: stamps.get(m.validFromEvent) ?? "" },
    invalidatedBy: m.invalidatedByEvent === null ? null : { event: m.invalidatedByEvent, ts: stamps.get(m.invalidatedByEvent) ?? "" },
    golden: golden.has(m.id),
    sources: store.sourcesOf(m.id).length,
  }));
  return { status: 200, body: { facts: rows, total: current.length } };
}

/** The receipts behind one fact: the actual events, as recorded. */
function receipts(ledger: Ledger, id: number): Payload {
  const store = new MemoryStore(ledger);
  const memory = store.get(id);
  if (!memory) return { status: 404, body: { error: `no fact #${id}` } };
  const wanted = new Set(store.sourcesOf(id));
  const events = ledger.scanAll().filter((e) => wanted.has(e.id));
  // Additive (K1.3): a fact `cite`d to a document paragraph carries that
  // paragraph alongside its ordinary ledger receipts — the same thing
  // `opengate why` prints, here as data for the drill-down panel.
  const citations = citationsFor(ledger.database, id);
  const boundaries = new Map(ledger.getMany([memory.validFromEvent, ...(memory.invalidatedByEvent === null ? [] : [memory.invalidatedByEvent])]).map((event) => [event.id, event]));
  const validFrom = boundaries.get(memory.validFromEvent);
  const invalidatedBy = memory.invalidatedByEvent === null ? null : boundaries.get(memory.invalidatedByEvent);
  return {
    status: 200,
    body: {
      fact: { id: memory.id, content: redact(memory.content), kind: memory.kind, scope: memory.scope,
        confidence: memory.confidence, createdAt: memory.createdAt, supersededBy: memory.supersededBy,
        knownAt: memory.createdAt,
        validFrom: { event: memory.validFromEvent, ts: validFrom?.ts ?? "" },
        invalidatedBy: invalidatedBy ? { event: invalidatedBy.id, ts: invalidatedBy.ts } : null,
        golden: new RuleStore(ledger).goldenIds().has(memory.id) },
      events: events.map((e) => ({
        id: e.id,
        ts: e.ts,
        agent: e.agent,
        session: e.sessionId.slice(0, 8),
        tool: e.toolName,
        cwd: effectiveCwd(e),
        summary: redact(summarize(e.eventType, e.toolName, e.payload)),
      })),
      citations,
    },
  };
}

/** Documents, newest-registered first — the panel's "Docs" list. */
function docs(ledger: Ledger, scope?: string): Payload {
  const rows = new DocStore(ledger).list({ scope, limit: LIMIT }).map((d) => ({
    id: d.id, path: redact(d.path), title: d.title == null ? null : redact(d.title), scope: d.scope,
    revisions: d.revisions, latestRev: d.latest?.rev ?? null, bytes: d.latest?.bytes ?? null, createdAt: d.createdAt,
  }));
  return { status: 200, body: { docs: rows } };
}

/** One document: numbered paragraphs of a revision (latest by default), plus every revision. */
function doc(ledger: Ledger, id: number, revParam: string | null): Payload {
  const store = new DocStore(ledger);
  const d = store.get(id);
  if (!d) return { status: 404, body: { error: `no doc #${id}` } };
  const revNum = revParam == null ? null : Number(revParam);
  if (revParam != null && !Number.isInteger(revNum)) return { status: 400, body: { error: "rev must be an integer" } };
  const revision = store.revision(id, revNum);
  if (!revision) return { status: 404, body: { error: `no such revision for doc #${id}` } };
  const content = store.content(id, revision.rev) ?? "";
  const revisions = store.revisions(id);
  return {
    status: 200,
    body: {
      doc: { id: d.id, path: redact(d.path), title: d.title == null ? null : redact(d.title), scope: d.scope, createdAt: d.createdAt },
      revision,
      paragraphs: splitParagraphs(content).map((p) => redact(p)),
      revisions,
    },
  };
}

/** A line diff between two revisions of one document. */
function docDiff(ledger: Ledger, id: number, a: number, b: number): Payload {
  const store = new DocStore(ledger);
  const contentA = store.content(id, a);
  const contentB = store.content(id, b);
  if (contentA == null || contentB == null) return { status: 404, body: { error: `no such revision pair for doc #${id}: ${a}, ${b}` } };
  return { status: 200, body: { ops: lineDiff(contentA, contentB).map((op) => ({ kind: op.kind, line: redact(op.line) })) } };
}

/** Sessions newest first: how much happened, and what came out of it. */
function timeline(ledger: Ledger): Payload {
  const all = ledger.scanAll();
  const notes = new NoteStore(ledger).all(LIMIT);
  const bySession = new Map<string, { events: number; first: string; last: string; gate: number; agents: Set<string> }>();
  for (const e of all) {
    const s = bySession.get(e.sessionId) ?? { events: 0, first: e.ts, last: e.ts, gate: 0, agents: new Set<string>() };
    s.events++;
    s.agents.add(e.agent);
    if (e.ts < s.first) s.first = e.ts;
    if (e.ts > s.last) s.last = e.ts;
    if (e.eventType === "GateDecision") s.gate++;
    bySession.set(e.sessionId, s);
  }
  const noteCount = new Map<string, number>();
  for (const n of notes) noteCount.set(n.sessionId, (noteCount.get(n.sessionId) ?? 0) + 1);
  const rows = [...bySession.entries()]
    .map(([id, s]) => ({
      session: id.slice(0, 8), events: s.events, first: s.first, last: s.last,
      gate: s.gate, notes: noteCount.get(id) ?? 0, agents: [...s.agents],
    }))
    .sort((a, b) => (a.last < b.last ? 1 : -1))
    .slice(0, LIMIT);
  return { status: 200, body: { sessions: rows, total: bySession.size } };
}

/** What the gate decided, and why. */
function gate(ledger: Ledger): Payload {
  const rows = ledger.scanAll()
    .filter((e) => e.eventType === "GateDecision")
    .slice(-LIMIT)
    .reverse()
    .map((e) => {
      let p: Record<string, unknown> = {};
      try {
        p = JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
      } catch { /* a row we cannot read is still a row that happened */ }
      return {
        id: e.id, ts: e.ts, tool: e.toolName,
        decision: String(p.decision ?? "?"),
        policy: String(p.policy_action ?? "?"),
        mode: p.permission_mode == null ? null : String(p.permission_mode),
        reason: redact(String(p.reason ?? "")),
        summary: redact(String(p.summary ?? "")),
      };
    });
  return { status: 200, body: { decisions: rows } };
}

/** Is the chain intact, and how big is any of this? */
function health(ledger: Ledger): Payload {
  const v = ledger.verify();
  const last = ledger.recent(1)[0];
  return {
    status: 200,
    body: {
      chain: { ok: v.ok, count: v.count, brokenAtId: v.brokenAtId },
      facts: new MemoryStore(ledger).current().length,
      notes: new NoteStore(ledger).all(1000).length,
      golden: new RuleStore(ledger).all().length,
      lastEvent: last ? last.ts : null,
      // T-18: `opengate serve --public` opened this machine to the internet.
      // That fact does not belong buried in a log — the panel raises it for
      // the first 24 hours the same way `doctor` does.
      publicTunnel: recentPublicServe(ledger.scanAll()),
    },
  };
}

/**
 * Skill Forge: proposals with their receipts, what accepted skills did since,
 * and the installed-skills census. Read-only; accept/reject are panel actions.
 */
function forgeView(ledger: Ledger) {
  const events = ledger.scanAll();
  const targets = forgeTargets();
  const proposals = new ForgeStore(ledger).list().map((p) => ({
    id: p.id, kind: p.kind, status: p.status, name: p.name, description: redact(p.description),
    evidence: redact(p.evidence), sessions: p.sessionIds.length, sessionIds: p.sessionIds.slice(0, 20).map((s) => s.slice(0, 8)),
    eventIds: p.eventIds, draft: redact(p.markdown), createdAt: p.createdAt, decidedAt: p.decidedAt,
    ...(p.reason ? { reason: redact(p.reason) } : {}),
    ...(p.skillPath ? { skillPath: redact(p.skillPath) } : {}),
    after: afterAcceptance(p, events),
  }));
  const c = census(targets.skillsDir, events);
  return { proposals, census: { dir: redact(c.dir), installed: c.installed, invoked: c.invoked, never: c.never.map(redact), used: c.used } };
}

/** Route a request. Pure apart from the ledger, so the tests need no server. */
export function route(pathname: string, params: URLSearchParams, ledger: Ledger): Payload {
  switch (pathname) {
    case "/api/facts": return facts(ledger, params.get("scope") ?? undefined);
    case "/api/why": {
      const id = Number(params.get("id"));
      if (!Number.isInteger(id)) return { status: 400, body: { error: "id must be an integer" } };
      return receipts(ledger, id);
    }
    case "/api/timeline": return timeline(ledger);
    case "/api/overview": return { status: 200, body: overview(ledger) };
    case "/api/trace": return { status: 200, body: trace(ledger, parseRange(params.get("range"))) };
    case "/api/events": {
      const before = Number(params.get("before"));
      return { status: 200, body: eventLog(ledger, {
        from: params.get("from"), to: params.get("to"), agent: params.get("agent"), type: params.get("type"),
        session: params.get("session"), before: Number.isInteger(before) && before > 0 ? before : null, quiet: params.get("quiet") === "1",
        limit: Number(params.get("limit") ?? 60) || 60,
      }) };
    }
    case "/api/brain": return { status: 200, body: factList(ledger, {
      q: params.get("q"), kind: params.get("kind"), sort: params.get("sort"), golden: params.get("golden") === "1",
      limit: Number(params.get("limit") ?? 80) || 80, offset: Number(params.get("offset") ?? 0) || 0,
    }) };
    case "/api/work": return { status: 200, body: work(ledger) };
    case "/api/live": return { status: 200, body: live(ledger) };
    case "/api/runs": return { status: 200, body: runs(ledger) };
    case "/api/approvals": {
      // Each poll is the page saying "someone is watching" (approver-panel.ts).
      if (params.get("watch") === "1") markPresence();
      // Redacted again on the way out: the request was redacted when written, the ledger is not the boundary.
      return { status: 200, body: { pending: pendingApprovals(ledger).map((a) => ({ ...a, summary: redact(a.summary), reason: redact(a.reason) })), recent: recentDecisions(ledger), now: Date.now() } };
    }
    case "/api/status": return statusView(ledger, params.get("scope") ?? undefined);
    case "/api/brain-superseded": return supersededView(ledger, params.get("q"), Number(params.get("limit") ?? 80) || 80);
    case "/api/forge": return { status: 200, body: forgeView(ledger) };
    case "/api/gate": return gate(ledger);
    // K3: who I am, the roster (names/roles/fingerprints, never keys), last push/pull.
    case "/api/team-hub": {
      const home = opengateHome();
      const view = readView(home);
      const hubs = namedHubs(home).map((name) => ({ name, view: readView(hubHome(home, name)) }));
      // Several hubs: the named hubs ride beside the default view (absent when there are none: the default shape is unchanged).
      return { status: 200, body: redactValue(hubs.length ? { ...(view ?? { team: null }), hubs } : view ?? { team: null }) };
    }
    case "/api/team": return { status: 200, body: redactValue(teamStatus(ledger, opengateHome())) };
    case "/api/health": return health(ledger);
    case "/api/history": {
      // The chain behind a fact, or the diffs behind a file. Read-only over
      // what history.ts already computes; every string passes redact().
      const fact = params.get("fact");
      const file = params.get("file");
      attachCold(ledger);
      if (fact) {
        const h = factHistory(new MemoryStore(ledger), ledger.scanAll(), fact);
        if (!h) return { status: 404, body: { error: "no such fact" } };
        return { status: 200, body: { chain: h.chain.map((l) => ({
          id: l.memory.id, kind: l.memory.kind, confidence: l.memory.confidence, supersededBy: l.memory.supersededBy,
          knownAt: l.knownAt, validFrom: l.validFrom, invalidatedBy: l.invalidatedBy, stoodAtCutoff: l.stoodAtCutoff,
          content: redact(l.memory.content),
          receipts: l.receipts.map((e) => ({ id: e.id, ts: e.ts, agent: e.agent, tool: e.toolName, summary: redact(summarize(e.eventType, e.toolName, e.payload)) })),
        })) } };
      }
      if (file) {
        return { status: 200, body: { changes: fileHistory(ledger.scanAll(), file).map((c) => ({
          id: c.event.id, ts: c.event.ts, agent: c.event.agent, tool: c.event.toolName, kind: c.kind,
          ...(c.old == null ? {} : { old: redact(c.old) }), ...(c.new == null ? {} : { new: redact(c.new) }), ...(c.chars == null ? {} : { chars: c.chars }),
        })) } };
      }
      return { status: 400, body: { error: "fact=<id|words> or file=<path>" } };
    }
    case "/api/docs": return docs(ledger, params.get("scope") ?? undefined);
    case "/api/doc": {
      const id = Number(params.get("id"));
      if (!Number.isInteger(id)) return { status: 400, body: { error: "id must be an integer" } };
      return doc(ledger, id, params.get("rev"));
    }
    case "/api/doc-diff": {
      const id = Number(params.get("id"));
      const a = Number(params.get("a"));
      const b = Number(params.get("b"));
      if (!Number.isInteger(id) || !Number.isInteger(a) || !Number.isInteger(b)) return { status: 400, body: { error: "id, a and b must be integers" } };
      return docDiff(ledger, id, a, b);
    }
    case "/api/secrets": {
      // K2.2: names + backend only — vaultList()/vaultStatus() cannot return a
      // value even if asked; there is no `?reveal` here on purpose.
      const status = vaultStatus();
      return { status: 200, body: { backend: status.backend, names: vaultList() } };
    }
    case "/api/gate-report": {
      const d = Number(params.get("days") ?? 7);
      return { status: 200, body: gateReport(ledger.scanAll(), { days: Number.isFinite(d) && d > 0 ? d : 7 }) };
    }
    case "/api/datasets": {
      // Stats only (K2.3) — how many candidate rows exist per kind, never the
      // rows themselves; export is a CLI-only, file-writing operation.
      const d = Number(params.get("days") ?? "");
      const sinceMs = Number.isFinite(d) && d > 0 ? Date.now() - d * 86_400_000 : undefined;
      const scope = params.get("scope") ?? undefined;
      return { status: 200, body: { note: "candidate rows only — opengate trains nothing", kinds: datasetStats(ledger, { scope, sinceMs }) } };
    }
    // K2.1: the connector catalog + ledger-inferred status (proxied/direct/not
    // seen) + call/deny/last-used counts. Ledger-only, like every other view
    // here — no fs read of any harness's real MCP config; see connectors.ts's
    // `panelConnectorsView` doc comment for why that inference differs from
    // the CLI's config-based `opengate connect status`.
    case "/api/connectors": return { status: 200, body: panelConnectorsView(ledger.scanAll()) };
    default: return { status: 404, body: { error: "no such view" } };
  }
}

/** The page: the readout station (panel-page.ts). */
export function page(): string {
  return panelPage();
}

export type ServeOptions = { port?: number; token?: string; dbPath?: string };

/**
 * Start the panel. Binds 127.0.0.1 and nothing else — there is no host option,
 * on purpose.
 */
export function serve(opts: ServeOptions = {}): Promise<{ url: string; close: () => void }> {
  const token = opts.token ?? newToken();
  const port = opts.port ?? DEFAULT_PORT;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, {
        "content-type": type,
        // The page never loads anything from anywhere, and nothing frames it.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end(body);
    };

    if (req.method === "POST") {
      // The panel's writes (panel-actions.ts). Stricter than a read: the token
      // must come in a header — a cross-site form cannot set one — the body
      // must be JSON, and a browser's Origin, when sent, must be this server.
      const host = req.headers.host ?? "";
      const origin = req.headers.origin;
      const isReplay = url.pathname === "/api/replay";
      if (url.pathname !== "/api/action" && !isReplay) { send(404, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "no such action endpoint" })); return; }
      if (!tokenMatches(String(req.headers["x-opengate-token"] ?? ""), token)) { send(403, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "bad or missing token header" })); return; }
      if (origin && origin !== `http://${host}`) { send(403, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "cross-origin request refused" })); return; }
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) { send(415, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "send JSON" })); return; }
      let raw = "";
      let tooBig = false;
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); if (!tooBig && raw.length > (isReplay ? MAX_POLICY_BYTES + 1024 : 32_768)) { tooBig = true; send(413, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "the body is too large" })); } });
      req.on("end", () => {
        if (tooBig) return;
        let body: unknown;
        try { body = JSON.parse(raw); } catch { send(400, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "the body is not JSON" })); return; }
        const ledger = new Ledger(opts.dbPath);
        try {
          const r = isReplay ? replayView(ledger, body) : runAction(ledger, body);
          send(r.status, "application/json; charset=utf-8", JSON.stringify(r.body));
        } catch (err) {
          send(500, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: String(err instanceof Error ? err.message : err) }));
        } finally {
          ledger.close();
        }
      });
      return;
    }
    if (!tokenMatches(url.searchParams.get("t") ?? undefined, token)) {
      send(403, "text/plain; charset=utf-8", "opengate panel: bad or missing token. Use the URL the command printed.\n");
      return;
    }
    if (url.pathname === "/api/stream") {
      // The ledger's tail over SSE. No extra storage: a poll for rows past
      // the last id seen, every half second, for as long as the page listens.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      const tail = new Ledger(opts.dbPath);
      const next = tail.database.prepare("SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE id > ? ORDER BY id LIMIT 50");
      let last = (tail.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
      res.write(`: connected after #${last}\n\n`);
      const tick = setInterval(() => {
        try {
          for (const r of next.all(last) as Array<{ id: number; ts: string; agent: string; session_id: string; event_type: string; tool_name: string | null; payload: string | null }>) {
            last = r.id;
            const summary = r.payload?.startsWith("enc:") ? "(sealed)" : redact(summarize(r.event_type, r.tool_name, r.payload)).slice(0, 240);
            let decision: string | null = null;
            if (r.event_type === "GateDecision" && r.payload && !r.payload.startsWith("enc:")) {
              try { decision = String((JSON.parse(r.payload) as { decision?: unknown }).decision ?? ""); } catch { /* unreadable: no decision */ }
            }
            res.write(`data: ${JSON.stringify({ id: r.id, ts: r.ts, agent: r.agent, session: r.session_id.slice(0, 8), eventType: r.event_type, tool: r.tool_name, decision, summary })}\n\n`);
          }
        } catch { /* a read error is not worth killing the stream */ }
      }, 500);
      req.on("close", () => { clearInterval(tick); tail.close(); });
      return;
    }
    if (url.pathname === "/") {
      send(200, "text/html; charset=utf-8", page());
      return;
    }
    // A ledger handle per request: short-lived, and a panel must never hold a
    // write lock open against the hooks that are recording while it is up.
    const ledger = new Ledger(opts.dbPath);
    try {
      const { status, body } = route(url.pathname, url.searchParams, ledger);
      send(status, "application/json; charset=utf-8", JSON.stringify(body));
    } catch (err) {
      send(500, "application/json; charset=utf-8", JSON.stringify({ error: String(err instanceof Error ? err.message : err) }));
    } finally {
      ledger.close();
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      // The port the OS actually gave us, not the one we asked for: with port 0
      // those differ, and a URL saying :0 connects to nothing. A test caught it.
      const addr = server.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      resolve({ url: `http://127.0.0.1:${actual}/?t=${token}`, close: () => server.close() });
    });
  });
}
