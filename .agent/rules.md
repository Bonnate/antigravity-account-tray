# Antigravity unified tray agent development rules (.agent/rules.md)

Every AI agent that modifies or adds features to the `antigravity-account-tray` project must strictly follow these rules.

---

## 1. Project identity and scope limits
- **Local-only principle**: this tray is a local-only app that manages three services on the local machine: **Antigravity IDE**, **Antigravity CLI/MCP** and **Google Flow CLI**.
- **No remote server logic**: do not add menus or features related to remote servers, Remote Desktop (RDP) or remote SSH access to this project.

## 2. Process and tray instance management
- **Singleton mutex**: `tray.ps1` uses the `AntigravityAccountTraySingleInstance` mutex.
- **Care when reloading**: after changing code, you must force-terminate the existing tray process (PID) with `Stop-Process -Force` and then run `run-tray.vbs`. If you relaunch while the old process is alive, the new one detects the mutex and exits immediately, so your changes are not applied.

## 3. Atomic file and credential replacement
- When swapping IDE profiles, `%APPDATA%\Antigravity\User` and the Windows Credential Manager token must always match.
- Never write tokens or sensitive data (access token, refresh token, DPAPI blob) in plain text to stdout or log files.

## 4. Encoding standard
- PowerShell files (`.ps1`) and batch files (`.bat`, `.cmd`) use UTF-8 by default; for Korean console compatibility, ensure `[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)` or `chcp 65001`.
