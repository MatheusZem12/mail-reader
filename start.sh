#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cd "$SCRIPT_DIR/source"

# Makes sure Electron doesn't run in "Node.js only" mode.
unset ELECTRON_RUN_AS_NODE

# First run: install exactly what package-lock.json pins.
[[ -d node_modules/electron ]] || npm ci

npm start
