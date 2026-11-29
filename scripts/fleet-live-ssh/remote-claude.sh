#!/bin/sh
# Remote side of the live ssh-lane E2E (same host, reached over ssh). Usage: remote-claude.sh <ok|kill|hang> <mark-file> <prompt>
# kill/hang fire only on the first attempt (mark file absent); then the real claude runs.
# Credentials: the remote user's own `claude` login (its normal config dir). This script never reads env/secret files;
# a lane host whose claude is not logged in must fail the probe, not borrow a token.
mode=$1; mark=$2; shift 2
if [ "$mode" != ok ] && [ ! -e "$mark" ]; then
  : > "$mark"
  case "$mode" in
    kill) kill -9 $$ ;;
    hang) sleep 40 ;;
  esac
fi
exec claude --output-format json -p --model claude-sonnet-5-5 --tools= "$@"
