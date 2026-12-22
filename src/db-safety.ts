/**
 * db-safety — the opt-in database safety belt (plan v3 §3 row 17).
 *
 * Off unless the HOME or project policy carries `"dbSafety": { "mode": "ask" }`. When on, a shell call that
 * WRITES to a database (DELETE / UPDATE / INSERT / REPLACE / ALTER / DROP / TRUNCATE, run through the mysql,
 * mariadb, psql or sqlite3 clients, in a `-e` / `-c` string, a heredoc, a `.sql` file the call feeds to the
 * client, or a php / python / node / ruby / perl one-liner that executes SQL) becomes an `ask` unless it
 * follows the safe pattern:
 *
 *   one explicit transaction (BEGIN / START TRANSACTION … COMMIT) around every write, in ONE client session,
 *   with a row-count check before the COMMIT (ROW_COUNT(), changes(), affected rows / rowCount, GET
 *   DIAGNOSTICS, or a SELECT COUNT(…) guard inside the transaction).
 *
 * Two things ask even inside that pattern:
 *
 *  - a schema change or TRUNCATE: MySQL / MariaDB commit DDL implicitly, so the transaction protects nothing;
 *  - integers compared with a column the operator DECLARED as text (`idTypes: { "tee_times.id": "char(36)" }`).
 *    MySQL casts every row's value to a number, so `id IN (12, 34)` on UUIDs matches every id that merely
 *    starts with those digits. Measured, not hypothetical: on 15.10.2026 exactly this deleted 11,784 rows.
 *
 * What this is not: it never connects to a database (the column types are the operator's declaration), it
 * reads the command TEXT (plus the commands shell-resolve.ts spells out, for a client name hidden behind a
 * variable or alias), and it only ever turns an `allow` into an `ask`. SELECT / SHOW / EXPLAIN / mysqldump
 * carry no write statement and are never asked. Known gaps, on purpose: SQL piped in from another program
 * (`gen.sh | mysql`), SQL in a file this process cannot read, an ORM call with no SQL text, MCP database tools.
 *
 * Every scan is linear in the text and the text is capped: a command past the cap that names a client asks
 * (padding never passes). No regex here is built from the call; the id patterns are built from the operator's
 * sanitised identifiers only.
 */

export type DbSafetyConfig = { mode: "ask"; idTypes?: Record<string, string> };

export type DbSafetyKind = "no-transaction" | "schema-change" | "id-type" | "too-long";
export type DbSafetyHit = { kind: DbSafetyKind; reason: string };

export const DB_SAFETY_TAG = "(db-safety)";
/** Command text read per call; past it a call that names a database client asks instead of being read. */
export const DB_SAFETY_MAX_SCAN = 262_144;
const MAX_SQL_FILES = 4;
const MAX_ID_TYPES = 200;

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/;
/** Declared types whose values are text: comparing them with a bare integer makes the database cast the column. */
const TEXT_TYPE = /char|uuid|text|string|binary|blob|guid/i;

