/**
 * Release claim admission: shipped prose may quote measured numbers only when the same line binds them
 * to a clean, stamped measurement result (or explicitly marks a non-measurement example illustrative).
 * Markdown recognition is deliberately conservative and dependency-free.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { metricsOf, stampOf } from "./measure-compare.ts";
import { STAMP_VERSION } from "./measure-stamp.ts";

export const CLAIMS_ENFORCED_FROM = "0.9.0-beta.3";

export type WrittenNumber = { raw: string; value: number; decimals: number; thousands: boolean };
export type RecognizedClaim = { line: number; text: string; raw: string; numbers: WrittenNumber[]; percent: boolean };
export type ReleaseClaimFailure = { file: string; line: number; number: string; reason: string };
export type FileDisposition = { file: string; action: "scan" | "skip"; reason?: string };
export type ReleaseClaimsReport = {
  certified: number;
  illustrative: number;
  /** Every claim let through as an example, with its reason, so the escape hatch is always visible in the output. */
  illustrativeAt: { file: string; line: number; number: string; reason: string }[];
  failures: ReleaseClaimFailure[];
  files: FileDisposition[];
};

type Semver = { major: number; minor: number; patch: number; pre: string[] | null };

function parseSemver(v: string): Semver {
  const m = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  if (!m) throw new Error(`invalid semver '${v}'`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4]?.split(".") ?? null };
}

/** Standard SemVer precedence, including numeric/non-numeric prerelease identifiers. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a), y = parseSemver(b);
  for (const k of ["major", "minor", "patch"] as const) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined || q === undefined) return p === q ? 0 : p === undefined ? -1 : 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return BigInt(p) < BigInt(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

const NUMBER = String.raw`~?[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[kK]?`;
const RANGE = `${NUMBER}(?:\\s*[–-]\\s*${NUMBER})?`;

/** Each measurement context is kept separate so additions require an explicit positive/negative test. */
export const CLAIM_PATTERNS: readonly { name: string; source: string; flags?: string; percent?: boolean }[] = [
  { name: "duration", source: `${RANGE}\\s*(?:ms|milliseconds?|s|sec(?:ond)?s?)\\b`, flags: "i" },
  { name: "percent", source: `${RANGE}\\s*%`, percent: true },
  { name: "multiplier", source: `${RANGE}\\s*(?:×|x\\b)`, flags: "i" },
  { name: "bytes", source: `${RANGE}\\s*(?:KB|MB|MiB|GB)\\b`, flags: "i" },
  { name: "tokens", source: `${RANGE}\\s*tokens?\\b`, flags: "i" },
  { name: "quantile-after", source: `\\bp(?:50|95|99)\\b[^\\d\\n]{0,16}${NUMBER}`, flags: "i" },
  { name: "quantile-before", source: `${NUMBER}[^\\d\\n]{0,16}\\bp(?:50|95|99)\\b`, flags: "i" },
  { name: "transition", source: `${NUMBER}\\s*(?:→|->)\\s*${NUMBER}` },
  // A suite's test count is not here: anyone re-running `npm test` on the tagged tree reproduces it. Counts over
  // real data (calls replayed, events, receipts) are measurements and need a certificate.
  { name: "count", source: `${RANGE}\\s+(?:calls|events|receipts|decisions|vectors|cases|runs)\\b`, flags: "i" },
];

function spaces(n: number): string { return " ".repeat(n); }

function maskRegex(text: string, re: RegExp): string {
  return text.replace(re, (m) => spaces(m.length));
}

/** Mask inline code spans, preserving offsets. Unclosed spans are ordinary prose. */
function maskInlineCode(text: string): string {
  const out = text.split("");
  for (let i = 0; i < text.length;) {
    if (text[i] !== "`") { i++; continue; }
    let n = 1;
    while (text[i + n] === "`") n++;
    const close = text.indexOf("`".repeat(n), i + n);
    if (close < 0) { i += n; continue; }
    for (let j = i; j < close + n; j++) out[j] = " ";
    i = close + n;
  }
  return out.join("");
}

