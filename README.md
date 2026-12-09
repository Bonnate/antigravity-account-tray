# Antigravity Unified Account Manager (Unified Account Tray)

> Unofficial tool. Not affiliated with or endorsed by Google.

A local-only account manager that handles **Antigravity IDE accounts** and **Antigravity CLI/MCP accounts** together from a single Windows tray. The official `agy` execution engine and a Gemini-compatible MCP are included in this project under `cli-mcp/`. It uses Google account sign-in, with no API key.

### Managed services
1. **Antigravity IDE**: atomic swap of profile data (the `User` folder) and the Google OAuth refresh token; adding new accounts in an incognito window
2. **Antigravity CLI & Codex MCP**: automatic account switching at 5% or less remaining quota plus conversation resume

## Windows unified app

After installation, run **`run-tray.vbs`**. In the tray's **Manage Accounts...**, the same Google account appears as one row, and you manage aliases and plans in one place.

| Menu | Action |
| --- | --- |
| Antigravity → Switch Account | Pick an account (grouped by plan, ordered by weekly/5-hour remaining) and restart Antigravity |
| Antigravity → Add Account... | Restarts Antigravity on its own sign-in screen; the account you sign in with is saved automatically (click again to cancel) |
| Antigravity → Save Current Account | Save the current Antigravity login to the profile and the CLI, replacing an older saved login |
| CLI → CLI Default Account | Choose the account used when automatic selection is off |
| CLI → Current CLI jobs | The accounts running jobs are actually using, and their state |
| CLI → Auto-switch CLI account at 5% or less + resume | Skip accounts at 5% or less and resume the exact conversation on another account |
| CLI → CLI/MCP Job Status... | Job owner, account, switch count, conversation ID, recent output |
| Usage & Management → View Usage | Weekly and 5-hour remaining per account, live `/usage` check on click, auto refresh about every 10 minutes (random +/- 3 minutes) |
| Usage & Management → Manage Accounts... | Shared account list, plans, aliases, last remaining quota, exclude from CLI, delete |
| Usage & Management → Settings / Backup | CLI re-login, refresh, ZIP export/import, open alias and plan files, delete account |

The IDE account, the CLI default account and the account of a running job are kept separately. CLI auto-switching applies to that job. Shared aliases are managed in `aliases.json`; IDE profiles and CLI DPAPI credentials and conversation data are each preserved. Existing accounts and jobs continue to be read from `%LOCALAPPDATA%\GeminiCliSupervisorMcp`, so no re-login or conversation migration is needed.

The IDE and CLI account menus and CLI auto-routing share **the most recent use time across the IDE and CLI records of the same account**. Accounts unused for longer are listed and chosen first; recently used or currently active accounts go to the back. Recent use is a priority signal that quota may have been spent; actual exhaustion is checked with `/usage`. New jobs with auto-switching on follow this order, while requests with an explicit `account_id` or jobs with auto-switching off use the specified account. Changing the default account and checking quota do not update the use record.

