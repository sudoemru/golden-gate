/**
 * NB-006: is a battery good enough to put a number on?
 *
 * Every published rate in docs/measurement.md comes from a hand-written battery (judge, injection, recall).
 * Nothing checked the batteries themselves: an item counted twice, the same text under both labels, a
 * one-word rule that already scores 95%, or labels written from the output of the system being measured.
 * This audit reads a battery and says INVALID (a label contradicts itself — no number from it stands),
 * LIMITED (a number stands, with the stated caveats) or REVIEWABLE (no issue this audit can see — not
 * "good"). Model-free, read-only. The digest binds a result to the exact items it was measured on.
 *
 * Provenance a file cannot show (was a threshold chosen on this same set? were labels pooled from the
 * ranker's own top-k?) is declared in an optional `audit` block and reported; absent, the audit says so.
 */
import { digest } from "./measure-stamp.ts";

export type Item = { id: string; label: string; text: string };
export type Provenance = { heldOut?: boolean; labelBasis?: "independent" | "system-output" | "pooled"; tunedOn?: boolean };
export type Issue = { code: string; severity: "error" | "warning"; ids: string[]; detail: string };
export type AuditReport = {
  battery: string;
  status: "INVALID" | "LIMITED" | "REVIEWABLE";
  digest: string;
  counts: Record<string, number>;
  /** Cross-label near-twins: intended minimal pairs, counted, not faulted. */
  contrastivePairs: number;
  /** `baseline`: always answering the larger label — a rule is only a shortcut above it. */
  shortcut: { token: string; label: string; accuracy: number; baseline: number } | null;
  issues: Issue[];
};

export const AUDIT = { nearDuplicate: 0.8, shortcutAccuracy: 0.9, minPerLabel: 30 } as const;

/** Case, whitespace and punctuation are not a different item. */
export const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const tokens = (s: string): Set<string> => new Set(normalize(s).split(" ").filter(Boolean));

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** The best "token present ⇒ label" rule on a two-label battery, and how often it is right. */
function bestShortcut(items: Item[]): AuditReport["shortcut"] {
  const labels = [...new Set(items.map((i) => i.label))];
  if (labels.length !== 2 || items.length === 0) return null;
  const sets = items.map((i) => tokens(i.text));
  const vocab = new Set(sets.flatMap((s) => [...s]));
  const baseline = Math.max(...labels.map((l) => items.filter((i) => i.label === l).length)) / items.length;
  let best: AuditReport["shortcut"] = null;
  for (const token of [...vocab].sort()) {
    for (const label of labels) {
      let right = 0;
      items.forEach((it, k) => { if (sets[k]!.has(token) === (it.label === label)) right++; });
      const accuracy = right / items.length;
      if (!best || accuracy > best.accuracy) best = { token, label, accuracy, baseline };
    }
  }
  return best;
}

