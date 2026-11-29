import { test } from "node:test";
import assert from "node:assert/strict";
import { CUT_MARK, renderStep, stepProblems } from "./skill-forge-quality.ts";
import { parametrize } from "./skill-procedures.ts";

test("parametrize: a sed substitution is not a branch name (s/0.9/1.0/ stayed intact)", () => {
  const cmd = "sed -i 's/0\\.9\\.0-beta\\.16/0.9.0-beta.17/g; s/4ee0c/4370c/g' docs/dist/scoop/opengate.json";
  const p = parametrize(cmd);
  assert.ok(!p.params.includes("branch"), p.text);
  assert.ok(p.text.includes("s/0\\.9\\.0-beta\\.16/0.9.0-beta.17/g"), p.text);
  assert.deepEqual(stepProblems(p.text), []);
});

test("parametrize: a real ticket branch is still a parameter", () => {
  const p = parametrize("git push origin emru/123-fix && git checkout fix/42");
  assert.ok(p.params.includes("branch"));
  assert.ok(!p.text.includes("emru/123") && !p.text.includes("fix/42"), p.text);
});

test("stepProblems: heredoc, cut, unbalanced quote, parameter inside a sed pattern; a plain command has none", () => {
  assert.deepEqual(stepProblems("cd {repo} && cat > final.sh <<'EOF'\nline\nEOF"), ["heredoc"]);
  assert.deepEqual(stepProblems("python3 - <<EOF\nprint(1)\nEOF"), ["heredoc"]);
  assert.deepEqual(stepProblems(`echo ${"x".repeat(394)}${CUT_MARK}`), ["cut"]);
  assert.deepEqual(stepProblems("ssh host 'md5sum /var/www/x.php"), ["quote"]);
  assert.deepEqual(stepProblems("sed -i '{branch}\\.9\\.0/x/' f"), ["placeholder-in-pattern"]);
  assert.deepEqual(stepProblems("sed -i s/{branch}\\.9/x/ f"), ["placeholder-in-pattern"]);
  assert.deepEqual(stepProblems("git push origin {branch} 2>&1 | tail -2"), []);
  assert.deepEqual(stepProblems("ssh root@{host} 'md5sum {path}'"), []);
  assert.deepEqual(stepProblems("echo it's"), ["quote"]);
  assert.deepEqual(stepProblems(`echo "a \\"b\\" c"`), []);
});

test("renderStep: a runnable step is printed plain; a broken one says why instead of looking runnable", () => {
  assert.equal(renderStep(1, "npm test"), "1. `npm test`");
  const h = renderStep(4, "cd {repo} && cat > final.sh <<'EOF'\nbody\nEOF");
  assert.match(h, /^4\. `cd \{repo\} && cat > final\.sh <<'EOF'` \(the heredoc body is not kept/);
  assert.ok(!h.includes("multi-line"), h);
  assert.match(renderStep(2, `echo ${"y".repeat(390)}${CUT_MARK}`), /cut at 400 characters/);
  assert.match(renderStep(3, "echo a\necho b"), /\(multi-line; see the receipted call\)$/);
});