/** Mask inline Markdown link destinations, including one level of balanced parentheses. */
function maskLinkTargets(text: string): string {
  const out = text.split("");
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== "]" || text[i + 1] !== "(") continue;
    let depth = 1, j = i + 2;
    for (; j < text.length && depth; j++) {
      if (text[j] === "\\") { j++; continue; }
      if (text[j] === "(") depth++;
      else if (text[j] === ")") depth--;
    }
    if (depth === 0) for (let k = i + 1; k < j; k++) out[k] = " ";
    i = j - 1;
  }
  return out.join("");
}

function looksLikePath(token: string): boolean {
  const t = token.replace(/^[([<'"]+|[\])>,.;:'"]+$/g, "");
  if (!/[\\/]/.test(t) || /^\d+(?:[/.]\d+)+$/.test(t)) return false;
  return /^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/]|[\\/])/.test(t)
    || /[A-Za-z_.-][A-Za-z0-9_.-]*[\\/][A-Za-z0-9_.-]/.test(t);
}

function maskPaths(text: string): string {
  return text.replace(/\S+/g, (token) => looksLikePath(token) ? spaces(token.length) : token);
}

/** Remove contexts which contain numbers but are not measurement claims. */
export function maskNonClaims(line: string): string {
  let text = maskInlineCode(line);
  text = maskLinkTargets(text);
  text = maskRegex(text, /<!--[^]*?-->/g);
  text = maskRegex(text, /\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b/g);
  text = maskRegex(text, /\b\d{4}-\d{2}-\d{2}\b/g);
  text = maskRegex(text, /\b(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])(?:\.\d{4})?\b/g);
  text = maskRegex(text, /#\d+\b/g);
  text = maskRegex(text, /§\s*\d+(?:\.\d+)+\b/g);
  text = maskRegex(text, /\b(?=[0-9a-fA-F]{7,}\b)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]+\b/g);
  text = maskRegex(text, /\bexit\s+(?:codes?\s+)?\d+(?:\s*[/,]\s*\d+)*/gi);
  return maskPaths(text);
}

type Hit = { start: number; end: number; percent: boolean };

function numbersIn(original: string, masked: string, start: number, end: number): WrittenNumber[] {
  const found: WrittenNumber[] = [];
  const re = new RegExp(NUMBER, "g");
  re.lastIndex = start;
  for (let m = re.exec(masked); m && m.index < end; m = re.exec(masked)) {
    if (m.index + m[0].length > end) continue;
    const before = masked.slice(Math.max(start, m.index - 1), m.index);
    const plain = m[0].replace(/^~/, "").replace(/[kK]$/, "").replace(/,/g, "");
    if (/p/i.test(before) && /^(?:50|95|99)$/.test(plain)) continue;
    let token = m[0], rawStart = m.index;
    const previous = masked.slice(start, m.index).trimEnd().at(-1);
    // In `3-4%`, NUMBER sees the range separator as the second value's sign. It is not a negative value.
    if (token.startsWith("-") && found.length > 0 && previous !== undefined && /\d/.test(previous)) { token = token.slice(1); rawStart++; }
    const numeric = token.replace(/^~/, "").replace(/[kK]$/, "").replace(/,/g, "");
    const dot = numeric.indexOf(".");
    found.push({ raw: original.slice(rawStart, m.index + m[0].length), value: Number(numeric), decimals: dot < 0 ? 0 : numeric.length - dot - 1, thousands: /[kK]$/.test(token) });
  }
  return found;
}

/** Recognize claims in Markdown while retaining source line numbers. */
export function recognizeClaims(markdown: string, firstLine = 1): RecognizedClaim[] {
  const claims: RecognizedClaim[] = [];
  const lines = markdown.split(/\r?\n/);
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const original = lines[i]!;
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(original)?.[1];
    if (fence) {
      if (marker?.[0] === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = { char: marker[0]!, length: marker.length }; continue; }
    const masked = maskNonClaims(original);
    const hits: Hit[] = [];
    for (const p of CLAIM_PATTERNS) {
      const re = new RegExp(p.source, `${p.flags ?? ""}g`);
      for (let m = re.exec(masked); m; m = re.exec(masked)) hits.push({ start: m.index, end: m.index + m[0].length, percent: !!p.percent });
    }
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: Hit[] = [];
    for (const h of hits) {
      const last = merged.at(-1);
      if (last && h.start < last.end) { last.end = Math.max(last.end, h.end); last.percent ||= h.percent; }
      else merged.push({ ...h });
    }
    for (const h of merged) {
      const numbers = numbersIn(original, masked, h.start, h.end);
      if (numbers.length) claims.push({ line: firstLine + i, text: original.trim(), raw: original.slice(h.start, h.end).trim(), numbers, percent: h.percent });
    }
  }
  return claims;
}

type Annotation = { kind: "cert"; path: string; sha: string } | { kind: "illustrative"; reason: string };

function inlineAnnotation(line: string): { annotation?: Annotation; error?: string } {
  const visible = maskLinkTargets(maskInlineCode(line));
  const comments = [...visible.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1]!.trim());
  const relevant = comments.filter((c) => /^(?:cert|claim):/i.test(c));
  if (!relevant.length) return {};
  if (relevant.length !== 1) return { error: "multiple claim annotations on one line" };
  const body = relevant[0]!;
  const cert = /^cert:\s+(\S+)\s+sha256=([0-9a-fA-F]+)$/i.exec(body);
  if (cert) {
    if (cert[2]!.length < 12) return { error: "certificate sha256 prefix must have at least 12 hex characters" };
    return { annotation: { kind: "cert", path: cert[1]!, sha: cert[2]!.toLowerCase() } };
  }
  const illustrative = /^claim:\s+illustrative\s+—\s+(.+)$/i.exec(body);
  if (illustrative) {
    const reason = illustrative[1]!.trim();
    if (reason.length < 8) return { error: "illustrative reason must have at least 8 characters" };
    return { annotation: { kind: "illustrative", reason } };
  }
  return { error: "malformed claim annotation" };
}

