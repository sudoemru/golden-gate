/**
 * Which file names the agent could run (leaf module: imported by both the resolver and the script-taint table).
 *
 * beta.14 keyed on extensions alone (`.sh`, `.py`, … or no extension), so a script saved as `notes.txt`, `run.conf`, `steps.list` or
 * `job.cfg` and then run by `sh notes.txt` was never on the taint table. An interpreter does not care about the extension. The
 * rule is now the other way round: every file the agent writes is a candidate, except names that are plain data (documents,
 * images, lock files, structured data) — and the data files an interpreter-like tool runs (`package.json` scripts, a Taskfile).
 * Being on the table costs nothing until a later call runs the file; then its text is judged like typed commands.
 */

const DATA_EXT = /\.(?:md|markdown|mdx|rst|json|jsonc|json5|ya?ml|toml|lock|lockb|csv|tsv|svg|png|jpe?g|gif|webp|ico|bmp|pdf|html?|css|scss|less|log|xml|map|ipynb|snap|tsbuildinfo|sum|mod|woff2?|ttf|mp[34]|zip|tgz|gz|sqlite3?|db)$/i;
/** Data-looking names that a tool nevertheless executes. */
const RUNNABLE_DATA = /^(?:package\.json|taskfile\.ya?ml|tasks\.ya?ml|lefthook\.ya?ml|\.pre-commit-config\.ya?ml)$/i;
/** Data-looking files that a tool reads commands from (beta.17): they join the taint table, so a later `ansible-playbook site.yml` or `cargo build` can read them. */
const MANIFEST_DATA = /^(?:composer\.json|deno\.jsonc?|lefthook\.json|\.?[\w.-]+\.(?:ya?ml|toml|ipynb|xml|tf))$/i;

export function scriptLikeName(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (RUNNABLE_DATA.test(name)) return true;
  return !DATA_EXT.test(name);
}

/** `scriptLikeName`, plus the data files a build or deployment tool reads commands from. The taint table records these; "script-like" keeps its meaning. */
export function manifestLikeName(path: string): boolean {
  return scriptLikeName(path) || MANIFEST_DATA.test(path.slice(path.lastIndexOf("/") + 1));
}
