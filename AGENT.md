# Antigravity Unified Account Manager (Unified Account Tray): Agent Guide

## 1. System identity and scope

This project is a **local-only** **unified account management tray system for the Antigravity IDE and CLI**.
A single Windows system tray (`tray.ps1` + `unified-cli.ps1`) manages the following **two core services** together.

> [!IMPORTANT]
> **Strict local-only boundary**
> - This project is for the **local PC only**.
> - Remote server management features, remote SSH menus, remote credit synchronization and the like are not part of this project.
> - All account swapping, session management and token encryption in this project act only on the local machine's Credential Manager and file system.

---

## 2. The two core services

```mermaid
flowchart TD
    TrayApp["Windows System Tray (tray.ps1 + unified-cli.ps1)"]

    subgraph Service1["1. Antigravity IDE"]
        IDEProfile["User Profile Data (%APPDATA%\\Antigravity\\User)"]
        IDETokens["Credential Manager (gemini:antigravity)"]
        IDEBlob["DPAPI Refresh Token (credential.blob)"]
        TrayApp -->|Atomic profile swap and restart| IDEProfile
        TrayApp -->|Token injection and keychain sync| IDETokens
        TrayApp -->|Persistent session storage| IDEBlob
    end

    subgraph Service2["2. Antigravity CLI & MCP Server (cli-mcp)"]
        AgyDaemon["agy Engine Daemon (daemon.mjs / server.mjs)"]
        MCPPool["Multi-Account Pool & Smart Router"]
        MCPBridge["Tray-Bridge (tray-bridge.mjs)"]
        UsageTracker["Real-time /usage Quota Tracker"]
        TrayApp <-->|STDIO JSON IPC| MCPBridge
        MCPBridge <--> AgyDaemon
        AgyDaemon --> MCPPool
        MCPPool --> UsageTracker
    end
```

### [Service 1] Google Antigravity IDE account management
- **How it works**: atomically backs up and swaps the Antigravity IDE session data (`%APPDATA%\Antigravity\User`) and the Windows Credential Manager entry (`gemini:antigravity`).
- **Persistent sessions**: keeps the Google OAuth refresh token encrypted with Windows DPAPI (`credential.blob`), maintaining a semi-permanent session without signing in again.
- **Backup and interoperability**: account export/import fully supports moving profiles between Windows and macOS as a ZIP.

### [Service 2] Antigravity CLI and Codex MCP server (`cli-mcp/`)
- **Structure**: runs on the pinned official `agy` 1.2.14 binary and Node.js daemons (`daemon.mjs`, `server.mjs`).
- **Multi-account pooling and automatic failover**: if the remaining quota drops to 5% or less, or runs out, while you work in Codex or the CLI, it automatically switches to the next valid account and resumes the session.
- **Account failover**: when the account running a CLI job dies for another reason (lost sign-in or eligibility, UNSUPPORTED_CLIENT, a CLI crash, or no output for `stallSeconds`), the job continues the exact conversation on the next account. Crashes and stalls spend at most `maxFailureSwitches` per job. CLI only; the IDE is untouched.
- **antigravity-crew**: `cli-mcp/scripts/antigravity-crew.mjs` is a command-line client of the same daemon for Claude Code (skill template `cli-mcp/skills/antigravity-crew/SKILL.md`, installed with `install-skill`).
- **Account removal and archiving**: provides both `archive-cli`, which removes an account only from the CLI list while keeping the IDE profile, and full deletion.

---

## 3. Directory tree

```
antigravity-account-tray/
├── AGENT.md                       # This agent guide
├── README.md                      # User manual and installation guide
├── app-icon.ico                   # Tray icon
├── run-tray.vbs                   # WScript wrapper for windowless background run
├── run-tray.cmd                   # Manual CLI launcher
├── tray.ps1                       # IDE profile management and main tray loop
├── unified-cli.ps1                # Unified Antigravity & CLI menus and MCP integration
├── install-unified.ps1            # Local unified environment installer
├── install-startup.ps1            # Registers Windows autostart
├── uninstall-startup.ps1          # Removes autostart
├── aliases.json                   # User-defined account aliases
├── .agent/
│   └── rules.md                   # Agent development and maintenance rules
└── cli-mcp/                       # Antigravity CLI & MCP subsystem
    ├── package.json
    ├── src/
    │   ├── daemon.mjs             # Background management daemon
    │   ├── server.mjs             # MCP server endpoint
    │   └── account-manager.mjs    # CLI account pool and quota management
    ├── scripts/
    │   ├── tray-bridge.mjs        # IPC bridge with the PowerShell tray
    │   └── mcp-call.mjs           # CLI diagnostic tool
    └── .runtime/agy/              # Pinned official agy binary
```

---

## 4. Control flow

1. **Startup**:
   - `run-tray.vbs` calls `powershell.exe -NoProfile -WindowStyle Hidden -STA -File tray.ps1`.
   - The single-instance mutex (`AntigravityAccountTraySingleInstance`) is checked to prevent duplicates.
   - `tray.ps1` dot-sources `unified-cli.ps1` to build the unified UI.
2. **IPC (PowerShell ↔ Node.js)**:
   - On a tray menu click, `Invoke-UnifiedBridge` in `unified-cli.ps1` calls `tray-bridge.mjs`.
   - It passes a JSON request (for example `list`, `switch`, `quota`, `sync`, `archive-cli`), parses the result and reflects it in the tray.
3. **Account switch**:
   - IDE account switch: check active processes -> replace the credential store -> restart `Antigravity.exe`.
   - CLI account switch: call `tray-bridge.mjs set-default <accountId>` -> update daemon memory.

---

## 5. Inviolable rules for agents

1. **Never insert remote server code**:
   - Do not put remote server, SSH bundle or remote IP logic into this tray.
   - This tray manages only local machine resources.
2. **Fully clean up the old process when restarting the tray**:
   - When testing after changing `tray.ps1`, terminate the existing `powershell.exe` process completely with `Stop-Process -Force`, then start a new instance with `run-tray.vbs`, so no stale in-memory menu remains.
3. **Credential security**:
   - Never print or expose `credential.blob`, `token.json` or DPAPI keys in plain text in logs.
4. **Encoding**:
   - Save all `.ps1`, `.json` and `.md` files as UTF-8 (no BOM, or Windows PowerShell compatible UTF-8) so Korean text does not break.
