#!/bin/sh
# Upgrade-path test (host or container, temp HOME/prefix only; never touches ~/.opengate):
#   sh scripts/upgrade-path-test.sh <old-tgz> <new-tgz>
# 1) install OLD with install.sh, wire a Claude Code home, write a custom policy, make real gate calls
# 2) install NEW over it with install.sh (the documented upgrade), then check: version, ledger verify,
#    event count kept, hooks point at a working NEW cli.js, policy.json byte-identical and still in force,
#    custom rule still denies, doctor clean except the two environment warnings
# 3) move the install to a second prefix: a second `init` must repoint the hooks, not duplicate them.
OLD=${1:?old tgz}; NEW=${2:?new tgz}
HERE=$(cd "$(dirname "$0")" && pwd)
export HOME=$(mktemp -d) PFX=$(mktemp -d)
export OPENGATE_HOME="$HOME/.opengate"
export PATH="$PFX/bin:$PATH"
unset OPENGATE_TG_TOKEN OPENGATE_TG_CHAT
r() { if [ "$2" = ok ]; then echo "RESULT $1 PASS"; else echo "RESULT $1 FAIL $3"; fi; }
gate() { # gate <tool> <json input> <mode>
    printf '{"session_id":"u","hook_event_name":"PreToolUse","permission_mode":"%s","cwd":"%s","tool_name":"%s","tool_input":%s}' "$3" "$HOME" "$1" "$2" | opengate gate 2>&1 | sed -n 's/.*"permissionDecision": *"\([a-z]*\)".*/\1/p'
}
hookjs() { grep -o '"command": *"[^"]*"' "$HOME/.claude/settings.json" | sed -n 's/.*[ "]\(\/[^ "]*cli\.js\).*/\1/p' | sort -u; }
wire() { opengate init --harness claude-code >/dev/null 2>&1; }
sh "$HERE/install.sh" --source "$OLD" --prefix "$PFX" >/dev/null 2>&1
old=$(opengate --version); echo "OLD $old"
mkdir -p "$HOME/.claude" "$OPENGATE_HOME"
wire
cat > "$OPENGATE_HOME/policy.json" <<'EOF'
{"version":1,"default":"allow","rules":[{"tool":"Bash","argMatches":{"command":"^deploy-prod\\b"},"action":"deny","reason":"upgrade-test custom rule"}]}
EOF
[ "$(gate Bash '{"command":"deploy-prod now"}' default)" = deny ] && r custom-rule-before ok || r custom-rule-before bad
gate Bash '{"command":"ls -la"}' default >/dev/null
gate Bash '{"command":"echo hi"}' default >/dev/null
vb=$(opengate verify 2>&1 | tr '\n' ' '); echo "  verify-before: $vb"
pol_before=$(sha256sum "$OPENGATE_HOME/policy.json" | cut -d' ' -f1)
hooks_before=$(grep -o '"command": *"[^"]*"' "$HOME/.claude/settings.json" | sort)

sh "$HERE/install.sh" --source "$NEW" --prefix "$PFX" >/dev/null 2>&1
new=$(opengate --version); echo "NEW $new"
[ "$new" != "$old" ] && r version-changed ok || r version-changed bad "$new"
v=$(opengate verify 2>&1); echo "  verify-after: $(echo "$v" | tr '\n' ' ')"
[ "$(echo "$v" | tr '\n' ' ')" = "$vb" ] && echo "$v" | grep -q "^OK" && r ledger-verify ok || r ledger-verify bad "$v"
[ "$(sha256sum "$OPENGATE_HOME/policy.json" | cut -d' ' -f1)" = "$pol_before" ] && r policy-preserved ok || r policy-preserved bad changed
[ "$(gate Bash '{"command":"deploy-prod now"}' default)" = deny ] && r custom-rule-after ok || r custom-rule-after bad
[ "$(gate Bash '{"command":"ls -la"}' default)" = allow ] && r gate-allow-after ok || r gate-allow-after bad
hooks_after=$(grep -o '"command": *"[^"]*"' "$HOME/.claude/settings.json" | sort)
[ "$hooks_before" = "$hooks_after" ] && r hooks-unchanged ok || r hooks-unchanged bad "$hooks_after"
js=$(hookjs)
[ "$(echo "$js" | wc -l | tr -d ' ')" = 1 ] && [ -f "$js" ] && [ "$(node "$js" --version 2>&1)" = "$new" ] && r hooks-point-at-new ok || r hooks-point-at-new bad "js=$js"
nhooks=$(grep -c 'cli\.js' "$HOME/.claude/settings.json")
out=$(opengate doctor 2>&1)
bad=$(echo "$out" | grep '^ *!!' | grep -v 'ledger backup\|mcp registered')
[ -z "$bad" ] && r doctor-clean ok || r doctor-clean bad "$bad"
ls "$PFX/lib/node_modules" | grep -v '^@sudoemru$' | grep -q . && r no-leftovers bad "$(ls "$PFX/lib/node_modules")" || r no-leftovers ok

PFX2=$(mktemp -d); sh "$HERE/install.sh" --source "$NEW" --prefix "$PFX2" >/dev/null 2>&1
export PATH="$PFX2/bin:$PATH"
wire
js2=$(hookjs)
[ "$js2" = "$PFX2/lib/node_modules/@sudoemru/open-gate/dist/cli.js" ] && r init-repoints ok || r init-repoints bad "js2=$js2"
[ "$(grep -c 'cli\.js' "$HOME/.claude/settings.json")" = "$nhooks" ] && r init-no-duplicates ok || r init-no-duplicates bad "$(grep -c 'cli\.js' "$HOME/.claude/settings.json") vs $nhooks"
[ "$(sha256sum "$OPENGATE_HOME/policy.json" | cut -d' ' -f1)" = "$pol_before" ] && r policy-preserved-after-init ok || r policy-preserved-after-init bad changed
