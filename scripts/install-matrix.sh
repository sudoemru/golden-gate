#!/bin/sh
# Clean-machine install matrix. Runs INSIDE a node container (as the unprivileged "node" user):
#   docker run --user node -v <dir with tgz+install.sh+SHA256SUMS>:/rel:ro -v scripts/install-matrix.sh:/m.sh:ro node:22-alpine sh /m.sh <tgz-name>
# (scripts/install-matrix-run.sh loops over node 20/22/24 x debian-slim/alpine.)
# Prints one "RESULT <step> PASS|FAIL <detail>" line per step. Everything lives in a temp HOME/prefix.
TGZ=${1:?tgz file name}
export HOME=$(mktemp -d) PFX=$(mktemp -d)
cd "$HOME"
step() { # step <name> cmd...
    name=$1; shift
    out=$("$@" 2>&1); rc=$?
    if [ $rc -eq 0 ]; then echo "RESULT $name PASS"; else echo "RESULT $name FAIL rc=$rc $(echo "$out" | tail -3 | tr '\n' '|')"; fi
    LAST=$out
}
echo "NODE $(node -v) NPM $(npm -v) $(uname -sm) $(. /etc/os-release; echo $ID)"

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 22 ]; then
    # engines is >=22.13: the right outcome on older Node is a clear refusal and nothing installed.
    out=$(sh /rel/install.sh --source "/rel/$TGZ" --prefix "$PFX" 2>&1); rc=$?
    if [ $rc -ne 0 ] && echo "$out" | grep -q "22.13 or newer" && [ ! -e "$PFX/bin/opengate" ]; then
        echo "RESULT refuse-old-node PASS"
    else
        echo "RESULT refuse-old-node FAIL rc=$rc"
    fi
    exit 0
fi

step install sh /rel/install.sh --source "/rel/$TGZ" --prefix "$PFX"
export PATH="$PFX/bin:$PATH"
step version opengate --version
echo "  version=$LAST"
mkdir -p "$HOME/.claude"   # a clean machine that has the agent installed
step init opengate init --harness claude-code
# doctor exits 1 while the agent CLI / a first backup are missing; those two are the environment, anything else is ours.
doctor_out=$(opengate doctor 2>&1)
bad=$(echo "$doctor_out" | grep '^ *!!' | grep -v 'ledger backup\|mcp registered' | cut -c1-160)
if [ -z "$bad" ]; then echo "RESULT doctor PASS (only: no claude CLI, no first backup)"; else echo "RESULT doctor FAIL $bad"; fi
gate() { # gate <tool> <json tool_input> <permission_mode or empty>
    mode=${3:+\"permission_mode\":\"$3\",}
    printf '{"session_id":"m","hook_event_name":"PreToolUse",%s"cwd":"%s","tool_name":"%s","tool_input":%s}' "$mode" "$HOME" "$1" "$2" | opengate gate
}
# No operator to ask (unknown mode) turns an ask into a deny; a "default" mode keeps the ask.
for c in 'Bash|{"command":"ls -la"}|allow|default' 'Bash|{"command":"rm -rf build/"}|deny|' \
         'Bash|{"command":"chmod 777 /etc/passwd"}|ask|default'; do
    tool=${c%%|*}; rest=${c#*|}; mode=${rest##*|}; rest=${rest%|*}; want=${rest##*|}; input=${rest%|*}
    got=$(gate "$tool" "$input" "$mode" 2>&1 | sed -n 's/.*"permissionDecision": *"\([a-z]*\)".*/\1/p')
    if [ "$got" = "$want" ]; then echo "RESULT gate-$want PASS"; else echo "RESULT gate-$want FAIL got=${got:-none}"; fi
done
step uninstall sh /rel/install.sh --uninstall --prefix "$PFX"
if [ -e "$PFX/bin/opengate" ]; then echo "RESULT uninstall-clean FAIL bin remains"; else echo "RESULT uninstall-clean PASS"; fi

# Default prefix (no --prefix): /usr/local is root-owned here, so the installer must fall back to ~/.local, never sudo.
export PATH=$(echo "$PATH" | sed "s#$PFX/bin:##")
out=$(sh /rel/install.sh --source "/rel/$TGZ" 2>&1); rc=$?
if [ $rc -eq 0 ] && [ -x "$HOME/.local/bin/opengate" ] && echo "$out" | grep -q 'not on your PATH'; then echo "RESULT default-prefix PASS (~/.local + PATH hint)"; else echo "RESULT default-prefix FAIL rc=$rc x=$([ -x "$HOME/.local/bin/opengate" ] && echo y || echo n) $(echo "$out" | grep -i 'installing\|PATH' | tr '\n' '|')"; fi
sh /rel/install.sh --uninstall >/dev/null 2>&1

# Download path with whatever fetch tool the image has (slim images: none -> Node's fetch), SHA256SUMS verified.
# Loopback http stands in for the GitHub release URL.
node /s/fake-github-release.mjs 18766 /rel >/dev/null 2>&1 & srv=$!
sleep 1
out=$(sh /rel/install.sh --source "http://127.0.0.1:18766/dl/$TGZ" --prefix "$PFX/dl" 2>&1); rc=$?
kill $srv 2>/dev/null
tools=$(for t in curl wget; do command -v $t >/dev/null 2>&1 && printf '%s ' $t; done)
if [ $rc -eq 0 ] && echo "$out" | grep -q 'sha256 verified'; then echo "RESULT download-verified PASS (fetch tools present: ${tools:-none -> node fetch})"; else echo "RESULT download-verified FAIL rc=$rc $(echo "$out" | tail -3 | tr '\n' '|')"; fi
