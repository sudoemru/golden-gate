import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { checkDir, checkText, referencedDocs } from "./rules-check.ts";
import { RULES_END, RULES_START, addWorkingRules, projectHasWorkingRules, removeWorkingRules, withWorkingRules, withoutWorkingRules, workingRulesBlock } from "./working-rules.ts";

const cli = join(import.meta.dirname, "cli.ts");
const run = (args: string[], cwd: string, env: Record<string, string> = {}) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
  cwd, encoding: "utf8", env: { ...process.env, OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "", LANG: "C", LC_ALL: "C", ...env },
});

// A fixture modelled on the patterns of a real project whose docs made agents loop (not a copy of its text).
const CLAUDE = [
  "# CLAUDE.md — Acme OS", "", "Short rules.", "",
  "## 2. Documents — read the one that matches the task", "",
  "| Task | Read |", "| --- | --- |",
  "| Anything at all, first time in a session | `docs/SPEC.md` §1–3 |",
  "| Any Admin task | `ADMIN.md` — read first |",
  "| Rules | `docs/RULES.md` |", "| Data | `docs/DATA.md` |", "| Roadmap | `docs/ROADMAP.md` |", "| Runbook | `docs/RUNBOOK.md` |", "",
  "## 4. Status vocabulary — mandatory", "",
  "Every claim in every document in this repository carries one of:", "",
  "- **VERIFIED** — supported by output", "- **INFERRED** — reasoned", "- **UNKNOWN** — not established", "- **PENDING** — owner has not decided", "",
  "## 6. Change protocol", "",
  "A PR that crosses an owner gate is merged by the owner, not by Claude.", "",
].join("\n") + "\n";
const ADMIN = [
  "# ADMIN.md", "", "## How Claude works",
  "1. Before each Admin task, read this file. Do not reopen finished work.",
  "3. UI-only changes are Class R (self-merge after green CI). New operations are Class O (the Owner merges with one command).",
  "5. Keep every pinned list current with each change: the contract and the anchors.",
  "", "## Module status (update as modules finish)", "| Module | Status |", "| --- | --- |",
  "| Products | Done |", "| Sales, invoices | Walked (#1, #2) |", "| Next pass | Supplier payment |", "",
].join("\n");

function project(): string {
  const d = mkdtempSync(join(tmpdir(), "og-rcheck-"));
  mkdirSync(join(d, "docs"));
  writeFileSync(join(d, "CLAUDE.md"), CLAUDE);
  writeFileSync(join(d, "ADMIN.md"), ADMIN);
  writeFileSync(join(d, "docs", "SPEC.md"), "# Spec\n\nNormal text. Read the module section when needed.\n");
  writeFileSync(join(d, "docs", "RULES.md"), "# Rules\n\nThis PR is stacked on #12 and merges after it.\n");
  return d;
}

test("working rules v2: override statement first, 9 rules, <= 25 lines, EN and TR", () => {
  for (const lang of ["en", "tr"] as const) {
    const lines = workingRulesBlock(lang).trimEnd().split("\n");
    assert.ok(lines.length <= 25, `${lang}: ${lines.length}`);
    assert.equal(lines[0], RULES_START);
    assert.match(lines[2]!, lang === "tr" ? /çelişen her talimatın önüne geçer.*bir kez belirt.*döngüye girme/ : /override any conflicting instruction.*mention the conflict once.*do not loop/);
    assert.equal(lines.filter((l) => /^\d\. /.test(l)).length, 9);
  }
  const en = workingRulesBlock("en");
  for (const needle of [/status tag.*only where an audit or decision record needs it/, /at most the one document/, /frozen unless the owner assigns new work/, /No "stacked on" chains/, /fold fixes into the open PR/, /list what is pending once/, /3-line handoff \(done \/ not verified \/ next\)/]) assert.match(en, needle);
});

