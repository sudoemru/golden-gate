/**
 * Repository-governance path class (plan v3 PR-6, H7): a write to what CI runs, to who must review, or to a list a CI
 * gate reads asks first; reading stays free.
 *
 * The red test is the incident: on 15.12.2026 a sub-agent appended its own migration to the approvals list the CI
 * check reads. Every string below is test DATA, judged by decide() and never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { PATH_GUARD_RULES, REPO_GOV_REASON } from "./path-guard.ts";
import { standingClass } from "./standing.ts";
import { builtinRuleLevel } from "./lease.ts";

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const asksGov = (command: string) => { const d = bash(command); return d.action === "ask" && d.reason === REPO_GOV_REASON; };
const tool = (name: string, file_path: string) => decide(DEFAULT_POLICY, name, name === "Write" ? { file_path, content: "x" } : { file_path, old_string: "a", new_string: "b" });
const lines = (...l: string[]) => l.join("\n");
const LIST = "ops/ci/destructive-ddl-approvals.txt";
const WF = ".github/workflows/ci.yml";

test("the incident: appending to the approvals list a CI check reads asks", () => {
  assert.ok(asksGov(`echo "20261215_drop_legacy.sql" >> ${LIST}`), bash(`echo x >> ${LIST}`).reason);
  assert.ok(asksGov(`echo x >> /home/u/repo/${LIST}`));
  assert.ok(asksGov(`cd ops/ci && echo y >> destructive-ddl-approvals.txt`));
});

test("shell writes to CI definitions, CODEOWNERS, pre-commit config and approval / allow lists ask", () => {
  for (const command of [
    lines(`cat > ${WF} <<'EOF'`, "on: push", "EOF"),
    `sed -i 's/npm test/true/' ${WF}`,
    `tee ${WF} < /tmp/ci.yml`,
    `cp /tmp/ci.yml ${WF}`,
    `mv /tmp/ci.yml .github/workflows/release.yaml`,
    `rm ${WF}`,
    `git rm ${WF}`,
    `truncate -s 0 ${WF}`,
    `python3 -c "open('${WF}','w').write('x')"`,
    "echo x > .gitlab-ci.yml",
    "echo x >> .circleci/config.yml",
    "echo '* @me' >> CODEOWNERS",
    "tee -a CODEOWNERS <<< '* @me'",
    "cp /tmp/owners .github/CODEOWNERS",
    "sed -i '/security/d' docs/CODEOWNERS",
    "git mv CODEOWNERS /tmp/CODEOWNERS.bak",
    "echo '- id: skip' >> .pre-commit-config.yaml",
    "mv /tmp/list.json config/egress-allowlist.json",
    "printf 'x\\n' > security/allow_list.yaml",
    "echo host.example >> deploy/allow-list.conf",
    "echo x >> release/Approvals.csv",
    `mv ${LIST} /tmp/`,
    `sudo tee -a ${LIST} <<< x`,
    `bash -c "echo x >> ${LIST}"`,
    `echo x >> "${LIST}"`,
    `echo x >> ./ops/ci/../ci/destructive-ddl-approvals.txt`,
  ]) assert.ok(asksGov(command), `${command.replace(/\n/g, " / ").slice(0, 80)} → ${bash(command).action}: ${bash(command).reason}`);
});

test("the file tools ask for the same paths", () => {
  for (const name of ["Write", "Edit", "MultiEdit"]) {
    for (const path of [`/home/u/repo/${WF}`, "/home/u/repo/.github/workflows/deploy.yaml", "/home/u/repo/CODEOWNERS", "/home/u/repo/.github/CODEOWNERS", `/home/u/repo/${LIST}`,
      "/home/u/repo/config/egress-allowlist.json", "/home/u/repo/.pre-commit-config.yaml", "/home/u/repo/.gitlab-ci.yml", "C:\\repo\\.github\\workflows\\ci.yml"]) {
      const d = tool(name, path);
      assert.equal(d.action, "ask", `${name} ${path}: ${d.reason}`);
      assert.equal(d.reason, REPO_GOV_REASON);
    }
  }
});

test("reading is free, and so is everything that only looks similar", () => {
  for (const command of [
    `cat ${LIST}`, `grep -n "runs-on" ${WF}`, "cat CODEOWNERS | head", `git diff -- ${WF}`, `diff a.txt ${LIST}`, `wc -l ${LIST} > /tmp/count`,
    `git log --oneline -- ${WF} CODEOWNERS`, `ls .github/workflows/`, `yamllint ${WF}`, `gh workflow run ci.yml`, `cp ${WF} /tmp/ci-copy.yml`,
    // source and prose with the word in the name
    "echo x >> src/approval-ttl.ts", "sed -i 's/a/b/' docs/concepts/approvals.md", "echo x > notes/approvals-meeting.md", "cp a.py tools/allowlist_check.py",
    "echo x > src/codeowners-parser.ts", "echo x > docs/codeowners.md", "mkdir -p .github/workflows", "echo x > .github/ISSUE_TEMPLATE/bug.md", "echo x > .github/dependabot.yml",
  ]) assert.notEqual(bash(command).reason, REPO_GOV_REASON, command);
  for (const path of ["/p/src/approval-ttl.ts", "/p/docs/approvals.md", "/p/src/allowlist.test.ts", "/p/.github/pull_request_template.md", "/p/docs/CODEOWNERS.md"]) assert.notEqual(tool("Write", path).reason, REPO_GOV_REASON, path);
  assert.equal(decide(DEFAULT_POLICY, "Read", { file_path: `/home/u/repo/${LIST}` }).action, "allow");
});

test("outside the blanket approval and every lease: the class is governance", () => {
  const rules = PATH_GUARD_RULES.filter((r) => r.reason === REPO_GOV_REASON);
  assert.equal(rules.length, 6, "five file-tool rules and one Bash rule");
  for (const r of rules) {
    assert.equal(r.action, "ask");
    assert.equal(builtinRuleLevel(r), "never");
    assert.deepEqual(standingClass(r), { klass: "governance", critical: true });
  }
});

test("a project can widen the list with rules of its own (tightening only)", () => {
  // Plain `command` / `file_path#canon` rules: the `command#canon` view keeps only what the built-in classes guard.
  const extra = [
    { tool: "Bash", argMatches: { command: "(?:>>?|\\btee\\b)[^|;&\\n]*release/signoff\\.md" }, action: "ask" as const, reason: "release sign-off list" },
    { tool: "Write", argMatches: { "file_path#canon": "release/signoff\\.md$" }, action: "ask" as const, reason: "release sign-off list" },
  ];
  const policy = { ...DEFAULT_POLICY, rules: [...extra, ...DEFAULT_POLICY.rules] };
  assert.equal(decide(policy, "Bash", { command: "echo ok >> release/signoff.md" }).action, "ask");
  assert.equal(decide(policy, "Write", { file_path: "/p/release/signoff.md", content: "ok" }).action, "ask");
  assert.equal(decide(policy, "Bash", { command: "cat release/signoff.md" }).action, "allow");
});

test("the new patterns stay inside the gate's time budget on hostile input", { timeout: 120_000 }, () => {
  const size = 200_000;
  const rep = (t: string) => t.repeat(Math.ceil(size / t.length)).slice(0, size);
  const only = { version: 1 as const, default: "allow" as const, extends: "none" as const, rules: PATH_GUARD_RULES.filter((r) => r.reason === REPO_GOV_REASON) };
  for (const t of ["approval", "approval.", "allowlist-", "a.txt ", ".github/workflows/", "codeowners ", "x-approval-", "approvals.txt ", "> approvals", "tee approval ", "git rm ", "allow_list.", ".txt", "a-", "approvalapproval.tx"]) {
    for (const command of [rep(t), `echo x >> ${rep(t)}`, `tee ${rep(t)}.txt`]) {
      const t0 = performance.now();
      decide(only, "Bash", { command });
      decide(only, "Write", { file_path: `/p/${command.slice(0, 60_000)}`, content: "x" });
      const ms = performance.now() - t0;
      assert.ok(ms < 5_000, `${JSON.stringify(t)}: ${Math.round(ms)} ms`);
    }
  }
});
