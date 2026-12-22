/**
 * `opengate egress report` — what left this machine for a model, and where it went.
 *
 * Counted from `ModelCall` receipts only (models/ask.ts writes one per call: provider, real origin, sizes, digests,
 * cost — no text). Per destination host: calls, how many were sent, bytes out and in, attached files, cost. Per
 * attached file: which host got it, when, its size and digest as read from disk. `ModelCallRefused` receipts are
 * counted by code as "nothing sent".
 *
 * What the report cannot say: the content of anything (no receipt holds it), and calls made by tools that are not
 * the model layer (an agent's own harness talking to its provider never passes through here).
 *
 * A failed call with `sent: false` left nothing: it counts as a call, not as bytes. A call whose cost is unknown is
 * counted as unknown, never as zero. Every string shown passes redact(). Model-free, read-only, no receipt.
 */
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { fmtBytes } from "./format.ts";

export const EGRESS_DAYS = 7;
const MAX_FILES_LISTED = 200;

export type EgressHost = {
  /** Host and port the bytes went to (the receipt's real origin, not the provider's name). */
  host: string;
  /** False for a loopback provider: the bytes stayed on this machine. */
  remote: boolean;
  providers: string[];
  models: string[];
  calls: number; done: number; failed: number;
  /** Calls whose request left the process (done, or failed after sending). */
  sent: number;
  bytesOut: number; bytesIn: number;
  files: number; fileBytes: number;
  /** Sum of the known costs; calls with an unknown cost are in `unknownCost`, not here. */
  costUsd: number; unknownCost: number;
  /** Calls that went through a proxy named in the environment. */
  proxied: number;
  first: string; last: string;
};

export type EgressFile = {
  path: string; host: string; remote: boolean; at: string;
  /** Size and digest of the file as read; `sentBytes` is the redacted text that was sent. */
  bytes: number; sentBytes: number; sha256: string; redactions: number;
  /** The ModelCall receipt (`opengate why event <id>`). */
  event: number;
};

export type EgressReport = {
  days: number; from: string;
  totals: { calls: number; sent: number; remoteSent: number; bytesOut: number; bytesIn: number; files: number; costUsd: number; unknownCost: number };
  hosts: EgressHost[];
  /** Attached files that were sent, newest first (at most 200; `filesOmitted` counts the rest). */
  files: EgressFile[];
  filesOmitted: number;
  /** Calls refused before any socket, by code. Nothing left the machine for these. */
  refused: Array<{ code: string; count: number }>;
};

const json = (e: LedgerEvent): Record<string, unknown> => { try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; } };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const shown = (v: unknown, max = 120): string => redact(str(v)).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

/** Host[:port] of an origin as the receipt wrote it (URL parsing would drop a default port). */
function hostOf(origin: string): string {
  return origin.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/, "").replace(/^[^@]*@/, "") || origin;
}
function isLoopback(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name === "::1" || /^127\.\d+\.\d+\.\d+$/.test(name);
}

