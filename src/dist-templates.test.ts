import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The Homebrew formula and Scoop manifest are templates (never run here: no brew, no Windows). What can be held:
// (the url is the PUBLIC mirror sudoemru/golden-gate: the source repo is private, brew/scoop cannot download from it, #117)
// they agree with each other, name the tarball the release workflow builds, and carry a real-looking sha256.
const root = join(import.meta.dirname, "..");
const formula = readFileSync(join(root, "docs", "dist", "homebrew", "opengate.rb"), "utf8");
const scoop = JSON.parse(readFileSync(join(root, "docs", "dist", "scoop", "opengate.json"), "utf8")) as Record<string, any>;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string; repository: { url: string } };

test("homebrew + scoop templates: same version, same tarball url, same sha256", () => {
  const url = /^\s*url "([^"]+)"/m.exec(formula)?.[1];
  const version = /^\s*version "([^"]+)"/m.exec(formula)?.[1];
  const sha = /^\s*sha256 "([0-9a-f]{64})"/m.exec(formula)?.[1];
  assert.ok(url && version && sha, "formula must carry url, version and a 64-hex sha256");
  assert.equal(url, `https://github.com/sudoemru/golden-gate/releases/download/v${version}/sudoemru-open-gate-${version}.tgz`);
  assert.equal(scoop.version, version);
  assert.equal(scoop.url, url);
  assert.equal(scoop.hash, sha);
});

test("templates carry the version in package.json (a release bump must not leave them behind)", () => {
  const version = /^\s*version "([^"]+)"/m.exec(formula)?.[1];
  assert.equal(version, pkg.version);
  assert.equal(scoop.version, pkg.version);
});

test("scoop template: the shim target is the package's bin and nothing needs a token", () => {
  assert.deepEqual(scoop.bin, [["dist\\cli.js", "opengate"]]);
  assert.equal(scoop.extract_dir, "package");
  assert.equal(scoop.license, "MIT");
  for (const text of [formula, JSON.stringify(scoop)]) assert.doesNotMatch(text, /authorization|bearer|ghp_|github_pat_/i);
});

test("package.json: repository points at a GitHub repo (npm provenance compares it with the workflow's repo)", () => {
  assert.match(pkg.repository.url, /^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/);
});
