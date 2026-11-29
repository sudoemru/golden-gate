#!/usr/bin/env node
/**
 * Oracle self-check: admit a task only if its oracle can tell right from wrong.
 *
 *   untouched workdir FAILS · correct overlay PASSES · every wrong overlay FAILS
 *   + structural rules (a conflict task's answer lives only in the brain, etc.)
 *
 * Also reports DELIVERY per task — would the prompt hint or a recall of the
 * prompt hand the correct fact to an ON-arm agent at all? Informational: a
 * brain that never speaks cannot win, and that is worth knowing before paying.
 *
 * Writes admitted.json next to the task directory (task id -> sha256 of the task file);
 * run.mjs refuses a task whose file no longer matches its admission stamp, so
 * "never measure while authoring" is enforced, not hoped for.
 *
 *   node scripts/ablation/admit.mjs [--dir <task dir>]
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { admitTask, listTaskFiles } from "../../src/ablation.ts";
import { deliveryOf, seedBrain } from "../../src/ablation-seed.ts";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const dir = resolve(arg("dir", join(here, "../../docs", "tests", "ablation", "tasks")));
const stampFile = join(dir, "..", "admitted.json");

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "og-ablation-admit-")));
const stamp = {};
const rows = [];
try {
  for (const file of listTaskFiles(dir)) {
    const raw = readFileSync(file);
    const task = JSON.parse(raw.toString("utf8"));
    const a = admitTask(task, scratch);
    let delivery = null;
    if (a.admitted) {
      const og = join(scratch, `${task.id}-og`);
      const { ids } = seedBrain(og, task.brain.facts, "/work");
      // the fact whose delivery matters: the right one (conflict/derivable) or, for a stale-brain task, the WRONG one
      const target = task.family === "stale" ? task.brainWrong : task.answer;
      const correctIdx = task.brain.facts.findIndex((f) => f.supersededBy === undefined && f.content.includes(target));
      const d = deliveryOf(og, task.prompt, "/work");
      delivery = { hint: d.hintFactIds.includes(ids[correctIdx]), recall: d.recallFactIds.includes(ids[correctIdx]), staleOffered: task.brain.facts.some((f, i) => f.supersededBy !== undefined && (d.hintFactIds.includes(ids[i]) || d.recallFactIds.includes(ids[i]))) };
      stamp[task.id] = createHash("sha256").update(raw).digest("hex");
    }
    rows.push({ id: task.id, family: task.family, admitted: a.admitted, reasons: a.reasons, delivery });
  }
  writeFileSync(stampFile, JSON.stringify(stamp, null, 2) + "\n");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
for (const r of rows) {
  const d = r.delivery ? `hint ${r.delivery.hint ? "yes" : "NO "} · recall ${r.delivery.recall ? "yes" : "NO "}${r.delivery.staleOffered ? " · STALE OFFERED" : ""}` : "";
  console.log(`${r.admitted ? "ADMIT " : "REJECT"} ${r.family.padEnd(9)} ${r.id.padEnd(24)} ${d}${r.reasons.length ? "  " + r.reasons.join("; ") : ""}`);
}
for (const f of ["conflict", "derivable", "stale"]) {
  const of = rows.filter((r) => r.family === f);
  console.log(`${f}: ${of.filter((r) => r.admitted).length}/${of.length} admitted; delivery hint ${of.filter((r) => r.delivery?.hint).length}, recall ${of.filter((r) => r.delivery?.recall).length}`);
}
process.exitCode = rows.every((r) => r.admitted) ? 0 : 1;
