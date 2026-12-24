/**
 * Repo-policy contract hash (todo 27.4, decision #591).
 *
 * A repository can carry `.opengate/policy.json`; the gate layers it over the operator's own policy (it can only tighten).
 * The file arrives with the checkout, so a `git pull` can change what the gate enforces without anyone looking. This pins the
 * file's `contractHash` — sha256 of its canonical JSON (key order and whitespace do not matter) — the first time the gate
 * meets it ("first trust"), and from then on:
 *
 *   - same hash: nothing changes;
 *   - a different hash: the new policy is NOT applied. Calls that can change things (Bash and the file-writing tools) turn
 *     from allow into ASK, naming the old and new hash, until the operator runs `opengate repo-policy accept` in his own
 *     terminal (receipted `RepoPolicyAccepted`; a governance verb the gate also asks about);
 *   - `doctor` and `repo-policy status` show the pin and any pending change.
 *
 * Pins live in `$OPENGATE_HOME/repo-policy-pins.json` (0600), keyed by the policy file's absolute path. This file is only read
 * by the gate when a project policy exists, and is loaded lazily (the gate's static graph is capped).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { agentRefusal } from "./actor.ts";
import { Ledger } from "./ledger.ts";

export const pinsPath = (home: string): string => join(home, "repo-policy-pins.json");
export const repoPolicyFile = (dir: string): string => resolve(dir, ".opengate", "policy.json");

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canon(x)]));
  return v;
}
/** sha256 of the canonical JSON; text that is not JSON hashes as raw bytes (it then changes on any edit, which is the safe side). */
export function contractHash(text: string): string {
  let body: string;
  try { body = `json:${JSON.stringify(canon(JSON.parse(text)))}`; } catch { body = `raw:${text}`; }
  return createHash("sha256").update(body).digest("hex");
}

export type Pin = { hash: string; at: string; by: "first-use" | "operator" };
type Pins = { v: 1; pins: Record<string, Pin> };

export function readPins(home: string): Pins {
  try {
    const p = JSON.parse(readFileSync(pinsPath(home), "utf8")) as Partial<Pins>;
    if (p && p.v === 1 && p.pins && typeof p.pins === "object") {
      const pins: Record<string, Pin> = {};
      for (const [k, v] of Object.entries(p.pins)) if (v && typeof (v as Pin).hash === "string" && /^[0-9a-f]{64}$/.test((v as Pin).hash)) pins[k] = v as Pin;
      return { v: 1, pins };
    }
  } catch { /* none yet, or unreadable: nothing is pinned */ }
  return { v: 1, pins: {} };
}
function writePins(home: string, pins: Pins): void {
  const f = pinsPath(home);
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(pins, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
}

export type PinCheck =
  | { state: "none"; file: string }
  | { state: "first"; file: string; hash: string }
  | { state: "pinned"; file: string; hash: string; pin: Pin }
  | { state: "changed"; file: string; hash: string; pin: Pin };

/** Read-only. `none` = the repo has no policy file (or it cannot be read). */
export function checkPin(home: string, dir: string): PinCheck {
  const file = repoPolicyFile(dir);
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return { state: "none", file }; }
  const hash = contractHash(text);
  const pin = readPins(home).pins[file];
  if (!pin) return { state: "first", file, hash };
  return pin.hash === hash ? { state: "pinned", file, hash, pin } : { state: "changed", file, hash, pin };
}

/** Writes the pin (first use, or the operator's acceptance). Returns the previous pin if any. */
export function setPin(home: string, file: string, hash: string, by: Pin["by"], now: Date = new Date()): Pin | null {
  const all = readPins(home);
  const prev = all.pins[file] ?? null;
  all.pins[file] = { hash, at: now.toISOString(), by };
  writePins(home, all);
  return prev;
}

export const short = (h: string): string => h.slice(0, 12);
export const changeReason = (c: Extract<PinCheck, { state: "changed" }>): string =>
  `the repo policy ${c.file} changed since you trusted it (${short(c.pin.hash)} → ${short(c.hash)}) and is not applied until you accept it: opengate repo-policy accept (your own terminal)`;

