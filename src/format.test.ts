import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtBytes } from "./format.ts";

test("fmtBytes uses IEC units for 1024-based byte values", () => {
  assert.equal(fmtBytes(240_214_016), "229.1 MiB");
  assert.equal(fmtBytes(1536), "1.5 KiB");
  assert.equal(fmtBytes(12), "12 B");
});
