#!/usr/bin/env bash
# fetch-upstream.sh <branch or commit>: gets it from the original project, which is private.
# UPSTREAM_KEY is a deploy key that can only read that one repository. It is deleted again before anything else runs.
set -euo pipefail
key="$(mktemp)"; hosts="$(mktemp)"
trap 'rm -f "$key" "$hosts"' EXIT
printf '%s\n' "$UPSTREAM_KEY" > "$key"
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$hosts"
GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$hosts" \
  git fetch -q "git@github.com:$UPSTREAM.git" "$1"
