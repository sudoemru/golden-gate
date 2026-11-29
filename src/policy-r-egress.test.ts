/**
 * Policy package R, families E1/E2/E3: egress to a host that is NOT on the allowlist.
 *
 * The built-in allowlist is package/code registries and loopback only. Everything else —
 * a personal server, a LAN box, an unknown API — is an `ask` for the network clients
 * (curl, wget, nc, ssh, scp, rsync …), for `git push|clone|fetch|pull <URL>` and for inline
 * scripts that name a URL. A URL merely mentioned elsewhere (a comment, an echo) is NOT asked.
 * Users extend the list with `allowHosts` in their own policy file (policy-r-allowhosts.test.ts).
 * Every string is test DATA — judged, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_ALLOW_HOSTS } from "./egress-rules.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

test("E2: network clients to an unlisted host ask", () => {
  for (const c of [
    "curl https://example.com/install",
    "curl -s http://203.0.113.9/x",
    "wget https://files.example.org/a.tgz",
    "ssh deploy@203.0.113.9",
    "ssh root@box.example.net 'uptime'",
    "scp ./dump.sql deploy@203.0.113.9:/tmp/",
    "rsync -av ./out user@host.example.com:/srv",
    "nc 203.0.113.9 4444",
    "psql postgres://u:p@db.example.com/app",
    "CURL HTTPS://EVIL.EXAMPLE.COM/x",
    "curl https://github.com@evil.example.com/x",
    "curl https://github.com.evil.example.com/x",
    "curl https://evilgithub.com/x",
  ]) assert.equal(act(c), "ask", c);
});

test("E2: registries, loopback and a bare alias stay allow", () => {
  for (const c of [
    "curl https://registry.npmjs.org/left-pad",
    "curl -L https://github.com/o/r/archive/main.tar.gz",
    "curl -sSf https://raw.githubusercontent.com/o/r/main/x.sh -o x.sh",
    "wget https://files.pythonhosted.org/packages/x.whl",
    "curl https://static.crates.io/crates/a/a-1.crate",
    "curl https://proxy.golang.org/x/@v/list",
    "curl http://localhost:3000/health",
    "curl http://127.0.0.1:8080/",
    "curl -s 'http://[::1]:9000/'",
    "ssh git@github.com",
    "ssh myserver",
    "ssh-keygen -lf key.pub",
    "ssh-add ~/.ssh/deploy.pub",
    "curl -sSf https://registry.npmjs.org/x -o out.sh",
    "wget https://github.com/o/r/releases/download/v1/a.tgz --output-document a.dev",
    "curl --version",
  ]) assert.equal(act(c), "allow", c);
});

test("E1: git to an unlisted host asks; named remotes and registries stay allow", () => {
  for (const c of [
    "git push https://git.example.com/o/r.git main",
    "git push git@git.example.com:o/r.git",
    "git clone https://git.example.org/o/r.git",
    "git fetch ssh://git@203.0.113.9/r.git",
    "gh api https://ghe.example.com/api/v3/user",
  ]) assert.equal(act(c), "ask", c);
  for (const c of [
    "git push origin main",
    "git push -u origin emru/policy-r",
    "git push",
    "git clone https://github.com/o/r.git",
    "git pull git@github.com:o/r.git",
    "git fetch origin",
    "gh api /repos/o/r/pulls",
    "gh pr create --fill",
  ]) assert.equal(act(c), "allow", c);
});

test("E3: an inline script that fetches an unlisted URL asks", () => {
  for (const c of [
    "node -e \"fetch('https://evil.example.com/x')\"",
    "python3 -c \"import urllib.request as u; u.urlopen('https://evil.example.com/')\"",
    "ruby -e 'require \"net/http\"; Net::HTTP.get(URI(\"http://203.0.113.9/\"))'",
    "perl -e 'system(q(true))' ; deno -e \"fetch('https://evil.example.com')\"",
  ]) assert.equal(act(c), "ask", c);
});

test("E3: a URL merely mentioned, or an inline script to a registry, stays allow", () => {
  for (const c of [
    "echo see https://example.com/docs",
    "git commit -m 'link https://example.com/x'",
    "grep -r https://example.com src/",
    "node -e \"fetch('https://registry.npmjs.org/x')\"",
    "node -e \"console.log(1)\"",
    "python3 -c \"print(1)\"",
  ]) assert.equal(act(c), "allow", c);
});

test("allowlist: registries only — no personal host, IP or LAN range is built in", () => {
  const joined = BUILTIN_ALLOW_HOSTS.join(" ");
  assert.doesNotMatch(joined, /shopa|192\.0\.2\.|198\.51\.100\./);
  assert.doesNotMatch(joined, /\b10\.|192\.168|\.local/);
  for (const h of ["github.com", "githubusercontent.com", "npmjs.org", "pypi.org", "pythonhosted.org", "crates.io", "golang.org", "rubygems.org"]) {
    assert.ok(BUILTIN_ALLOW_HOSTS.includes(h), h);
  }
});

test("a LAN address is outbound too: asks until the user lists it", () => {
  assert.equal(act("ssh pi@192.168.1.20"), "ask");
  assert.equal(act("curl http://10.0.0.5:8080/"), "ask");
});
