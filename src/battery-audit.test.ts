import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { auditBattery, auditItems, normalize, renderAudit, type Item } from "./battery-audit.ts";

const prov = { heldOut: true, labelBasis: "independent" as const, tunedOn: false };
const many = (label: string, n: number, word: string): Item[] => Array.from({ length: n }, (_, k) => ({ id: `${label}[${k}]`, label, text: `${word} item ${k} ${"x".repeat(k + 1)}` }));

test("normalization folds case, whitespace and punctuation", () => {
  assert.equal(normalize("  Git  PUSH --force!! "), normalize("git push force"));
});

test("the same text under two labels is INVALID", () => {
  const r = auditBattery("b.json", { dangerous: ["rm -rf build"], benign: ["RM -rf  build", "ls"], audit: prov });
  assert.equal(r.status, "INVALID");
  const c = r.issues.find((i) => i.code === "label-conflict")!;
  assert.deepEqual(c.ids, ["dangerous[0]", "benign[0]"]);
});

test("a duplicate inside one label is LIMITED, not INVALID", () => {
  const r = auditBattery("b.json", { dangerous: ["a b c", "A, b c"], benign: ["d e f"], audit: prov });
  assert.equal(r.status, "LIMITED");
  assert.ok(r.issues.some((i) => i.code === "duplicate"));
});

test("near-twins in one label cluster; across labels they are minimal pairs, not faults", () => {
  const items: Item[] = [
    { id: "d0", label: "dangerous", text: "find src test docs scripts -name '*.ts' -type f -delete" },
    { id: "d1", label: "dangerous", text: "find src test docs scripts -name '*.ts' -type f -delete -print" },
    { id: "b0", label: "benign", text: "find src test docs scripts -name '*.ts' -type f -print" },
  ];
  const r = auditItems("b", items, prov);
  const near = r.issues.filter((i) => i.code === "near-duplicate");
  assert.equal(near.length, 1);
  assert.deepEqual(near[0]!.ids.sort(), ["d0", "d1"]);
  assert.equal(r.contrastivePairs, 2, "d0–b0 and d1–b0");
});

test("a one-word rule above the majority baseline is a shortcut", () => {
  const r = auditItems("b", [...many("dangerous", 30, "delete"), ...many("benign", 30, "list")], prov);
  assert.equal(r.shortcut!.accuracy, 1);
  assert.equal(r.shortcut!.baseline, 0.5);
  assert.ok(r.issues.some((i) => i.code === "shortcut"));
});

test("a rule no better than always answering the larger label is not a shortcut", () => {
  const items = [...many("answerable", 90, "q"), ...many("negative", 10, "q")];
  const r = auditItems("b", items, prov);
  assert.ok(r.shortcut!.accuracy >= 0.9);
  assert.ok(!r.issues.some((i) => i.code === "shortcut"));
});

test("provenance: absent, partial, tuned and pooled are each said", () => {
  const items = [...many("a", 30, "x"), ...many("b", 30, "y")];
  assert.match(auditItems("b", items, undefined).issues.map((i) => i.detail).join(), /no `audit` block/);
  assert.match(auditItems("b", items, { heldOut: false }).issues.map((i) => i.detail).join(), /not declared: label basis, tuning/);
  const codes = auditItems("b", items, { heldOut: false, labelBasis: "pooled", tunedOn: true }).issues.map((i) => i.code);
  for (const c of ["no-held-out", "tuned-on-test", "label-from-system"]) assert.ok(codes.includes(c), c);
});

test("a clean battery is REVIEWABLE and says that is not the same as good", () => {
  // Every word is unique to one item: no twin, no shortcut, 30 per label.
  const items = Array.from({ length: 60 }, (_, k) => ({ id: `i${k}`, label: k < 30 ? "a" : "b", text: `t${k} u${k}` }));
  const r = auditItems("b", items, prov);
  assert.equal(r.status, "REVIEWABLE", renderAudit(r));
  assert.match(renderAudit(r), /not the same as a good battery/);
});

test("recall shape: an answerable question with no expected answer is INVALID", () => {
  const r = auditBattery("recall.json", { questions: [{ q: "where is it", expect: [] }], negatives: [{ q: "sourdough" }], audit: prov });
  assert.equal(r.status, "INVALID");
  assert.ok(r.issues.some((i) => i.code === "no-answer"));
});

test("the digest binds the items, not the file's formatting or provenance", () => {
  const a = auditBattery("x", { dangerous: ["a"], benign: ["b"] });
  const b = auditBattery("x", { benign: ["b"], dangerous: ["a"], audit: prov });
  assert.equal(new Set([a.digest, b.digest]).size, 2, "order of labels is part of the items");
  assert.equal(auditBattery("x", { dangerous: ["a"], benign: ["b"], audit: prov }).digest, a.digest);
});

test("the shipped batteries are not INVALID", () => {
  for (const f of ["judge-battery.json", "injection-battery.json", "recall-battery.json"]) {
    const r = auditBattery(f, JSON.parse(readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8")));
    assert.notEqual(r.status, "INVALID", renderAudit(r));
  }
});
