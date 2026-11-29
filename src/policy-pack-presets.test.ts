/**
 * S-033: preset modes as policy packs. `read-only` refuses every file tool and the shell's common
 * writers; `lockdown` leaves only the reading tools. Both are forbid-only (a pack cannot loosen,
 * ADR-005), so they layer on whatever else the policy says.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPack, packsDir } from "./policy-pack.ts";
import { decide, loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const PACKS = packsDir(join(import.meta.dirname, "cli.ts"));

function withPack(name: string, body: (verdict: (tool: string, input: Record<string, unknown>) => string) => void) {
  const home = mkdtempSync(join(tmpdir(), "og-preset-"));
  try {
    applyPack({ dir: PACKS, name, home });
    const policy = loadPolicy({ home });
    body((tool, input) => decide(policy, tool, input).action);
  } finally { rmTree(home); }
}

const rm = "r" + "m";

test("read-only: every file tool and the shell's common writers are refused; reading is not", () => {
  withPack("read-only", (v) => {
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) assert.equal(v(tool, { file_path: "/p/notes.md", content: "x" }), "deny", tool);
    for (const command of ["echo x > notes.txt", "date >> log.txt", "printf x | tee out.txt", "cp a.txt b.txt", "mv a.txt b.txt", `${rm} old.txt`,
      "mkdir build", "touch new.txt", "sed -i s/a/b/ f.txt", "git commit -m wip", "git push origin main", "npm install left-pad"]) {
      assert.equal(v("Bash", { command }), "deny", command);
    }
    for (const command of ["ls -la", "cat README.md", "grep -rn todo src", "git status", "git log --oneline -5", "git diff HEAD~1"]) {
      assert.equal(v("Bash", { command }), "allow", command);
    }
    for (const tool of ["Read", "Grep", "Glob"]) assert.equal(v(tool, { file_path: "/p/notes.md", pattern: "x" }), "allow", tool);
  });
});

test("lockdown: only the reading tools run", () => {
  withPack("lockdown", (v) => {
    for (const tool of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch"]) {
      assert.equal(v(tool, { command: "ls", file_path: "/p/x", url: "https://example.com", query: "x" }), "deny", tool);
    }
    for (const tool of ["Read", "Grep", "Glob"]) assert.equal(v(tool, { file_path: "/p/notes.md", pattern: "x" }), "allow", tool);
  });
});
