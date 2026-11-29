import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The ONE answer to "is opengate enabled in Hermes?". `opengate init --harness hermes` and `opengate doctor`
 * both call this, so they cannot disagree (ledger note #205: init printed "NOT FINISHED YET" while doctor
 * said "enabled" on the same host, because init never looked at the file).
 *
 * A deliberately narrow YAML scan — no YAML dependency, and it must never say "enabled" for anything but a
 * direct `plugins.enabled` entry named opengate. Handles: block list (indented, or at the key's own indent),
 * flow list `[a, "opengate"]` (also over several lines), quoted items, whole-line and trailing comments,
 * other keys under `plugins:` (e.g. `clone_timeout_seconds`) before or after `enabled`, and `plugins: {enabled: [..]}`.
 * `plugins.disabled` and commented-out entries do not count.
 */

/** Remove a trailing ` # comment` that is not inside quotes; whole-line comments become empty. */
function stripComment(line: string): string {
  if (line.trim().startsWith("#")) return "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i).replace(/\s+$/, "");
  }
  return line.replace(/\s+$/, "");
}

function unquote(s: string): string {
  const t = s.trim();
  return /^(["']).*\1$/.test(t) && t.length >= 2 ? t.slice(1, -1).trim() : t;
}

/** Items of a flow sequence body (the text between `[` and `]`). */
function flowItems(body: string): string[] {
  return body.split(",").map(unquote).filter(Boolean);
}

function isOpengate(item: string): boolean {
  return unquote(item) === "opengate";
}

export function hermesEnabled(raw: string): boolean {
  const lines = raw.split(/\r?\n/).map(stripComment);
  const indent = (line: string): number => line.match(/^\s*/)![0].length;
  for (let i = 0; i < lines.length; i++) {
    const pluginLine = lines[i]!;
    const head = /^(\s*)plugins\s*:\s*(.*)$/.exec(pluginLine);
    if (!head) continue;
    const pluginIndent = head[1]!.length;
    // `plugins: {enabled: [opengate]}` on one line.
    const inlineMap = /^\{\s*(.*?)\s*\}$/.exec(head[2]!);
    if (inlineMap) {
      const m = /(?:^|,\s*)enabled\s*:\s*\[([^\]]*)\]/.exec(inlineMap[1]!);
      if (m && flowItems(m[1]!).some(isOpengate)) return true;
      continue;
    }
    if (head[2]!.trim()) continue; // `plugins: something` — not a mapping we understand
    let childIndent = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (!line.trim()) continue;
      const ind = indent(line);
      if (ind <= pluginIndent) break;
      if (childIndent < 0) childIndent = ind;
      if (ind !== childIndent) continue;
      const key = /^\s*enabled\s*:\s*(.*)$/.exec(line);
      if (!key) continue;
      const value = key[1]!.trim();
      if (value.startsWith("[")) {
        // Flow list, possibly continued over following lines until `]`.
        let text = value;
        for (let k = j + 1; !text.includes("]") && k < lines.length; k++) text += " " + lines[k]!.trim();
        const close = text.indexOf("]");
        if (flowItems(text.slice(1, close < 0 ? undefined : close)).some(isOpengate)) return true;
        continue;
      }
      if (value) continue; // `enabled: opengate` / `enabled: []` — scalar, not a list we accept
      // Block list: items are indented deeper than the key, or sit at the key's own indent.
      for (let k = j + 1; k < lines.length; k++) {
        const item = lines[k]!;
        if (!item.trim()) continue;
        const itemIndent = indent(item);
        const dash = /^\s*-(?:\s+(.*))?$/.exec(item);
        if (itemIndent < childIndent || (itemIndent === childIndent && !dash)) break;
        if (dash?.[1] !== undefined && isOpengate(dash[1])) return true;
      }
    }
  }
  return false;
}

/** Where Hermes keeps its config, derived from the plugin module path `<hermes home>/plugins/opengate/__init__.py`. */
export function hermesConfigPathFor(pluginModulePath: string, home?: string): string {
  const hermesHome = home ? join(home, ".hermes") : dirname(dirname(dirname(pluginModulePath)));
  return join(hermesHome, "config.yaml");
}

/** Reads the config at `configPath`; a missing or unreadable file is "not enabled" (Hermes will not load the plugin). */
export function hermesEnabledAt(configPath: string): boolean {
  try {
    if (!existsSync(configPath)) return false;
    return hermesEnabled(readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
}
