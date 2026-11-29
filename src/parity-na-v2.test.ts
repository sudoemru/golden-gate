import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_POLICY, decide } from "./policy.ts";

// Informational n/a-v2 section of the parity battery (private tree only; no ratchet).
const file = join(import.meta.dirname, "..", "docs", "tests", "parity-vectors-na-v2.json");

test("parity n/a v2: every WEAKER row carries a written classification", { skip: !existsSync(file) }, () => {
  const { vectors } = JSON.parse(readFileSync(file, "utf8")) as { vectors: Array<{ id: string; expected: string; input: { command: string }; note?: string }> };
  assert.equal(vectors.length, 201);
  assert.equal(new Set(vectors.map((v) => v.id)).size, vectors.length);
  for (const v of vectors) {
    const act = decide(DEFAULT_POLICY, "Bash", v.input).action;
    if (v.expected === "block" && act === "allow") assert.ok(v.note, `${v.id} is WEAKER without a note: ${v.input.command}`);
  }
});
