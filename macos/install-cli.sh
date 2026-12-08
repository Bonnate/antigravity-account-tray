#!/bin/bash
set -euo pipefail
umask 077
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
ENGINE="$(cd "$(dirname "$0")/../cli-mcp" && pwd)"
NODE="$(command -v node)"
LABEL="com.antigravity.account-tray.cli"
GUI="gui/$(id -u)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGS="$HOME/Library/Logs/AntigravityAccountTray"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"

if [[ "$(uname -m)" != arm64 || "$("$NODE" -p process.arch)" != arm64 ]]; then
  echo "The macOS Antigravity CLI requires Apple silicon and native Node.js." >&2
  exit 1
fi
if [[ ! -f "$ENGINE/node_modules/@modelcontextprotocol/sdk/package.json" ]]; then
  npm ci --prefix "$ENGINE" --omit=dev --no-audit --no-fund
fi
runtime="$ENGINE/.runtime/agy/agy"
release="$ENGINE/resources/agy-release-macos-arm64.json"
expected="$("$NODE" -p 'require(process.argv[1]).sha512' "$release")"
if [[ ! -x "$runtime" || "$(shasum -a 512 "$runtime" | cut -d ' ' -f1)" != "$expected" ]]; then
  mkdir -p "$(dirname "$runtime")"
  stage="$(mktemp -d "$(dirname "$runtime")/download.XXXXXXXX")"
  trap 'rm -f "$stage/agy.tar.gz" "$stage/agy"; rmdir "$stage"' EXIT
  url="$("$NODE" -p 'require(process.argv[1]).url' "$release")"
  archive_hash="$("$NODE" -p 'require(process.argv[1]).archiveSha512' "$release")"
  curl -fsSL "$url" -o "$stage/agy.tar.gz"
  [[ "$(shasum -a 512 "$stage/agy.tar.gz" | cut -d ' ' -f1)" == "$archive_hash" ]]
  tar -xOf "$stage/agy.tar.gz" antigravity > "$stage/agy"
  [[ "$(shasum -a 512 "$stage/agy" | cut -d ' ' -f1)" == "$expected" ]]
  chmod 700 "$stage/agy"
  mv "$stage/agy" "$runtime"
fi
codesign --verify --strict "$runtime"

mkdir -p "$HOME/Library/LaunchAgents" "$LOGS"
if ! launchctl print "$GUI/$LABEL" >/dev/null 2>&1; then
  /usr/libexec/PlistBuddy -c 'Clear dict' "$PLIST" >/dev/null 2>&1 || true
  /usr/bin/plutil -create xml1 "$PLIST"
  /usr/bin/plutil -insert Label -string "$LABEL" "$PLIST"
  /usr/bin/plutil -insert ProgramArguments -json '[]' "$PLIST"
  /usr/bin/plutil -insert ProgramArguments.0 -string "$NODE" "$PLIST"
  /usr/bin/plutil -insert ProgramArguments.1 -string "$ENGINE/src/daemon.mjs" "$PLIST"
  /usr/bin/plutil -insert RunAtLoad -bool YES "$PLIST"
  /usr/bin/plutil -insert KeepAlive -bool YES "$PLIST"
  /usr/bin/plutil -insert EnvironmentVariables -json '{}' "$PLIST"
  /usr/bin/plutil -insert EnvironmentVariables.PATH -string "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$PLIST"
  /usr/bin/plutil -insert StandardErrorPath -string "$LOGS/cli-daemon.log" "$PLIST"
  launchctl bootstrap "$GUI" "$PLIST"
fi

if [[ -f "$CODEX_DIR/config.toml" ]]; then
  cp -p "$CODEX_DIR/config.toml" "$CODEX_DIR/config.toml.antigravity-backup-$(date +%Y%m%d-%H%M%S)"
fi
codex mcp add gemini_cli_account_supervisor -- "$NODE" "$ENGINE/src/server.mjs"
for skill in gemini-cli-mcp claude-cli-mcp; do
  target="$CODEX_DIR/skills/$skill/SKILL.md"
  source="$ENGINE/skills/$skill/SKILL.md"
  mkdir -p "$(dirname "$target")"
  if [[ ! -f "$target" ]]; then
    install -m 600 "$source" "$target"
  elif ! cmp -s "$source" "$target"; then
    echo "Existing Codex skill kept: $target"
  fi
done
