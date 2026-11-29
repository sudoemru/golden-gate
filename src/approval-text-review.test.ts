/**
 * Review findings on PR #7: the text a human approves must be redacted BEFORE it
 * is cut (a cut inside a token defeats redact()), and the shown match must be
 * the one the rule matched on the heredoc-stripped command. Secret-looking and
 * destructive strings are built from parts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalSummary } from "./gate.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { forHuman } from "./approval-text.ts";

const FORCE = "git push --" + "force";
const TOKEN = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

/** Longest run (>= 8) of the token that appears verbatim in `s`; 0 when none does. */
function longestLeak(s: string): number {
  for (let n = TOKEN.length; n >= 8; n--) for (let i = 0; i + n <= TOKEN.length; i++) if (s.includes(TOKEN.slice(i, i + n))) return n;
  return 0;
}

test("#7-1: a token straddling every cut point never reaches the approval text", () => {
  let asked = 0;
  for (let pad = 0; pad <= 520; pad++) {
    // the token sits just before the rule's match, so the focus window can start anywhere inside it
    const command = "echo " + "y".repeat(pad) + ` --header=${TOKEN}  ; ${FORCE} origin main`;
    const d = decide(DEFAULT_POLICY, "Bash", { command });
    assert.equal(d.action, "ask", `pad ${pad}`);
    asked++;
    const s = approvalSummary("Bash", { command }, d.rule);
    assert.equal(longestLeak(s), 0, `pad ${pad} leaked part of the token: ${s}`);
  }
  assert.ok(asked > 500);
});

test("#7-1: the same holds when the token sits after the match and when the match is absent", () => {
  for (let pad = 0; pad <= 450; pad += 3) {
    const after = "echo " + "z".repeat(pad) + `; ${FORCE} origin main --header=${TOKEN}`;
    const d = decide(DEFAULT_POLICY, "Bash", { command: after });
    assert.equal(longestLeak(approvalSummary("Bash", { command: after }, d.rule)), 0, `after pad ${pad}`);
    const noRule = "echo " + "z".repeat(pad) + ` --header=${TOKEN} ` + "w".repeat(200);
    assert.equal(longestLeak(approvalSummary("Bash", { command: noRule })), 0, `no rule pad ${pad}`);
  }
});

test("#7-2: the shown match is the one found in the heredoc-stripped command, not a decoy in an inert heredoc", () => {
  const decoy = `cat > notes.md <<'EOF'\nreminder: ${FORCE} origin docs-preview is fine\nEOF\n`;
  const command = decoy + "echo " + "x".repeat(400) + `; ${FORCE} origin main`;
  const d = decide(DEFAULT_POLICY, "Bash", { command });
  assert.equal(d.action, "ask");
  const s = approvalSummary("Bash", { command }, d.rule);
  assert.ok(s.includes("origin main"), s);
  assert.equal(s.includes("docs-preview"), false, s);
});

test("#7-2: a match longer than the room is anchored on its end", () => {
  const pattern = "git push[^|]*origin main";
  const text = "git push " + "a".repeat(600) + " origin main";
  const start = 0;
  const out = forHuman(text, 300, { start, end: text.length });
  assert.ok(out.includes("origin main"), out);
  assert.ok(out.length < 460, `bounded: ${out.length}`);
  assert.match(out, /chars hidden/);
  // and through the real path
  const d = { tool: "Bash", action: "ask" as const, argMatches: { command: pattern } };
  const s = approvalSummary("Bash", { command: text }, d);
  assert.ok(s.includes("origin main"), s);
});
