import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { mineAll, mineProcedures, parametrize, signalOf } from "./skill-procedures.ts";
import { renderSkill } from "./skill-forge.ts";
import { rmTree } from "./fs.testkit.ts";

type Call = { s: string; command: string; bad?: boolean; response?: unknown };

function build(calls: Call[]) {
  const dir = mkdtempSync(join(tmpdir(), "og-procs-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  calls.forEach((c, i) => {
    ledger.append(
      { agent: "claude-code", sessionId: c.s, eventType: c.bad ? "PostToolUseFailure" : "PostToolUse", toolName: "Bash", cwd: "/home/u/work/shop",
        payload: { tool_input: { command: c.command }, tool_response: c.bad ? "Error: failed" : (c.response ?? { stdout: "ok" }) } },
      { ts: `2026-08-0${1 + Math.floor(i / 100)}T10:${String(Math.floor((i % 100) / 2)).padStart(2, "0")}:${String((i % 2) * 20).padStart(2, "0")}.000Z`, sourceUuid: `u${i}` },
    );
  });
  return { ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

/** A deploy of one ticket: look it up, push the branch, copy, verify by checksum on the remote. Different numbers every time. */
function deploy(s: string, n: number, hash: string): Call[] {
  return [
    { s, command: `gh issue view ${n} -R acme/shop --json body` },
    { s, command: `git push origin emru/${n}-fix` },
    { s, command: `scp -q /home/u/work/shop/app/page${n}.php root@10.1.2.3:/var/www/page${n}.php` },
    { s, command: `ssh root@10.1.2.3 'md5sum /var/www/page${n}.php' # ${hash}` },
  ];
}

test("procedures: the same deploy of different tickets is ONE candidate, ending in a checksum signal, with parameters", () => {
  const f = build([...deploy("a", 101, "3f2a9c1d7e"), ...deploy("b", 202, "9b8c7d6e5f"), ...deploy("c", 303, "1a2b3c4d5e")]);
  const found = mineProcedures(f.ledger.scanAll());
  assert.equal(found.length, 1, JSON.stringify(found.map((c) => c.steps)));
  const c = found[0]!;
  assert.equal(c.kind, "procedure");
  assert.equal(c.signal, "the deployed files verify by checksum on the remote");
  assert.equal(c.occurrences, 3);
  assert.equal(c.sessions, 3);
  assert.deepEqual(c.steps.filter((t) => ["gh issue", "ssh", "scp"].includes(t)).length, 3);
  assert.ok(["issue", "branch", "path", "host"].every((p) => c.params!.includes(p)), `params ${c.params}`);
  const text = renderSkill(c);
  assert.match(text, /gh issue view \{issue\}/);
  assert.match(text, /\{host\}/);
  assert.doesNotMatch(text, /10\.1\.2\.3|\b101\b|\b303\b/);
  assert.match(text, /## Parameters/);
  assert.match(text, /Done when: the deployed files verify by checksum/);
  f.cleanup();
});

test("procedures: a single session, a failed signal, or a lone domain step is not a procedure", () => {
  const one = build([...deploy("a", 1, "3f2a9c1d7e"), ...deploy("a", 2, "9b8c7d6e5f"), ...deploy("a", 3, "1a2b3c4d5e")]);
  assert.equal(mineProcedures(one.ledger.scanAll()).length, 0, ">= 2 sessions");
  one.cleanup();

  const failing = (s: string, n: number): Call[] => deploy(s, n, "x").map((c, i, all) => (i === all.length - 1 ? { ...c, bad: true } : c));
  const bad = build([...failing("a", 1), ...failing("b", 2), ...failing("c", 3)]);
  assert.equal(mineProcedures(bad.ledger.scanAll()).length, 0, "the signal call must have succeeded");
  bad.cleanup();

  const lone = (s: string, n: number): Call[] => [{ s, command: "npm run build" }, { s, command: "npm test" }, { s, command: `echo ${n}` }];
  const plain = build([...lone("a", 1), ...lone("b", 2), ...lone("c", 3)]);
  assert.equal(mineProcedures(plain.ledger.scanAll()).length, 0, "npm run + npm test is a command with a preamble, not a procedure");
  plain.cleanup();
});

test("procedures lead the default list and fold the n-gram view of the same work", () => {
  const f = build([...deploy("a", 101, "3f2a9c1d7e"), ...deploy("b", 202, "9b8c7d6e5f"), ...deploy("c", 303, "1a2b3c4d5e")]);
  const list = mineAll(f.ledger.scanAll());
  assert.equal(list[0]!.kind, "procedure");
  assert.ok(list.filter((c) => c.kind !== "procedure").every((c) => !list[0]!.variants.includes(c.id)), "folded ones are not listed twice");
  f.cleanup();
});

test("signals: only the success marker counts; http needs a 200", () => {
  assert.equal(signalOf("npm test", "", false), "tests");
  assert.equal(signalOf("curl -s -o /dev/null -w '%{http_code}' https://x.test/", "200", false), "http-check");
  assert.equal(signalOf("curl -s -o /dev/null -w '%{http_code}' https://x.test/", "503", false), null);
  assert.equal(signalOf("md5sum a.php", "", false), null, "a local checksum is not a remote verification");
  assert.equal(signalOf("md5sum a.php", "", true), "deploy-verify");
  assert.equal(signalOf("git push --dry-run origin x", "", false), null);
});

test("parametrize: issue numbers, branches, hashes, paths, hosts and dates become placeholders", () => {
  const p = parametrize("gh issue view 368 && git checkout -b emru/368-stripe-webhook && git cherry-pick 7fd7b8ab && scp /tmp/x/a.php root@10.0.0.9:/srv/a.php # 2026-11-12T10:00:00Z");
  assert.match(p.text, /gh issue view \{issue\}/);
  assert.match(p.text, /\{branch\}/);
  assert.match(p.text, /\{sha\}/);
  assert.match(p.text, /\{host\}/);
  assert.match(p.text, /\{date\}/);
  assert.doesNotMatch(p.text, /368|7fd7b8ab|stripe-webhook/);
  assert.ok(["issue", "branch", "sha", "host", "date", "path"].every((x) => p.params.includes(x)), `params ${p.params}`);
  assert.equal(parametrize("git push origin main").text, "git push origin main", "main/origin are not parameters");
});
