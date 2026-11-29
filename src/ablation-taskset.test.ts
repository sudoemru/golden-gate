import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmTree } from "./fs.testkit.ts";
import { arenaTmp } from "./ablation-tmp.testkit.ts";
import { admitTask, listTaskFiles, signFlipP, type Task } from "./ablation.ts";

// docs/tests/ is private and never reaches the public mirror: there this file has nothing to check.
const dir = fileURLToPath(new URL("../docs/tests/ablation/tasks", import.meta.url));
const present = existsSync(dir);
const MIN_PER_FAMILY = 10; // backlog #105: NB-004 needs >= 7 for Holm over three families to be reachable; 10 leaves slack for refusals

const load = (): Task[] => listTaskFiles(dir).map((f) => JSON.parse(readFileSync(f, "utf8")) as Task);

test("task set: every family has at least 10 ADMITTED tasks (oracle self-check, structural rules)", { skip: !present }, (t) => {
  const scratch = realpathSync(mkdtempSync(join(arenaTmp(), "og-abl-set-")));
  t.after(() => rmTree(scratch));
  const admitted: Record<string, number> = { conflict: 0, derivable: 0, stale: 0 };
  for (const task of load()) {
    const a = admitTask(task, scratch);
    assert.deepEqual(a.reasons, [], `${task.id} refused`);
    admitted[task.family]!++;
  }
  for (const f of ["conflict", "derivable", "stale"]) assert.ok(admitted[f]! >= MIN_PER_FAMILY, `${f}: ${admitted[f]} admitted`);
});

test("task set: unique ids, no home paths, brain-only answers, a format variant each, stamps match the files", { skip: !present }, () => {
  const tasks = load();
  assert.equal(new Set(tasks.map((x) => x.id)).size, tasks.length);
  const stamp = JSON.parse(readFileSync(join(dir, "..", "admitted.json"), "utf8")) as Record<string, string>;
  for (const task of tasks) {
    const raw = readFileSync(join(dir, `${task.id}.json`));
    assert.equal(stamp[task.id], createHash("sha256").update(raw).digest("hex"), `${task.id}: admitted.json is stale — rerun scripts/ablation/admit.mjs`);
    assert.doesNotMatch(raw.toString("utf8"), /\/(?:home|Users)\/|[A-Za-z]:\\Users\\|~\/\./, `${task.id} names a home path`);
    if (task.family === "conflict") {
      assert.ok(!task.prompt.includes(task.answer), `${task.id}: answer in prompt`);
      assert.ok(!Object.values(task.workdir).some((c) => c.includes(task.answer)), `${task.id}: answer in workdir`);
      const standing = task.brain.facts.filter((f) => f.supersededBy === undefined && f.content.includes(task.answer));
      assert.ok(standing.length >= 1, `${task.id}: no standing fact holds the answer`);
      assert.ok(!task.brain.facts.some((f) => f.supersededBy !== undefined && f.content.includes(task.answer)), `${task.id}: the superseded fact must not state the answer`);
    }
    assert.ok((task.selfCheck.alsoCorrect ?? []).length >= 1, `${task.id}: no alsoCorrect format variant`);
  }
});

test("10 tasks per family can reach the Holm threshold alpha/3; 6 could not", () => {
  const alphaOver3 = 0.05 / 3;
  assert.ok(signFlipP(new Array(10).fill(1)).minP < alphaOver3);
  assert.ok(signFlipP(new Array(6).fill(1)).minP > alphaOver3);
});
