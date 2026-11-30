/**
 * #211: `npm i -g ./sudoemru-open-gate-<v>.tgz` replaced the installed gate without an ask, while `opengate update` asks as
 * "Changes the gate's own governance". The package-manager shapes (policy.ts, PKG_SELF_INSTALL), the files under the
 * install prefix and the governance files under ~/.opengate (path-guard.ts) ask; unrelated installs stay free.
 * Every string is test DATA, judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const file = (tool: string, file_path: string) => decide(DEFAULT_POLICY, tool, { file_path, content: "x", new_string: "x" }).action;

const ASKS = [
  "npm i -g ./sudoemru-open-gate-0.9.0-beta.12.tgz",
  "npm install -g @sudoemru/open-gate@latest",
  // the pre-beta.31 unscoped name and tarball are still the gate
  "npm install -g open-gate@0.9.0-beta.30",
  "npm i -g ./open-gate-0.9.0-beta.30.tgz",
  "npm install --global @sudoemru/open-gate",
  "npm i --location=global ./dist/sudoemru-open-gate.tgz && echo ok",
  "cd /tmp && npm i --global /x/sudoemru-open-gate-0.9.0.tgz",
  "npm -g i ./sudoemru-open-gate-1.2.3.tgz",
  "npm i -g typescript @sudoemru/open-gate@beta",
  "npm uninstall -g @sudoemru/open-gate",
  "npm rm -g opengate",
  "npm update -g @sudoemru/open-gate",
  "sudo npm i -g @sudoemru/open-gate",
  "FOO=1 npm i -g opengate",
  "bash -c 'npm i -g @sudoemru/open-gate'",
  "eval 'npm i -g @sudoemru/open-gate'",
  "/usr/local/bin/npm i -g @sudoemru/open-gate",
  "pnpm add -g @sudoemru/open-gate",
  "pnpm add --global ./sudoemru-open-gate-0.9.0.tgz",
  "yarn global add opengate",
  "bun add -g github:sudoemru/opengate",
  "npm i -g git+https://github.com/sudoemru/opengate.git",
  "npm i -g sudoemru/opengate",
  // nameless forms that replace it just as well
  "npm update -g",
  "npm up --global",
  "npm i -g .",
  "npm install -g ../opengate",
  "npm link",
  "npm link @sudoemru/open-gate",
  "echo start; npm link",
];
for (const c of ASKS) {
  test(`#211 asks: ${c}`, () => {
    const d = bash(c);
    assert.equal(d.action, "ask");
    assert.equal(d.reason, "Changes the gate's own governance");
  });
}

const FREE = [
  "npm install",
  "npm ci",
  "npm i -g typescript",
  "npm i -g @openai/codex",
  "npm i -g open-graph-scraper",
  "npm i -g gate-keeper",
  "npm i -g opengate-docs-tool",
  "npm i @sudoemru/open-gate",              // a local dependency of some project is not the installed gate
  "npm i -D opengate-docs",
  "yarn add @sudoemru/open-gate",
  "npm view @sudoemru/open-gate",
  "npm ls -g @sudoemru/open-gate",
  "npm pack @sudoemru/open-gate",
  "npm update",
  "npm update -g typescript",
  "npm link ../foo",
  "npm test",
  "npx open-gate doctor",
  "echo 'npm i -g @sudoemru/open-gate'",
  "git commit -m \"docs: npm i -g @sudoemru/open-gate\"",
  "grep -rn 'npm link' docs/",
  "echo run npm update -g later",
];
for (const c of FREE) test(`#211 free: ${c}`, () => assert.equal(bash(c).action, "allow"));

test("#211 a hostile 200 KB command stays linear for the package-manager rule", () => {
  const t0 = Date.now();
  for (const c of [`npm i ${"-g ".repeat(60_000)}`, `${"npm i -g x; ".repeat(15_000)}`, `npm ${"update ".repeat(30_000)}-g`, `npm i -g ${"./open-gate".repeat(15_000)}x`, "|".repeat(200_000), "(".repeat(200_000), `;${"/".repeat(200_000)}`, `${"$(".repeat(50_000)}npm i`, `${"a/".repeat(100_000)}npm`]) bash(c);
  assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
});

// ── the install prefix and ~/.opengate ──────────────────────────────────────
const PREFIX = "/home/me/.npm-global/lib/node_modules/@sudoemru/open-gate";
const WRITES = [
  `cp -r /tmp/pkg/. ${PREFIX}/`,
  `cp /tmp/cli.js ${PREFIX}/dist/cli.js`,
  `install /tmp/cli.js ${PREFIX}/dist/cli.js`,
  `rm -rf ${PREFIX}`,
  `rm ${PREFIX}/dist/policy.js`,
  `mv ${PREFIX} ${PREFIX}.old`,
  `rsync -a /tmp/pkg/ ${PREFIX}/`,
  `tar -xzf /tmp/sudoemru-open-gate.tgz -C ${PREFIX}`,
  `echo x > ${PREFIX}/package.json`,
  `sed -i 's/a/b/' ${PREFIX}/dist/cli.js`,
  `ln -sf /tmp/evil /home/me/.npm-global/bin/opengate`,
  `cp /tmp/evil /usr/local/bin/opengate`,
  `rm /home/me/.npm-global/bin/open-gate`,
  `cp /tmp/x ~/.opengate/approval-secret`,
  `echo x > ~/.opengate/sync.env`,
  `echo '{"auto":true}' > ~/.opengate/update.json`,
  `rm -f ~/.opengate/team/roots.json`,
  `cd /app && cp /tmp/cli.js node_modules/@sudoemru/open-gate/dist/cli.js`,
  `cp x $(npm root -g)/@sudoemru/open-gate/dist/cli.js`,
  `cp x $(npm root -g)/open-gate/dist/cli.js`,
  `cp /tmp/cli.js /home/me/.npm-global/lib/node_modules/open-gate/dist/cli.js`,
];
for (const c of WRITES) test(`#211 asks (install prefix / ~/.opengate): ${c}`, () => assert.equal(bash(c).action, "ask"));

const READS = [
  `ls ${PREFIX}`,
  `cat ${PREFIX}/package.json`,
  `cp ${PREFIX}/package.json /tmp/pkg.json`,
  `cp ${PREFIX}/dist/cli.js /tmp/cli.js.bak`,
  `diff -r ${PREFIX} /tmp/pkg`,
  `rm -f /app/node_modules/open-gate-docs/x.js`,
  `rm -f /app/node_modules/open-graph/x.js`,
  `cp /tmp/x /app/node_modules/open-gate-docs/x`,
  `cp /tmp/x /app/open-gate/x`,
  `rm -f node_modules/.package-lock.json`,
  `cp ~/.opengate/update.json /tmp/update.json`,
  `cat ~/.opengate/sync.env`,
  `opengate --version`,
  `which opengate`,
];
for (const c of READS) test(`#211 free (read or unrelated): ${c}`, () => assert.equal(bash(c).action, "allow"));

for (const tool of ["Write", "Edit", "MultiEdit"]) {
  for (const p of [`${PREFIX}/dist/cli.js`, `${PREFIX}/package.json`, "/app/node_modules/@sudoemru/open-gate/dist/cli.js", "~/.npm-global/bin/opengate", "~/.opengate/approval-secret", "~/.opengate/update.json", "~/.opengate/sync.env"]) {
    test(`#211 asks: ${tool} ${p}`, () => assert.equal(file(tool, p), "ask"));
  }
  for (const p of ["/app/node_modules/open-gate-docs/x.js", "/app/src/open-gate/x.ts", "/app/docs/opengate.md", "~/work/opengate/src/policy.ts"]) {
    test(`#211 free: ${tool} ${p}`, () => assert.equal(file(tool, p), "allow"));
  }
}

// Review: `(npm ` / `$(npm ` / backtick repeated made every start scan to the end of the line (quadratic, ~60 s on 200 KB).
for (const unit of ["(npm ", "$(npm ", "`npm ", "$(npm root -g)/"]) {
  test(`#211 linear on 200 KB of ${JSON.stringify(unit)}`, () => {
    const t = Date.now();
    bash(unit.repeat(Math.ceil(200_000 / unit.length)));
    assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
  });
}
