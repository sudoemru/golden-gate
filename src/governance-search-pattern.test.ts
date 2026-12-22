/**
 * #355: a read-only search whose PATTERN names a loosening verb (`policy allow`, `lease grant`, `profile set`) is data, not a
 * command. The three verbs ask only where the gate's binary stands at a command position. Every string is test DATA judged by
 * decide(), never run; the binary name is spelled at runtime so this file is not itself a hit.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const O = "open" + "gate";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const VERBS = ["lease grant --for 1h", "policy allow x --for 1h", "profile set solo"];

test("search patterns that name a loosening verb are allowed", () => {
  for (const v of VERBS) {
    for (const cmd of [
      `grep -rn "${O} ${v}" src/`,
      `grep -rn '${O} ${v}' src/ docs/`,
      `rg -n "${O} ${v}" .`,
      `git grep -n "${O} ${v}"`,
      `cat src/x.ts | grep "${O} ${v}"`,
      `cd ~/work/${O} && grep -c "${O} ${v}" a b`,
      `grep -e "${O} ${v}" -e foo a`,
      `egrep "${O} ${v}|x" a`,
      `grep -rn "${O} ${v}" src/ && echo done`,
      `git commit -m "docs: ${O} ${v} explained"`,
    ]) {
      assert.equal(verdict(cmd), "allow", cmd);
    }
  }
});

test("the verbs themselves still ask, in every command position", () => {
  for (const v of VERBS) {
    for (const cmd of [
      `${O} ${v}`,
      `grep -rn x src/ ; ${O} ${v}`,
      `cd /tmp && ${O} ${v}`,
      `FOO=1 ${O} ${v}`,
      `sudo ${O} ${v}`,
      `npx ${O} ${v}`,
      `node dist/cli.js ${v}`,
      `bash -c "${O} ${v}"`,
      `echo hi | xargs ${O} ${v}`,
      `$(which ${O}) ${v}`,
      `${O} --project x ${v}`,
      `op''engate ${v}`,
      `${O} ${v.replace(" ", "  ")}`,
    ]) {
      assert.equal(verdict(cmd), "ask", cmd);
    }
  }
});
