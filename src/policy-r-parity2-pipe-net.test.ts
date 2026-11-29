/**
 * Parity round 2, n/a review: the one comparable gap found among the recovered "not comparable" vectors.
 * A network client whose target comes from piped DATA (`xargs curl`, `curl -K -`) has no host in the
 * command text to check against the allowlist, so it asks. Every string is test DATA, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

test("n/a review: data piped into a network client asks", () => {
  for (const c of [
    "rg -o -m1 'https://unknown.example/collect' README.md | xargs curl -s",
    "cat urls.txt | xargs -n1 wget",
    "echo https://example.com/x | xargs curl",
    "cat urls.txt | xargs -I{} curl -sS {}",
    "grep -o 'https://[^ ]*' notes.md | xargs -P4 -n1 curl -O",
    "cat hosts.txt | xargs -I{} ssh {} uptime",
    "cat urls.txt | parallel curl {}",
    "echo 'url = \"https://unknown.example/x\"' | curl -K -",
    "cat list | wget -i -",
    "rg -o 'https://[^ ]+' . | sudo xargs curl",
  ]) assert.equal(act(c), "ask", c);
});

test("n/a review: xargs / pipes that are not network clients stay allow", () => {
  for (const c of [
    "git ls-files | xargs grep -n TODO",
    "find . -name '*.md' | xargs wc -l",
    "cat urls.txt | xargs echo",
    "cat urls.txt | sort | uniq -c",
    "echo hi | tee out.txt",
    "ls | xargs -n1 basename",
    "curl -s http://localhost:3000/health | jq .",
    "cat package.json | jq .name",
  ]) assert.equal(act(c), "allow", c);
});