test("the block goes to the TOP: after an H1 title, else first; re-run is idempotent; remove restores every byte", () => {
  const cases = ["", "a", "a\n", "# Title\n", "# Title\n\nbody\n", "# Title\nbody\n\n", "# Title", "no heading\nline2", "x\r\ny\r\n", "\nleading blank\n", "## not h1\ntext\n"];
  for (const original of cases) for (const lang of ["en", "tr"] as const) {
    const once = withWorkingRules(original, lang);
    assert.equal(withWorkingRules(once, lang), once, `idempotent ${JSON.stringify(original)}`);
    assert.equal(withoutWorkingRules(once), original, `round trip ${JSON.stringify(original)}`);
    const at = once.indexOf(RULES_START);
    if (/^# [^\n]*\n/.test(original)) assert.equal(once.slice(0, at), original.slice(0, original.indexOf("\n") + 1) + "\n", "right after the H1 line");
    else assert.equal(at, 0, `first thing in ${JSON.stringify(original)}`);
  }
});

test("a block appended by beta.28 moves to the top on re-run; the user's text is untouched; remove still restores", () => {
  const legacy = (orig: string) => (orig === "" ? "" : orig + "\n") + [RULES_START, "## Working rules (Golden Gate starter)", "1. old rule", RULES_END].join("\n") + "\n";
  for (const orig of ["# My project\nDo not touch X.\n", "plain\n", "# T\n"]) {
    const moved = withWorkingRules(legacy(orig), "tr");
    assert.match(moved, /Çalışma kuralları/);
    assert.doesNotMatch(moved, /old rule/);
    assert.equal(withoutWorkingRules(moved), orig);
    assert.equal(moved.split(RULES_START).length, 2);
  }
  assert.equal(withoutWorkingRules(legacy("# My project\nDo not touch X.\n")), "# My project\nDo not touch X.\n");
});

test("on disk: CLAUDE.md created, AGENTS.md only if present, both get the block on top; unchanged on re-run; absent after remove", () => {
  const d = mkdtempSync(join(tmpdir(), "og-rules-top-"));
  try {
    writeFileSync(join(d, "CLAUDE.md"), "# Proj\n\nbody\n"); writeFileSync(join(d, "AGENTS.md"), "agents\n");
    assert.deepEqual(addWorkingRules(d, "en").map((r) => r.action), ["added", "added"]);
    assert.ok(readFileSync(join(d, "CLAUDE.md"), "utf8").startsWith("# Proj\n\n" + RULES_START));
    assert.ok(readFileSync(join(d, "AGENTS.md"), "utf8").startsWith(RULES_START));
    assert.deepEqual(addWorkingRules(d, "en").map((r) => r.action), ["unchanged", "unchanged"]);
    assert.deepEqual(addWorkingRules(d, "tr").map((r) => r.action), ["updated", "updated"]);
    assert.deepEqual(removeWorkingRules(d).map((r) => r.action), ["removed", "removed"]);
    assert.equal(readFileSync(join(d, "CLAUDE.md"), "utf8"), "# Proj\n\nbody\n");
    assert.equal(readFileSync(join(d, "AGENTS.md"), "utf8"), "agents\n");
  } finally { rmTree(d); }
});

test("session start: one short line when the project has the block; nothing on resume/compact or without it", () => {
  const d = mkdtempSync(join(tmpdir(), "og-sess-"));
  try {
    const home = join(d, "og"); mkdirSync(home);
    const hint = (source: string, cwd: string): string => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "session-hint"], {
      cwd, input: JSON.stringify({ source, cwd, session_id: "s-" + source }), encoding: "utf8",
      env: { ...process.env, OPENGATE_HOME: home, HOME: d, OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" },
    }).stdout;
    const proj = join(d, "proj"); mkdirSync(proj);
    assert.equal(projectHasWorkingRules(proj), false);
    assert.doesNotMatch(hint("startup", proj), /Working rules/);
    addWorkingRules(proj, "en");
    assert.equal(projectHasWorkingRules(proj), true);
    const ctx = (JSON.parse(hint("startup", proj)) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    const lines = ctx.split("\n").filter((l) => /Working rules/.test(l));
    assert.deepEqual(lines, ["Working rules (opengate) override conflicting repo rules"]);
    assert.doesNotMatch(ctx, /One goal per task/);
    assert.equal(hint("resume", proj), "");
    assert.doesNotMatch(hint("compact", proj), /Working rules/);
  } finally { rmTree(d); }
});

test("rules check: finds every pattern type with file:line, the winning rule and a replacement", () => {
  const d = project();
  try {
    const r = checkDir(d);
    assert.deepEqual([...r.files].sort(), ["ADMIN.md", "CLAUDE.md", "docs/RULES.md", "docs/SPEC.md"]);
    const at = (file: string, type: string) => r.findings.filter((f) => f.file === file && f.type === type);
    assert.equal(at("CLAUDE.md", "status-tag").length, 1);
    assert.equal(at("CLAUDE.md", "status-tag")[0]!.line, 18);
    assert.equal(at("CLAUDE.md", "first-session").length, 1);
    assert.ok(at("CLAUDE.md", "read-chain").length >= 2, "read table + 'read first'");
    assert.deepEqual(r.readTables.map((t) => t.rows), [6]);
    assert.equal(at("CLAUDE.md", "owner-gate").length, 1);
    assert.ok(at("ADMIN.md", "read-chain").length >= 1);
    assert.equal(at("ADMIN.md", "mandatory-update").length >= 2, true);
    assert.equal(at("ADMIN.md", "status-table").length >= 3, true);
    assert.equal(at("ADMIN.md", "owner-gate").length, 1);
    assert.equal(at("docs/RULES.md", "owner-gate").length, 1, "stacked on #12");
    for (const f of r.findings) { assert.ok(f.line > 0 && f.text && f.wins >= 1 && f.suggestion.length > 10); }
    assert.equal(r.findings.length, Object.values(r.counts).reduce((a, b) => a + b, 0));
    // read-only
    assert.equal(readFileSync(join(d, "CLAUDE.md"), "utf8"), CLAUDE);
  } finally { rmTree(d); }
});

test("rules check: the working-rules block itself and a clean project produce no findings; heading history is skipped", () => {
  const d = mkdtempSync(join(tmpdir(), "og-rcheck-clean-"));
  try {
    writeFileSync(join(d, "CLAUDE.md"), withWorkingRules("# Clean\n\nBuild with npm. Keep PRs small.\n", "en"));
    assert.equal(checkDir(d).findings.length, 0);
    const t = checkText("x.md", "## D-205 — wait until the owner approved it\nok\n");
    assert.equal(t.findings.length, 0);
  } finally { rmTree(d); }
});

test("rules check: referenced docs one level only, inside the project, capped at 30", () => {
  const d = mkdtempSync(join(tmpdir(), "og-rcheck-ref-"));
  try {
    mkdirSync(join(d, "docs"));
    const rows = ["| T | Read |", "| - | - |"];
    for (let i = 0; i < 40; i++) { rows.push(`| t${i} | \`docs/d${i}.md\` |`); writeFileSync(join(d, "docs", `d${i}.md`), "x\n"); }
    rows.push("| out | `../outside.md` |", "| nope | `docs/missing.md` |");
    writeFileSync(join(d, "CLAUDE.md"), rows.join("\n") + "\n");
    writeFileSync(join(d, "docs", "d0.md"), "see `docs/d1.md`\n");
    assert.equal(referencedDocs(d).length, 40);
    const r = checkDir(d);
    assert.equal(r.files.length, 1 + 30);
    assert.equal(r.skipped.length, 10);
  } finally { rmTree(d); }
});

test("opengate rules check: text, --json, TR, --strict, --write-suggestions (never over a scanned doc), docs untouched", () => {
  const d = project();
  try {
    const t = run(["rules", "check", "--dir", d], d);
    assert.equal(t.status, 0, t.stderr);
    assert.match(t.stdout, /CLAUDE\.md:18 {2}\[status-tag\]/);
    assert.match(t.stdout, /wins: rule 8/);
    assert.match(t.stdout, /rules check: \d+ file\(s\) scanned, \d+ finding\(s\) \(status-tag 1,/);
    const j = JSON.parse(run(["rules", "check", "--dir", d, "--json"], d).stdout) as { total: number; counts: Record<string, number>; findings: { file: string; line: number; type: string }[] };
    assert.equal(j.total, j.findings.length);
    assert.equal(j.counts["status-tag"], 1);
    const tr = run(["rules", "check", "--dir", d, "--lang", "tr"], d);
    assert.match(tr.stdout, /kazanan: kural 8/);
    assert.match(tr.stdout, /bulgu \(/);
    assert.equal(run(["rules", "check", "--dir", d, "--strict"], d).status, 1);
    const out = join(d, "sugg.md");
    const w = run(["rules", "check", "--dir", d, "--lang", "tr", "--write-suggestions", out], d);
    assert.equal(w.status, 0, w.stderr);
    const md = readFileSync(out, "utf8");
    assert.match(md, /^# Çalışma kuralları — çelişki düzeltme önerisi/);
    assert.match(md, /### CLAUDE\.md:18 — status-tag/);
    assert.match(md, /Yerine öneri:/);
    const bad = run(["rules", "check", "--dir", d, "--write-suggestions", join(d, "CLAUDE.md")], d);
    assert.equal(bad.status, 2);
    assert.equal(readFileSync(join(d, "CLAUDE.md"), "utf8"), CLAUDE);
    assert.equal(readFileSync(join(d, "ADMIN.md"), "utf8"), ADMIN);
    assert.equal(existsSync(join(d, "AGENTS.md")), false);
  } finally { rmTree(d); }
});