/** `policy.dbSafety`: `"ask"` or `{ mode: "ask", idTypes: { "table.column": "type" } }`. Anything else is off. */
export function sanitizeDbSafety(raw: unknown): DbSafetyConfig | undefined {
  if (raw === "ask") return { mode: "ask" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (o.mode !== "ask") return undefined;
  const out: DbSafetyConfig = { mode: "ask" };
  if (o.idTypes && typeof o.idTypes === "object" && !Array.isArray(o.idTypes)) {
    const types: Record<string, string> = {};
    let n = 0;
    for (const [key, type] of Object.entries(o.idTypes as Record<string, unknown>)) {
      if (n >= MAX_ID_TYPES) break;
      if (typeof type !== "string" || !type || type.length > 40) continue;
      const parts = key.split(".");
      if (parts.length !== 2 || !IDENT.test(parts[0]!) || !IDENT.test(parts[1]!)) continue;
      types[key.toLowerCase()] = type;
      n++;
    }
    if (n) out.idTypes = types;
  }
  return out;
}

// A database client in (or near) command position: after a separator, a quote (ssh "mysql …"), a path, `=`.
const CLIENT = /(?:^|[\s;&|(`'"=/])(?:mysql|mariadb|psql|sqlite3|mycli|pgcli|litecli)(?=$|[\s;&|)`'"])/;
const CLIENT_G = new RegExp(CLIENT.source, "g");
// An interpreter one-liner, and the marks of code that sends SQL to a database (not code that only prints it).
const INTERPRETER = /(?:^|[\s;&|(`'"/])(?:php[\d.]*|python[\d.]*|node|nodejs|deno|bun|ruby|perl|wp|artisan|rails|manage\.py)(?=$|[\s;&|)`'"])/;
// A library name is enough; a bare method call counts only when the SQL literal is its first argument (`.run(` alone is every subprocess call).
const EXECUTES_SQL = /\bPDO\b|mysqli|pymysql|psycopg|MySQLdb|mysql\.connector|sqlite3|sqlalchemy|DB::|\$wpdb|ActiveRecord|\bwp\s+db\s+query\b|(?:->|\.|::)\s{0,4}(?:query|exec|prepare|execute|executemany|executescript|statement|unprepared|run|raw)\s{0,4}\(\s{0,16}[A-Za-z]{0,2}["'\x60]{1,3}\s{0,16}(?:DELETE|UPDATE|INSERT|REPLACE|ALTER|DROP|TRUNCATE|BEGIN|START)\b/i;

// One write statement. Bounded quantifiers only: every alternative fails or matches within a fixed window.
const WRITE = new RegExp([
  String.raw`\b(DELETE)\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE)\s+){0,3}FROM\b`,
  String.raw`\b(UPDATE)\s[^;]{1,200}?\sSET\s+[\w.\x60"\[\]]{1,128}\s*=`,
  String.raw`\b(INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE|OR\s+[A-Za-z]{1,16})\s+){0,2}INTO\b`,
  String.raw`\b(ALTER)\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|SEQUENCE|USER|ROLE)\b`,
  String.raw`\b(DROP)\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|COLUMN|TRIGGER|SEQUENCE|USER|ROLE|FUNCTION|PROCEDURE)\b`,
  String.raw`\b(TRUNCATE)\s+(?:TABLE\s+)?[\w.\x60"]`,
].join("|"), "gi");
const DDL = new Set(["ALTER", "DROP", "TRUNCATE"]);
/** `EXPLAIN <write>` plans, it does not run; `EXPLAIN ANALYZE <write>` runs, so it is not exempt. */
const EXPLAIN_BEFORE = /\bEXPLAIN\s+(?:FORMAT\s*=\s*\w{1,16}\s+)?$/i;

const TX_BEGIN = /\b(?:BEGIN(?:\s+(?:WORK|TRANSACTION|IMMEDIATE|DEFERRED|EXCLUSIVE))?(?=\s*(?:[;"'\\]|$))|START\s+TRANSACTION\b|begin_?transaction\b)/gim;
const TX_COMMIT = /\b(?:COMMIT|END\s+TRANSACTION)\b/gi;
const ROW_CHECK = /\bROW_COUNT\s*\(|\bchanges\s*\(\s*\)|\baffected[_ ]?rows\b|\browcount\b|\bGET\s+DIAGNOSTICS\b/gi;
const COUNT_GUARD = /\bSELECT\s+COUNT\s*\(/gi;

// A `.sql` file the call feeds to a client: `< f.sql`, `-f f.sql`, `source f.sql`, `\. f.sql`, `.read f.sql`, `\i f.sql`.
const SQL_FILE = /(?:<\s*|(?:\s-f|--file)[=\s]\s*|(?:\bsource|\\\.|\.read|\\i)\s+)["']?([^\s"'<>|;&()]{1,512}\.sql)\b/gi;

type Write = { index: number; end: number; verb: string };

function writesIn(text: string): Write[] {
  const out: Write[] = [];
  WRITE.lastIndex = 0;
  for (let m = WRITE.exec(text); m; m = WRITE.exec(text)) {
    const verb = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? "").toUpperCase();
    if (!EXPLAIN_BEFORE.test(text.slice(Math.max(0, m.index - 48), m.index))) out.push({ index: m.index, end: m.index + m[0].length, verb });
    if (m[0].length === 0) WRITE.lastIndex++;
  }
  return out;
}

function indexesOf(re: RegExp, text: string): number[] {
  const out: number[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(m.index);
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

/** Every write sits inside one explicit transaction of one client session, with a row-count check before its COMMIT. */
function transactional(text: string, writes: Write[]): boolean {
  const first = writes[0]!.index;
  const last = writes[writes.length - 1]!.index;
  let begin = -1;
  for (const i of indexesOf(TX_BEGIN, text)) { if (i < first) begin = i; else break; }
  if (begin < 0) return false;
  const commit = indexesOf(TX_COMMIT, text).find((i) => i > last);
  if (commit === undefined) return false;
  // A second client invocation between BEGIN and COMMIT is a second connection: the transaction did not span it.
  CLIENT_G.lastIndex = begin;
  const client = CLIENT_G.exec(text);
  if (client && client.index < commit) return false;
  if (indexesOf(ROW_CHECK, text).some((i) => i > last && i < commit)) return true;
  return indexesOf(COUNT_GUARD, text).some((i) => i > begin && i < commit);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ID_PATTERNS = new Map<string, RegExp>();

/** Integers compared with `table.column` (declared text): `col IN (1, 2)`, `col = 12`, `CAST(col AS UNSIGNED)`, `col + 0`, `col::int`. */
function idPattern(table: string, column: string): RegExp {
  const key = `${table}.${column}`;
  let re = ID_PATTERNS.get(key);
  if (!re) {
    const q = "[\\x60\"\\[\\]]?";
    const col = `(?<![\\w$.])(?:${q}${escapeRe(table)}${q}\\.)?${q}${escapeRe(column)}${q}(?![\\w$])`;
    const numeric = "(?:UNSIGNED|SIGNED|INT|INTEGER|BIGINT|DECIMAL|NUMERIC)";
    re = new RegExp([
      `${col}\\s{0,8}(?:NOT\\s{1,8})?IN\\s{0,8}\\(\\s{0,8}-?\\d{1,20}\\s{0,8}[,)]`,
      `${col}\\s{0,8}(?:=|<>|!=|<=?|>=?)\\s{0,8}-?\\d{1,20}(?![\\w'".-])`,
      `\\bCAST\\s{0,8}\\(\\s{0,8}${col}\\s{1,8}AS\\s{1,8}${numeric}\\b`,
      `${col}\\s{0,8}\\+\\s{0,8}0\\b`,
      `${col}\\s{0,8}::\\s{0,8}(?:int|bigint|integer|numeric)`,
    ].join("|"), "i");
    ID_PATTERNS.set(key, re);
  }
  return re;
}

function idTypeHit(config: DbSafetyConfig, text: string): string | null {
  for (const [key, type] of Object.entries(config.idTypes ?? {})) {
    if (!TEXT_TYPE.test(type)) continue;
    const [table, column] = key.split(".") as [string, string];
    if (!new RegExp(`(?<![\\w$])${escapeRe(table)}(?![\\w$])`, "i").test(text)) continue;
    if (idPattern(table, column).test(text)) {
      return `Integer values compared with ${key}, declared ${type}: the database casts every row's value to a number and matches rows it should not ${DB_SAFETY_TAG}`;
    }
  }
  return null;
}

/**
 * The verdict for one call, or null when db-safety has nothing to say. `input` is the tool input (ideally as
 * `normaliseInput` returns it: `command_raw` is the command as typed, `hidden_commands` what the resolver spelled out).
 */
export function dbSafetyVerdict(config: DbSafetyConfig | undefined, input: unknown, readFile?: (path: string) => string | null): DbSafetyHit | null {
  if (!config || config.mode !== "ask" || !input || typeof input !== "object") return null;
  const o = input as { command?: unknown; command_raw?: unknown; hidden_commands?: unknown };
  const typed = typeof o.command_raw === "string" ? o.command_raw : typeof o.command === "string" ? o.command : "";
  if (!typed) return null;
  const hidden = Array.isArray(o.hidden_commands) ? (o.hidden_commands as unknown[]).filter((l): l is string => typeof l === "string").join("\n") : "";
  // Who runs it: read from the typed text and from the resolved lines (`X=mysql; $X -e …`).
  const head = typed.length > DB_SAFETY_MAX_SCAN ? typed.slice(0, DB_SAFETY_MAX_SCAN) : typed;
  const who = hidden ? `${head}\n${hidden.slice(0, DB_SAFETY_MAX_SCAN)}` : head;
  const client = CLIENT.test(who);
  const runner = !client && INTERPRETER.test(who) && EXECUTES_SQL.test(who);
  if (!client && !runner) return null;
  if (typed.length > DB_SAFETY_MAX_SCAN) return { kind: "too-long", reason: `A database command too long to read ${DB_SAFETY_TAG}` };

  let text = typed;
  if (client && readFile) {
    let files = 0;
    SQL_FILE.lastIndex = 0;
    for (let m = SQL_FILE.exec(typed); m && files < MAX_SQL_FILES; m = SQL_FILE.exec(typed)) {
      files++;
      let body: string | null = null;
      try { body = readFile(m[1]!); } catch { body = null; }
      if (body) text += `\n${body.slice(0, Math.max(0, DB_SAFETY_MAX_SCAN - text.length))}`;
    }
  }

  const writes = writesIn(text);
  if (!writes.length) return null;
  const id = idTypeHit(config, text);
  if (id) return { kind: "id-type", reason: id };
  if (writes.some((w) => DDL.has(w.verb))) {
    return { kind: "schema-change", reason: `Schema change or truncate on a database: a transaction does not protect it ${DB_SAFETY_TAG}` };
  }
  if (transactional(text, writes)) return null;
  return { kind: "no-transaction", reason: `Database write without an explicit transaction and a row-count check ${DB_SAFETY_TAG}` };
}