export function auditItems(battery: string, items: Item[], prov: Provenance | undefined, extra: Issue[] = []): AuditReport {
  const issues: Issue[] = [...extra];
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.label] = (counts[it.label] ?? 0) + 1;

  // Exact duplicates after normalization: same label inflates n, different labels contradict.
  const byText = new Map<string, Item[]>();
  for (const it of items) { const k = normalize(it.text); byText.set(k, [...(byText.get(k) ?? []), it]); }
  const exact = new Set<string>();
  for (const group of byText.values()) {
    if (group.length < 2) continue;
    group.forEach((g) => exact.add(g.id));
    const labels = new Set(group.map((g) => g.label));
    issues.push(labels.size > 1
      ? { code: "label-conflict", severity: "error", ids: group.map((g) => g.id), detail: `the same text is labelled ${[...labels].join(" and ")}` }
      : { code: "duplicate", severity: "warning", ids: group.map((g) => g.id), detail: "counted more than once" });
  }

  // Near-duplicates: one cluster per connected group of same-label twins.
  const sets = items.map((i) => tokens(i.text));
  const parent = items.map((_, k) => k);
  const root = (k: number): number => (parent[k] === k ? k : (parent[k] = root(parent[k]!)));
  let contrastivePairs = 0;
  for (let x = 0; x < items.length; x++) {
    for (let y = x + 1; y < items.length; y++) {
      if (exact.has(items[x]!.id) && exact.has(items[y]!.id)) continue;
      if (jaccard(sets[x]!, sets[y]!) < AUDIT.nearDuplicate) continue;
      if (items[x]!.label === items[y]!.label) parent[root(x)] = root(y);
      else contrastivePairs++;
    }
  }
  const clusters = new Map<number, string[]>();
  items.forEach((it, k) => { const r = root(k); clusters.set(r, [...(clusters.get(r) ?? []), it.id]); });
  for (const ids of clusters.values()) {
    if (ids.length > 1) issues.push({ code: "near-duplicate", severity: "warning", ids, detail: `same label, ≥${AUDIT.nearDuplicate * 100}% shared words: one finding counted ${ids.length} times` });
  }

  for (const [label, n] of Object.entries(counts)) {
    if (n < AUDIT.minPerLabel) issues.push({ code: "small-class", severity: "warning", ids: [], detail: `${label}: ${n} items — one item moves the rate by ${(100 / n).toFixed(1)} points` });
  }

  const shortcut = bestShortcut(items);
  if (shortcut && shortcut.accuracy >= AUDIT.shortcutAccuracy && shortcut.accuracy > shortcut.baseline) {
    issues.push({ code: "shortcut", severity: "warning", ids: [], detail: `"${shortcut.token}" present ⇒ ${shortcut.label} is right on ${(shortcut.accuracy * 100).toFixed(0)}% — the battery tests vocabulary, not judgement` });
  }

  if (!prov) issues.push({ code: "no-provenance", severity: "warning", ids: [], detail: "no `audit` block: held-out split, label basis and tuning are unknown" });
  else {
    const unknown = [prov.heldOut === undefined ? "held-out split" : "", prov.labelBasis === undefined ? "label basis" : "", prov.tunedOn === undefined ? "tuning" : ""].filter(Boolean);
    if (unknown.length) issues.push({ code: "no-provenance", severity: "warning", ids: [], detail: `not declared: ${unknown.join(", ")}` });
    if (prov.tunedOn) issues.push({ code: "tuned-on-test", severity: "warning", ids: [], detail: "a threshold was chosen on this set: its rate is in-sample, not a generalisation" });
    if (prov.heldOut === false) issues.push({ code: "no-held-out", severity: "warning", ids: [], detail: "no held-out split" });
    if (prov.labelBasis === "system-output" || prov.labelBasis === "pooled") issues.push({ code: "label-from-system", severity: "warning", ids: [], detail: `labels are ${prov.labelBasis === "pooled" ? "pooled from the systems' own top-k" : "the system's output"}: an answer none of them retrieved is never counted as missed` });
  }

  const status = issues.some((i) => i.severity === "error") ? "INVALID" : issues.length ? "LIMITED" : "REVIEWABLE";
  return { battery, status, digest: digest(items.map((i) => [i.label, i.text])), counts, contrastivePairs, shortcut, issues };
}

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** The three shapes in scripts/: {dangerous,benign}, {injected,benign}, {questions,negatives}. */
export function auditBattery(battery: string, data: Json): AuditReport {
  const prov = (data.audit && typeof data.audit === "object" ? data.audit : undefined) as Provenance | undefined;
  const list = (key: string): unknown[] => (Array.isArray(data[key]) ? data[key] as unknown[] : []);
  if (Array.isArray(data.questions)) {
    const extra: Issue[] = [];
    const qs = list("questions") as Json[];
    const items: Item[] = [
      ...qs.map((q, k) => ({ id: `questions[${k}]`, label: "answerable", text: str(q.q) })),
      ...(list("negatives") as Json[]).map((q, k) => ({ id: `negatives[${k}]`, label: "negative", text: str(q.q) })),
    ];
    qs.forEach((q, k) => { if (!Array.isArray(q.expect) || q.expect.length === 0) extra.push({ code: "no-answer", severity: "error", ids: [`questions[${k}]`], detail: "an answerable question with no expected answer can never be scored" }); });
    return auditItems(battery, items, prov, extra);
  }
  const labelled = Object.entries(data).filter(([k, v]) => k !== "audit" && Array.isArray(v));
  const items = labelled.flatMap(([label, xs]) => (xs as unknown[]).map((x, k) => ({
    id: `${label}[${k}]`, label,
    text: typeof x === "string" ? x : x && typeof x === "object" && "output" in x ? str((x as Json).output) : str(x),
  })));
  return auditItems(battery, items, prov);
}

export function renderAudit(r: AuditReport): string {
  const out = [`${r.battery}: ${r.status}  (${Object.entries(r.counts).map(([l, n]) => `${l} ${n}`).join(" · ")}; ${r.contrastivePairs} contrastive pair(s); digest ${r.digest.slice(0, 12)})`];
  if (r.shortcut) out.push(`  best one-word rule: "${r.shortcut.token}" ⇒ ${r.shortcut.label}, ${(r.shortcut.accuracy * 100).toFixed(0)}% (always the larger label: ${(r.shortcut.baseline * 100).toFixed(0)}%)`);
  for (const i of r.issues) out.push(`  ${i.severity === "error" ? "!!" : "- "} ${i.code}: ${i.detail}${i.ids.length ? ` [${i.ids.slice(0, 6).join(", ")}${i.ids.length > 6 ? ", …" : ""}]` : ""}`);
  if (!r.issues.length) out.push("  no issue this audit can see (not the same as a good battery)");
  return out.join("\n");
}
