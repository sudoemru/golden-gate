/**
 * Make a waste report publishable without making it useless.
 *
 * Our own launch plan (docs/launch.md §A.2) requires posting a REAL waste
 * report. A real report names real projects — clients, employers, unreleased
 * work — in every line. So the identifying half of each label is replaced and
 * the measuring half is kept:
 *
 *   /Users/me/acme-crm/src/lib/pseo.ts  →  project-a/…/pseo.ts
 *
 * The filename is the finding ("pseo.ts was read nine times"). The directory in
 * front of it is somebody's client. NUMBERS ARE NEVER TOUCHED — masking hides
 * identity, not the measurement, or the report stops being evidence.
 */
import { homedir } from "node:os";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

/** project-a … project-z, then project-aa. Assigned in first-seen order so a
 * report reads top to bottom consistently. */
function alias(n: number): string {
  let s = "";
  let i = n;
  do {
    s = ALPHABET[i % 26] + s;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return `project-${s}`;
}

const basename = (p: string): string => p.split("/").filter(Boolean).pop() ?? p;

/**
 * Map every label in a report to a safe one.
 *
 * Returns a map rather than mutating, so the caller can anonymise a rendered
 * report without the analysis ever knowing about it — the engine keeps working
 * on real paths and only the presentation changes.
 */
/** A Windows drive path (C:\\x or c:/x). */
const WIN_PATH = /^[A-Za-z]:[\\/]/;
/** One spelling for comparing paths: forward slashes, and a Windows path lower-cased (its file system ignores case). */
const comparable = (p: string): string => (WIN_PATH.test(p) ? p.replace(/\\/g, "/").toLowerCase() : p);

export function anonymise(labels: string[], opts: { home?: string } = {}): Map<string, string> {
  const home = (opts.home ?? homedir()).replace(/[\\/]$/, "");
  const homeKey = comparable(home);
  const projects = new Map<string, string>();
  const out = new Map<string, string>();

  for (const label of labels) {
    if (out.has(label)) continue;
    if (!label) {
      out.set(label, "…");
      continue;
    }

    // Measured 04.10 on Windows: a drive path does not start with "/", so it fell through to
    // "search target" below and was printed as it was — user name, project and all.
    const isPath = label.startsWith("/") || WIN_PATH.test(label);

    // A shell command: keep the verb, drop everything after it. Arguments are
    // where paths, hosts and occasionally secrets live.
    if (!isPath && /^\S+\s/.test(label) && !label.includes(" in ")) {
      out.set(label, `${label.split(/\s+/)[0]} …`);
      continue;
    }

    // A search target ("TODO in src") is the measurement itself — the pattern
    // is what was repeated, so hiding it would hide the finding.
    if (!isPath) {
      out.set(label, label);
      continue;
    }

    const key = comparable(label);
    const parts0 = label.replace(/\\/g, "/").split("/").filter(Boolean);
    if (!key.startsWith(homeKey + "/")) {
      // Outside home: a system or mount path can name the machine or the org.
      out.set(label, `…/${parts0[parts0.length - 1] ?? basename(label)}`);
      continue;
    }

    const rest = label.replace(/\\/g, "/").slice(home.length + 1);
    const parts = rest.split("/").filter(Boolean);
    if (parts.length <= 1) {
      out.set(label, `~/${parts[0] ?? ""}`);
      continue;
    }

    const project = parts[0]!;
    let name = projects.get(project);
    if (!name) {
      name = alias(projects.size);
      projects.set(project, name);
    }
    const file = parts[parts.length - 1]!;
    out.set(label, parts.length === 2 ? `${name}/${file}` : `${name}/…/${file}`);
  }

  return out;
}

/** Apply the mapping to a report's labels. The engine keeps real paths; only
 * what gets printed changes. */
export function anonymiseReport<T extends { items: Array<{ target: string }>; crossAgent: Array<{ target: string }> }>(
  report: T,
): T {
  const labels = [...report.items, ...report.crossAgent].map((i) => i.target);
  const map = anonymise(labels);
  const swap = <I extends { target: string }>(i: I): I => ({ ...i, target: map.get(i.target) ?? i.target });
  return { ...report, items: report.items.map(swap), crossAgent: report.crossAgent.map(swap) };
}
