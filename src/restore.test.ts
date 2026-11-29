import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { fileHistory, renderFileHistory } from "./history.ts";
import { countOccurrences, renderRestoreReport, restoreFile, type RestoreRequest } from "./restore.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

// Assembled at runtime, not written as one literal assignment, so this fixture
// itself does not trip the very credential rule it is exercising.
const PLANTED_VALUE = ["sk-ant-api03-", "Q".repeat(40)].join("");

const ALLOW: Policy = { version: 1, default: "allow", rules: [] };
const ASK: Policy = { version: 1, default: "allow", rules: [{ tool: "Edit", action: "ask", reason: "test ask rule" }] };
const DENY: Policy = { version: 1, default: "allow", rules: [{ tool: "Edit", action: "deny", reason: "test deny rule" }] };

function fixture(fileContent: string) {
  const dir = mkdtempSync(join(tmpdir(), "og-restore-"));
  const filePath = join(dir, "a.ts");
  writeFileSync(filePath, fileContent, "utf8");
  const ledger = new Ledger(join(dir, "ledger.db"));
  const editId = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Edit", cwd: dir,
    payload: { tool_input: { file_path: filePath, old_string: "const x = 1;", new_string: "const x = 2;" } },
  }).id;
  const req = (overrides: Partial<RestoreRequest> = {}): RestoreRequest => ({
    ledger,
    events: ledger.scanAll(),
    policy: ALLOW,
    projectPolicy: null,
    path: filePath,
    eventId: editId,
    yes: false,
    sessionId: "s",
    ...overrides,
  });
  return {
    dir, filePath, ledger, editId, req,
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

// ── countOccurrences ─────────────────────────────────────────────────────────

test("countOccurrences counts non-overlapping matches, and empty needle is zero", () => {
  assert.equal(countOccurrences("aXaXa", "a"), 3);
  assert.equal(countOccurrences("aXaXa", "aXa"), 1, "non-overlapping: the second aXa shares an 'a' with the first");
  assert.equal(countOccurrences("nothing here", "zzz"), 0);
  assert.equal(countOccurrences("anything", ""), 0);
});

// ── Task 2: restoreFile ───────────────────────────────────────────────────────

test("an allow decision applies the reverse edit, rewrites the file, and receipts it", () => {
  const f = fixture("prefix\nconst x = 2;\nsuffix\n");
  const report = restoreFile(f.req());
  assert.equal(report.status, "applied");
  if (report.status !== "applied") throw new Error("unreachable");
  assert.equal(readFileSync(f.filePath, "utf8"), "prefix\nconst x = 1;\nsuffix\n");
  assert.equal(report.decision, "allow");
  assert.equal(report.bytesAfter, report.bytesBefore); // "const x = 1;" and "const x = 2;" are the same length

  const receipts = f.ledger.scanAll().filter((e) => e.eventType === "restore");
  assert.equal(receipts.length, 1, "exactly one restore receipt, whether applied or not");
  const payload = JSON.parse(receipts[0]!.payload!);
  assert.equal(payload.file, f.filePath);
  assert.equal(payload.sourceEventId, f.editId);
  assert.equal(payload.decision, "allow");
  assert.equal(payload.applied, true);
  assert.equal(typeof payload.bytesBefore, "number");
  assert.equal(typeof payload.bytesAfter, "number");
  f.cleanup();
});

test("a Write event is not restorable — content was never recorded — and the file is untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-restore-write-"));
  const filePath = join(dir, "a.ts");
  writeFileSync(filePath, "whatever\n", "utf8");
  const ledger = new Ledger(join(dir, "ledger.db"));
  const writeId = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: dir,
    payload: { tool_input: { file_path: filePath, content: "whatever\n" } },
  }).id;
  const report = restoreFile({
    ledger, events: ledger.scanAll(), policy: ALLOW, projectPolicy: null,
    path: filePath, eventId: writeId, yes: false, sessionId: "s",
  });
  assert.equal(report.status, "not-restorable");
  assert.match(report.message, /not restorable: content was not recorded/);
  assert.equal(readFileSync(filePath, "utf8"), "whatever\n");
  assert.equal(ledger.scanAll().filter((e) => e.eventType === "restore").length, 0, "a rejection this early never wrote a receipt for a file it never looked at");
  ledger.close(); rmTree(dir);
});

test("a truncated payload is not restorable either", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-restore-trunc-"));
  const filePath = join(dir, "big.ts");
  writeFileSync(filePath, "y".repeat(100), "utf8");
  const ledger = new Ledger(join(dir, "ledger.db"));
  // Big enough that the ledger's own cap truncates it — the real path.
  const bigId = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: dir,
    payload: { tool_input: { file_path: filePath, content: "y".repeat(40_000) } },
  }).id;
  const report = restoreFile({
    ledger, events: ledger.scanAll(), policy: ALLOW, projectPolicy: null,
    path: filePath, eventId: bigId, yes: false, sessionId: "s",
  });
  assert.equal(report.status, "not-restorable");
  assert.match(report.message, /not restorable: content was not recorded/);
  ledger.close(); rmTree(dir);
});

test("an unknown event id is rejected as not-found", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ eventId: 999_999 }));
  assert.equal(report.status, "not-found");
  f.cleanup();
});

test("new_string missing from the current file — it changed since — is rejected, zero occurrences", () => {
  const f = fixture("nothing like the recorded new_string here\n");
  const report = restoreFile(f.req());
  assert.equal(report.status, "not-unique");
  if (report.status !== "not-unique") throw new Error("unreachable");
  assert.equal(report.occurrences, 0);
  assert.equal(readFileSync(f.filePath, "utf8"), "nothing like the recorded new_string here\n");
  f.cleanup();
});