export function egressReport(ledger: Ledger, opts: { days?: number; now?: number } = {}): EgressReport {
  const days = Math.max(1, Math.min(365, Math.floor(opts.days ?? EGRESS_DAYS)));
  const now = opts.now ?? Date.now();
  const from = now - days * 86_400_000;
  const inWindow = (e: LedgerEvent): boolean => { const t = Date.parse(e.ts); return t >= from && t <= now; };

  const hosts = new Map<string, EgressHost & { providerSet: Set<string>; modelSet: Set<string> }>();
  const files: EgressFile[] = [];
  for (const e of ledger.ofTypeAfter("ModelCall", 0)) {
    if (!inWindow(e)) continue;
    const p = json(e);
    const origin = str(p.origin);
    const host = shown(origin ? hostOf(origin) : "", 160) || "(unknown)";
    // A receipt that names an egress map is a remote call whatever the host looks like; otherwise the address decides.
    const remote = p.egress !== undefined && p.egress !== null ? true : !isLoopback(host);
    const h = hosts.get(host) ?? {
      host, remote, providers: [], models: [], calls: 0, done: 0, failed: 0, sent: 0, bytesOut: 0, bytesIn: 0, files: 0, fileBytes: 0,
      costUsd: 0, unknownCost: 0, proxied: 0, first: e.ts, last: e.ts, providerSet: new Set<string>(), modelSet: new Set<string>(),
    };
    if (remote) h.remote = true;
    h.calls++;
    h.last = e.ts;
    const provider = shown(p.provider, 64), model = shown(p.model, 96);
    if (provider) h.providerSet.add(provider);
    if (model) h.modelSet.add(provider ? `${provider}/${model}` : model);
    const done = p.status === "done";
    if (done) h.done++; else h.failed++;
    const sent = done || p.sent === true;
    if (sent) {
      h.sent++;
      h.bytesOut += num(p.requestBytes) || num(p.promptBytes);
      h.bytesIn += num(p.responseBytes);
      if (p.proxied === true || Array.isArray(p.proxyVars)) h.proxied++;
      const list = Array.isArray(p.files) ? p.files : [];
      for (const raw of list) {
        if (!raw || typeof raw !== "object") continue;
        const f = raw as Record<string, unknown>;
        h.files++;
        h.fileBytes += num(f.sentBytes) || num(f.bytes);
        files.push({ path: shown(f.path, 300), host, remote, at: e.ts, bytes: num(f.bytes), sentBytes: num(f.sentBytes), sha256: str(f.sha256).slice(0, 64), redactions: num(f.redactions), event: e.id });
      }
    }
    if (typeof p.costUsd === "number" && Number.isFinite(p.costUsd)) h.costUsd += p.costUsd;
    else if (sent) h.unknownCost++;
    hosts.set(host, h);
  }

  const refusedBy = new Map<string, number>();
  for (const e of ledger.ofTypeAfter("ModelCallRefused", 0)) {
    if (!inWindow(e)) continue;
    const code = shown(json(e).code, 48) || "?";
    refusedBy.set(code, (refusedBy.get(code) ?? 0) + 1);
  }

  const rows: EgressHost[] = [...hosts.values()]
    .map(({ providerSet, modelSet, ...h }) => ({ ...h, providers: [...providerSet].sort(), models: [...modelSet].sort(), costUsd: Number(h.costUsd.toFixed(6)) }))
    .sort((a, b) => Number(b.remote) - Number(a.remote) || b.bytesOut - a.bytesOut || a.host.localeCompare(b.host));
  files.sort((a, b) => b.event - a.event);
  const sum = (pick: (h: EgressHost) => number): number => rows.reduce((n, h) => n + pick(h), 0);
  return {
    days, from: new Date(from).toISOString(),
    totals: {
      calls: sum((h) => h.calls), sent: sum((h) => h.sent), remoteSent: sum((h) => (h.remote ? h.sent : 0)), bytesOut: sum((h) => h.bytesOut), bytesIn: sum((h) => h.bytesIn),
      files: sum((h) => h.files), costUsd: Number(sum((h) => h.costUsd).toFixed(6)), unknownCost: sum((h) => h.unknownCost),
    },
    hosts: rows,
    files: files.slice(0, MAX_FILES_LISTED),
    filesOmitted: Math.max(0, files.length - MAX_FILES_LISTED),
    refused: [...refusedBy].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
  };
}

const usd = (n: number): string => `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : 2)}`;
const cost = (known: number, unknown: number): string => `${usd(known)}${unknown ? ` + ${unknown} unknown` : ""}`;

export function renderEgress(r: EgressReport, opts: { files?: number } = {}): string {
  const t = r.totals;
  const lines = [`Model egress — last ${r.days} d (from ModelCall receipts; content is never recorded)`, ""];
  if (!t.calls && !r.refused.length) {
    lines.push("No model call in this window: nothing left this machine through the model layer.");
    return lines.join("\n");
  }
  lines.push(`${t.calls} call(s), ${t.sent} sent (${t.remoteSent} to a remote host) · out ${fmtBytes(t.bytesOut)} · in ${fmtBytes(t.bytesIn)} · ${t.files} file(s) · cost ${cost(t.costUsd, t.unknownCost)}`, "");
  for (const h of r.hosts) {
    lines.push(`${h.remote ? "remote" : "local "}  ${h.host}   ${h.models.join(", ") || h.providers.join(", ") || "?"}`);
    lines.push(`        ${h.calls} call(s): ${h.done} done, ${h.failed} failed, ${h.sent} sent${h.proxied ? `, ${h.proxied} via a proxy` : ""} · out ${fmtBytes(h.bytesOut)} · in ${fmtBytes(h.bytesIn)}${h.files ? ` · ${h.files} file(s), ${fmtBytes(h.fileBytes)}` : ""} · cost ${cost(h.costUsd, h.unknownCost)}`);
    lines.push(`        first ${h.first.slice(0, 16).replace("T", " ")}Z · last ${h.last.slice(0, 16).replace("T", " ")}Z`);
  }
  const listed = r.files.slice(0, Math.max(0, opts.files ?? 15));
  if (listed.length) {
    lines.push("", "Files sent (path, size as read, digest — not the content):");
    for (const f of listed) lines.push(`  ${f.at.slice(0, 16).replace("T", " ")}Z  ${f.host}  ${f.path}  ${fmtBytes(f.bytes)}  sha256:${f.sha256.slice(0, 12)}${f.redactions ? `  ${f.redactions} value(s) masked` : ""}  (why event ${f.event})`);
    const more = r.files.length - listed.length + r.filesOmitted;
    if (more > 0) lines.push(`  … ${more} more — opengate egress report --json`);
  }
  if (r.refused.length) lines.push("", `Refused before anything was sent: ${r.refused.map((x) => `${x.code} ${x.count}`).join(" · ")}`);
  return lines.join("\n");
}
