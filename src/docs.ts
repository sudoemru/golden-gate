/**
 * `opengate doc` — the document store: revisioned, receipted, wired to the brain.
 *
 * Reports (reports.ts) are BY REFERENCE — the file stays on disk, and the
 * ledger holds only a link and its freshness, because copying content in
 * would be two representations of one lifecycle. A document is the opposite
 * choice, on purpose: it is the SOURCE, not a delegate's summary, and the
 * whole point of `cite` is that a fact can point at paragraph 4 of revision 2
 * years after the file on disk moved, was renamed, or is gone. So the actual
 * bytes live in the `docs`/`doc_revisions` tables (migrate.ts `to17`), and
 * every revision is ALSO a ledger event (`DocRevision`) — the hash chain
 * attests that this exact content existed at this time, the table row is the
 * queryable form of the same fact.
 *
 * CONTENT-ADDRESSED REVISIONS. `doc add` on a path already stored hashes the
 * new content and only appends a revision when the hash changed — re-running
 * `doc add` on an unchanged file is a no-op, not a growing pile of identical
 * revisions.
 *
 * REDACTED AT WRITE TIME — unlike a fact, which is redacted only when read.
 * A document is pasted in wholesale, not distilled one sentence at a time, so
 * a stray secret is far likelier here. The stored text is `redact()`'d before
 * it ever reaches the table, and — the backstop — a document whose RAW text
 * carries a CRITICAL finding (a real credential shape, not just a masked
 * pattern) is refused outright, the same way `correctFact()` refuses a
 * corrected statement that still contains one (fact-ops.ts). Secrets never
 * stored, in either sense: masked when merely shaped like one, refused when
 * they are one.
 *
 * SIZE CAPPED at MAX_DOC_BYTES. Past that a "document" is a dataset, not a
 * paragraph-addressable source, and `doc add` says so instead of truncating
 * silently (a truncated document would lie about what paragraph N contains).
 *
 * PARAGRAPH ADDRESSING is computed, not stored: split the revision's content
 * on blank lines and the index is a position in that array. Stable per
 * revision because the content of a revision never changes once written —
 * only a NEW revision can shift what paragraph 4 means, and a citation always
 * names the revision it was made against, so it keeps pointing at the right
 * text even after the document moves on.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { critical, findings, redact } from "./redact.ts";
import { fmtBytes } from "./format.ts";

/** 1 MiB. Past this a "document" is a dataset, not a paragraph-addressable source. */
export const MAX_DOC_BYTES = 1024 * 1024;

export type Who = { agent: string; sessionId: string; cwd: string };
export type Refused = { ok: false; why: string };

export type Doc = { id: number; path: string; title: string | null; scope: string | null; createdAt: string };

export type DocRevision = {
  id: number;
  docId: number;
  rev: number;
  sha256: string;
  bytes: number;
  eventId: number;
  createdAt: string;
};

export type DocWithLatest = Doc & { revisions: number; latest: DocRevision | null };

/** sha256 hex of the stored (already-redacted) text — this is what the chain and the table both attest to. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Split on blank lines. `\r\n` and stray trailing whitespace on an otherwise
 * blank line both count as a separator — pasted markdown is not fussy about
 * either. Leading/trailing blank runs produce no empty paragraph.
 */
