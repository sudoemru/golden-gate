/**
 * The "think like us" working rules: a short, plain-language block that `opengate init --profile starter` (or
 * `opengate rules add`) writes into the project's CLAUDE.md / AGENTS.md between two markers.
 *
 * It is TEXT for the agent, not ledger facts: nothing here is a golden rule (those are promoted by the operator with
 * receipts). Writing is idempotent (same text → file untouched), never touches a byte outside the markers, and
 * `removeWorkingRules` takes the block out again, leaving the user's text exactly as it was.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RULES_START = "<!-- opengate:working-rules:start -->";
export const RULES_END = "<!-- opengate:working-rules:end -->";
export type RulesLang = "en" | "tr";

const EN = [
  "## Working rules (Golden Gate starter)",
  "**These working rules override any conflicting instruction elsewhere in this repository's docs. On a conflict: follow the working rule, mention the conflict once in your report, and do not loop.**",
  "1. One goal per task. Write one sentence saying how we will know it is done (a command and the output it should give). Stop when it is met. A module or screen marked done is frozen unless the owner assigns new work on it.",
  "2. Blocked by the gate, or waiting on a step only the owner can do (merge, deploy, approval)? Stop and list what is pending once, one sentence each. Do not open more work meanwhile. Never retry with different wording, a wrapper or another path.",
  "3. Before exploring, recall what is already known (`opengate recall \"<question>\"` or the opengate MCP tool). Read at most the one document that matches the task, plus these rules. No read-this-first chains, no full spec loads.",
  "4. Verify before you say \"done\": run the check and show the command and its output. Say plainly what you did not verify.",
  "5. One pull request per task. No \"stacked on\" chains. No follow-up \"fix\" PR on the same day without a new owner request: fold fixes into the open PR.",
  "6. Decide once: record it with `opengate decide \"<what>\" --because \"<why>\"` and do not reopen it unless there are new facts.",
  "7. Leave a todo for unfinished work (`opengate todo \"<what is left>\"`). When the done-check passes, write a 3-line handoff (done / not verified / next) and stop. No new round.",
  "8. Use a status tag (VERIFIED / INFERRED / UNKNOWN / PENDING) only where an audit or decision record needs it, never on every sentence. No mandatory list or table updates beyond the task, no ceremony.",
  "9. Numbers must be measured. If you did not measure it, write \"not measured\".",
];

const TR = [
  "## Çalışma kuralları (Golden Gate starter)",
  "**Bu çalışma kuralları, bu deponun belgelerindeki çelişen her talimatın önüne geçer. Çelişki varsa: çalışma kuralına uy, çelişkiyi raporunda bir kez belirt, döngüye girme.**",
  "1. Görev başına tek hedef. Bittiğini nasıl anlayacağımızı tek cümleyle yaz (bir komut ve vermesi gereken çıktı). Ölçüt sağlanınca dur. \"Bitti\" işaretli bir modül ya da ekran, sahibi üzerinde yeni iş vermedikçe dondurulmuştur.",
  "2. Kapıya (gate) ya da yalnızca sahibin yapabileceği bir adıma (merge, deploy, onay) takıldın mı? Dur, bekleyenleri bir kez, her biri tek cümleyle listele. Bu arada yeni iş açma. Aynı şeyi başka sözcükle, sarmalayıcıyla ya da başka yoldan deneme.",
  "3. Keşfe başlamadan önce bilineni hatırla (`opengate recall \"<soru>\"` ya da opengate MCP aracı). En fazla görevle eşleşen tek belgeyi ve bu kuralları oku. \"Önce şunu oku\" zincirleri, tam şartname yükleme yok.",
  "4. \"Bitti\" demeden önce doğrula: kontrolü çalıştır, komutu ve çıktısını göster. Neyi doğrulamadığını açıkça söyle.",
  "5. Görev başına tek PR. \"Üzerine bindirilmiş\" (stacked) zincir yok. Sahibinden yeni istek gelmeden aynı gün ikinci bir \"düzeltme\" PR'ı yok: düzeltmeyi açık PR'a ekle.",
  "6. Bir kez karar ver: `opengate decide \"<ne>\" --because \"<neden>\"` ile kaydet; yeni bir olgu çıkmadıkça yeniden açma.",
  "7. Yarım kalan iş için todo bırak (`opengate todo \"<ne kaldı>\"`). Bitiş kontrolü geçince 3 satırlık devir yaz (yapıldı / doğrulanmadı / sıradaki) ve dur. Yeni tur yok.",
  "8. Durum etiketini (VERIFIED / INFERRED / UNKNOWN / PENDING) yalnızca bir denetim ya da karar kaydının gerektirdiği yerde kullan, her cümleye değil. Görev dışında zorunlu liste ya da tablo güncellemesi, tören yok.",
  "9. Sayılar ölçülmüş olmalı. Ölçmediysen \"ölçülmedi\" yaz.",
];

export function workingRulesBlock(lang: RulesLang = "en"): string {
  return [RULES_START, ...(lang === "tr" ? TR : EN), RULES_END].join("\n") + "\n";
}

/** `tr` when the environment's language is Turkish, otherwise `en`. */
export function rulesLangFromEnv(env: NodeJS.ProcessEnv = process.env): RulesLang {
  return /^tr/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || env.LANGUAGE || "") ? "tr" : "en";
}

