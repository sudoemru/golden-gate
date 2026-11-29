import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { buildCorpus, snapshot, differences, type Snapshot } from "./parse-fixtures.testkit.ts";

const FILE = new URL("../docs/tests/parse-fixtures.json", import.meta.url);
test("shell readers match the synthetic differential fixtures", {
  skip: !existsSync(FILE) && "no private parse fixtures here (public mirror or fresh clone)",
}, () => {
  const expected = JSON.parse(readFileSync(FILE, "utf8")) as Snapshot;
  const vectors = JSON.parse(readFileSync(new URL("../docs/tests/parity-vectors.json", import.meta.url), "utf8")).vectors;
  const actual = snapshot(buildCorpus(vectors));
  const diffs = differences(expected, actual);
  assert.equal(diffs.length, 0, `Shell reader changes (before -> after):\n${diffs.join("\n")}`);
});
