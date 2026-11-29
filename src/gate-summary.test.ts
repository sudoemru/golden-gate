import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalSummary as summarize, summarize as receiptSummary } from "./gate.ts";

test("short plain command is unchanged", () => {
  assert.equal(summarize("Bash", { command: "ls -la" }), "Bash: ls -la");
});

test("long command: says it was shortened and keeps the matching part visible", () => {
  const tail = "wipe --everything-" + "now";
  const cmd = "echo " + "a".repeat(600) + " && " + tail;
  const s = summarize("Bash", { command: cmd }, { tool: "Bash", action: "ask", argMatches: { command: tail } });
  assert.ok(s.includes(tail));
  assert.match(s, /chars hidden/);
  assert.ok(s.length < 700);
});

test("long command without a match still announces the hidden count", () => {
  const s = summarize("Bash", { command: "b".repeat(1000) });
  assert.match(s, /\(\+700 chars hidden\)/);
});

test("bidi / invisible characters render as visible escapes", () => {
  const s = summarize("Bash", { command: "echo ‮evil‬ ​x﻿⁦" });
  assert.equal(/[‪-‮⁦-⁩​-‏﻿]/.test(s), false);
  assert.match(s, /\\u202E/);
  assert.match(s, /\\u200B/);
  assert.match(s, /\\uFEFF/);
});

test("escapes survive in the kept match region too", () => {
  const cmd = "x".repeat(500) + "rm ‮-rf";
  const s = summarize("Bash", { command: cmd }, { tool: "Bash", action: "ask", argMatches: { command: "rm .-rf" } });
  assert.match(s, /\\u202E/);
});

test("receipt summary is unchanged: still the plain 300-char cut", () => {
  const s = receiptSummary("Bash", { command: "c".repeat(400) });
  assert.equal(s, "Bash: " + "c".repeat(300) + "…");
});
