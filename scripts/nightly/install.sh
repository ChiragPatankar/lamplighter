#!/bin/sh
# Installs Lamplighter's night shift as a launchd agent (macOS): every night at 23:00 it runs
# `npm run night -- --hours 7 --push` in this lamplighter folder, with its output in runs/.
#
#   sh scripts/nightly/install.sh              install (or reinstall) and load the agent
#   sh scripts/nightly/install.sh --uninstall  unload and remove it
#
# Run it from the lamplighter folder. It prints every step it takes.
set -eu

LABEL="com.lamplighter.nightly"
TEMPLATE="scripts/nightly/$LABEL.plist"
TARGET="$HOME/Library/LaunchAgents/$LABEL.plist"

say() {
  printf '%s\n' "$*"
}

uninstall() {
  if [ -f "$TARGET" ]; then
    say "unloading $LABEL"
    launchctl unload "$TARGET" 2>/dev/null || true
    say "removing $TARGET"
    rm -f "$TARGET"
  else
    say "$LABEL is not installed"
  fi
}

if [ "${1:-}" = "--uninstall" ]; then
  uninstall
  exit 0
fi
if [ "$#" -gt 0 ]; then
  say "usage: sh scripts/nightly/install.sh [--uninstall]" >&2
  exit 2
fi

if [ ! -f "$TEMPLATE" ] || [ ! -f package.json ]; then
  say "run this from the lamplighter folder (no $TEMPLATE here)" >&2
  exit 1
fi

LAMPLIGHTER_DIR=$(pwd -P)
NODE_BIN=$(command -v node) || {
  say "node is not on PATH: install Node.js 22.18 or later first" >&2
  exit 1
}
NODE_BIN_DIR=$(dirname "$NODE_BIN")

# The paths go into XML and into sed replacements: refuse the few characters that would need escaping there.
for value in "$LAMPLIGHTER_DIR" "$NODE_BIN_DIR"; do
  case "$value" in
    *'&'* | *'<'* | *'>'* | *'|'* | *'\'*)
      say "cannot install from a path holding & < > | or a backslash: $value" >&2
      exit 1
      ;;
  esac
done

say "lamplighter folder: $LAMPLIGHTER_DIR"
say "node: $NODE_BIN"
mkdir -p "$HOME/Library/LaunchAgents" "$LAMPLIGHTER_DIR/runs"
if [ -f "$TARGET" ]; then
  say "unloading the previous $LABEL"
  launchctl unload "$TARGET" 2>/dev/null || true
fi
say "writing $TARGET"
sed -e "s|__LAMPLIGHTER_DIR__|$LAMPLIGHTER_DIR|g" -e "s|__NODE_BIN_DIR__|$NODE_BIN_DIR|g" "$TEMPLATE" > "$TARGET"
say "loading $LABEL: the night shift starts every day at 23:00, logs in runs/nightly.out.log and runs/nightly.err.log"
launchctl load -w "$TARGET"
say "done. Remove it with: sh scripts/nightly/install.sh --uninstall"