export function splitParagraphs(content: string): string[] {
  return content
    .split(/\r?\n[ \t]*\r?\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** First markdown heading, or the filename — same rule as reports.ts `titleOf`, applied to text already in hand. */
function titleFrom(content: string, path: string): string {
  const head = content.slice(0, 4000);
  const m = head.match(/^#{1,3}\s+(.+)$/m);
  if (m?.[1]) return m[1].trim().slice(0, 200);
  return basename(path);
}

type DocRow = { id: number; path: string; title: string | null; scope: string | null; created_at: string };
type RevRow = { id: number; doc_id: number; rev: number; sha256: string; bytes: number; event_id: number; created_at: string; content?: string };

const hydrateDoc = (r: DocRow): Doc => ({ id: r.id, path: r.path, title: r.title, scope: r.scope, createdAt: r.created_at });
const hydrateRev = (r: RevRow): DocRevision => ({ id: r.id, docId: r.doc_id, rev: r.rev, sha256: r.sha256, bytes: r.bytes, eventId: r.event_id, createdAt: r.created_at });

export type AddInput = { path: string; title?: string | null; scope?: string | null; sessionId?: string | null } & Who;
export type AddResult = { ok: true; doc: Doc; revision: DocRevision; added: boolean } | Refused;

export class DocStore {
  private db: DatabaseSync;
  private ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  /**
   * Register one file's current content as a revision, or refuse.
   *
   * Refuses (nothing written) when: the file does not exist, it is over the
   * size cap, or its RAW text carries a critical secret finding. Otherwise the
   * stored text is `redact()`'d and a new revision is appended only if that
   * text's hash differs from the doc's latest revision.
   */
  add(input: AddInput): AddResult {
    const path = resolve(input.path);
    if (!existsSync(path)) return { ok: false, why: `no such file: ${path}` };
    const st = statSync(path);
    if (!st.isFile()) return { ok: false, why: `not a file: ${path}` };
    if (st.size > MAX_DOC_BYTES) {
      return { ok: false, why: `${path} is ${fmtBytes(st.size)}, over the ${fmtBytes(MAX_DOC_BYTES)} document cap` };
    }
    const raw = readFileSync(path, "utf8");
    // A fact is recalled into every future session; a document is pasted whole
    // into search and `doc show` — a secret must never become either.
    if (critical(findings(raw))) {
      return { ok: false, why: "the document contains a critical finding (a secret?) and was refused" };
    }
    const stored = redact(raw);
    const sha = sha256Hex(stored);
    const bytes = Buffer.byteLength(stored, "utf8");
    const now = new Date().toISOString();

    const existing = this.db.prepare("SELECT id, path, title, scope, created_at FROM docs WHERE path = ?").get(path) as DocRow | undefined;
    const title = input.title ?? existing?.title ?? titleFrom(stored, path);
    const scope = input.scope ?? existing?.scope ?? null;

    let docId: number;
    let createdAt: string;
    if (existing) {
      docId = existing.id;
      createdAt = existing.created_at;
      this.db.prepare("UPDATE docs SET title = ?, scope = ? WHERE id = ?").run(title, scope, docId);
    } else {
      const info = this.db.prepare("INSERT INTO docs (path, title, scope, created_at) VALUES (?, ?, ?, ?)").run(path, title, scope, now);
      docId = Number(info.lastInsertRowid);
      createdAt = now;
    }

    const latest = this.latestRevision(docId);
    const doc: Doc = { id: docId, path, title, scope, createdAt };
    if (latest && latest.sha256 === sha) {
      return { ok: true, doc, revision: latest, added: false };
    }

    const rev = (latest?.rev ?? 0) + 1;
    // The ledger event first: a revision row with no receipt behind it would
    // be exactly the "claim with no citation" this product exists to refuse.
    const event = this.ledger.append({
      agent: input.agent, sessionId: input.sessionId ?? "manual", eventType: "DocRevision", cwd: input.cwd,
      payload: { doc: path, docId, rev, sha256: sha, bytes },
    });
    this.db.exec("BEGIN IMMEDIATE");
    let revisionId: number;
    try {
      const info = this.db
        .prepare(`INSERT INTO doc_revisions (doc_id, rev, sha256, bytes, content, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(docId, rev, sha, bytes, stored, event.id, now);
      revisionId = Number(info.lastInsertRowid);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { ok: true, doc, revision: { id: revisionId, docId, rev, sha256: sha, bytes, eventId: event.id, createdAt: now }, added: true };
  }

  get(id: number): Doc | null {
    const row = this.db.prepare("SELECT id, path, title, scope, created_at FROM docs WHERE id = ?").get(id) as DocRow | undefined;
    return row ? hydrateDoc(row) : null;
  }

  getByPath(path: string): Doc | null {
    const row = this.db.prepare("SELECT id, path, title, scope, created_at FROM docs WHERE path = ?").get(resolve(path)) as DocRow | undefined;
    return row ? hydrateDoc(row) : null;
  }

  latestRevision(docId: number): DocRevision | null {
    const row = this.db
      .prepare("SELECT id, doc_id, rev, sha256, bytes, event_id, created_at FROM doc_revisions WHERE doc_id = ? ORDER BY rev DESC LIMIT 1")
      .get(docId) as RevRow | undefined;
    return row ? hydrateRev(row) : null;
  }

  /** A specific revision, or the latest when `rev` is omitted/null. */
  revision(docId: number, rev?: number | null): DocRevision | null {
    if (rev == null) return this.latestRevision(docId);
    const row = this.db
      .prepare("SELECT id, doc_id, rev, sha256, bytes, event_id, created_at FROM doc_revisions WHERE doc_id = ? AND rev = ?")
      .get(docId, rev) as RevRow | undefined;
    return row ? hydrateRev(row) : null;
  }

  /** The content of a revision — never returned from `revision()`, kept out of anything that lists many rows at once. */
  content(docId: number, rev: number): string | null {
    const row = this.db.prepare("SELECT content FROM doc_revisions WHERE doc_id = ? AND rev = ?").get(docId, rev) as { content: string } | undefined;
    return row?.content ?? null;
  }

  /** Every revision of one doc, oldest first. */
  revisions(docId: number): DocRevision[] {
    return (this.db
      .prepare("SELECT id, doc_id, rev, sha256, bytes, event_id, created_at FROM doc_revisions WHERE doc_id = ? ORDER BY rev ASC")
      .all(docId) as RevRow[]).map(hydrateRev);
  }

  /** Every doc, newest-registered first, each with its revision count and latest revision. */
  list(opts: { scope?: string; limit?: number } = {}): DocWithLatest[] {
    const rows = (opts.scope
      ? this.db.prepare("SELECT id, path, title, scope, created_at FROM docs WHERE scope = ? ORDER BY id DESC").all(opts.scope)
      : this.db.prepare("SELECT id, path, title, scope, created_at FROM docs ORDER BY id DESC").all()) as DocRow[];
    const limited = rows.slice(0, opts.limit ?? 100);
    return limited.map((r) => {
      const revs = this.revisions(r.id);
      return { ...hydrateDoc(r), revisions: revs.length, latest: revs.length ? revs[revs.length - 1]! : null };
    });
  }

  /**
   * Cite one paragraph of a document as the evidence for a fact. Refuses (and
   * writes nothing) when the fact or the document do not exist, or the
   * paragraph index is out of range for the cited revision. Idempotent: the
   * same (fact, doc, rev, paragraph) tuple is stored once no matter how many
   * times it is cited, though each call still leaves its own receipt.
   */
  cite(factId: number, docId: number, paragraphIndex: number, rev: number | null, who: Who): { ok: true; eventId: number; rev: number; text: string } | Refused {
    const factExists = this.db.prepare("SELECT 1 FROM memories WHERE id = ?").get(factId);
    if (!factExists) return { ok: false, why: `no fact #${factId}` };
    const revision = this.revision(docId, rev);
    if (!revision) return { ok: false, why: rev == null ? `no doc #${docId}` : `no doc #${docId} revision ${rev}` };
    const content = this.content(docId, revision.rev);
    const paragraphs = content == null ? [] : splitParagraphs(content);
    if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex >= paragraphs.length) {
      return { ok: false, why: `doc #${docId} rev ${revision.rev} has ${paragraphs.length} paragraph(s); ${paragraphIndex} is out of range` };
    }
    const event = this.ledger.append({
      agent: who.agent, sessionId: who.sessionId, eventType: "DocCited", cwd: who.cwd,
      payload: { fact: factId, doc: docId, rev: revision.rev, paragraph: paragraphIndex },
    });
    this.db
      .prepare(`INSERT OR IGNORE INTO doc_citations (fact_id, doc_id, rev, paragraph, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(factId, docId, revision.rev, paragraphIndex, event.id, new Date().toISOString());
    return { ok: true, eventId: event.id, rev: revision.rev, text: paragraphs[paragraphIndex]! };
  }
}

export type DocCitation = {
  factId: number;
  docId: number;
  docPath: string;
  docTitle: string | null;
  rev: number;
  paragraph: number;
  text: string;
  eventId: number;
};

/**
 * Every document paragraph cited as evidence for one fact — what `why` and
 * the panel's `/api/why` add on top of the ordinary ledger receipts. `text`
 * is redacted again defensively even though the stored content already is:
 * cheap, and idempotent by construction (redact.ts).
 */
export function citationsFor(db: DatabaseSync, factId: number): DocCitation[] {
  const rows = db
    .prepare(
      `SELECT dc.doc_id AS doc_id, d.path AS path, d.title AS title, dc.rev AS rev, dc.paragraph AS paragraph,
              dc.event_id AS event_id, dr.content AS content
         FROM doc_citations dc
         JOIN docs d ON d.id = dc.doc_id
         JOIN doc_revisions dr ON dr.doc_id = dc.doc_id AND dr.rev = dc.rev
        WHERE dc.fact_id = ?
        ORDER BY dc.doc_id, dc.rev, dc.paragraph`,
    )
    .all(factId) as Array<{ doc_id: number; path: string; title: string | null; rev: number; paragraph: number; event_id: number; content: string }>;
  return rows.map((r) => {
    const paragraphs = splitParagraphs(r.content);
    return {
      factId,
      docId: r.doc_id,
      docPath: r.path,
      docTitle: r.title,
      rev: r.rev,
      paragraph: r.paragraph,
      text: redact(paragraphs[r.paragraph] ?? ""),
      eventId: r.event_id,
    };
  });
}

// ── diff ─────────────────────────────────────────────────────────────────────

export type DiffOp = { kind: "same" | "add" | "del"; line: string };

/**
 * A plain line diff — no dependency, on purpose (CLAUDE.md #7: zero runtime
 * dependencies). Classic LCS by dynamic programming, which is O(n·m) time and
 * space; fine for the document sizes MAX_DOC_BYTES allows (a 1 MiB text file
 * has, in practice, a few thousand lines — measured in docs/plans/notes).
 */
export function lineDiff(a: string, b: string): DiffOp[] {
  const linesA = a.split("\n");
  const linesB = b.split("\n");
  const n = linesA.length;
  const m = linesB.length;
  // dp[i][j] = length of the LCS of linesA[i:] and linesB[j:]
  const dp: Uint32Array[] = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = linesA[i] === linesB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (linesA[i] === linesB[j]) {
      out.push({ kind: "same", line: linesA[i]! });
      i++; j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "del", line: linesA[i]! });
      i++;
    } else {
      out.push({ kind: "add", line: linesB[j]! });
      j++;
    }
  }
  while (i < n) { out.push({ kind: "del", line: linesA[i]! }); i++; }
  while (j < m) { out.push({ kind: "add", line: linesB[j]! }); j++; }
  return out;
}

// ── rendering ────────────────────────────────────────────────────────────────

export function renderDocList(docs: DocWithLatest[]): string {
  if (!docs.length) return "No documents yet.  opengate doc add <path>  registers one.";
  return docs
    .map((d) => {
      const lat = d.latest ? `rev ${d.latest.rev}, ${fmtBytes(d.latest.bytes)}` : "no revisions";
      return redact(`#${String(d.id).padStart(4)}  ${d.title ?? basename(d.path)}\n      ${d.path}  (${d.revisions} revision${d.revisions === 1 ? "" : "s"}, ${lat})`);
    })
    .join("\n");
}

export function renderDocShow(doc: Doc, revision: DocRevision, content: string, revisions: DocRevision[]): string {
  const paragraphs = splitParagraphs(content);
  const out = [
    redact(`${doc.title ?? basename(doc.path)}  (#${doc.id}, rev ${revision.rev}/${revisions[revisions.length - 1]?.rev ?? revision.rev})`),
    redact(`${doc.path}  ${revision.sha256.slice(0, 12)}  ${fmtBytes(revision.bytes)}`),
    "",
  ];
  paragraphs.forEach((p, idx) => {
    out.push(`[${idx}] ${redact(p)}`, "");
  });
  out.push(`Revisions: ${revisions.map((r) => `rev ${r.rev} (#${r.eventId})`).join(", ")}`);
  return out.join("\n").trimEnd();
}

export function renderDocHistory(doc: Doc, revisions: DocRevision[]): string {
  if (!revisions.length) return redact(`No revisions for ${doc.path}.`);
  const out = [redact(`${doc.title ?? basename(doc.path)} — ${revisions.length} revision${revisions.length === 1 ? "" : "s"}`), ""];
  for (const r of revisions) {
    out.push(`rev ${r.rev}  ${r.createdAt.slice(0, 16).replace("T", " ")}  ${r.sha256.slice(0, 12)}  ${fmtBytes(r.bytes)}  receipt #${r.eventId}`);
  }
  return out.join("\n");
}

export function renderDocDiff(revA: number, revB: number, ops: DiffOp[]): string {
  if (ops.every((o) => o.kind === "same")) return `rev ${revA} and rev ${revB} are identical.`;
  const out = [`--- rev ${revA}`, `+++ rev ${revB}`];
  for (const op of ops) {
    const sign = op.kind === "same" ? " " : op.kind === "add" ? "+" : "-";
    out.push(`${sign} ${redact(op.line)}`);
  }
  return out.join("\n");
}

export function renderCitations(citations: DocCitation[]): string {
  if (!citations.length) return "";
  const out = ["", `Cited paragraph${citations.length === 1 ? "" : "s"}:`];
  for (const c of citations) {
    out.push(redact(`  doc #${c.docId} rev ${c.rev} ¶${c.paragraph} (${c.docTitle ?? c.docPath}) — receipt #${c.eventId}`));
    out.push(redact(`    "${c.text}"`));
  }
  return out.join("\n");
}
