// The Hermes plugin shells out to the opengate CLI. The path written at `opengate init` time goes stale when the
// package is renamed (`open-gate` → `@sudoemru/open-gate`) or reinstalled under another prefix; the generated Python
// plugin therefore re-resolves it at runtime. This is the TypeScript twin of that resolver, used by `doctor` and
// `update` to say whether the registered path is stale and what the plugin would run instead. Read-only.
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { homedir } from "node:os";
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME } from "./pkg-name.ts";

const isLegacy = (p: string): boolean => p.includes(`${sep}node_modules${sep}${LEGACY_PACKAGE_NAME}${sep}`);

const usable = (p: string): boolean => {
  try { return statSync(p).isFile() && (accessSync(p, constants.X_OK), true); } catch { return false; }
};

/** Candidate CLI paths in the order the plugin tries them (the registered path first, then PATH, then known installs). */
export function hermesBinCandidates(registered: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  const out: string[] = [];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, "opengate");
    if (usable(p)) { try { out.push(realpathSync(p)); } catch { out.push(p); } break; }
  }
  const roots: string[] = [];
  const marker = `${sep}node_modules${sep}`;
  const at = registered.indexOf(marker);
  if (at > 0) roots.push(registered.slice(0, at + marker.length - 1)); // same prefix, other package name
  roots.push(join(home, ".npm-global", "lib", "node_modules"), join(home, ".local", "lib", "node_modules"),
    "/usr/local/lib/node_modules", "/usr/lib/node_modules", "/opt/homebrew/lib/node_modules");
  for (const r of roots) for (const pkg of [PACKAGE_NAME, LEGACY_PACKAGE_NAME]) out.push(join(r, pkg, "dist", "cli.js"));
  // A path inside the legacy directory is the OLD build: try it only when nothing current is installed.
  if (isLegacy(registered)) out.push(registered); else out.unshift(registered);
  return out;
}

/** What the generated plugin would run right now, or null when nothing is installed. */
export function resolveHermesBin(registered: string, env?: NodeJS.ProcessEnv, home?: string): string | null {
  return hermesBinCandidates(registered, env, home).find(usable) ?? null;
}

/** The `_BIN = "…"` path of a plugin module we generated, or null when the file is not ours / unreadable. */
export function pluginRegisteredBin(modulePath: string): string | null {
  try {
    const lit = /^_BIN = (".*")$/m.exec(readFileSync(modulePath, "utf8"))?.[1];
    return lit ? (JSON.parse(lit) as string) : null;
  } catch { return null; }
}

export type PluginBinStatus = { registered: string; stale: boolean; resolvesTo: string | null };

/** Is the plugin's registered path gone (stale), and does the runtime resolver still find a CLI? null = not ours / fine to skip. */
export function pluginBinStatus(modulePath: string, env?: NodeJS.ProcessEnv, home?: string): PluginBinStatus | null {
  if (!existsSync(modulePath)) return null;
  const registered = pluginRegisteredBin(modulePath);
  if (!registered) return null;
  const stale = !usable(registered) || isLegacy(registered);
  return { registered, stale, resolvesTo: resolveHermesBin(registered, env, home) };
}

/** One advisory line for `opengate update`, or null when the plugin path is fine. */
export function stalePluginLine(modulePath: string): string | null {
  const s = pluginBinStatus(modulePath);
  if (!s || !s.stale) return null;
  return s.resolvesTo
    ? `Hermes plugin: its registered path (${s.registered}) is stale; the plugin finds ${s.resolvesTo} at runtime. Run \`opengate init --harness hermes\` to rewrite it.`
    : `Hermes plugin: its registered path (${s.registered}) is gone and no opengate install was found — every gated call will be denied. Run \`opengate init --harness hermes\`.`;
}