Fresh install or update:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-unified.ps1
```

Node.js is required. The install script prepares the npm dependencies and the pinned official `agy` 1.2.14, and registers the Codex MCP. If there are live MCP jobs it refuses to restart, to preserve them. Autostart of the old Gemini tray is removed only for verified entries, after backing them up, and the unified tray is registered.

In Codex, use the `gemini-cli-mcp` skill and the `gemini_*` MCP tools. New conversations load the registered tools, and the current conversation can also query models and quota through the same STDIO MCP.

```powershell
node .\cli-mcp\scripts\mcp-call.mjs gemini_health
node .\cli-mcp\scripts\mcp-call.mjs gemini_quota
```

The unified ZIP contains both the IDE data from `profiles/` and the CLI credentials from `cli-profiles/`. The issuing app and token format for the same email do not overwrite each other. No IDE profile is created for accounts registered only in the CLI. Import keeps existing accounts by default, and export does not overwrite an existing ZIP. The ZIP contains login data. Resume or stop a job with the MCP tools in the Codex conversation that created it.

Archiving a CLI registration removes it from the CLI list while keeping the IDE profile. Refreshing does not restore it automatically; to use it again, explicitly import the account or sign in. The job status window shows the latest 100 history entries, plus any older jobs still running.

For how exhaustion is determined and conversations are resumed, see the [CLI/MCP description](cli-mcp/README.md).

---

### Gemini Image menu (Windows tray)

The tray has a **Gemini Image** section: **Create Image...** opens a window for the description, aspect ratio, number of images (1-8), up to 3 reference images and the save folder. The menu also shows the account pool (how many accounts are ready, busy or cooling down, and the lowest 5-hour limit left) with a per-account list, and the balloon names the account that made the images. Up to two images generate at a time; a balloon tells you when they are done (click it to open the newest), and **Recent Images** lists the last 10. Settings and history are kept in `%APPDATA%\Antigravity` (`imagen-settings.json`, `imagen-history.json`). The code is in `imagen-tray.ps1`; it calls the same `imagen` command as below.

The window has a **Remove watermark afterwards** switch (on by default). It does nothing unless a local cleaner is installed (`IMAGEN_CLEANER_DIR`, or an `imagen-helper` folder in this checkout, which is kept out of the repository).

## Image generation from the command line

```powershell
.\imagen.cmd "a red paper boat on calm water" -a 16:9 -o .\images
```

Each image is one `agy` job on the CLI account pool, so the tray's account routing, quota check and auto-switch setting apply. Options: `-n 1..8`, `-r reference.png` (up to 3), `-a ratio`, `--name`, `--timeout`, `--json`. If the local cleaner is present (`IMAGEN_CLEANER_DIR` or `imagen-helper/`), it runs on the results automatically; `--no-clean` skips it, and `imagen clean FILE...` cleans files that already exist. To install the `gemini-imagen` skill for Claude Code, Codex and Antigravity, run `cli-mcp/scripts/install-imagen-skill.ps1`.

---

## Key features

- **One-click account switching**:
  - Swaps profile data (the `User` folder) and the login token together, atomically.
  - Windows: `%APPDATA%\Antigravity\User` + Credential Manager (`gemini:antigravity`)
  - macOS: `~/Library/Application Support/Antigravity(+ Antigravity IDE)/User` + login keychain (`gemini`/`antigravity`)
- **Session renewal based on the Google refresh token**:
  - Stores the Google OAuth refresh token securely, not just the short-lived access token, so sessions persist semi-permanently without signing in again.
  - Windows: DPAPI encryption (`credential.blob`); macOS: keychain + `keychain.txt` (0600)
  - Windows: Antigravity rewrites its stored login while it runs, so the tray copies the latest value back to the saved account every minute and again before switching. Do not use Sign Out inside Antigravity to change accounts; use Switch Account or Add Account.
- **Smart account ordering**:
  - Inactive accounts are sorted by time since last sign-in/use (shown as minutes, hours or days ago), with the longest-idle account at the top.
  - The active account is separated below a divider as `✓ name (in use)` and disabled.
- **Account export and import (Windows ↔ macOS compatible)**:
  - Windows export includes, along with the existing `token.json`, an `oauth_creds.json` and OAuth issuing app ID for the Gemini CLI account switcher. It can be read by the account ZIP import of `gemini-cli-account-supervisor-mcp`, and older ZIPs are supported too.
  - Gemini CLI and Antigravity have separate account selection and storage. Imported tokens are refreshed with their original issuing app; actual account permissions and model access are checked when the CLI runs.
  - Even many accounts (7 or more) can be backed up to a ZIP with a single export, without signing in to each again.
  - The different token storage of Windows (DPAPI) and macOS (login keychain) is converted automatically to a standard `token.json`, so **a backup exported on Windows can be imported on a Mac (and vice versa)** to move to another machine.
- **Native UI and Google "G" logo**:
  - Windows: tray menu with native rounded corners following the system theme + multi-size ICO
  - macOS: native menu bar app + PNG icon
  - **Export Accounts...** and **Import Accounts...** open native file dialogs.

---

## File layout

```
antigravity-account-tray/
├── tray.ps1               # Windows IDE account switching and unified tray entry point
├── unified-cli.ps1        # Shared account management UI and CLI/MCP menus
├── install-unified.ps1    # Installs the engine, Codex MCP, skills and the single tray
├── cli-mcp/               # Bundled official agy runner, account store, MCP server, tests
├── run-tray.vbs           # Launcher that runs in the background without a console window
├── make-icon.ps1          # Generates a multi-resolution ICO from the Google logo
├── install-startup.ps1    # Registers Windows autostart
├── uninstall-startup.ps1  # Removes Windows autostart
├── aliases.json           # Per-account aliases (shared by Windows/macOS)
├── app-icon.ico           # Windows tray and shortcut icon
├── google-logo.webp       # Original Google G logo image
└── macos/                 # macOS menu bar app
    ├── tray.py            # Main macOS menu bar app (rumps-based)
    ├── requirements.txt   # Python dependencies (rumps)
    ├── run-tray.sh        # Background launcher without a console
    ├── install-startup.sh # Registers a LaunchAgent (installs venv + rumps)
    ├── uninstall-startup.sh # Removes the LaunchAgent and quits the app
    ├── app-icon.png       # Menu bar icon (rendered from google-logo.webp)
    └── tests/             # Core logic tests (run without rumps)
        ├── test_tray_core.py  # Token/save/switch/rollback/alias/time format (48 checks)
        └── test_tray_menu.py  # Menu construction logic (8 checks)
