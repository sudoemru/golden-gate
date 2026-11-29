#!/usr/bin/env node
/**
 * Historical ledger schemas (NB-011): for every commit that moved SCHEMA_VERSION (plus the F0 ledger),
 * build a ledger with THAT commit's own code and record what it left in sqlite_master. The test
 * `src/schema-history.test.ts` upgrades each one with today's code and compares it with a fresh ledger:
 * a ledger that has lived through every migration must end up with the same schema as a new one.
 *
 *   node scripts/schema-history.mjs            # print what would be written
 *   node scripts/schema-history.mjs --write    # (re)write src/schema-history.testkit.json
 *
 * Needs git history (not available in the public mirror); the test only reads the JSON. Each commit's
 * source is extracted with `git archive` into a temp dir and run there — nothing in the working tree is
 * touched. A commit whose code no longer runs on this Node is reported and skipped, never guessed.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(repo, "src", "schema-history.testkit.json");
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const bumps = git("log", "--reverse", "--format=%H", "-G", "SCHEMA_VERSION = [0-9]+", "--", "src/migrate.ts").split("\n").filter(Boolean);
const first = git("log", "--reverse", "--format=%H", "--diff-filter=A", "--", "src/ledger.ts").split("\n")[0];
const commits = [first, ...bumps];

const DUMP = `
import { DatabaseSync } from "node:sqlite";
const [dir, db] = process.argv.slice(2);
const { Ledger } = await import(dir + "/src/ledger.ts");
new Ledger(db).close();
const d = new DatabaseSync(db, { readOnly: true });
const version = d.prepare("PRAGMA user_version").get().user_version;
const objects = d.prepare("SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r }));
d.close();
process.stdout.write(JSON.stringify({ version, objects }));
`;

const history = [];
for (const sha of commits) {
  const dir = mkdtempSync(join(tmpdir(), "og-schema-"));
  try {
    execFileSync("sh", ["-c", `git archive ${sha} src package.json | tar -x -C "${dir}"`], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    if (!existsSync(join(dir, "src", "ledger.ts"))) { console.error(`${sha.slice(0, 9)}: no src/ledger.ts — skipped`); continue; }
    writeFileSync(join(dir, "dump.mjs"), DUMP);
    const raw = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(dir, "dump.mjs"), dir, join(dir, "ledger.db")], { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const got = JSON.parse(raw);
    const v = got.version || 1;
    if (history.some((h) => h.version === v)) { console.error(`${sha.slice(0, 9)}: v${v} already recorded — skipped`); continue; }
    history.push({ version: v, commit: sha.slice(0, 12), objects: got.objects });
    console.log(`v${String(v).padStart(2)}  ${sha.slice(0, 9)}  ${got.objects.length} objects`);
  } catch (e) {
    console.error(`${sha.slice(0, 9)}: could not build a ledger with this commit's code (${String(e.stderr ?? e.message).split("\n").find((l) => /Error/.test(l)) ?? "error"}) — skipped`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv.includes("--write")) {
  writeFileSync(out, JSON.stringify({ generatedFrom: "scripts/schema-history.mjs", history }, null, 1) + "\n");
  console.log(`wrote ${history.length} schemas → ${out}`);
} else console.log(`${history.length} schemas (dry run; --write to save)`);
