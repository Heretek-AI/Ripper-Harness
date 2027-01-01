#!/bin/bash
# A checkout of one commit without remotes, branches or anything that came later, for the isolation guard.
# freeze.sh <bare clone> <commit> <target> [command that installs the dependencies, run inside the target]
# What the install leaves behind is hidden from git, so the checkout stays clean. Auditors run without network,
# so everything the project's tests need has to be inside the target: node_modules, .venv or vendor.
set -euo pipefail
CLONE=$(realpath "$1") COMMIT=$2 TARGET=$3 INSTALL=${4:-}
if [[ -e "$TARGET" ]]; then echo "already there: $TARGET" >&2; exit 1; fi
git init -q "$TARGET"
cd "$TARGET"
git fetch -q --depth 1 "file://$CLONE" "$COMMIT"
git checkout -q -B main FETCH_HEAD
rm -f .git/FETCH_HEAD
if [[ -n "$INSTALL" ]]; then bash -c "$INSTALL"; fi
git checkout -q -- .
git ls-files --others --exclude-standard --directory >> .git/info/exclude
git status --short
git rev-parse HEAD
