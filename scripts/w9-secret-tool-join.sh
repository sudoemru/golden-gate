#!/bin/bash
# W9 helper: runs inside a Debian container with libsecret-tools gnome-keyring dbus-x11.
# Usage: dbus-run-session -- bash /root/w9-secret-tool-join.sh <pairing-code> <device-name>
# Unlocks a headless gnome-keyring, joins WITHOUT OPENGATE_SYNC_KEY (the key must land in secret-tool),
# then proves a later process reads it back and syncs.
set -u
CODE=$1; NAME=$2
unset OPENGATE_SYNC_KEY
# a login keyring needs a non-empty password to be created headless
eval "$(echo -n "w9test" | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"
export GNOME_KEYRING_CONTROL SSH_AUTH_SOCK
echo "== join"; opengate devices join "$CODE" --name "$NAME" < /dev/null; echo "join rc=$?"
echo "== secret-tool search"; secret-tool search --all service opengate 2>&1 | grep -v secret | head -5
secret-tool search --all service opengate 2>&1 | grep -c "attribute" 
echo "== sync now (fresh process)"; opengate sync now; echo "rc=$?"
opengate todo | head -3
