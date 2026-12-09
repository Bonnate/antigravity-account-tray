# Gemini / Claude MCP account switcher: runs on Antigravity CLI

This execution engine is **part of the Antigravity unified tray**. For the UI and installation use `run-tray.vbs` and `install-unified.ps1` in the parent folder. Account management, quota checks and MCP job status are provided by the single parent tray; no separate CLI tray is started. [Unified app description](../README.md)

A Windows tray and local STDIO MCP that runs Gemini and Claude work across multiple Google accounts without an API key. **By user choice, the execution engine is the official Antigravity CLI (`agy`).** The existing MCP name and `gemini_*` tools are kept, and `claude_*` tools are provided alongside.

As of 2026-06-18, Google ended support for requests from personal, Google AI Pro and Ultra accounts in the old Gemini CLI. The old CLI returned `UNSUPPORTED_CLIENT`, while real model responses and resuming a conversation on another account were confirmed with the official successor CLI. [Google announcement](https://github.com/google-gemini/gemini-cli/discussions/28017), [official migration guide](https://www.antigravity.google/docs/cli/gcli-migration/)

## Quick start

Once installed (see below) and with accounts added, run `run-tray.vbs` in the parent folder or choose the CLI default account in the unified tray. In your next Codex conversation you can request work with `$gemini-cli-mcp` or `$claude-cli-mcp`.

An already open conversation may not pick up the new tool list right away. The client below calls the same STDIO MCP tools, so you can use them in the current conversation too.

```powershell
node scripts/mcp-call.mjs gemini_health
node scripts/mcp-call.mjs gemini_models
node scripts/mcp-call.mjs gemini_dispatch 'C:\path\arguments.json'
```

Example `arguments.json`:

```json
{
  "cwd": "C:\\Projects\\my-project",
  "prompt": "Read the project and explain its current structure. Do not modify any files.",
  "title": "Check project structure",
  "approval_mode": "yolo",
  "timeout_seconds": 120
}
```

The default Gemini model is **`gemini-4-hydrogen-high`**, and the default for the `claude_*` tools is **`claude-sonnet-4-6`**. Select Opus with `model: "claude-opus-4-6-thinking"`. All run at **high** effort and never fall back to another model automatically. Warm-ups and structure checks also use the default approval mode `yolo`; state in the prompt which files may be read, and forbid modification, installation, Git changes, restarts and credential access. `yolo` does not enforce those limits, so check the output and file state after the run. Use `plan` when planning mode is explicitly requested or the required read permissions have been verified. Headless `plan` cannot answer permission prompts, so even a file listing command may be auto-denied. State, output and abort are managed through the server's job ID. Even with exit code 0, a permission denial, an empty final response or a missing final result is reported as failure.

## Using Claude

The existing `gemini_cli_account_supervisor` MCP registration also provides 20 `claude_*` tools. No separate daemon or credential store is created. Use `$claude-cli-mcp` in a new Codex conversation. The install script installs both skills. If only setup was requested, no agent is run.

First check `claude_health`, `claude_models` and `claude_owner_info`, set an owner label, then call `claude_dispatch`. State, output, abort, resume, retry and batch use the tools with the same prefix. Resume and retry keep the original model, and the Claude tools do not arbitrarily resume Gemini jobs.

```json
{
  "cwd": "C:\\Projects\\my-project",
  "model": "claude-opus-4-6-thinking",
  "prompt": "Read only README.md and package.json and explain the structure. Do not modify files or run commands.",
  "approval_mode": "yolo",
  "timeout_seconds": 120
}
```

In the official `/usage`, `gemini-weekly` and `gemini-5h` are checked for Gemini, and `3p-weekly` and `3p-5h` for Claude. Sonnet and Opus share the Claude/GPT bucket. If the actual remaining fraction of any relevant bucket is 0, it switches to another account without calling the model. Exhaustion waits are kept separately per model family, while short-term account-wide rate limits are preserved. `claude_quota` checks quota without model tokens and states when an in-use account shows a cached value.

If the current conversation's tool list is stale, you can check the new registration read-only:

```powershell
node scripts/mcp-call.mjs --list
node scripts/mcp-call.mjs claude_models
```

When running work from an alternative MCP client, check and keep the current conversation's owner. A separate connection without a stable conversation ID becomes a new owner. Do not use another conversation's owner or recovery token.

## Installation and account management

For a fresh install, run in this order.

```powershell
npm install
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-agy.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/register-codex-mcp.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File ../install-unified.ps1
npm run accounts -- migrate-antigravity
npm run doctor
```

The install script stores the official binary in the project's `.runtime/agy/agy.exe` and verifies its SHA512. It does not modify PATH or the Antigravity desktop installation. At run time the verified 1.2.14 version and checksum are checked as well.

The tray manages new logins, account selection, renaming and archiving, ZIP import and export, automatic switching on exhaustion, clearing exhaustion waits, excluding accounts, and real MCP job status. For a new account, you complete browser authentication on the official CLI's Google login screen. Login data is encrypted after the CLI exits.

```powershell
npm run login -- --new --label "Personal"
npm run login -- --account account-xxxxxxxx
npm run accounts -- list
npm run accounts -- quota
npm run accounts -- quota account-xxxxxxxx
npm run accounts -- switch account-xxxxxxxx
npm run accounts -- rename account-xxxxxxxx "Work"
npm run accounts -- rotation on
npm run accounts -- disable account-xxxxxxxx
npm run accounts -- enable account-xxxxxxxx
npm run accounts -- cooldown-clear account-xxxxxxxx
npm run accounts -- import 'C:\Backups\antigravity-accounts.zip'
npm run accounts -- export 'C:\Backups\gemini-accounts-new.zip'
```

Changing or deleting the credentials of an account that is in use or queued is blocked. Deleted managed profiles are kept in `archived-profiles`. Import keeps an existing account with the same email by default and replaces it with `--overwrite`. Export does not overwrite an existing ZIP. The ZIP contains login credentials.

## Antigravity compatibility and login isolation

The Antigravity tray's account saving, aliases, recent use and ZIP flows were carried over. It reads the nested `token.json` of existing ZIPs, flat OAuth JSON, macOS `go-keyring-base64`, and a DPAPI `credential.blob` of the same Windows user. Antigravity export preserves the existing format and adds a Gemini-compatible `oauth_creds.json` and issuing app information.

The CLI and the desktop use **separate active accounts and stores**. Imported tokens are refreshed with their original OAuth issuing app. Tokens of different accounts are never merged, and no Gemini app ID is impersonated. Token revocation, account permissions and quotas on Google's side apply to the account.

The default Windows store of `agy` is the same credential store as the desktop's. This implementation uses **the file storage path for remote sessions, confirmed in practice with the pinned 1.2.14**. Only for the CLI child process, `SSH_CONNECTION`/`SSH_CLIENT` and an independent USERPROFILE/HOME are set so it uses `.gemini/antigravity-cli/antigravity-oauth-token`. This is not an official `--profile` feature. Unverified newer versions are therefore blocked from running.

Credentials are stored in a Windows CurrentUser DPAPI vault and placed in an independent home only during a run or login. On normal exit they are re-encrypted and the plaintext cache is reclaimed. On restart, live CLI locks are respected and caches of finished runs are reclaimed. At a token refresh, it resumes with the same account and exact conversation ID, and this does not count as an account switch. Credentials are removed from state, output and logs.

## Switching after quota exhaustion

Auto-switching is on by default. **Before every run and resume, actual quota is checked with the official `agy --output-format json --print /usage`.** If either the shared weekly or 5-hour limit of the selected model family has `remaining_fraction` 0, the next account is tried without calling the model. This check consumes no agent conversation or model tokens. A rounded 0% is not treated as exhaustion. [Official `/usage` documentation](https://www.antigravity.google/docs/cli/commands/usage/), [official CLI changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)

Automatic account selection for new jobs and replacement candidates after exhaustion follow the shared IDE/CLI recent-use order. The more recent of the IDE `last_used.txt` and the CLI model run record of the same Google account is used, and accounts unused the longest are tried first. Accounts currently in use by the IDE or CLI are ranked lower. Changing the default account and non-agent queries do not count as model use. Running with `account_id` or `auto_rotate: false` keeps the specified or default account. Resuming an existing conversation keeps its link to the existing account and applies the shared candidate order when a replacement is needed.

During a run, actual `AGY_ERROR`, native error events and the agent error log of this run are also watched. On account exhaustion such as `Individual quota reached`, the CLI's internal retries are stopped and the work is resumed automatically on another account with **`--conversation <exact ID>`**. The same job home and completed files are kept, and the next account's actual quota is checked too. Switching does not change the default account chosen in the tray.

You can check manually with `gemini_quota` / `claude_quota` or the tray's quota check for a selected account. Account status shows the last actual remaining fraction and when it was checked. In-use accounts are marked as cached. A failed check or unknown response format leaves the remaining quota as `unknown`, and the decision is made from actual run errors.

If an initial failure produced neither a conversation ID nor any tool execution, it is retried with the original instruction. If tools ran but there is no conversation ID, it is not repeated automatically. Authentication failures, general errors and unsupported accounts do not rotate automatically.

When all accounts are exhausted or the switch limit is exceeded, it stops with `quota_exhausted`. The default switch limit is 20 and each account is tried once. If the replacement account is busy, it waits within the original job deadline. Aborting a job also blocks further switches.

The server's `reset_time` or a retry time such as `Resets in 2h42m39s` is used. If both limits are empty, it waits for the later reset. Without server information, a **local scheduling policy** of 1 hour for general exhaustion / 24 hours for daily exhaustion applies. Google's actual recovery time and remaining fraction are not guessed. Success and token refresh do not clear a remaining exhaustion wait, and waits persist across server restarts. When `/usage` confirms recovery, only the wait set by that check is cleared; separate per-minute limit waits remain. Change the policy with `gemini_rotation`.

Short per-minute limits allow native retries. Quota wording inside a successful response or a general warning is not treated as account exhaustion. The known ambiguous result where a new response completes together with an old exhaustion error does not put the account on wait; it is left as a failure for review.

## MCP tools and job owners

| Purpose | Tools |
| --- | --- |
| Status and models | `gemini_health`, `gemini_models`, `gemini_accounts`, `gemini_quota` |
| Per-conversation owner | `gemini_owner_info`, `gemini_owner_set_label`, `gemini_owner_resume` |
| Run and query | `gemini_dispatch`, `gemini_batch_dispatch`, `gemini_status`, `gemini_wait`, `gemini_output` |
| Resume and abort | `gemini_continue`, `gemini_retry`, `gemini_abort` |
| Accounts and policy | `gemini_account_select`, `gemini_account_clear_cooldown`, `gemini_account_set_enabled`, `gemini_rotation`, `gemini_set_concurrency` |

Every `gemini_*` tool in the table has a corresponding `claude_*` tool. Claude runs and queries default to Sonnet, and resume and retry keep the model of the existing Claude job. Owner, state, accounts and policy use the same service scope.

The shared execution server keeps jobs running after an MCP connection closes. The owner is generated automatically from `CODEX_THREAD_ID`, and access to another conversation's jobs, output and cancellation is blocked. Clients without an ID use a separate owner and a private recovery token. Do not share the recovery token with other conversations.

The same account, conversation or project runs serially. Different accounts and projects can run concurrently; the default concurrency is 2 and the maximum 8. New registration is blocked for a project another owner is working on. A returned state of `queued` is not reported as running.

`gemini_continue` resumes the exact existing conversation and can specify another account. `gemini_retry` starts a new conversation, so actions may be repeated. Old Gemini CLI conversations and `agy` conversations cannot resume each other.

## State files and verification

The default state path is `%LOCALAPPDATA%\GeminiCliSupervisorMcp`, changeable with `GEMINI_SUPERVISOR_STATE_DIR`.

- `cli-accounts.json`: account list, selection, waits, switching policy
- `profiles/<id>/credential.blob`: Windows DPAPI credentials
- `jobs.json`, `jobs/<id>/`: job state, instructions, output
- `jobs/<first-job-ID>/session-home/`: conversation data kept across account changes
- `daemon.json`, `daemon.secret`, `daemon.lock`, `owners.json`: shared server and conversation owners

Existing Gemini login homes and API key files are not deleted automatically. Only if you need to keep an enterprise Gemini CLI, set `GEMINI_SUPERVISOR_RUNTIME=gemini` explicitly and use a separate state directory. The default runtime is `agy`.

`npm test` uses real Windows DPAPI and MCP transport with CLI error injection to check account isolation, switching, preservation of sessions and completed files, the exhaustion limit, authentication abort, cancellation, deadlines, owner isolation and batch pre-validation. Real account quotas were not deliberately exhausted.

On 2026-10-02 the following were confirmed: a real generated response through MCP, resuming the same conversation on another account and recalling earlier text, actual quota checks on stored accounts, and no change to desktop credentials or original files. See [how exhaustion is detected](docs/quota-detection.md).

See the [official installation and authentication documentation](https://www.antigravity.google/docs/cli/install/) and [official headless documentation](https://www.antigravity.google/docs/cli/headless/). This MCP and tray are not official Google products.
