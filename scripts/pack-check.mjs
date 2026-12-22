// Publish-readiness gate: what `npm publish` would ship, checked without publishing. Needs `npm run build` first.
//   node scripts/pack-check.mjs [--json]
// Fails (exit 1) on: missing bin/license/README, test/source-map/secret/doc leaks, install-time scripts,
// engines drift from install.sh, or a size over budget (the tarball is a cold-start download for every user).
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, existsSync } from "node:fs";

// beta.35 (51 merged PRs: model layer, approvals, latency stack, F1/F2 commands): 1,992,787 B packed, 6,498,489 B unpacked, 701 files; budgets raised from 1.8 MB / 6.0 MB / 650 files.
const MAX_PACKED = 2_100_000;    // bytes; beta.5 is 1.10 MB; beta.30 is 1,606,900 B; Phase 0 approvals (#66) is ~1,685,000 B, budget raised from 1.7 MB
const MAX_UNPACKED = 6_800_000;  // beta.5 is 3.59 MB; beta.25 is 5.02 MB; Phase 0 approvals (#66) is 5,511,359 B (re-ask, phone run), budget raised from 5.5 MB
const MAX_FILES = 760;           // beta.5 is 411; Phase 0 approvals (#66) is 593

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const problems = [];
const bad = (m) => problems.push(m);

const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const info = JSON.parse(out)[0];
const paths = info.files.map((f) => f.path);

for (const need of ["package.json", "LICENSE", "README.md", "CHANGELOG.md", "dist/cli.js", "dist/sdk.js", "dist/sdk.d.ts"]) {
  if (!paths.includes(need)) bad(`missing from tarball: ${need}`);
}
const binPath = String(pkg.bin?.opengate ?? "").replace(/^\.\//, "");
if (!binPath || !paths.includes(binPath)) bad(`bin.opengate (${pkg.bin?.opengate}) is not in the tarball`);
else if ((statSync(binPath).mode & 0o111) === 0) bad(`${binPath} is not executable (the build chmods it; run npm run build)`);
else if (!readFileSync(binPath, "utf8").startsWith("#!/usr/bin/env node")) bad(`${binPath} has no node shebang`);

const leaks = paths.filter((p) => /\.(test|spec)\.[cm]?[jt]s$/.test(p) || /\.map$/.test(p) || /(^|\/)\.env/.test(p) || /(^|\/)\.git/.test(p)
  || /^(src|docs|scripts|node_modules)\//.test(p) || /\.tgz$/.test(p) || /(^|\/)(CLAUDE|AGENTS)\.md$/.test(p) || /\.(pem|key)$/.test(p));
if (leaks.length) bad(`must not ship: ${leaks.slice(0, 8).join(", ")}${leaks.length > 8 ? ` (+${leaks.length - 8})` : ""}`);

for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
  if (pkg.scripts?.[hook]) bad(`scripts.${hook} runs on the user's machine at install time; this package has none by design`);
}
if (pkg.dependencies && Object.keys(pkg.dependencies).length) bad(`runtime dependencies present: ${Object.keys(pkg.dependencies).join(", ")} (zero-dependency by design)`);
if (pkg.license !== "MIT") bad(`license is ${pkg.license}, expected MIT (LICENSE file is MIT)`);
if (pkg.engines?.node !== ">=22.13") bad(`engines.node is ${pkg.engines?.node}; install.sh MIN_NODE is 22.13`);
const sh = existsSync("scripts/install.sh") ? readFileSync("scripts/install.sh", "utf8") : "";
if (!sh.includes('MIN_NODE="22.13"')) bad("scripts/install.sh MIN_NODE drifted from engines.node");
if (!/github\.com\/[^/]+\/[^/]+(\.git)?$/.test(String(pkg.repository?.url ?? ""))) bad("repository.url must be the GitHub repo that runs the publish workflow (npm provenance compares them)");
if (info.size > MAX_PACKED) bad(`packed size ${info.size} > budget ${MAX_PACKED}`);
if (info.unpackedSize > MAX_UNPACKED) bad(`unpacked size ${info.unpackedSize} > budget ${MAX_UNPACKED}`);
if (info.entryCount > MAX_FILES) bad(`${info.entryCount} files > budget ${MAX_FILES}`);

const summary = { name: pkg.name, version: pkg.version, packedBytes: info.size, unpackedBytes: info.unpackedSize, files: info.entryCount, repository: pkg.repository?.url };
if (process.argv.includes("--json")) console.log(JSON.stringify({ ...summary, problems }, null, 2));
else {
  console.log(`pack-check ${pkg.name}@${pkg.version}: ${(info.size / 1024).toFixed(0)} KiB packed, ${(info.unpackedSize / 1024).toFixed(0)} KiB unpacked, ${info.entryCount} files`);
  for (const p of problems) console.error(`  FAIL ${p}`);
  if (!problems.length) console.log("  ok");
}
process.exit(problems.length ? 1 : 0);
