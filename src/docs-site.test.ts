import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
// @ts-expect-error plain ESM script, no declarations
import * as lib from "../scripts/docs-lib.mjs";

/**
 * The documentation site: generated reference pages cannot drift from the code, every command and MCP tool
 * has an entry, every environment variable is described, and the zero-dependency site builder works.
 * (`docs.test.ts` is the document store's test, an unrelated feature.)
 */
const ROOT = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** Commands the binary dispatches but that are not operator-facing: hook plumbing and help itself. */
const INTERNAL = new Set(["permission", "closeout", "session-hint", "help"]);

test("every command in `opengate help` has an entry in the generated CLI reference", () => {
  const cmds = [...lib.parseHelp(lib.helpText(ROOT)).keys()];
  assert.ok(cmds.length > 60, `parsed only ${cmds.length} commands`);
  const page = read("docs/reference/cli.md");
  for (const c of cmds) assert.ok(page.includes(`\n## ${c}\n`), `docs/reference/cli.md has no section for '${c}'`);
});

test("every command the binary dispatches is documented or explicitly internal", () => {
  const src = read("src/cli-main.ts");
  const body = src.slice(src.indexOf('switch (wantsHelp ? "help" : cmd) {'));
  const cases = [...body.matchAll(/^ {2}case "([a-z][a-z0-9-]*)":/gm)].map((m) => m[1]!);
  assert.ok(cases.length > 60);
  const page = read("docs/reference/cli.md");
  const undocumented = cases.filter((c) => !INTERNAL.has(c) && !new RegExp(`(^|[^a-z0-9-])${c}([^a-z0-9-]|$)`).test(page));
  assert.deepEqual(undocumented, [], `dispatched in cli-main.ts but missing from HELP and docs/reference/cli.md: ${undocumented.join(", ")} (add them to HELP, then run npm run docs:gen)`);
});