test("new_string appearing twice is rejected as not unique, and the file is untouched", () => {
  const f = fixture("const x = 2;\nconst x = 2;\n");
  const report = restoreFile(f.req());
  assert.equal(report.status, "not-unique");
  if (report.status !== "not-unique") throw new Error("unreachable");
  assert.equal(report.occurrences, 2);
  assert.equal(readFileSync(f.filePath, "utf8"), "const x = 2;\nconst x = 2;\n");
  f.cleanup();
});

test("a deny decision refuses the restore, exactly like the live gate would", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ policy: DENY }));
  assert.equal(report.status, "denied");
  if (report.status !== "denied") throw new Error("unreachable");
  assert.equal(report.decision, "deny");
  assert.equal(readFileSync(f.filePath, "utf8"), "const x = 2;\n");
  const payload = JSON.parse(f.ledger.scanAll().find((e) => e.eventType === "restore")!.payload!);
  assert.equal(payload.decision, "deny");
  assert.equal(payload.applied, false);
  f.cleanup();
});

test("an ask decision without --yes refuses, exactly like a CLI with nobody to ask", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ policy: ASK, yes: false }));
  assert.equal(report.status, "denied");
  if (report.status !== "denied") throw new Error("unreachable");
  assert.equal(report.decision, "ask");
  assert.equal(readFileSync(f.filePath, "utf8"), "const x = 2;\n");
  f.cleanup();
});

test("an ask decision with --yes applies, and the receipt says so", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ policy: ASK, yes: true }));
  assert.equal(report.status, "applied");
  assert.equal(readFileSync(f.filePath, "utf8"), "const x = 1;\n");
  const payload = JSON.parse(f.ledger.scanAll().find((e) => e.eventType === "restore")!.payload!);
  assert.equal(payload.decision, "ask");
  assert.equal(payload.applied, true);
  f.cleanup();
});

test("a project policy can tighten a home allow into a deny, same as decideLayered elsewhere", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ policy: ALLOW, projectPolicy: DENY }));
  assert.equal(report.status, "denied");
  assert.equal(readFileSync(f.filePath, "utf8"), "const x = 2;\n");
  f.cleanup();
});

test("the built-in default policy allows an ordinary restore with no special rule involved", () => {
  const f = fixture("const x = 2;\n");
  const report = restoreFile(f.req({ policy: DEFAULT_POLICY }));
  assert.equal(report.status, "applied");
  f.cleanup();
});

// ── Task 3: history.ts renders the restore receipt back ──────────────────────

test("history file shows a restore event as kind restore, applied or refused", () => {
  const f = fixture("const x = 2;\n");
  restoreFile(f.req({ policy: DENY })); // refused — file untouched
  const denyChanges = fileHistory(f.ledger.scanAll(), f.filePath);
  const denyRestore = denyChanges.find((c) => c.kind === "restore");
  assert.ok(denyRestore, "the refusal still left a restore-kind change");
  assert.equal(denyRestore!.applied, false);
  assert.equal(denyRestore!.decision, "deny");
  assert.equal(denyRestore!.sourceEventId, f.editId);
  assert.match(renderFileHistory(f.filePath, denyChanges), /refused/);

  const applied = restoreFile(f.req({ policy: ALLOW }));
  assert.equal(applied.status, "applied");
  const changes = fileHistory(f.ledger.scanAll(), f.filePath);
  const restoreChanges = changes.filter((c) => c.kind === "restore");
  assert.equal(restoreChanges.length, 2, "both the refused and the applied attempt are recorded receipts");
  assert.equal(restoreChanges[1]!.applied, true);
  const rendered = renderFileHistory(f.filePath, changes);
  assert.match(rendered, /reversed #\d+/);
  // Chronological: the restore lines come after the Edit they reversed.
  const editIdx = rendered.indexOf(`#${String(f.editId).padStart(5)}`);
  const restoreIdx = rendered.indexOf("reversed");
  assert.ok(editIdx >= 0 && editIdx < restoreIdx);
  f.cleanup();
});

test("a restore event cannot itself be restored — multi-step rewind is out of scope", () => {
  const f = fixture("const x = 2;\n");
  restoreFile(f.req({ policy: ALLOW }));
  const restoreEvent = f.ledger.scanAll().find((e) => e.eventType === "restore")!;
  const again = restoreFile(f.req({ eventId: restoreEvent.id, events: f.ledger.scanAll() }));
  assert.equal(again.status, "not-restorable");
  f.cleanup();
});

// ── Task 2: redaction ─────────────────────────────────────────────────────────

test("renderRestoreReport redacts a value that leaked into the message", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-restore-secret-"));
  const filePath = join(dir, "b.ts");
  writeFileSync(filePath, `KEY=${PLANTED_VALUE}\n`, "utf8");
  const ledger = new Ledger(join(dir, "ledger.db"));
  const editId = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Edit", cwd: dir,
    payload: { tool_input: { file_path: filePath, old_string: "KEY=env", new_string: `KEY=${PLANTED_VALUE}` } },
  }).id;
  const report = restoreFile({
    ledger, events: ledger.scanAll(), policy: ALLOW, projectPolicy: null,
    path: filePath, eventId: editId, yes: false, sessionId: "s",
  });
  assert.equal(report.status, "applied");
  // The reverse writes "KEY=env" to disk — restoring is not a leak by itself,
  // it is the RENDERED report (which could otherwise echo the reversed text)
  // that must never show the planted value.
  assert.doesNotMatch(renderRestoreReport(report), /sk-ant-api03-Q/);
  ledger.close(); rmTree(dir);
});
