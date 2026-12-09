---
name: claude-cli-mcp
description: Use Claude Sonnet or Opus through the local Antigravity CLI MCP with saved Google accounts, quota failover, and exact-session continuation. Apply to explicit Claude MCP or Claude-through-Antigravity execution; configuring the integration alone does not authorize a worker. This does not configure or invoke Anthropic Claude Code CLI.
---

# Claude CLI MCP

Use the existing `gemini_cli_account_supervisor` MCP server at `C:\path\to\antigravity-account-tray\cli-mcp`. Its `claude_*` tools run official Antigravity CLI (`agy`) with saved Google account login. Both model families share one daemon, account vault, Owner, and workspace/session locks. Do not create a duplicate MCP registration or use an API key, a direct CLI worker, another runtime's session, or another conversation's Owner. Explicit OpenCode Supervisor requests retain their `model_agent_supervisor` routing.

Before dispatch, inspect `claude_health`, `claude_models`, and `claude_owner_info`. Set a meaningful Owner label with `claude_owner_set_label` (up to 80 characters). Never print a private recovery token. Catalog and quota reads do not authorize generation.

The default model is `claude-sonnet-4-6`; select `model: "claude-opus-4-6-thinking"` when Opus is requested. Both use high effort. Confirm the exact ID in the live authenticated catalog and the configured model list. Do not silently fall back to Gemini or another Claude model. Existing Gemini jobs still default to `gemini-4-hydrogen-high`.

Use `claude_dispatch` or `claude_batch_dispatch` with the exact absolute `cwd`, a bounded instruction, and non-overlapping writer ownership. Use default `yolo` for warmup, inspection, analysis, and implementation. For a read-only task, explicitly scope the files and prohibit edits, installs, Git mutations, restarts, credential reads, and external actions; `yolo` does not enforce those restrictions. Reserve `plan` for explicit planning-mode requests or verified read permissions; headless `plan` can auto-deny ordinary file-listing commands. Do not dispatch a worker when only configuration was requested.

Report a job only after a real ID is returned, with the actual state, account, model, and Owner. Follow `claude_status`, bounded `claude_wait` (maximum 55 seconds), and `claude_output`. Verify the actual model and cwd from native init events. For warmup, require successful native file-read events, a useful final response, and an unchanged workspace. A denied tool, empty response, or missing final result is failure even with exit code 0. A worker report is not independent file/test proof.

Every attempt checks official non-agent `/usage` before generation. Claude uses the shared Claude/GPT `3p-weekly` and `3p-5h` buckets. Either applicable `remaining_fraction` equal to zero skips generation and rotates within the configured account pool. Gemini depletion alone does not block Claude. Sonnet and Opus share this quota family; a separate per-minute rate limit remains account-wide. `claude_quota` refreshes backend remaining percentages and reset times without model tokens; busy accounts explicitly return cached data. Missing data remains unknown.

Native quota exhaustion stops hidden retries, then resumes the exact saved conversation with another available account. Rotation preserves model, deadline, and completed work. Authentication, unsupported-client, and ordinary failures do not rotate. Never clear cooldown without user instruction or verified applicable quota recovery.

`claude_continue` resumes an owned Claude job in its exact session; `claude_retry` starts a fresh session and can repeat actions. Both inherit its model unless explicitly overridden with another supported Claude ID. `claude_abort` cancels that owned job and prevents failover. Claude and Gemini owner/status/account/rotation tools address the same shared service. `claude_account_select` sets the default used when automatic routing is off.

Automatic new-job selection and quota replacement share the latest IDE/CLI use per Google account. Prefer least-recent use and lower currently used accounts, regardless of which app or model last used them. Omitted `account_id` uses that order when automatic rotation is on; an explicit account or `auto_rotate: false` preserves the designated/default account. Selecting a default and non-agent quota/catalog reads do not count as model use. Saved-session continuation retains its original account affinity until a replacement is needed.

New Codex chats load `claude_*` tools from the existing MCP registration. For read-only discovery in an already-open chat with a stale catalog, use the same MCP SDK helper:

```powershell
node 'C:\path\to\antigravity-account-tray\cli-mcp\scripts\mcp-call.mjs' --list
node 'C:\path\to\antigravity-account-tray\cli-mcp\scripts\mcp-call.mjs' claude_models
```

Verify and retain this conversation's Owner before using an alternate client for jobs. Never borrow another Owner or treat a disconnected bridge as a stopped daemon job. After an uncertain dispatch, inspect owned status before retrying. Installation and account import use [the unified app README](C:/path/to/antigravity-account-tray/README.md).