/** What the gate does for a project policy, in one call: pins on first sight (with a receipt), reports a change. Never throws. */
export function gatePinStep(home: string, dir: string, ledger: Ledger | undefined): { reason: string } | null {
  try {
    const c = checkPin(home, dir);
    if (c.state === "first") {
      setPin(home, c.file, c.hash, "first-use");
      try { ledger?.append({ agent: "opengate", sessionId: "gate", eventType: "RepoPolicyPinned", cwd: dir, payload: { file: c.file, hash: c.hash, by: "first-use" } }); } catch { /* the pin stands */ }
      return null;
    }
    if (c.state === "changed") {
      const key = `${c.hash}`;
      // one receipt per distinct change, not one per call
      try {
        const seen = ledger?.database.prepare("SELECT 1 AS n FROM events WHERE event_type = 'RepoPolicyChangeHeld' AND json_extract(payload, '$.hash') = ? AND json_extract(payload, '$.file') = ? LIMIT 1").get(key, c.file);
        if (!seen) ledger?.append({ agent: "opengate", sessionId: "gate", eventType: "RepoPolicyChangeHeld", cwd: dir, payload: { file: c.file, hash: c.hash, pinned: c.pin.hash } });
      } catch { /* receipts are best effort */ }
      return { reason: changeReason(c) };
    }
  } catch { /* a pin failure never changes a decision: the project policy then applies as before */ }
  return null;
}

/** One doctor line for the project policy of `dir`; null when the repo has none. */
export function pinDoctorLine(home: string, dir: string): { ok: boolean; detail: string; fix?: string } | null {
  const c = checkPin(home, dir);
  if (c.state === "none") return null;
  if (c.state === "pinned") return { ok: true, detail: `repo policy ${c.file} pinned (contractHash ${short(c.hash)}, ${c.pin.by} ${c.pin.at.slice(0, 10)})` };
  if (c.state === "first") return { ok: true, detail: `repo policy ${c.file} not pinned yet (contractHash ${short(c.hash)}); the gate pins it on the first call in this repo` };
  return { ok: false, detail: changeReason(c), fix: "review the diff (git log -p .opengate/policy.json), then opengate repo-policy accept   (your own terminal)" };
}

export type PinCtx = { home: string; cwd: string; actor?: string; session?: string | null; env?: Record<string, string | undefined>; tty?: boolean; now?: Date };
const USAGE = "Usage: opengate repo-policy status [--dir <repo>] [--json] | accept [--dir <repo>]";

export function cmdRepoPolicy(args: string[], ctx: PinCtx): number {
  const sub = args[0] ?? "status";
  let dir = ctx.cwd, json = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--dir" && args[i + 1] && !args[i + 1]!.startsWith("--")) dir = resolve(ctx.cwd, args[++i]!);
    else { console.error(`opengate: unknown argument '${a}'\n${USAGE}`); return 2; }
  }
  if (sub !== "status" && sub !== "accept") { console.error(`opengate: ${USAGE}`); return 2; }
  const c = checkPin(ctx.home, dir);
  if (sub === "status") {
    if (json) { console.log(JSON.stringify(c, null, 2)); return 0; }
    if (c.state === "none") console.log(`No repo policy at ${c.file}.`);
    else if (c.state === "first") console.log(`Repo policy ${c.file}: not pinned yet (contractHash ${short(c.hash)}). The gate pins it on the first call in this repo; \`opengate repo-policy accept\` pins it now.`);
    else if (c.state === "pinned") console.log(`Repo policy ${c.file}: pinned, unchanged (contractHash ${short(c.hash)}, ${c.pin.by} ${c.pin.at}).`);
    else console.log(`CHANGED: ${changeReason(c)}\n  Until then the new policy is not applied and Bash/file-write calls in this repo ask.`);
    return 0;
  }
  const refusal = agentRefusal("`opengate repo-policy accept`", ctx.env, ctx.tty);
  if (refusal) { console.error(refusal); return 2; }
  if (c.state === "none") { console.error(`opengate: no repo policy at ${c.file}`); return 1; }
  if (c.state === "pinned") { console.log("Already pinned and unchanged; nothing to accept."); return 0; }
  const prev = setPin(ctx.home, c.file, c.hash, "operator", ctx.now);
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(join(ctx.home, "ledger.db"));
    ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType: "RepoPolicyAccepted", cwd: dir, payload: { by: ctx.actor ?? "operator", file: c.file, hash: c.hash, previous: prev?.hash ?? null } });
  } catch { /* the pin is written; a failed receipt must not undo it */ } finally { try { ledger?.close(); } catch { /* */ } }
  console.log(`Accepted: ${c.file} is pinned at ${short(c.hash)}${prev ? ` (was ${short(prev.hash)})` : ""}. It applies from the next call.`);
  return 0;
}

export const policyFileExists = (dir: string): boolean => existsSync(repoPolicyFile(dir));
