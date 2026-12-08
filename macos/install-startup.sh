#!/bin/bash
# Register auto-start at login (LaunchAgent).
# Creates a venv with Homebrew Python and builds an LSUIElement app that stays out of the Dock.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.antigravity.account-tray"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Library/Logs/AntigravityAccountTray"
APP="$DIR/AntigravityAccountTray.app"
mkdir -p "$LOGDIR"
mkdir -p "$HOME/Library/LaunchAgents"

if [ "$(uname -m)" = arm64 ]; then
  /bin/bash "$DIR/install-cli.sh"
fi

pick_base_python() {
  local c
  for c in \
    /opt/homebrew/bin/python3.13 \
    /opt/homebrew/bin/python3.12 \
    /usr/local/bin/python3.13 \
    /usr/local/bin/python3.12
  do
    if [ -x "$c" ]; then
      echo "$c"
      return 0
    fi
  done
  echo "Homebrew Python 3.12 or later is required. /usr/bin/python3 shows up in the Dock as a rocket icon." >&2
  return 1
}

BASE="$(pick_base_python)"
WANT="$("$BASE" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"

need_new=0
if [ ! -x "$DIR/.venv/bin/python" ]; then
  need_new=1
else
  CUR="$("$DIR/.venv/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
  if [ "$CUR" != "$WANT" ]; then
    need_new=1
  fi
fi
if [ "$need_new" = 1 ]; then
  rm -rf "$DIR/.venv"
  "$BASE" -m venv "$DIR/.venv"
fi
"$DIR/.venv/bin/pip" install --upgrade pip
"$DIR/.venv/bin/pip" install -r "$DIR/requirements.txt"
"$DIR/.venv/bin/python" -c 'import sys; print(sys.base_prefix)' > "$DIR/.venv/python-home.txt"

PYTHON_HOME="$(tr -d '\r\n' < "$DIR/.venv/python-home.txt")"
if [ ! -f "$PYTHON_HOME/Python" ] || [ ! -f "$PYTHON_HOME/include/python${WANT}/Python.h" ]; then
  echo "Python framework not found: $PYTHON_HOME" >&2
  exit 1
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$DIR/Info.plist" "$APP/Contents/Info.plist"

ICONSET="$(mktemp -d)/app.iconset"
mkdir -p "$ICONSET"
sips -z 16 16 "$DIR/app-icon.png" --out "$ICONSET/icon_16x16.png" >/dev/null
sips -z 32 32 "$DIR/app-icon.png" --out "$ICONSET/icon_16x16@2x.png" >/dev/null
sips -z 32 32 "$DIR/app-icon.png" --out "$ICONSET/icon_32x32.png" >/dev/null
sips -z 64 64 "$DIR/app-icon.png" --out "$ICONSET/icon_32x32@2x.png" >/dev/null
sips -z 128 128 "$DIR/app-icon.png" --out "$ICONSET/icon_128x128.png" >/dev/null
sips -z 256 256 "$DIR/app-icon.png" --out "$ICONSET/icon_128x128@2x.png" >/dev/null
sips -z 256 256 "$DIR/app-icon.png" --out "$ICONSET/icon_256x256.png" >/dev/null
sips -z 512 512 "$DIR/app-icon.png" --out "$ICONSET/icon_256x256@2x.png" >/dev/null
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/app-icon.icns"
cp "$DIR/app-icon.png" "$APP/Contents/Resources/app-icon.png"

clang -O2 \
  -I"$PYTHON_HOME/include/python${WANT}" \
  -Wl,-stack_size,1000000 \
  -framework CoreFoundation \
  "$DIR/launcher.c" \
  -o "$APP/Contents/MacOS/AntigravityAccountTray" \
  "$PYTHON_HOME/Python"
chmod +x "$APP/Contents/MacOS/AntigravityAccountTray"
codesign --force --sign - "$APP"

BIN="$APP/Contents/MacOS/AntigravityAccountTray"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$BIN</string></array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>AssociatedBundleIdentifiers</key>
  <array><string>com.antigravity.account-tray.menu</string></array>
  <key>StandardOutPath</key><string>$LOGDIR/tray.out.log</string>
  <key>StandardErrorPath</key><string>$LOGDIR/tray.err.log</string>
</dict>
</plist>
EOF

# Restart, including any earlier rocket (Python.app) process.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
pkill -f 'antigravity-account-tray/macos/tray.py' 2>/dev/null || true
sleep 0.5
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "Installed: $PLIST"
echo "App: $APP"
echo "To run it now: $DIR/run-tray.sh"