function standaloneIllustrative(line: string): string | null {
  const m = /^\s*<!--\s*claim:\s+illustrative\s+—\s+(.+?)\s*-->\s*$/i.exec(line);
  return m && m[1]!.trim().length >= 8 ? m[1]!.trim() : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

type LoadedCertificate = { result?: unknown; error?: string };

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function loadCertificate(root: string, path: string, prefix: string): LoadedCertificate {
  const slashPath = path.replace(/\\/g, "/");
  if (isAbsolute(path) || win32.isAbsolute(path)) return { error: "certificate path must be relative" };
  if (slashPath.split("/").includes("..")) return { error: "certificate path contains traversal" };
  if (!slashPath.startsWith("docs/measurements/") || !slashPath.endsWith(".json")) return { error: "certificate path must be under docs/measurements and end in .json" };
  const rootReal = realpathSync(root);
  const candidate = resolve(rootReal, path);
  if (!inside(rootReal, candidate)) return { error: "certificate path escapes the repository" };
  if (!existsSync(candidate)) return { error: `certificate file not found: ${path}` };
  let actual: string;
  try { actual = realpathSync(candidate); } catch (e) { return { error: `cannot resolve certificate: ${(e as Error).message}` }; }
  if (!inside(rootReal, actual)) return { error: "certificate symlink escapes the repository" };
  let bytes: Buffer;
  try { bytes = readFileSync(actual); } catch (e) { return { error: `cannot read certificate: ${(e as Error).message}` }; }
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (!sha.startsWith(prefix)) return { error: `certificate sha256 mismatch (expected prefix ${prefix})` };
  let result: unknown;
  try { result = JSON.parse(bytes.toString("utf8")); } catch { return { error: "certificate is not valid JSON" }; }
  const stamp = stampOf(result);
  if (!isObject(stamp) || typeof stamp.v !== "number" || !isObject(stamp.workload) || !isObject(stamp.estimator)
      || typeof stamp.estimator.name !== "string" || !isObject(stamp.conditions) || !isObject(stamp.code) || !isObject(stamp.host)) {
    return { error: "certificate has no readable measurement stamp" };
  }
  if (stamp.v !== STAMP_VERSION) return { error: `measurement stamp version is ${String(stamp.v)}, expected ${STAMP_VERSION}` };
  if (!isObject(stamp.code) || typeof stamp.code.head !== "string" || stamp.code.head.length === 0) return { error: "measurement stamp has no committed code head" };
  if (stamp.code.dirty !== false) return { error: "measurement stamp was produced from a dirty tree" };
  if (isObject(result) && Object.hasOwn(result, "ratchet") && (!isObject(result.ratchet) || result.ratchet.ok !== true)) return { error: "certificate ratchet did not pass" };
  return { result };
}

function writtenMatches(w: WrittenNumber, candidate: number, percent: boolean): boolean {
  if (!Number.isFinite(candidate)) return false;
  if (w.thousands) {
    const width = 10 ** -w.decimals * 1000;
    const lo = w.value * 1000;
    return candidate >= lo && candidate < lo + width;
  }
  const tolerance = 0.5 * 10 ** -w.decimals;
  const close = (v: number) => Math.abs(v - w.value) < tolerance + Number.EPSILON * Math.max(1, Math.abs(v));
  return close(candidate) || (percent && close(candidate * 100));
}

function validateNumbers(result: unknown, claim: RecognizedClaim): string | null {
  const values = [...metricsOf(result).entries()].filter((x): x is [string, number] => x[1] !== null);
  const stamp = stampOf(result);
  if (isObject(stamp) && isObject(stamp.conditions)) {
    for (const [key, value] of Object.entries(stamp.conditions)) if (typeof value === "number" && Number.isFinite(value)) values.push([`condition.${key}`, value]);
  }
  const citedFamilies = new Set<string>();
  for (const number of claim.numbers) {
    const matches = values.filter(([, value]) => writtenMatches(number, value, claim.percent));
    if (!matches.length) return `${number.raw} does not match any certificate metric or numeric condition`;
    for (const [key] of matches) if (key.startsWith("lift.")) citedFamilies.add(key.slice(5));
  }
  if (isObject(result) && Array.isArray(result.report) && result.report.some((r) => isObject(r) && Object.hasOwn(r, "admission"))) {
    for (const family of citedFamilies) {
      const row = result.report.find((r) => isObject(r) && r.family === family);
      if (!isObject(row) || !isObject(row.admission) || row.admission.certified !== true) return `family '${family}' is diagnostic, not certified`;
    }
  }
  return null;
}

/** The claim as written (`3-4%`, `712 → 224 ms`), so the output points at text a reader can find. */
function numberLabel(claim: RecognizedClaim): string { return claim.raw; }

function scanText(root: string, file: string, text: string, firstLine: number, report: ReleaseClaimsReport): void {
  const lines = text.split(/\r?\n/);
  const claims = recognizeClaims(text, firstLine);
  const byLine = new Map<number, RecognizedClaim[]>();
  for (const claim of claims) { const list = byLine.get(claim.line) ?? []; list.push(claim); byLine.set(claim.line, list); }
  let blockIllustrative: string | null = null;
  let fence: { char: string; length: number } | null = null;
  const cache = new Map<string, LoadedCertificate>();
  for (let offset = 0; offset < lines.length; offset++) {
    const lineNo = firstLine + offset, line = lines[offset]!;
    if (line.trim() === "") { blockIllustrative = null; continue; }
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = { char: marker[0]!, length: marker.length }; continue; }
    const standalone = standaloneIllustrative(line);
    if (standalone) { blockIllustrative = standalone; continue; }
    const lineClaims = byLine.get(lineNo) ?? [];
    if (!lineClaims.length) continue;
    const parsed = inlineAnnotation(line);
    for (const claim of lineClaims) {
      const fail = (reason: string) => report.failures.push({ file, line: lineNo, number: numberLabel(claim), reason });
      if (parsed.error) { fail(parsed.error); continue; }
      const annotation = parsed.annotation ?? (blockIllustrative ? { kind: "illustrative" as const, reason: blockIllustrative } : undefined);
      if (!annotation) { fail("measured number has no certificate or illustrative annotation"); continue; }
      if (annotation.kind === "illustrative") {
        report.illustrative++;
        report.illustrativeAt.push({ file, line: lineNo, number: numberLabel(claim), reason: annotation.reason });
        continue;
      }
      const key = `${annotation.path}\0${annotation.sha}`;
      let loaded = cache.get(key);
      if (!loaded) { loaded = loadCertificate(root, annotation.path, annotation.sha); cache.set(key, loaded); }
      if (loaded.error || loaded.result === undefined) { fail(loaded.error ?? "certificate could not be loaded"); continue; }
      const invalid = validateNumbers(loaded.result, claim);
      if (invalid) { fail(invalid); continue; }
      report.certified++;
    }
  }
}