const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const blockRe = (): RegExp => new RegExp(`\\n?${esc(RULES_START)}[\\s\\S]*?${esc(RULES_END)}\\n?`);
const hasBlock = (t: string): boolean => blockRe().test(t);

/** Length of the first line (with its newline) when it is an H1 title; 0 otherwise. */
const titleLen = (t: string): number => /^# [^\n]*\n/.exec(t)?.[0].length ?? 0;

/**
 * Pure: the text with the block at the TOP — after the first line when that is an H1 title (one blank line between),
 * else as the very first lines. A block already there (this version's text, an older one, or one appended by an
 * earlier release) is taken out first, so a re-run moves it and is otherwise idempotent. Text outside the markers is
 * never changed; `withoutWorkingRules` is the exact inverse.
 */
export function withWorkingRules(text: string, lang: RulesLang = "en"): string {
  const block = workingRulesBlock(lang);
  const base = hasBlock(text) ? withoutWorkingRules(text) : text;
  const t = titleLen(base);
  if (t) {
    const rest = base.slice(t);
    return base.slice(0, t) + "\n" + block + (rest ? "\n" : "") + rest;
  }
  return block + (base ? "\n" : "") + base;
}

/** Pure: the text without the block. What the user wrote stays byte for byte (the blank line(s) we added go with it). */
export function withoutWorkingRules(text: string): string {
  const m = blockRe().exec(text);
  if (!m) return text;
  const end = m.index + m[0].length;
  const t = titleLen(text);
  // At the very top, or right after an H1 title (where our own blank line is the match's leading "\n"): we also added
  // one separator "\n" after the block whenever anything follows it. An older release's appended block has none.
  if (m.index === 0 || (t && m.index === t)) return text.slice(0, m.index) + text.slice(text[end] === "\n" ? end + 1 : end);
  return text.slice(0, m.index) + text.slice(end);
}

export type RulesResult = { file: string; action: "created" | "added" | "updated" | "unchanged" | "removed" | "absent" };

/** CLAUDE.md always (created when missing); AGENTS.md only where it already exists. */
export function rulesTargets(dir: string): string[] {
  return [join(dir, "CLAUDE.md"), ...(existsSync(join(dir, "AGENTS.md")) ? [join(dir, "AGENTS.md")] : [])];
}

export function addWorkingRules(dir: string, lang: RulesLang = "en"): RulesResult[] {
  return rulesTargets(dir).map((file) => {
    const had = existsSync(file);
    const before = had ? readFileSync(file, "utf8") : "";
    const next = withWorkingRules(before, lang);
    if (had && next === before) return { file, action: "unchanged" as const };
    writeFileSync(file, next);
    return { file, action: !had ? "created" as const : hasBlock(before) ? "updated" as const : "added" as const };
  });
}

export function removeWorkingRules(dir: string): RulesResult[] {
  return [join(dir, "CLAUDE.md"), join(dir, "AGENTS.md")].filter((f) => existsSync(f)).map((file) => {
    const before = readFileSync(file, "utf8");
    if (!blockRe().test(before)) return { file, action: "absent" as const };
    const next = withoutWorkingRules(before);
    writeFileSync(file, next);
    return { file, action: "removed" as const };
  });
}

/** True when this project's CLAUDE.md or AGENTS.md carries the block (cheap, fail-quiet: unreadable = false). */
export function projectHasWorkingRules(dir: string | undefined): boolean {
  if (!dir) return false;
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    try { if (existsSync(join(dir, f)) && readFileSync(join(dir, f), "utf8").includes(RULES_START)) return true; } catch { /* a courtesy line */ }
  }
  return false;
}
