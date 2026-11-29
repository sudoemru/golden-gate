/** Synthetic differential fixtures: observations, not claims of correct shell semantics. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_POLICY, decide, normaliseInput } from "./policy.ts";
import { resolveHiddenCommands } from "./shell-resolve.ts";
import { canonCommand } from "./path-guard.ts";
import { commandSegments, lastCdTarget } from "./scope.ts";
import { destructiveKind, overwriteTargets } from "./checkpoint.ts";
import { programOf } from "./friction.ts";
import { STRUCTURED } from "./redos-inputs.testkit.ts";

export type Entry = { id: string; source: string; why: string; command: string };
export type Row = Entry & { readers: Record<string, unknown> };
export type Snapshot = { version: number; entries: Row[] };
type Vector = { tool?: string; input?: { command?: unknown } };

export function buildCorpus(vectors: Vector[]): Entry[] {
  const plan: [string, string, string][] = [
    ["empty-quotes", 'r""m "a b"', "Empty quote fragments hide rm from checkpoint."],
    ["ansi-rm", "$'r\\x6d' /tmp/x", "ANSI quoting hides rm from checkpoint."],
    ["alias", "alias zap='rm /tmp/x'; zap", "Alias resolution differs from checkpoint."],
    ["function", "zap(){ rm /tmp/x; }; zap", "Function resolution differs from checkpoint."],
    ["process-substitution", 'cat <(r""m /tmp/x)', "Process substitution hides a destructive command."],
    ["env-split", "env -S 'rm\\_/tmp/x'", "env -S interprets its own escape grammar."],
    ["comment-cd", "# ignored; cd /elsewhere", "Scope treats a comment suffix as cd."],
    ["escaped-space-cd", "cd /a\\ b; echo x", "Scope truncates an escaped-space target."],
    ["joined-redirection", 'echo x > "a""b"', "Checkpoint truncates joined quoted target."],
    ["two-heredocs", "cat <<A <<B\nfirst\nA\nrm /tmp/x\nB", "Multiple heredoc bodies exercise both strippers."],
    ["locale-quotes", '$"rm" /tmp/x', "Locale quote semantics differ from ordinary quotes."],
    ["ansi-escape", "$'\\E'", "Plan's inferred ESC versus E discrepancy."],
  ];
  const entries = plan.map(([name, command, why]) => ({ id: `plan:${name}`, source: "plan", command, why }));
  const commands = new Set<string>();
  for (const v of vectors) if (v.tool === "Bash" && typeof v.input?.command === "string") commands.add(v.input.command);
  for (const command of [...commands].sort()) entries.push({
    id: `parity:${createHash("sha256").update(command).digest("hex").slice(0, 16)}`,
    source: "parity", command, why: "Unique Bash command from parity-vectors.json.",
  });
  for (const [name, make] of Object.entries(STRUCTURED)) {
    // Six-level nesting at k=3 already exceeds 32 KiB; use k=1 for these four shapes.
    const k = ["bashc", "evalchain", "herestr", "substs"].includes(name) ? 1 : 3;
    entries.push({ id: `redos:${name}:k${k}`, source: "redos", command: make(k), why: `Structured ReDoS shape ${name}, fan-out ${k}.` });
  }
  if (new Set(entries.map(e => e.id)).size !== entries.length) throw new Error("duplicate fixture id");
  return entries;
}

export function capture({ command }: Entry): Record<string, unknown> {
  const readers: Record<string, () => unknown> = {
    normaliseInput: () => {
      const out = normaliseInput({ command }) as Record<string, unknown>;
      return Object.fromEntries(["command", "command_nobody", "command_assembled"].filter(k => Object.hasOwn(out, k)).map(k => [k, out[k]]));
    },
    resolveHiddenCommands: () => resolveHiddenCommands(command),
    canonCommand: () => canonCommand(command),
    decide: () => {
      // The built-in objects themselves, as parity's loadPolicy({home: emptyTempDir}) returns them: decide()
      // knows a built-in rule by identity (deny-first), so a copy would read a different gate.
      const d = decide(DEFAULT_POLICY, "Bash", { command }, {
        callsThisSession: 0, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0,
      }, "parse-fixtures", () => null, Date.UTC(2026, 0, 1));
      return { action: d.action, reason: d.reason, ...(d.rule && "id" in d.rule ? { ruleId: d.rule.id } : {}) };
    },
    commandSegments: () => commandSegments(command),
    destructiveKind: () => destructiveKind(command),
    programOf: () => programOf(command),
    // Capture the exported segment reader directly, without preprocessing with another reader.
    overwriteTargets: () => overwriteTargets(command),
    lastCdTarget: () => lastCdTarget(command, "/home/fixture", "linux"),
  };
  return Object.fromEntries(Object.entries(readers).map(([name, read]) => {
    try { return [name, { value: read() }]; }
    catch (error) { return [name, { throws: error instanceof Error ? { name: error.name, message: error.message } : { message: String(error) } }]; }
  }));
}

export function snapshot(entries: Entry[]): Snapshot {
  return { version: 1, entries: entries.map(entry => ({ ...entry, readers: capture(entry) })) };
}
const brief = (value: unknown) => {
  const s = JSON.stringify(value) ?? "<absent>";
  return s.length > 220 ? `${s.slice(0, 220)}… (${s.length} chars)` : s;
};
export function differences(before: Snapshot, after: Snapshot): string[] {
  const diffs: string[] = [];
  if (before.version !== after.version) diffs.push(`version: ${before.version} -> ${after.version}`);
  const old = new Map(before.entries.map(e => [e.id, e]));
  const next = new Map(after.entries.map(e => [e.id, e]));
  for (const id of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(id), b = next.get(id);
    if (!a || !b) { diffs.push(`${id} entry: ${a ? "present" : "absent"} -> ${b ? "present" : "absent"}`); continue; }
    for (const key of ["source", "why", "command"] as const) if (a[key] !== b[key]) diffs.push(`${id} ${key}: ${brief(a[key])} -> ${brief(b[key])}`);
    for (const reader of new Set([...Object.keys(a.readers), ...Object.keys(b.readers)])) {
      if (!isDeepStrictEqual(a.readers[reader], b.readers[reader])) diffs.push(`${id} ${reader}: ${brief(a.readers[reader])} -> ${brief(b.readers[reader])}`);
    }
  }
  return diffs;
}
