/**
 * Audit of 0.9.0-beta.7, part 2: opt-in secret lockdown bypasses. Every string is test DATA judged by decide(), never run.
 * Each positive case below was `allow` on the beta.7 candidate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY, decide, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const ON: Policy = { ...DEFAULT_POLICY, secrets: "lockdown" };
const sh = (command: string, p = ON): string => decide(p, "Bash", { command }).action;

test("A3a: /proc environ under every spelling the kernel accepts", () => {
  for (const c of ["tr '\\0' '\\n' < /proc/$$/environ", "cat /proc/thread-self/environ", "cat /proc/self/task/1/environ", "cat /proc/$PPID/environ", "cat /proc/${$}/environ", "cat /proc/thread-self/env*", "strings /proc/self/task/*/environ"]) {
    assert.equal(sh(c), "deny", c);
  }
  assert.notEqual(sh("cat /proc/self/status"), "deny");
  assert.notEqual(sh("cat /proc/cpuinfo"), "deny");
});

test("A3b: `cd` into a secret directory, then read a relative name", () => {
  for (const c of ["cd ~/.ssh && cat id_ed25519", "cd ~/.ssh; head -c 3000 id_rsa", "cd $HOME/.ssh && base64 id_ecdsa", "pushd ~/.aws >/dev/null && cat credentials", "cd ~ && cd .ssh && cat id_rsa", "(cd ~/.ssh && cat id_rsa)"]) {
    assert.equal(sh(c), "deny", c);
  }
  assert.notEqual(sh("cd ~/.ssh && ls"), "deny");
  assert.notEqual(sh("cd ~/.ssh && cat known_hosts"), "deny");
  assert.notEqual(sh("cd src && cat index.ts"), "deny");
});

test("A3c: sqlite3 / duckdb / awk programs that read a secret file", () => {
  for (const c of ["sqlite3 :memory: '.read .env'", "sqlite3 :memory: \"select readfile('.env')\"", "sqlite3 :memory: '.import .env t' 'select * from t'", "duckdb -c \"select * from read_text('.env')\"", "awk 'BEGIN{while((getline l < \".env\")>0)print l}'"]) {
    assert.equal(sh(c), "deny", c);
  }
  assert.notEqual(sh("sqlite3 app.db 'select 1'"), "deny");
  assert.notEqual(sh("awk '{print $1}' data.txt"), "deny");
});

test("A3d: Grep over a directory that holds private keys", () => {
  const home = mkdtempSync(join(tmpdir(), "og-audit-home-"));
  const saved = process.env.HOME;
  try {
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    process.env.HOME = home;
    for (const p of [join(home, ".ssh"), `${join(home, ".ssh")}/`, "~/.ssh"]) {
      assert.equal(decide(ON, "Grep", { pattern: ".", path: p }).action, "deny", p);
    }
    assert.notEqual(decide(ON, "Grep", { pattern: "x", path: join(home, "src") }).action, "deny");
  } finally { process.env.HOME = saved; rmTree(home); }
});

test("A3e: a known read tool under an aliased path key", () => {
  assert.equal(decide(ON, "Read", { filePath: "/home/u/.ssh/id_rsa" }).action, "deny");
  assert.equal(decide(ON, "Read", { absolute_path: "/home/u/proj/.env" }).action, "deny");
  assert.notEqual(decide(ON, "Read", { filePath: "/home/u/proj/README.md" }).action, "deny");
});

test("A3f: a secret name assembled from shell variables", () => {
  for (const c of ["f=.en; cat ${f}v", "a=.e; b=nv; cat $a$b", "d=.ssh; cat ~/$d/id_rsa", "k=id_rsa; cat ~/.ssh/$k"]) {
    assert.equal(sh(c), "deny", c);
  }
  assert.notEqual(sh("f=notes; cat ${f}.md"), "deny");
});