function changelogSection(text: string, version: string): { text: string; firstLine: number } | null {
  const lines = text.split(/\r?\n/);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^##\\s+(?:\\[)?${escaped}(?:\\])?(?:\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^##\s+/.test(lines[end]!)) end++;
  return { text: lines.slice(start, end).join("\n"), firstLine: start + 1 };
}

/** Read and check the release-facing files in a repository root. Content failures are returned; repository I/O errors throw. */
export function checkRepo(root: string): ReleaseClaimsReport {
  const report: ReleaseClaimsReport = { certified: 0, illustrative: 0, illustrativeAt: [], failures: [], files: [] };
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string") throw new Error("package.json has no string version");
  const read = (file: string) => readFileSync(resolve(root, file), "utf8");

  const readme = "README.md";
  if (existsSync(resolve(root, readme))) {
    report.files.push({ file: readme, action: "scan" });
    scanText(root, readme, read(readme), 1, report);
  } else report.files.push({ file: readme, action: "skip", reason: "file does not exist" });

  const changelog = "CHANGELOG.md", note = `docs/release-notes/${pkg.version}.md`;
  if (compareSemver(pkg.version, CLAIMS_ENFORCED_FROM) < 0) {
    const reason = `version ${pkg.version} predates enforcement ${CLAIMS_ENFORCED_FROM}`;
    report.files.push({ file: changelog, action: "skip", reason });
    report.files.push({ file: note, action: "skip", reason });
    return report;
  }

  if (existsSync(resolve(root, changelog))) {
    const section = changelogSection(read(changelog), pkg.version);
    if (section) {
      report.files.push({ file: changelog, action: "scan", reason: `section ${pkg.version}` });
      scanText(root, changelog, section.text, section.firstLine, report);
    } else report.files.push({ file: changelog, action: "skip", reason: `no section for version ${pkg.version}` });
  } else report.files.push({ file: changelog, action: "skip", reason: "file does not exist" });

  if (existsSync(resolve(root, note))) {
    report.files.push({ file: note, action: "scan" });
    scanText(root, note, read(note), 1, report);
  } else report.files.push({ file: note, action: "skip", reason: "file does not exist" });
  return report;
}

export function renderReleaseClaims(report: ReleaseClaimsReport): string {
  const lines: string[] = [];
  for (const f of report.files) lines.push(`release-claims: ${f.action} ${f.file}${f.reason ? ` — ${f.reason}` : ""}`);
  for (const i of report.illustrativeAt) lines.push(`release-claims: illustrative ${i.file}:${i.line}: ${i.number} — ${i.reason}`);
  for (const f of report.failures) lines.push(`release-claims: FAIL ${f.file}:${f.line}: ${f.number} — ${f.reason}`);
  if (report.failures.length) lines.push(`release-claims: ${report.failures.length} uncertified claim(s)`);
  else lines.push(`release-claims: ok (${report.certified} certified, ${report.illustrative} illustrative, files: ${report.files.filter((f) => f.action === "scan").map((f) => f.file).join(", ") || "none"})`);
  return lines.join("\n");
}
