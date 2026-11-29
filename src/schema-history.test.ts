/**
 * NB-011: a ledger that lived through every migration has the same schema as a fresh one.
 *
 * Each historical schema (src/schema-history.testkit.json, rebuilt by scripts/schema-history.mjs from the
 * commit that introduced it, with that commit's own code) is recreated, opened with today's Ledger — which
 * migrates it — and compared object by object with a ledger created today: columns (type, NOT NULL,
 * default, primary key), indexes (columns, uniqueness, partial WHERE), triggers and views. Column ORDER is
 * not compared: `ALTER TABLE … ADD COLUMN` appends, and every read names its columns.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import { rmTree } from "./fs.testkit.ts";

type Obj = { type: string; name: string; tbl: string; sql: string | null };
const history = (JSON.parse(readFileSync(new URL("./schema-history.testkit.json", import.meta.url), "utf8")) as { history: Array<{ version: number; commit: string; objects: Obj[] }> }).history;

/** Whitespace and quoting differences between a CREATE written at v3 and the same CREATE today are not drift. */
const norm = (sql: string | null) => (sql ?? "").replace(/\s+/g, " ").replace(/"/g, "").replace(/ ?([(),]) ?/g, "$1").replace(/IF NOT EXISTS /gi, "").trim();

function schemaOf(path: string): Map<string, string> {
  const d = new DatabaseSync(path, { readOnly: true });
  const out = new Map<string, string>();
  const objs = d.prepare("SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as Obj[];
  for (const o of objs) {
    if (o.type === "table") {
      const cols = (d.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk FROM pragma_table_info(?)`).all(o.name) as Array<Record<string, unknown>>)
        .map((c) => `${String(c.name)} ${String(c.type).toUpperCase()}${c.nn ? " NOT NULL" : ""}${c.dflt !== null ? ` DEFAULT ${String(c.dflt)}` : ""}${c.pk ? ` PK${String(c.pk)}` : ""}`)
        .sort();
      out.set(`table ${o.name}`, cols.join(" | "));
      // Table-level constraints (UNIQUE/CHECK/FOREIGN KEY) live only in the CREATE text: compare the part after the columns' list end is impractical — record the CHECK/UNIQUE/REFERENCES clauses found anywhere.
      const extras = (norm(o.sql).match(/\b(CHECK\([^)]*\)|UNIQUE\([^)]*\)|REFERENCES [A-Za-z_]+\([^)]*\))/gi) ?? []).sort();
      if (extras.length) out.set(`constraints ${o.name}`, extras.join(" | "));
    } else if (o.type === "index") {
      const cols = (d.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(o.name) as Array<{ name: string | null }>).map((c) => c.name ?? "<expr>");
      const where = /\bWHERE\b(.*)$/i.exec(norm(o.sql))?.[1]?.trim() ?? "";
      const unique = /^CREATE UNIQUE/i.test(o.sql ?? "") ? "UNIQUE " : "";
      out.set(`index ${o.name}`, `${unique}ON ${o.tbl}(${cols.join(",")})${where ? ` WHERE ${where}` : ""}${o.sql === null ? " (automatic)" : ""}`);
    } else {
      out.set(`${o.type} ${o.name}`, norm(o.sql));
    }
  }
  d.close();
  return out;
}

function recreate(path: string, objects: Obj[], version: number): void {
  const d = new DatabaseSync(path);
  // Tables first, then indexes, triggers and views, as each was left by its own code.
  const order = (t: string) => ["table", "index", "trigger", "view"].indexOf(t);
  // An FTS5 virtual table creates its own shadow tables (`<name>_config`, `_data`…): never create those by hand.
  const virtual = objects.filter((o) => /^CREATE VIRTUAL TABLE/i.test(o.sql ?? "")).map((o) => `${o.name}_`);
  const shadow = (o: Obj) => o.type === "table" && virtual.some((v) => o.name.startsWith(v));
  for (const o of [...objects].sort((a, b) => order(a.type) - order(b.type))) if (o.sql && !shadow(o)) d.exec(o.sql);
  d.exec(`PRAGMA user_version = ${version}`);
  d.close();
}

test("the schema history fixture covers the first and the current version", () => {
  const versions = history.map((h) => h.version);
  assert.equal(versions[0], 1);
  assert.equal(Math.max(...versions), SCHEMA_VERSION, "a SCHEMA_VERSION bump needs `node scripts/schema-history.mjs --write`");
});

test("a ledger migrated from every historical version has the schema of a fresh one", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-schema-hist-"));
  try {
    const freshPath = join(dir, "fresh.db");
    new Ledger(freshPath).close();
    const fresh = schemaOf(freshPath);
    const drift: string[] = [];
    for (const h of history) {
      const p = join(dir, `v${h.version}.db`);
      recreate(p, h.objects, h.version);
      new Ledger(p).close();
      const got = schemaOf(p);
      for (const key of new Set([...fresh.keys(), ...got.keys()])) {
        const a = fresh.get(key), b = got.get(key);
        if (a !== b) drift.push(`from v${h.version} (${h.commit}): ${key}\n    fresh:    ${a ?? "(missing)"}\n    migrated: ${b ?? "(missing)"}`);
      }
    }
    assert.deepEqual(drift, [], `schema drift:\n${drift.join("\n")}`);
  } finally {
    rmTree(dir);
  }
});
