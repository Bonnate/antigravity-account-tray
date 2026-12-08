# Actual quota detection and automatic resume (2026-10-02)

The execution engine is the official Antigravity CLI 1.2.14 and no API key is used. MCP 0.5.0 combines a real check before a run with errors during the run.

## Official query path

```text
agy --output-format json --print /usage
```

The official `/usage` (`/quota`) refreshes model configuration and quota state from the server. The official changelog states that headless read-only slash commands return a structured response without running an agent, consuming tokens or creating a conversation. This was confirmed through the real MCP with stored accounts.

- [Official usage documentation](https://www.antigravity.google/docs/cli/commands/usage/)
- [Official CLI changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)

The actual 1.2.14 response is `status: SUCCESS`, an empty `conversation_id`, `num_turns: 0`, `usage.total_tokens: 0` and `command.name: usage`. `command.data.groups[].buckets[]` contains the following values.

| Value | Handling |
| --- | --- |
| `gemini-weekly` | Shared weekly limit of Gemini models |
| `gemini-5h` | Shared 5-hour limit of Gemini models |
| `remaining_fraction` | 0 means exhausted, above 0 means quota remains; rounded to a percentage only for display |
| `reset_time` | Server reset time; if both are exhausted, the later one is used |
| Claude/GPT limits | Not used to decide exhaustion for a configured Gemini run |

The response is stored after verifying its format and zero model calls. Both Gemini limits must be valid to show `available`. Missing values, bad numbers and failed queries are `unknown`; no fake remaining quota is made up.

## Automatic switching order

1. Lock the account's independent credentials and the job home, and query `/usage`.
2. If exhausted, set a wait on that account until the server reset time and move to the next account without calling the model.
3. If exhaustion happens during a run, end the current CLI's internal retries.
4. Check `/usage` on the next account too, then resume with the same home and the exact `--conversation` ID. A resume instruction asks it to preserve completed work and continue with the rest.
5. Respect the account pool, switch limit and original deadline. If all are exhausted, end with `quota_exhausted`; if cancelled, with `stopped`.

During a run, the structured `AGY_ERROR` on stderr, native `error_message` events and `agent executor error` entries newly written in this run are watched. `RESOURCE_EXHAUSTED (429): Individual quota reached` and `Resets in 2h42m39s` are interpreted as actual account exhaustion and a retry in 9759 seconds. Short per-minute limits allow native retries, and the needed wait is applied on exit.

If the first failure produced neither a conversation ID nor any tool execution, it can start with the original instruction. If tools already ran but there is no conversation ID, it is not repeated automatically. Authentication errors, unsupported clients and general errors are not handled by account rotation.

Quota wording in a successful response or general warning is not an exhaustion signal. There have been cases on earlier native versions where a new response completed but an old exhaustion error remained in the final result, so an ambiguous result is neither declared a success nor used to put a healthy account on wait; it is left as a failure for output review. See the official repository's [internal retry case](https://github.com/google-antigravity/antigravity-cli/issues/1018) and [resume case with a stale error](https://github.com/google-antigravity/antigravity-cli/issues/1048).

## Use and verification scope

`gemini_quota` refreshes the actual quota of the selected account or `account_id`. The tray's quota check for a selected account uses the same daemon. In-use accounts are marked as cached, and the status screen shows the remaining fraction and last query time.

Real account queries and resuming the exact conversation on a different real account were confirmed. Quotas were not deliberately exhausted, so zero remaining quota, exhaustion during a run, automatic switching, file preservation and ambiguous errors are verified with error-injection tests that run real processes.
