#!/bin/sh
# Update-path test, INSIDE a node container as user "node":
#   /rel4 = dir with the OLD tgz (+SHA256SUMS), /rel5 = dir with the NEW tgz (+SHA256SUMS + install.sh), /s = scripts/
#   sh /s/update-path-test.sh <old-tgz-name> [new-version]
# 1) install OLD with install.sh, 2) `opengate update --check`, 3) tampered download is refused and OLD stays,
# 4) honest `opengate update --yes` moves OLD -> NEW and the new binary runs, 5) hooks wired by init survive.
OLD=${1:?old tgz name}; NEWV=${2:-0.9.0-beta.5}
export HOME=$(mktemp -d) PFX=$(mktemp -d)
export PATH="$PFX/bin:$PATH"
export OPENGATE_UPDATE_GITHUB_API=http://127.0.0.1:18765 OPENGATE_UPDATE_SOURCE=github
r() { if [ "$2" = ok ]; then echo "RESULT $1 PASS"; else echo "RESULT $1 FAIL $3"; fi; }
echo "NODE $(node -v) $(. /etc/os-release; echo $ID)"

sh /rel4/install.sh --source "/rel4/$OLD" --prefix "$PFX" >/dev/null 2>&1
old=$(opengate --version); echo "  old=$old"
mkdir -p "$HOME/.claude"; opengate init --harness claude-code >/dev/null 2>&1
hooks_before=$(grep -c opengate "$HOME/.claude/settings.json")

node /s/fake-github-release.mjs 18765 /rel5 --tamper >/dev/null 2>&1 & srv=$!; sleep 1
out=$(opengate update --yes 2>&1); rc=$?
kill $srv 2>/dev/null; wait $srv 2>/dev/null
if [ $rc -ne 0 ] && echo "$out" | grep -qi "checksum mismatch\|failed"; then r tamper-refused ok; else r tamper-refused bad "rc=$rc $out"; fi
[ "$(opengate --version)" = "$old" ] && r tamper-keeps-old ok || r tamper-keeps-old bad "$(opengate --version)"

node /s/fake-github-release.mjs 18765 /rel5 >/dev/null 2>&1 & srv=$!; sleep 1
out=$(opengate update --check 2>&1); echo "$out" | grep -q "$NEWV" && r check-sees-new ok || r check-sees-new bad "$out"
out=$(opengate update --yes 2>&1); rc=$?
new=$(opengate --version)
kill $srv 2>/dev/null; wait $srv 2>/dev/null
[ $rc -eq 0 ] && [ "$new" != "$old" ] && r update ok || r update bad "rc=$rc new=$new $(echo "$out" | tail -4 | tr '\n' '|')"
echo "  new=$new"
[ "$(grep -c opengate "$HOME/.claude/settings.json")" = "$hooks_before" ] && r hooks-survive ok || r hooks-survive bad "hook entries changed"
out=$(opengate doctor 2>&1); bad=$(echo "$out" | grep '^ *!!' | grep -v 'ledger backup\|mcp registered')
[ -z "$bad" ] && r doctor-after-update ok || r doctor-after-update bad "$bad"
ls "$PFX/lib/node_modules" | grep -v '^open-gate$' | grep -q . && r no-leftovers bad "$(ls $PFX/lib/node_modules)" || r no-leftovers ok
