/**
 * Files a script pulls in when it runs (beta.17): `import helper` in main.py, `require("./lib")` in index.js, `require_relative "lib"` in
 * main.rb. A script the agent wrote can hide its commands in a second file the agent also wrote; the gate follows these references the way
 * it follows `. ./lib.sh` — only to files on the taint table, a few levels deep (policy.ts `withTaintedScripts`). Pure text; the
 * candidates are paths to TRY, relative to the importing file's directory (its own directory is where python and node look first).
 */

const JS_EXT = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"];

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}
const joinPath = (dir: string, rel: string): string => {
  const parts = (dir ? `${dir}/${rel}` : rel).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "." || p === "") { if (out.length === 0 && p === "") out.push(""); continue; }
    if (p === ".." && out.length && out[out.length - 1] !== ".." && out[out.length - 1] !== "") out.pop(); else out.push(p);
  }
  return out.join("/") || ".";
};

/** Paths that `text` (the content of `path`) may load: python imports, JS/TS relative imports and requires, ruby require_relative. */
export function importedFiles(path: string, text: string): string[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dir = dirOf(path);
  const out: string[] = [];
  const add = (p: string): void => { if (out.length < 48 && !out.includes(p)) out.push(p); };
  const body = text.length > 262144 ? text.slice(0, 262144) : text;
  if (/\.pyw?$/.test(base)) {
    for (const m of body.matchAll(/^[ \t]*import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)/gm)) {
      for (const part of m[1]!.split(",")) { const mod = part.trim().split(/\s+/)[0]!.replace(/\./g, "/"); if (mod) { add(joinPath(dir, `${mod}.py`)); add(joinPath(dir, `${mod}/__init__.py`)); } }
    }
    for (const m of body.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([\w, *]+)/gm)) {
      const up = m[1]!.length, mod = m[2]!.replace(/\./g, "/");
      const root = up > 1 ? joinPath(dir, "../".repeat(up - 1)) : dir;
      if (mod) { add(joinPath(root, `${mod}.py`)); add(joinPath(root, `${mod}/__init__.py`)); }
      else for (const name of m[3]!.split(",")) { const n = name.trim(); if (n && n !== "*") add(joinPath(root, `${n}.py`)); }
    }
    return out;
  }
  if (/\.(?:[cm]?[jt]sx?)$/.test(base)) {
    const re = /(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s+|\bimport\s+|\bexport\s+\*\s+from\s+)\s*["'](\.{1,2}\/[^"']{1,200}|\.{1,2})["']/g;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      const spec = m[1]!;
      add(joinPath(dir, spec));
      for (const e of JS_EXT) add(joinPath(dir, spec + e));
      for (const e of JS_EXT) add(joinPath(dir, `${spec}/index${e}`));
    }
    return out;
  }
  if (/\.rb$|^Rakefile$|^Gemfile$/.test(base)) {
    for (const m of body.matchAll(/\b(?:require_relative|load|require)[ \t(]+["']([^"']{1,200})["']/g)) {
      const spec = m[1]!;
      if (!/^\.{0,2}\//.test(spec) && !/^[\w-]+(?:\/[\w-]+)*$/.test(spec)) continue;
      add(joinPath(dir, spec.endsWith(".rb") ? spec : `${spec}.rb`));
    }
    return out;
  }
  if (/\.(?:pl|pm|t)$/.test(base)) {
    for (const m of body.matchAll(/\b(?:require|do)[ \t]+["']([^"']{1,200})["']/g)) add(joinPath(dir, m[1]!));
    return out;
  }
  return out;
}
