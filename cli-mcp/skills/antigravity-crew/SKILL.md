---
name: antigravity-crew
description: Delegate coding or research work to the Antigravity CLI (agy, Gemini and Claude models on the user's saved Google accounts) as background jobs that survive agent exits, context compaction and crashes, and move to the next account when the running account dies. Use when the user asks to have Antigravity, agy or Gemini CLI do (part of) a task, to run several Antigravity workers in parallel, or to check, continue or collect earlier Antigravity jobs.
---

# antigravity-crew

Runs Antigravity CLI jobs in the Antigravity account tray's shared daemon. Each job keeps its prompt, every CLI event, the final answer and the accounts it used, so nothing depends on your context or your shell staying alive. Any agent (you, a subagent, a later session) can wait on a job, read it, or continue the same conversation.

When the account running a job dies, the daemon continues the exact conversation on the next saved account and the job still finishes:
- quota used up (also checked before every run),
- sign-in lost or the account is no longer eligible (that account is taken out of the pool until the user signs in again),
- the CLI crashes or prints nothing for 15 minutes (`--stall` changes this). Crashes and stalls may not be the account's fault, so at most 2 such switches happen per job.

A run that already used tools but never reported a conversation id is not repeated on another account.

Command (below written as `crew`):

```
node "{{CREW}}" <command> ...
```

## Start work

1. Write the task as a self-contained brief: goal, files or area, constraints, how to verify, what done looks like. The worker sees nothing of this conversation. For long briefs, write a file and pass `--prompt-file`.
2. Start it: `crew start -C <project> -n <short-name> --owner <your agent name> --prompt-file brief.md`
   - It returns at once with the job id (the first 8 characters are enough later). The worker is told to end with a handoff; `--raw` turns that off.
   - The default mode `yolo` lets the worker edit files and run commands in `-C`. For read-only work, say so in the brief (yolo does not enforce it). `--mode plan` is planning only and may refuse to list files.
   - Jobs in the same folder run one after another. For parallel writers use `--worktree` (an isolated git worktree on branch `antigravity-crew/<label>`) or separate folders. One account runs one job at a time, so parallel jobs are limited by the number of available accounts (`crew accounts`).
   - Options: `-m <model>` (default `gemini-4-hydrogen-high`; also `claude-sonnet-4-6`, `claude-opus-4-6-thinking`), `--account <id>`, `--timeout <min>` (default 60), `--stall <sec>`, `--no-failover`, `--pin` (never leave the starting account).
3. Wait: `crew wait <id> [<id> ...]` blocks up to 540 s and prints each finished job's report. Exit 2 means still running: call `wait` again, or keep working and check later. `--any` returns at the first finished job.

## Never lose a job

- After context compaction, a restart or a new session, run `crew list` (or `crew list --all`) before starting anything again: the jobs and their results are still there.
- `crew tail <id>` shows what the worker is doing now. `crew status <id>` shows every account it used and why it switched. `crew result <id>` gives the final answer and the git changes; `--full` adds every step.
- `interrupted` (the daemon restarted), `failed`, `timed_out`, `quota_exhausted`, `authentication_required`: do not start over. `crew resume <id> [extra instructions]` continues the same conversation with its context. `crew send <id> "<follow-up>"` adds a turn to a finished job. Both return a new id; wait on that one.
- `crew cancel <id>` stops a job.

## Before you report

The worker's message is its own account. Check the changed files and rerun the key test yourself before telling the user the work is done. Tell the user if a job switched accounts and why (from `crew status`). For a worktree job, give the branch and its path, and merge it only if they ask.

Problems: `crew doctor`. If every account needs sign-in or is out of quota, tell the user; signing in is done by the user in the Antigravity account tray, never by you.
