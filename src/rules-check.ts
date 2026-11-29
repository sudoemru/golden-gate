/**
 * `opengate rules check [--dir d] [--json] [--lang en|tr] [--write-suggestions <file>]` — finds instructions in a
 * project's own docs that conflict with the working rules (working-rules.ts) and proposes a replacement sentence for each.
 *
 * Deterministic regex/heuristics, no model. Read-only: the repository's docs are never edited, and
 * `--write-suggestions` refuses to write over any file it scanned. The working-rules block itself is skipped.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { RULES_END, RULES_START, type RulesLang } from "./working-rules.ts";

export type FindingType = "status-tag" | "read-chain" | "first-session" | "owner-gate" | "status-table" | "mandatory-update";
export const FINDING_TYPES: FindingType[] = ["status-tag", "read-chain", "first-session", "owner-gate", "status-table", "mandatory-update"];

export type Finding = {
  file: string; line: number; type: FindingType; text: string;
  /** The working rule that wins, e.g. `8` (numbers as in the block). */
  wins: number; winsText: string; suggestion: string;
};
export type CheckResult = { dir: string; files: string[]; skipped: string[]; findings: Finding[]; counts: Record<FindingType, number>; readTables: { file: string; line: number; rows: number }[] };

const MAX_REFERENCED = 30;
const ROOT_DOCS = ["CLAUDE.md", "AGENTS.md", "ADMIN.md"];

type Info = { wins: number; en: string; tr: string; sugEn: string; sugTr: string };
const INFO: Record<FindingType, Info> = {
  "status-tag": {
    wins: 8, en: "use a status tag only where an audit or decision record needs it, never on every sentence",
    tr: "durum etiketi yalnızca denetim/karar kaydının gerektirdiği yerde, her cümlede değil",
    sugEn: "Mark a claim VERIFIED / INFERRED / UNKNOWN / PENDING only in audit and decision records; ordinary documents and replies carry no tag.",
    sugTr: "Bir iddiayı VERIFIED / INFERRED / UNKNOWN / PENDING diye yalnızca denetim ve karar kayıtlarında etiketle; sıradan belge ve yanıtlarda etiket olmaz.",
  },
  "read-chain": {
    wins: 3, en: "read at most the one matching document plus the working rules; no read-first chains",
    tr: "en fazla eşleşen tek belge ve çalışma kuralları okunur; \"önce oku\" zinciri yok",
    sugEn: "Read only the one document that matches the task (plus the working rules). Do not read other documents first.",
    sugTr: "Yalnızca görevle eşleşen tek belgeyi (ve çalışma kurallarını) oku. Başka belgeleri önce okuma.",
  },
  "first-session": {
    wins: 3, en: "no full spec loads at session start; read at most the one matching document",
    tr: "oturum başında tam şartname yüklenmez; en fazla eşleşen tek belge okunur",
    sugEn: "At the start of a session read nothing by default; open the one document that matches the task when you need it.",
    sugTr: "Oturum başında varsayılan olarak hiçbir şey okuma; gerektiğinde görevle eşleşen tek belgeyi aç.",
  },
  "owner-gate": {
    wins: 2, en: "a pending owner-only step is listed once and work stops; one PR per task, no chains",
    tr: "bekleyen sahip adımı bir kez listelenir ve iş durur; görev başına tek PR, zincir yok",
    sugEn: "When a step only the owner can do (merge, deploy, approval) is pending, stop and list it once. Do not open further work or PRs that depend on it.",
    sugTr: "Yalnızca sahibin yapabileceği bir adım (merge, deploy, onay) bekliyorsa dur ve bir kez listele. Ona bağlı yeni iş ya da PR açma.",
  },
  "status-table": {
    wins: 1, en: "a module marked done is frozen unless the owner assigns new work; no progress tables to maintain",
    tr: "\"bitti\" işaretli modül, sahibi yeni iş vermedikçe dondurulur; bakımı yapılacak ilerleme tablosu yok",
    sugEn: "Remove the 'Walked' / 'Next pass' progress rows. A module that is done stays frozen until the owner assigns new work on it; the owner's next request is the next task.",
    sugTr: "'Walked' / 'Next pass' ilerleme satırlarını kaldır. Biten modül, sahibi yeni iş verene kadar dondurulmuştur; sahibin sonraki isteği sonraki görevdir.",
  },
  "mandatory-update": {
    wins: 8, en: "no mandatory list or table updates beyond the task",
    tr: "görev dışında zorunlu liste/tablo güncellemesi yok",
    sugEn: "Update a list or table only when the task itself changes what it lists.",
    sugTr: "Bir liste ya da tabloyu yalnızca görevin kendisi içeriğini değiştiriyorsa güncelle.",
  },
};

