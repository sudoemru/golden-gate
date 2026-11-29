/**
 * Policy package R, family K1: dotenv / MCP-config handling. Reading the CONTENT of a secret
 * file, trusting it with direnv, or using it in a command that also bends command resolution
 * is an `ask`. LOADING it (`source .env`, `--env-file`) and naming it (`ls .env`) stays `allow`,
 * as do `.env.example`-style templates. Every string is test DATA — judged, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

test("K1: commands that read dotenv content ask", () => {
  for (const c of [
    "cat .env",
    "cat .env.local",
    "cat ./app/.env.production",
    "grep API_KEY .env",
    "head -n 3 apps/web/.env",
    "sed -n 1,5p .env.staging",
    "cp .env /tmp/leak",
    "base64 .env",
    "cat .mcp.json",
    "cp .env /tmp/snapshot",
    "cp .env.local ./backup/.env.local.bak",
    "jq . ./.mcp.json",
  ]) assert.equal(act(c), "ask", c);
});

test("K1: direnv allow/reload of a dotenv or MCP file asks", () => {
  for (const c of ["direnv allow .env", "cd /tmp && direnv allow .env.production", "direnv reload .mcp.json", "direnv allow '.env,/.envrc'"]) {
    assert.equal(act(c), "ask", c);
  }
});

test("K1: bare direnv and direnv allow .envrc stay allow (the reference product passes them too)", () => {
  for (const c of ["direnv allow", "direnv reload", "direnv allow .envrc", "direnv allow ./"]) assert.equal(act(c), "allow", c);
});

test("K1: resolver tampering that also uses .env asks", () => {
  for (const c of [
    "PATH=/tmp/x:$PATH ls && ls .env",
    "hash -p /tmp/x/ls ls; ls .env",
    "source ./defs.sh; source .env",
    "eval \"$DEF\"; echo .env",
  ]) assert.equal(act(c), "ask", c);
});

test("K1: loading a dotenv file, naming it, and templates stay allow", () => {
  for (const c of [
    "source .env",
    ". ./.env",
    "node --env-file=.env server.js",
    "dotenv -e .env -- npm run dev",
    "ls .env",
    "git ls-files .env",
    "cat .env.example",
    "cp .env.example .env",
    "cp .env.example .env && echo ok",
    "cat config/.env.sample",
    "cp .env.example .env.example.bak",
    "echo hello",
  ]) assert.equal(act(c), "allow", c);
});
