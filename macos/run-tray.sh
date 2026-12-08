#!/bin/bash
# Starts the menu-bar-only .app. For the LaunchAgent or manual runs.
# Running it directly with bin/python makes Python.app (rocket) appear in the Dock.
# Logs: ~/Library/Logs/AntigravityAccountTray/
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
LOGDIR="$HOME/Library/Logs/AntigravityAccountTray"
APP_BIN="$DIR/AntigravityAccountTray.app/Contents/MacOS/AntigravityAccountTray"
mkdir -p "$LOGDIR"
if [ ! -x "$APP_BIN" ]; then
  echo "Menu bar app not found. Run $DIR/install-startup.sh first." >>"$LOGDIR/tray.err.log"
  exit 1
fi
exec "$APP_BIN" >>"$LOGDIR/tray.out.log" 2>>"$LOGDIR/tray.err.log"