const TAG_WORDS = /\b(VERIFIED|INFERRED|UNKNOWN|PENDING)\b/g;

/** Lines of a file with the working-rules block blanked out (line numbers stay). */
function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  let inside = false;
  return lines.map((l) => {
    if (l.includes(RULES_START)) { inside = true; return ""; }
    if (inside) { if (l.includes(RULES_END)) inside = false; return ""; }
    return l;
  });
}

const trim = (s: string, n = 160): string => { const t = s.trim().replace(/\s+/g, " "); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

/** Pure: findings in one file's text. */
export function checkText(file: string, text: string): { findings: Finding[]; readTables: { file: string; line: number; rows: number }[] } {
  const lines = linesOf(text);
  const out: Finding[] = [];
  const readTables: { file: string; line: number; rows: number }[] = [];
  const add = (i: number, type: FindingType, extra?: string) => {
    const info = INFO[type];
    out.push({ file, line: i + 1, type, text: trim(lines[i]!) + (extra ?? ""), wins: info.wins, winsText: info.en, suggestion: info.sugEn });
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim() || /^#{1,6}\s+D-\d+\b/.test(l)) continue; // decision-record headings are history, not instructions
    // 1. "every claim … carries VERIFIED/INFERRED/…" (the tag words may follow on the next lines)
    if (/\b(every|each)\s+(claim|statement|sentence)\b/i.test(l)) {
      const window = lines.slice(i, i + 6).join(" ");
      const distinct = new Set(window.match(TAG_WORDS) ?? []);
      if (distinct.size >= 2 || /\b(status (tag|vocabulary|label)|carries? one of)\b/i.test(window) && distinct.size >= 1) add(i, "status-tag");
    }
    // 2. read-first chains
    const docish = /(\.md\b|\bfile\b|\bdocs?\b|\bdocument|\bspec|§)/i.test(l);
    if ((docish && /\bread\b[^.\n|]{0,60}\bfirst\b/i.test(l)) || /\bbefore (each|every|any)\b[^.\n]{0,60}\b(task|session|change)\b[^.\n]{0,30}\bread\b/i.test(l) || (docish && /\bread (this|that|it|the)\b[^.\n]{0,30}\bbefore (each|every|any)\b/i.test(l))) add(i, "read-chain");
    // 3. first-time-in-a-session full-spec loads
    if (/first time in (a|each|every) session/i.test(l) || /\b(at|in) the (start|beginning) of (a|each|every) session\b[^.\n]{0,80}\b(read|load)\b/i.test(l) || /\b(read|load)\b[^.\n]{0,60}\b(at|on|in) (the )?(start|beginning|session start)\b/i.test(l)) add(i, "first-session");
    // 4. blocking chains on the owner
    const pastRecord = /`[0-9a-f]{7,}`|\bmerged by the [Oo]wner (with|as|in)\b|\bPENDING\b|^\s*\*\*(Status|Update|Amended)/.test(l); // a history entry, not an instruction
    if (!pastRecord && (/\bdo not\b[^.\n]{0,80}\buntil\b[^.\n]{0,40}\bowner\b/i.test(l) || /\b(wait|blocked|stop)\b[^.\n]{0,60}\buntil\b[^.\n]{0,40}\b(owner|approved|approval)\b/i.test(l)
      || /\bowner[-]only merges?\b|\bowner[-]merge only\b/i.test(l) || /\bmerged by the [Oo]wner, not by\b/.test(l) || /\bClass [OR]\b[^.\n]{0,80}(\bself-merge\b|[Oo]wner merges|merged by the [Oo]wner)/.test(l)
      || (/\bstacked on\b/i.test(l) && /(\bPR\b|#\d+)/.test(l)))) add(i, "owner-gate");
    // 5. progress tables
    if (/^\s*\|/.test(l) && /\b(Walked|Next pass)\b/.test(l)) add(i, "status-table");
    else if (/\bmodule status\b/i.test(l) && /\bupdate\b/i.test(l)) add(i, "status-table");
    // 6. mandatory list updates
    if (/\b(keep|update)\b[^.\n]{0,80}\b(current|up to date|updated)\b[^.\n]{0,40}\b(each|every|with each|with every)\b[^.\n]{0,20}\b(change|PR|task|pull request)\b/i.test(l)
      || /\b(keep|update)\b[^.\n]{0,50}\b(lists?|tables?|registers?|anchors?|index)\b[^.\n]{0,60}\b(each|every|with each) (change|PR|task|commit)\b/i.test(l)
      || /\bupdate as (modules?|items?|work) (finish|finishes|complete)\b/i.test(l)
      || /\bevery (change|PR|pull request) (must|shall) update\b/i.test(l)) add(i, "mandatory-update");
    // Read tables: a header cell "Read" … then data rows. Counts the rows so the chain length is visible.
    if (/^\s*\|/.test(l) && /\|\s*(read|load|see)\s*\|?\s*$/i.test(l.replace(/\s+$/, "")) ) {
      let rows = 0;
      for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]!); j++) rows++;
      if (rows >= 4) { readTables.push({ file, line: i + 1, rows }); add(i, "read-chain", ` [read-table: ${rows} rows]`); }
    }
  }
  return { findings: out, readTables };
}

/** `*.md` paths named in backticks in CLAUDE.md's table rows (one level), existing files inside `dir`, unique. */
export function referencedDocs(dir: string): string[] {
  const claude = join(dir, "CLAUDE.md");
  if (!existsSync(claude)) return [];
  const found: string[] = [];
  for (const l of linesOf(readFileSync(claude, "utf8"))) {
    if (!/^\s*\|/.test(l)) continue;
    for (const m of l.matchAll(/`([^`\s|]+?\.md)(?:#[^`]*)?`/g)) {
      const p = resolve(dir, m[1]!);
      const rel = relative(dir, p);
      if (rel.startsWith("..") || rel.split(sep)[0] === "..") continue;
      try { if (!statSync(p).isFile()) continue; } catch { continue; }
      if (!found.includes(p)) found.push(p);
    }
  }
  return found;
}

export function checkDir(dirArg: string): CheckResult {
  const dir = resolve(dirArg);
  const files: string[] = [];
  for (const f of ROOT_DOCS) if (existsSync(join(dir, f))) files.push(join(dir, f));
  const skipped: string[] = [];
  let referenced = 0;
  for (const p of referencedDocs(dir)) {
    if (files.includes(p)) continue;
    if (referenced >= MAX_REFERENCED) { skipped.push(relative(dir, p)); continue; }
    files.push(p); referenced++;
  }
  const findings: Finding[] = [];
  const readTables: CheckResult["readTables"] = [];
  for (const f of files) {
    const r = checkText(relative(dir, f), readFileSync(f, "utf8"));
    findings.push(...r.findings);
    readTables.push(...r.readTables);
  }
  const counts = Object.fromEntries(FINDING_TYPES.map((t) => [t, 0])) as Record<FindingType, number>;
  for (const f of findings) counts[f.type]++;
  return { dir, files: files.map((f) => relative(dir, f)), skipped, findings, counts, readTables };
}

export const localized = (f: Finding, lang: RulesLang) => ({ wins: lang === "tr" ? INFO[f.type].tr : INFO[f.type].en, suggestion: lang === "tr" ? INFO[f.type].sugTr : INFO[f.type].sugEn });

export function renderCheck(r: CheckResult, lang: RulesLang): string {
  const out: string[] = [];
  for (const f of r.findings) {
    const l = localized(f, lang);
    out.push(`${f.file}:${f.line}  [${f.type}]  ${f.text}`, `    ${lang === "tr" ? "kazanan" : "wins"}: ${lang === "tr" ? "kural" : "rule"} ${f.wins} — ${l.wins}`, `    ${lang === "tr" ? "öneri" : "suggest"}: ${l.suggestion}`);
  }
  const by = FINDING_TYPES.map((t) => `${t} ${r.counts[t]}`).join(", ");
  out.push(lang === "tr"
    ? `rules check: ${r.files.length} dosya tarandı, ${r.findings.length} bulgu (${by}). Hiçbir dosya değiştirilmedi.`
    : `rules check: ${r.files.length} file(s) scanned, ${r.findings.length} finding(s) (${by}). No file was changed.`);
  for (const t of r.readTables) out.push(`  read-table: ${t.file}:${t.line} — ${t.rows} "read this" rows`);
  if (r.skipped.length) out.push(`  (${r.skipped.length} referenced file(s) skipped: over the ${MAX_REFERENCED}-file cap)`);
  return out.join("\n") + "\n";
}

export function renderSuggestions(r: CheckResult, lang: RulesLang): string {
  const tr = lang === "tr";
  const o: string[] = [
    tr ? "# Çalışma kuralları — çelişki düzeltme önerisi" : "# Working rules — conflict patch proposal",
    "",
    tr ? "Bu dosya `opengate rules check` çıktısından üretildi. Depodaki hiçbir belge değiştirilmedi; aşağıdakiler yalnızca öneridir." : "Generated by `opengate rules check`. No document in the repository was changed; these are proposals only.",
    tr ? "Çalışma kuralları (CLAUDE.md'nin en üstündeki blok) çelişen her talimatın önündedir." : "The working rules (the block at the top of CLAUDE.md) override every conflicting instruction below.",
    "",
    `${tr ? "Özet" : "Summary"}: ${r.files.length} ${tr ? "dosya" : "file(s)"}, ${r.findings.length} ${tr ? "bulgu" : "finding(s)"} — ${FINDING_TYPES.map((t) => `${t} ${r.counts[t]}`).join(", ")}`,
    "",
  ];
  const byFile = new Map<string, Finding[]>();
  for (const f of r.findings) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  for (const [file, fs] of byFile) {
    o.push(`## ${file}`, "");
    for (const f of fs) {
      const l = localized(f, lang);
      o.push(`### ${file}:${f.line} — ${f.type}`, "", tr ? "Şu an:" : "Now:", "", `> ${f.text.replace(/\n/g, " ")}`, "", `${tr ? "Kazanan" : "Wins"}: ${tr ? "çalışma kuralı" : "working rule"} ${f.wins} — ${l.wins}`, "", tr ? "Yerine öneri:" : "Replace with:", "", `> ${l.suggestion}`, "");
    }
  }
  if (!r.findings.length) o.push(tr ? "Çelişen talimat bulunmadı." : "No conflicting instruction found.", "");
  return o.join("\n");
}

/** True when `target` is one of the scanned files (the proposal must never overwrite the docs it is about). */
export function overwritesScanned(r: CheckResult, target: string): boolean {
  const t = resolve(target);
  return r.files.some((f) => resolve(r.dir, f) === t);
}
