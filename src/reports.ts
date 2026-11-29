/**
 * Reports: what survived after the evidence was thrown away.
 *
 * A delegate burns 130-240k tokens in its own window and hands back a thousand
 * words. The evidence dies with that window; the report is all that is left. So
 * a report is a receipt of the strongest kind available for work you did not
 * watch — and, like every receipt in this product, it is worth exactly what its
 * provenance is worth.
 *
 * BY REFERENCE, NEVER BY COPY. The file on disk is authoritative and stays
 * where it is. Copying its content into the database would create two
 * representations of one lifecycle, which is the specific failure one such tool's own
 * review found in itself. What the ledger adds is the link and the freshness:
 * which events produced this, and has what it describes been rewritten since.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { isStale, provenanceOf, writeTimeline } from "./provenance.ts";

export type Report = {
  id: number;
  path: string;
  title: string | null;
  scope: string | null;
  bytes: number | null;
  sessionId: string | null;
  producedAt: string;
  registeredAt: string;
  sourceEventIds: number[];
};

export type ListedReport = Report & {
  /** A file this report was drawn from has been written to since. */
  stale: boolean;
  /** Is the file still on disk? A reference to something deleted is not a receipt. */
  missing: boolean;
};

/** How many of the session's most recent events a report carries as evidence. */
export const RECEIPT_WINDOW = 8;

/** First markdown heading, or the filename. Cheap, and better than nothing. */
export function titleOf(path: string): string {
  try {
    // Only the head: these files reach megabytes and we want one line.
    const head = readFileSync(path, "utf8").slice(0, 4000);
    const m = head.match(/^#{1,3}\s+(.+)$/m);
    if (m?.[1]) return m[1].trim().slice(0, 200);
  } catch { /* unreadable is not fatal; fall through to the name */ }
  return basename(path);
}

export class ReportStore {
  private db: DatabaseSync;
  private ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  /**
   * Register one report. Re-registering the same path updates it rather than
   * duplicating — reports get rewritten, and a second row would split their
   * history in two.
   */
  add(input: { path: string; title?: string | null; scope?: string | null; sessionId?: string | null; producedAt?: string }): Report {
    const path = resolve(input.path);
    if (!existsSync(path)) throw new Error(`no such report: ${path}`);
    const st = statSync(path);
    const producedAt = input.producedAt ?? new Date(st.mtimeMs).toISOString();
    const registeredAt = new Date().toISOString();
    const title = input.title ?? titleOf(path);

    const sources = input.sessionId
      ? (this.db.prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
          .all(input.sessionId, RECEIPT_WINDOW) as Array<{ id: number }>).map((r) => r.id).reverse()
      : [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`INSERT INTO reports (path, title, scope, bytes, session_id, produced_at, registered_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(path) DO UPDATE SET title = excluded.title, scope = excluded.scope,
                    bytes = excluded.bytes, produced_at = excluded.produced_at`)
        .run(path, title, input.scope ?? null, st.size, input.sessionId ?? null, producedAt, registeredAt);
      const id = (this.db.prepare("SELECT id FROM reports WHERE path = ?").get(path) as { id: number }).id;
      const link = this.db.prepare("INSERT OR IGNORE INTO report_sources (report_id, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(id, eventId);
      this.db.exec("COMMIT");
      return { id, path, title, scope: input.scope ?? null, bytes: st.size,
               sessionId: input.sessionId ?? null, producedAt, registeredAt, sourceEventIds: sources };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Register everything under a directory.
   *
   * Scanned reports carry no source events: nothing links them to the work that
   * produced them, and inventing a link would be worse than admitting there is
   * none. They are still worth having — a report you can find beats a report
   * you remember writing.
   */
  scan(dir: string, opts: { scope?: string | null; exts?: string[] } = {}): { added: number; skipped: number } {
    const exts = opts.exts ?? [".md", ".txt", ".json"];
    let added = 0;
    let skipped = 0;
    const walk = (d: string): void => {
      let entries;
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        return; // one unreadable directory must not cost the rest
      }
      for (const e of entries) {
        const full = join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) {
          try {
            this.add({ path: full, scope: opts.scope ?? null });
            added++;
          } catch {
            skipped++;
          }
        }
      }
    };
    walk(resolve(dir));
    return { added, skipped };
  }

  private rows(where = "", ...params: unknown[]): Report[] {
    const rows = this.db
      .prepare(`SELECT id, path, title, scope, bytes, session_id, produced_at, registered_at FROM reports ${where}`)
      .all(...(params as never[])) as Array<{ id: number; path: string; title: string | null; scope: string | null; bytes: number | null; session_id: string | null; produced_at: string; registered_at: string }>;
    const src = this.db.prepare("SELECT event_id FROM report_sources WHERE report_id = ? ORDER BY event_id");
    return rows.map((r) => ({
      id: r.id, path: r.path, title: r.title, scope: r.scope, bytes: r.bytes,
      sessionId: r.session_id, producedAt: r.produced_at, registeredAt: r.registered_at,
      sourceEventIds: (src.all(r.id) as Array<{ event_id: number }>).map((x) => x.event_id),
    }));
  }

  /** Reports, newest first, each told whether it still describes reality. */
  list(events: LedgerEvent[] | undefined, opts: { scope?: string; query?: string; limit?: number } = {}): ListedReport[] {
    const q = opts.query?.toLowerCase();
    const reports = this.rows("ORDER BY produced_at DESC")
      .filter((r) => !opts.scope || r.scope === opts.scope)
      .filter((r) => !q || r.path.toLowerCase().includes(q) || (r.title ?? "").toLowerCase().includes(q))
      .slice(0, opts.limit ?? 50);
    const provenanceEvents = events ?? [
      ...this.ledger.writeEvents(),
      ...this.ledger.getMany(reports.flatMap((report) => report.sourceEventIds)),
    ];
    const byId = new Map(provenanceEvents.map((e) => [e.id, e]));
    const writes = writeTimeline(provenanceEvents);
    return reports
      .map((r) => ({
        ...r,
        stale: isStale(provenanceOf(r.sourceEventIds, byId), writes),
        missing: !existsSync(r.path),
      }));
  }

  /** Forget a report. The file is never touched — that is the operator's. */
  forget(id: number): boolean {
    return this.db.prepare("DELETE FROM reports WHERE id = ?").run(id).changes > 0;
  }
}
