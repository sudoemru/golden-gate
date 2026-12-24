/**
 * #128: a restore point must be taken before a delete however it is spelled. Payloads are built by
 * concatenation (this file is itself written through the gate); strings are judged, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { destructiveKind } from "./checkpoint.ts";

const R = "r" + "m";

test("#128: rm behind a backslash, a wrapper, a path, busybox or a shell is still a delete", () => {
  for (const cmd of [
    `\\${R} -r build`, `command ${R} -r build`, `command -p ${R} x`, `env ${R} -r build`, `env -i FOO=1 ${R} x`, `builtin ${R} x`,
    `exec ${R} x`, `sudo ${R} x`, `nice ${R} x`, `timeout 5 ${R} x`, `/usr/bin/${R} x`, `"${R}" x`, `'${R}' x`, `r""m x`, `\\r\\m x`,
    `busybox ${R} -r build`, `/bin/busybox ${R} x`, `toybox ${R} x`, `busybox sh -c '${R} -rf x'`, `sh -c '${R} -rf x'`, `bash -c "${R} x"`,
    `eval "${R} x"`, `true && ${R} x`, `( ${R} x )`, `{ ${R} x; }`, `for f in a; do ${R} $f; done`,
  ]) assert.equal(destructiveKind(cmd), "rm", cmd);
});

test("#128: find -delete / -exec and xargs feed a delete", () => {
  for (const cmd of [`find . -name x -delete`, `\\find . -delete`, `command find . -delete`, `env find . -delete`, `find . -exec ${R} {} +`, `busybox find . -delete`])
    assert.equal(destructiveKind(cmd), "find", cmd);
  for (const cmd of [`ls | xargs ${R}`, `ls | xargs -0 ${R} -f`, `xargs -n1 ${R}`, `printf x | xargs -I{} ${R} {}`, `ls | xargs -r ${R}`, `ls | xargs -- ${R}`, `xargs ${R} < list`, `ls | xargs -I {} sh -c '${R} {}'`])
    assert.equal(destructiveKind(cmd), "rm", cmd);
});

test("#128: deletes that are not spelled rm — rsync, dd, an interpreter's own unlink", () => {
  assert.equal(destructiveKind("rsync -a --delete a/ b/"), "rsync --delete");
  assert.equal(destructiveKind("rsync -a --del a b"), "rsync --delete");
  assert.equal(destructiveKind("rsync -a --delete-after a b"), "rsync --delete");
  assert.equal(destructiveKind("rsync --remove-source-files a b"), "rsync --delete");
  assert.equal(destructiveKind("dd if=/dev/zero of=file"), "dd");
  assert.equal(destructiveKind(`perl -e 'unlink "x"'`), "perl delete");
  assert.equal(destructiveKind(`python3 -c 'import os; os.remove("x")'`), "python3 delete");
  assert.equal(destructiveKind(`python3 -c 'import shutil; shutil.rmtree("x")'`), "python3 delete");
  assert.equal(destructiveKind(`node -e 'require("fs").rmSync("x")'`), "node delete");
  assert.equal(destructiveKind(`ruby -e 'File.delete("x")'`), "ruby delete");
});

test("#128: a clobbering redirect `>|` truncates its target", () => {
  assert.equal(destructiveKind("echo x >| notes.txt"), ">");
  assert.equal(destructiveKind("echo x >| /tmp/out"), null, "scratch is not lost work");
  assert.equal(destructiveKind('echo x >| "$OUT"'), null);
  assert.equal(destructiveKind("a || b"), null);
  assert.equal(destructiveKind("echo x | tee y"), null);
});

test("#128: look-alikes stay quiet", () => {
  for (const cmd of [
    `echo ${R}`, `grep ${R} file`, `command -v ${R}`, `busybox ls`, `xargs echo`, `find . -name x`, `env FOO=1 ls`,
    "rsync -a a/ b/", "rsync -an a b", "dd if=file of=/dev/null", "dd if=file of=/tmp/x", "dd if=a", "python3 script.py", `python3 -c 'print(1)'`, `node -e 'console.log(1)'`,
    `perl -e 'print "unlinked\\n" if 0' | cat >/dev/null`.replace("unlinked", "done"), `ruby -e 'puts 1'`, `echo "os.remove"`, `git commit -m "os.remove cleanup"`,
  ]) assert.equal(destructiveKind(cmd), null, cmd);
});

test("#128: the new readers stay linear on 200 KB of hostile text", () => {
  const big = 200 * 1024;
  for (const text of [
    "python3 -c '" + "os.remove(".repeat(big / 10) + "'",
    "rsync " + "--delete ".repeat(big / 9),
    "dd " + "of= ".repeat(big / 4),
    "echo x >|".repeat(big / 9),
    "perl -e " + "unlink ".repeat(big / 7),
  ]) {
    const t0 = Date.now();
    destructiveKind(text);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  }
});
