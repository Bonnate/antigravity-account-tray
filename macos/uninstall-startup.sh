#!/bin/bash
# Unregister the LaunchAgent + quit the running menu bar app.
set -u
LABEL="com.antigravity.account-tray"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if [ -f "$PLIST" ]; then
  rm -f "$PLIST"
  echo "Removed: $PLIST"
else
  echo "No LaunchAgent (already removed)"
fi

# Quit only this repository's menu bar app.
if pkill -f 'antigravity-account-tray/macos/tray.py' 2>/dev/null \
  || pkill -f 'antigravity-account-tray/macos/AntigravityAccountTray.app/Contents/MacOS/AntigravityAccountTray' 2>/dev/null; then
  echo "Menu bar app stopped"
else
  echo "No running menu bar app"
fi
