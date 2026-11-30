// A stand-in for api.github.com/repos/<owner>/<repo> on loopback, for `opengate update` tests.
//   node fake-github-release.mjs <port> <dir with sudoemru-open-gate-X.tgz + SHA256SUMS> [--tamper]
// GET /releases?per_page=30 → one prerelease for the tarball in <dir>; GET /dl/<name> → the file.
// --tamper flips a byte of the tarball when served (SHA256SUMS stays honest) so the update must refuse.
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [port, dir, flag] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
const tgz = readdirSync(dir).find((f) => /^sudoemru-open-gate-.+\.tgz$/.test(f));
if (!tgz) throw new Error(`no sudoemru-open-gate-*.tgz in ${dir}`);
const version = tgz.slice("sudoemru-open-gate-".length, -".tgz".length);
const base = `http://127.0.0.1:${port}`;
const assets = [tgz, "SHA256SUMS"].map((name) => ({ name, browser_download_url: `${base}/dl/${name}` }));
const release = [{ tag_name: `v${version}`, prerelease: true, draft: false, body: `fake release ${version}`, assets }];

createServer((req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname === "/releases") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(release)); return; }
  if (url.pathname === `/releases/tags/v${version}`) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(release[0])); return; }
  const m = /^\/dl\/([\w.\-]+)$/.exec(url.pathname);
  if (m && assets.some((a) => a.name === m[1])) {
    let bytes = readFileSync(join(dir, m[1]));
    if (flag === "--tamper" && m[1] === tgz) { bytes = Buffer.from(bytes); bytes[bytes.length >> 1] ^= 0xff; }
    res.end(bytes);
    return;
  }
  res.statusCode = 404; res.end("not found");
}).listen(port, "127.0.0.1", () => console.log(`fake github on ${base} serving ${version}`));
