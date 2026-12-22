# CLAUDE.md row for team-hub rules (to be merged by the maintainer)

CLAUDE.md is not edited in this PR. Suggested row for the module/verb table:

| `src/team-rules.ts` (+ `team-hub.ts` `publishRules`/`applyRules`) | Owner-signed Claude/Codex rules through the team hub: `team hub rules publish\|show\|status\|remove`. Signed object rides in a `policy`-kind record (`{ rules }`), replayed with its own monotonic version; members write a marked block (`opengate:team-rules:*`, separate from `working-rules`) into `~/.claude/CLAUDE.md` (+ `~/.codex/AGENTS.md` if present) or a `--dir` repo. Default precedence `below-repo` (repo files and gates win); `above-repo` only on the owner's explicit flag. `rules publish\|remove` is a governance verb at the gate (policy.ts GOVERNANCE_VERBS). Tests: `src/team-rules.test.ts`. |
