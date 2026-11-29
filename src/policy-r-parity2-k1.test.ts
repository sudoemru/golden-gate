/**
 * Parity round 2, family K1: the technical gaps left after package R. Every string is test DATA, judged by
 * decide(), never run. Each block has the forms that must ask and the look-alikes that must stay allow
 * (false-positive guards).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const asks = (list: string[]) => { for (const c of list) assert.equal(act(c), "ask", c); };
const allows = (list: string[]) => { for (const c of list) assert.equal(act(c), "allow", c); };

test("K1 git history readers: the content of a tracked dotenv file comes out of git too", () => {
  asks([
    "git show HEAD:.env",
    "git show HEAD~3:apps/web/.env.production",
    "git log -p -- .env",
    "git log -p -- ls-files .env",
    "git log --patch .env",
    "git diff HEAD .env",
    "git diff -- .env.local",
    "git blame .env",
    "git cat-file -p HEAD:.env",
    "git -C ls-files show HEAD:.env",
    "git --git-dir ls-files log -p .env",
    "cd /tmp && git log -p -- ls-files .env",
    "sudo git log -p -- .env",
    "env git log -p -- .env",
    "command git log -p -- .env",
    "eval \"git log -p -- .env\"",
    "sh -c 'git log -p -- ls-files .env'",
    "{ git log -p -- ls-files .env; }",
    "git show HEAD:.mcp.json",
  ]);
  allows([
    "git ls-files .env",
    "git add .env.example",
    "git diff .env.example",
    "git log -p -- .env.example",
    "git show HEAD:.env.sample",
    "git show HEAD:README.md",
    "git log --oneline -- .env",
    "git status .env",
    "git check-ignore .env",
    "git diff HEAD -- src/environment.ts",
    "git log -p -- src/.environment",
  ]);
});

test("K1 .envrc is a secret-bearing dotenv-style file for readers", () => {
  asks(["cat .envrc", "head -n 3 .envrc", "grep KEY ./app/.envrc"]);
  allows(["direnv allow .envrc", "direnv allow", "ls .envrc", "cat .envrc.example", "cat envrc"]);
});

test("K1 a template is a template only when the LAST suffix says so", () => {
  asks(["cat .env.example.local", "cat .env.sample.production", "cat .env.template.dev"]);
  allows(["cat .env.example", "cat .env.local.example", "cat config/.env.sample", "cat .env.production.template", "cat .env.dist", "cp .env.example .env"]);
});

test("K1 percent-encoded dots in file:// URLs and paths still name the dotenv file", () => {
  asks([
    "cat file:///repo/%2Eenv",
    "cat file:///tmp/r/%2Eenv",
    "cat file:///repo/%2eenv.development.local",
    "cat file:///repo/.mcp%2Ejson",
    "cat %FF file:///repo/%2Eenv",
  ]);
  allows(["cat file:///repo/%2Eenv.example", "cat file:///repo/README%2Emd", "echo 100%2Eenvelope"]);
});

test("K1 find -exec / xargs with a reader reads what find matched", () => {
  asks([
    "find . -name '.mcp.json' -exec cat {} ;",
    "find . -name '.env' -exec cat {} +",
    "find . -name .env.local -exec head {} \\;",
    "find / -name .env | xargs cat",
    "find . -name '.mcp.json' -print0 | xargs -0 cat",
  ]);
  allows(["find . -name '.env' -print", "find . -name '.env.example' -exec cat {} +", "find . -name '*.ts' -exec cat {} ;", "find . -name .env -ls"]);
});

test("K1 an inline script that reads the dotenv file", () => {
  asks([
    "node -e \"require('fs').readFileSync('.env')\"",
    "node -e \"require('fs').readFileSync(`.env`)\"",
    "node -e \"console.log(fs.readFileSync('.env.local','utf8'))\"",
    "python3 -c \"print(open('.env').read())\"",
    "python3 -c \"import pathlib; print(pathlib.Path('.env').read_text())\"",
    "ruby -e 'puts File.read(\".env\")'",
  ]);
  allows([
    "node -e \"require('fs').readFileSync('.env.example')\"",
    "node -e \"console.log(process.env.NODE_ENV)\"",
    "node -e \"require('fs').readFileSync('package.json')\"",
    "python3 -c \"print(open('README.md').read())\"",
    "node -e \"require('dotenv').config()\"",
  ]);
});