```

---

## Usage (Windows)

### 1. Run the tray app
- Double-click `run-tray.vbs`. (It runs in the background in the tray, without a console window.)

### 2. Register a new account
1. Sign in to Antigravity with the Google account you want to switch to.
2. Right-click the Google "G" tray icon and click **Save Current Account**.
3. The account's email and token are registered in the profile list.

### 3. Switch accounts
- Right-click (or left-click) the tray icon and pick an account in the **Switch Account** submenu. The CLI default account is chosen in a separate menu.
- Antigravity is closed safely, the profile and token are swapped, and it restarts automatically.

### 4. Export and import accounts (across machines and operating systems)
- **Export**: tray → **Settings / Backup → Export Accounts...**, and save as a `.zip` file.
- **Import**: on the new PC or Mac, **Import Accounts...** and select the exported `.zip`.
  - Windows and macOS are compatible, so you can move accounts (including sessions/tokens) to a machine with the other OS in one go.

### 5. Start with Windows
- Run `install-startup.ps1` to create a startup shortcut so the tray runs at boot.
- Run `uninstall-startup.ps1` to remove it.

### 6. Language (Korean / English / 中文)
Under **Settings / Backup → Language**, choose Auto, Korean, English or 中文, and the menu is rebuilt in that language immediately. Auto follows the Windows display language (on macOS, the first preferred language): Korean → Korean, Chinese → 中文, anything else → English. The choice is saved not in the repository but in `tray-settings.json` in the user data folder (Windows `%APPDATA%\Antigravity\`, macOS `~/Library/Application Support/Antigravity/`). String tables are in `i18n.ps1` (Windows) and `STRINGS` in `macos/tray.py` (macOS). In the macOS menu bar app, the same item is in the top-level menu when there is no CLI integration.

---

## Usage (macOS)

Requirements: macOS Monterey or later, Python 3 (`/usr/bin/python3`), Antigravity.app (in `/Applications` or `~/Applications`).

### 1. Run the menu bar app
```bash
cd antigravity-account-tray/macos
./install-startup.sh   # once: create venv + install rumps + register run at login
./run-tray.sh          # run now (a G icon appears in the menu bar)
```

### 2. Register a new account
1. Sign in to Antigravity with the Google account you want to switch to.
2. Click the Google "G" menu bar icon and click **Save Account**.
3. The account's email and keychain token are registered under `~/Library/Application Support/Antigravity/Profiles/`.

### 3. Switch accounts
- Click the menu bar icon and pick an account in the **Switch Account** submenu.
- Antigravity is closed safely, the profile and keychain token are swapped, and it restarts automatically.
- Switching also updates the CLI/OAuth caches under `~/.gemini` (`antigravity-oauth-token`, `oauth_creds.json`, `google_accounts.json`), so the `agy` CLI sees the same account. (If `~/.gemini` does not exist, it is not touched.)

### 4. Export and import accounts (across machines and operating systems)
- **Export**: click the menu bar icon → **Export Accounts...**, and save as a `.zip` file.
- **Import**: on the new Mac or PC, **Import Accounts...** and select the exported `.zip`.
  - A `.zip` exported on Windows is restored into the keychain and profiles as well.

### 5. Disable run at login
```bash
./uninstall-startup.sh
```

### 6. Tests (run without rumps)
```bash
python3 macos/tests/test_tray_core.py
python3 macos/tests/test_tray_menu.py
```

### macOS notes
- The login token lives in the **login keychain** (generic password, service `gemini` / account `antigravity`) instead of Windows credentials. A keychain access prompt may appear once on the first save.
- If both the `Antigravity` (new) and `Antigravity IDE` (old) data folders exist, switching replaces **both**, and saving snapshots the one that has `state.vscdb`.
- `aliases.json` is the same file (repository root) used by the Windows version.

## More tools

- [Web Pilot](https://github.com/Bonnate/web-pilot): let AI coding agents use your own logged-in Chrome (MCP + extension)
- [Claude Account Switcher](https://github.com/Bonnate/claude-account-tray): switch Claude desktop and Claude Code accounts from the tray
- [Claude Session Move](https://github.com/Bonnate/claude-session-share): move Claude Code sessions between accounts
- [Instagram Downloader](https://github.com/Bonnate/instagram-downloader): library, CLI and MCP server
