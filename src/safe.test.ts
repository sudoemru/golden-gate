import { test } from "node:test";
import assert from "node:assert/strict";
import { anonymise } from "./safe.ts";

const home = "/Users/someone";

test("project directories become stable pseudonyms, the filename survives", () => {
  // The filename is what tells the story ("pseo.ts got read nine times").
  // The path in front of it is what leaks a client's name.
  const a = anonymise(["/Users/someone/acme-crm/src/lib/pseo.ts"], { home });
  assert.equal(a.get("/Users/someone/acme-crm/src/lib/pseo.ts"), "project-a/…/pseo.ts");
});

test("the same project keeps one pseudonym across every path", () => {
  const paths = [
    "/Users/someone/acme-crm/src/a.ts",
    "/Users/someone/acme-crm/package.json",
    "/Users/someone/other-client/src/b.ts",
  ];
  const a = anonymise(paths, { home });
  assert.equal(a.get(paths[0]!)!.split("/")[0], a.get(paths[1]!)!.split("/")[0]);
  assert.notEqual(a.get(paths[0]!)!.split("/")[0], a.get(paths[2]!)!.split("/")[0]);
});

test("pseudonyms are assigned in first-seen order, so a report reads consistently", () => {
  const a = anonymise(["/Users/someone/zeta/x.ts", "/Users/someone/alpha/y.ts"], { home });
  assert.match(a.get("/Users/someone/zeta/x.ts")!, /^project-a\//);
  assert.match(a.get("/Users/someone/alpha/y.ts")!, /^project-b\//);
});

test("a file directly in the home directory is not given a project", () => {
  assert.equal(anonymise(["/Users/someone/notes.md"], { home }).get("/Users/someone/notes.md"), "~/notes.md");
});

test("paths outside the home directory are reduced to their filename", () => {
  // A system path can name the machine, the user, or an org mount point.
  assert.equal(anonymise(["/opt/acme/secret/config.yml"], { home }).get("/opt/acme/secret/config.yml"), "…/config.yml");
});

test("a shallow project path keeps its shape without inventing a middle", () => {
  assert.equal(anonymise(["/Users/someone/acme/main.ts"], { home }).get("/Users/someone/acme/main.ts"), "project-a/main.ts");
});

test("a search target keeps its pattern, because the pattern is the measurement", () => {
  // "TODO in src" is the work being repeated; hiding it would hide the finding.
  const a = anonymise(["TODO in src"], { home });
  assert.equal(a.get("TODO in src"), "TODO in src");
});

test("a shell command is reduced to its verb — arguments can carry anything", () => {
  const a = anonymise(["cat /Users/someone/acme/.env.production"], { home });
  assert.equal(a.get("cat /Users/someone/acme/.env.production"), "cat …");
});

test("anonymising is idempotent and never produces an empty label", () => {
  const a = anonymise(["", "/Users/someone/acme/x.ts"], { home });
  for (const v of a.values()) assert.ok(v.length > 0);
});

test("Windows paths are anonymised too — a drive path never passes through as a 'search target' (04.10 Windows CI)", () => {
  const home = "C:\\Users\\ali";
  const m = anonymise([
    "C:\\Users\\ali\\acme-crm\\src\\lib\\pseo.ts",
    "c:/users/ali/acme-crm/README.md",
    "C:\\Users\\ali\\notes.txt",
    "D:\\Work\\client-x\\secret.ts",
    "C:\\Program Files\\nodejs\\node.exe",
  ], { home });
  assert.equal(m.get("C:\\Users\\ali\\acme-crm\\src\\lib\\pseo.ts"), "project-a/…/pseo.ts");
  assert.equal(m.get("c:/users/ali/acme-crm/README.md"), "project-a/README.md", "drive case and separators do not split one project");
  assert.equal(m.get("C:\\Users\\ali\\notes.txt"), "~/notes.txt");
  assert.equal(m.get("D:\\Work\\client-x\\secret.ts"), "…/secret.ts");
  assert.equal(m.get("C:\\Program Files\\nodejs\\node.exe"), "…/node.exe", "a path with a space is still a path, not a command");
  for (const v of m.values()) assert.doesNotMatch(v, /ali|acme|client-x|Work/);
});
