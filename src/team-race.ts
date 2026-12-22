/**
 * The two pure helpers of the team seam that the gate uses on EVERY decision path (team-gate.ts has the rest).
 *
 * Kept apart so that gate.ts does not statically import team-gate.ts: that pulled the hub, sync and bundle modules
 * (28 modules, ~360 KiB of JS) into every gate process, though gate-cmd.ts loads team-gate.ts only for a home that
 * is in a team (PR-5, measurement.md §5.97). No imports beyond a type.
 */
import type { Approval } from "./approver.ts";

/** Every name a rule goes by in a team policy's route/quorum: its reason text and the first 12 hex of its identity hash. */
export function ruleKeysOf(rule: { reason?: string } | null, idHash: string | null): string[] {
  return [...(rule?.reason ? [rule.reason] : []), ...(idHash ? [idHash.slice(0, 12)] : [])];
}

/**
 * Team and local approver answer the same ask. An approval wins at once, and so does a real denial; an answer that is
 * not a verdict (the team unreachable, a local approver that errored) is set aside for the other side's answer.
 */
export async function raceTeamAndLocal(team: Promise<Approval>, local: Promise<Approval>): Promise<{ answer: Approval; teamDown: boolean }> {
  const noVerdict = (a: Approval): boolean => a.via === "team-unreachable" || a.via === "error" || a.via === "none";
  let teamDown = false;
  const t = team.then((a) => { if (a.via === "team-unreachable") teamDown = true; return a; });
  const first = await Promise.race([t.then((a) => ({ a, i: 0 })), local.then((a) => ({ a, i: 1 }))]);
  if (!noVerdict(first.a)) return { answer: first.a, teamDown };
  const other = await (first.i === 0 ? local : t);
  return { answer: noVerdict(other) ? (first.i === 0 ? other : first.a) : other, teamDown };
}