test("every command has a non-empty one-line summary in the table", () => {
  const empty = [...read("docs/reference/cli.md").matchAll(/^\| \[`([^`]+)`\]\(#[^)]*\) \|\s*\|$/gm)].map((m) => m[1]);
  assert.deepEqual(empty, [], "commands with no summary: add one to SUMMARY_OVERRIDES in scripts/docs-lib.mjs, or write it in HELP");
});

test("every MCP tool the server lists is in the generated MCP reference", async () => {
  const tools = await lib.loadTools(ROOT);
  assert.ok(tools.length >= 20);
  const page = read("docs/reference/mcp-tools.md");
  for (const t of tools) assert.ok(page.includes(`\n## ${t.name}\n`), `docs/reference/mcp-tools.md has no section for tool '${t.name}'`);
  assert.ok(page.includes(`expose ${tools.length} tools`), "the page states the wrong tool count");
});

test("the committed reference pages are what the code generates now (run npm run docs:gen)", async () => {
  const files = await lib.generate(ROOT);
  for (const [rel, text] of Object.entries(files)) assert.equal(read(rel), text, `${rel} is stale; run npm run docs:gen`);
});

test("every OPENGATE_* variable the source reads is in the environment reference", () => {
  const page = read("docs/reference/env-vars.md");
  const seen = new Set<string>();
  for (const f of readdirSync(join(ROOT, "src"))) {
    if (!f.endsWith(".ts") || /\.test\.ts$|\.testkit\.ts$/.test(f) || f === "tour.ts") continue;
    for (const m of readFileSync(join(ROOT, "src", f), "utf8").matchAll(/OPENGATE_[A-Z0-9]+(?:_[A-Z0-9]+)*/g)) seen.add(m[0]);
  }
  const missing = [...seen].filter((v) => !page.includes(v));
  assert.deepEqual(missing, [], `variables read in src/ but absent from docs/reference/env-vars.md: ${missing.join(", ")}`);
});

test("the nav lists only pages that exist, and relative links in them resolve", () => {
  const pages = lib.navPages(lib.loadNav(ROOT));
  for (const p of pages) assert.ok(existsSync(join(ROOT, "docs", p.path)), `nav lists missing docs/${p.path}`);
  const own = pages.map((p: { path: string }) => p.path).filter((p: string) => !/^(architecture|measurement|sync-guarantees|threat-model|harness-matrix)\.md$/.test(p));
  assert.deepEqual(lib.brokenLinks(ROOT, [...new Set<string>(own)]), []);
});

test("the Turkish mirror covers the key pages", () => {
  for (const p of ["index", "getting-started", "troubleshooting", "faq", "security-model", "guides/telegram-headless"]) {
    assert.ok(existsSync(join(ROOT, "docs/tr", `${p}.md`)), `docs/tr/${p}.md is missing`);
  }
  const nav = lib.navPages(lib.loadNav(ROOT)).filter((p: { lang: string }) => p.lang === "tr").map((p: { path: string }) => p.path);
  for (const p of ["tr/index.md", "tr/troubleshooting.md", "tr/faq.md", "tr/security-model.md", "tr/guides/telegram-headless.md"]) assert.ok(nav.includes(p), `${p} is not in the Turkish nav`);
});

test("the guides and reference cover the topics the docs promise", () => {
  const want = ["guides/telegram-headless", "guides/allow-hosts", "guides/policy-packs", "guides/backup", "guides/compliance-export", "guides/scan-in-ci",
    "concepts/ledger", "concepts/brain", "concepts/gate", "concepts/approvals", "concepts/sync", "concepts/halt", "concepts/lockdown", "concepts/team",
    "reference/policy", "reference/env-vars", "troubleshooting", "faq", "security-model", "getting-started"];
  for (const p of want) assert.ok(existsSync(join(ROOT, "docs", `${p}.md`)), `docs/${p}.md is missing`);
  const trouble = read("docs/troubleshooting.md").toLowerCase();
  for (const topic of ["identical-call", "two-minute", "409", "keychain", "tmpdir", "timeout"]) assert.ok(trouble.includes(topic), `troubleshooting does not mention ${topic}`);
});

test("the static site builds with no dependencies and rewrites links to .html", () => {
  const out = mkdtempSync(join(tmpdir(), "og-site-"));
  try {
    const written: string[] = lib.buildSite(ROOT, out);
    assert.equal(written.length, lib.navPages(lib.loadNav(ROOT)).length);
    for (const f of ["style.css", "index.html", "tr/index.html", "img/panel.png"]) assert.ok(existsSync(join(out, f)), `${f} was not written`);
    for (const rel of written) {
      const html = readFileSync(join(out, rel), "utf8");
      assert.ok(html.startsWith("<!doctype html>"));
      assert.ok(!/href="(?!https?:)[^"]*\.md[#"]/.test(html), `${rel} still links to a .md file`);
      for (const m of html.matchAll(/(?:href|src)="([^":#]+?)(?:#[^"]*)?"/g)) {
        const target = join(out, rel, "..", m[1]!);
        assert.ok(existsSync(target) && statSync(target).isFile(), `${rel}: dead link ${m[1]}`);
      }
    }
  } finally { rmTree(out); }
});

test("markdown conversion: tables, nested lists and code are handled, HTML is escaped, links rewritten", () => {
  const { html, headings } = lib.markdownToHtml([
    "# T", "", "## Part one", "", "| a | b |", "|---|---|", "| `x<y` | [l](other.md) |", "",
    "- one", "  - nested", "- two", "", "1. first", "2. second", "", "```sh", "echo '<b>' && true", "```", "",
    "text with **bold**, *em* and `code & more`.",
  ].join("\n"), (u: string) => u.replace(/\.md$/, ".html"));
  assert.match(html, /<h1 id="t">T<\/h1>/);
  assert.match(html, /<table><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead><tbody><tr><td><code>x&lt;y<\/code><\/td><td><a href="other.html">l<\/a><\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<ul><li>one<ul><li>nested<\/li><\/ul><\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<pre><code class="lang-sh">echo '&lt;b&gt;' &amp;&amp; true<\/code><\/pre>/);
  assert.match(html, /<strong>bold<\/strong>, <em>em<\/em> and <code>code &amp; more<\/code>/);
  assert.deepEqual(headings, [{ level: 2, text: "Part one", id: "part-one" }]);
});

test("the JSON policy examples in the docs load as written", () => {
  const home = mkdtempSync(join(tmpdir(), "og-docs-pol-"));
  try {
    for (const rel of ["docs/reference/policy.md", "docs/guides/allow-hosts.md"]) {
      const block = /```json\n([\s\S]*?)\n```/.exec(read(rel))?.[1];
      assert.ok(block, `${rel} has no json example`);
      const wanted = (JSON.parse(block) as { rules: unknown[] }).rules.length;
      writeFileSync(join(home, "policy.json"), block);
      const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "policy"], { env: hermeticEnv(home), encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, 0, `${rel}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.includes(`(${wanted} rule(s) of yours`), `${rel}: the loader did not see ${wanted} rule(s):\n${r.stdout.slice(0, 300)}`);
      assert.equal(r.stderr, "", `${rel}: the loader warned on stderr`);
    }
  } finally { rmTree(home); }
});

test("the README leads with the tour and the quickstart, and its docs links exist", () => {
  const readme = read("README.md");
  const top = readme.slice(0, readme.indexOf("## Install"));
  for (const must of ["opengate tour", "## Quickstart", "# Claude Code", "# Codex", "# Hermes", "## What it blocks", "## Honest limits", "docs/img/panel.png", "docs/measurement.md"]) {
    assert.ok(top.includes(must), `README top lacks ${must}`);
  }
  for (const m of readme.matchAll(/\]\((docs\/[^)#\s]+)/g)) assert.ok(existsSync(join(ROOT, m[1]!)), `README links missing ${m[1]}`);
});
