import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { RemoteGeminiSupervisor } from './remote-supervisor.mjs';
import { AGY_SUPPORTED_MODELS, CLAUDE_MODEL, CLAUDE_OPUS_MODEL } from './agy-model-policy.mjs';

const supervisor = new RemoteGeminiSupervisor();
const server = new McpServer({ name: 'gemini-cli-account-supervisor', version: '0.6.0' }, {
  instructions: 'Run the official Antigravity CLI (agy) through this Gemini-compatible MCP with Google account login, no API keys. Use gemini_health, gemini_models and gemini_owner_info before dispatch; label your Owner. One daemon serves multiple conversations; status, output, continuation and abort are scoped to your Owner. Keep Owner recovery tokens private. Gemini defaults to gemini-4-hydrogen-high; claude_* tools default to claude-sonnet-4-6 and also support claude-opus-4-6-thinking, all with high effort. Choose an exact live catalog model; preserve the selected model on continuation/retry and quota rotation. Each job runs in the exact absolute cwd, where it may edit files. Dispatch is asynchronous: queued is not running. Follow with the selected family wait, status and output tools; both families share this Owner and the same daemon. Every attempt checks the selected model family weekly and five-hour quotas (gemini-* for Gemini, 3p-* for Claude) with the non-agent /usage command; either empty bucket skips generation. gemini_quota and claude_quota refresh real remaining percentages and reset times without model tokens; busy accounts return explicitly cached data, and unavailable data stays unknown. Current native quota errors stop exhausted-account retries and automatically continue the exact saved conversation with another available account. All attempts share one job session home; credentials stay in separate Windows DPAPI vaults and are never returned by tools. Rotation is bounded by the account pool, max_account_switches and the original deadline; authentication failures require login and are not rotated. gemini_continue resumes an exact saved session; gemini_retry starts a fresh session and can repeat earlier actions. Verify files/tests independently. Add or import accounts in the tray. Use default yolo for workspace warmup and inspection with explicit read-only scope; yolo does not enforce that scope. Do not choose plan just because a task is read-only: headless plan can auto-deny file-listing commands. Reserve plan for explicitly requested planning mode or verified read permissions. Confirm native file-read events and a useful final response for warmup; permission denials, empty responses, or missing final results are failures even with exit code 0.',
});
function result(value) { return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value }; }
function failure(error) { return { isError: true, content: [{ type: 'text', text: error.message || String(error) }] }; }
const definitions = [];
function tool(name, description, inputSchema, action, readOnly = false) {
  definitions.push({ name, description, inputSchema, action, readOnly });
  server.registerTool(name, { description, ...(inputSchema ? { inputSchema } : {}), annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: true } }, async args => {
    try { return result(await action(args || {})); } catch (error) { return failure(error); }
  });
}
const jobShape = {
  model: z.enum(AGY_SUPPORTED_MODELS).optional().describe('Exact model from the live catalog. Gemini Pro/HIGH is the default; Claude Sonnet and Opus are also supported.'),
  cwd: z.string().describe('Exact absolute project directory. The worker reads and writes this real directory.'),
  prompt: z.string().min(1).max(100000), title: z.string().max(120).optional(), group: z.string().max(64).optional(),
  account_id: z.string().max(64).optional().describe('Explicit initial account. Omitted uses shared least-recent IDE/CLI usage when auto-rotation is on, otherwise the selected default. Quota may rotate unless auto_rotate=false.'),
  auto_rotate: z.boolean().optional().describe('Allow quota failover; defaults to the global rotation policy.'),
  max_account_switches: z.number().int().min(0).max(100).optional().describe('Maximum replacement accounts, each tried once. Default 20; zero prevents failover.'),
  timeout_seconds: z.number().int().min(1).max(86400).optional().default(21600),
  approval_mode: z.enum(['default', 'auto_edit', 'yolo', 'plan']).optional().default('yolo'),
};
const followupShape = {
  model: z.enum(AGY_SUPPORTED_MODELS).optional().describe('Omitted preserves the saved job model.'),
  job_id: z.string(), prompt: z.string().max(100000).optional(), title: z.string().max(120).optional(),
  account_id: z.string().max(64).optional(), auto_rotate: z.boolean().optional(), max_account_switches: z.number().int().min(0).max(100).optional(),
  timeout_seconds: z.number().int().min(1).max(86400).optional(), approval_mode: z.enum(['default', 'auto_edit', 'yolo', 'plan']).optional(),
};
const convertJob = args => ({ cwd: args.cwd, prompt: args.prompt, model: args.model, title: args.title, group: args.group, accountId: args.account_id, autoRotate: args.auto_rotate, maxAccountSwitches: args.max_account_switches, timeoutSeconds: args.timeout_seconds, approvalMode: args.approval_mode });
const convertOptions = args => Object.fromEntries(Object.entries(convertJob(args)).filter(([key, value]) => !['cwd', 'prompt'].includes(key) && value !== undefined));
const accountId = { account_id: z.string().min(1).max(64) };
const modelShape = { model: z.enum(AGY_SUPPORTED_MODELS).optional() };

tool('gemini_health', 'Check CLI version, daemon, cached sign-in, model-specific available accounts and quota rotation policy. Local cache is not live provider proof. Never returns credentials.', modelShape, args => supervisor.call('health', { model: args.model }), true);
tool('gemini_models', 'Show configured Gemini and Claude models and the live authenticated Antigravity catalog when an account is idle.', modelShape, args => supervisor.call('models', { model: args.model }), true);
tool('gemini_owner_info', 'Show this conversation Owner. Request a private recovery token only when needed to reattach after a restart.', { include_recovery_token: z.boolean().optional().default(false) }, args => supervisor.call('ownerInfo', { includeRecoveryToken: args.include_recovery_token }), true);
tool('gemini_owner_resume', 'Reattach this MCP connection to its prior Owner using that Owner private recovery token. Never borrow another conversation token.', { recovery_token: z.string().min(1).max(256) }, args => supervisor.resumeOwner(args.recovery_token));
tool('gemini_owner_set_label', 'Name this conversation Owner so its jobs are recognizable. Does not affect other conversations.', { label: z.string().min(1).max(80) }, args => supervisor.call('ownerLabel', args));
tool('gemini_accounts', 'List saved accounts, selected account, model-specific cooldown deadlines and availability. No tokens or invented usage percentages. Add accounts through the tray.', modelShape, args => supervisor.call('accounts', { model: args.model }), true);
tool('gemini_quota', 'Refresh the selected model family weekly and five-hour quotas and backend reset times using official non-agent /usage. Gemini uses gemini-* buckets; Claude uses 3p-* buckets. Zero model tokens. Busy accounts return explicitly cached data.', { ...modelShape, account_id: z.string().min(1).max(64).optional() }, args => supervisor.call('quota', { accountId: args.account_id, model: args.model }));
tool('gemini_account_select', 'Select the default account used when automatic routing is off. Auto-routed new jobs use shared least-recent IDE/CLI usage. Selecting a default does not record model usage or change running jobs.', accountId, args => supervisor.call('accountSelect', { accountId: args.account_id }));
tool('gemini_account_clear_cooldown', 'Explicitly allow an exhausted account to be tried again before its cooldown ends. Use only when the user requests it or quota recovery has been verified.', accountId, args => supervisor.call('accountCooldownClear', { accountId: args.account_id }));
tool('gemini_account_set_enabled', 'Enable or exclude an account from future jobs and the automatic quota failover pool.', { ...accountId, enabled: z.boolean() }, args => supervisor.call('accountEnabled', { accountId: args.account_id, enabled: args.enabled }));
tool('gemini_rotation', 'Read or update automatic quota rotation. Provider retry/reset durations take priority; fallback cooldowns are local scheduling policy, not verified Google reset times. Auto-switches when remaining quota is at or below min_remaining_percent (default 5%).', {
  enabled: z.boolean().optional(), max_account_switches: z.number().int().min(0).max(100).optional(),
  quota_cooldown_seconds: z.number().int().min(1).max(604800).optional(), daily_cooldown_seconds: z.number().int().min(1).max(604800).optional(),
  min_remaining_percent: z.number().min(0).max(50).optional(),
}, args => {
  const settings = Object.fromEntries(Object.entries({ enabled: args.enabled, maxAccountSwitches: args.max_account_switches, quotaCooldownSeconds: args.quota_cooldown_seconds, dailyCooldownSeconds: args.daily_cooldown_seconds, minRemainingPercent: args.min_remaining_percent }).filter(([, value]) => value !== undefined));
  return supervisor.call('rotation', Object.keys(settings).length ? { settings } : {});
});
tool('gemini_dispatch', 'Queue an official Antigravity CLI job with account login. Returns a real job ID and actual state immediately. Quota failover defaults on and preserves the exact saved session.', jobShape, args => supervisor.call('dispatch', convertJob(args)));
tool('gemini_batch_dispatch', 'Queue 1-20 jobs owned by this conversation. Jobs in the same workspace or saved session are serialized; use disjoint file ownership for concurrent work.', { jobs: z.array(z.object(jobShape)).min(1).max(20), group: z.string().max(64).optional() }, args => supervisor.call('batch', { jobs: args.jobs.map(convertJob), group: args.group }));
tool('gemini_status', 'Read this Owner job summaries, including account attempts, failover, exact session IDs and actual state.', { job_ids: z.array(z.string()).max(100).optional(), limit: z.number().int().min(1).max(500).optional().default(50) }, args => supervisor.call('status', { jobIds: args.job_ids, limit: args.limit }), true);
tool('gemini_wait', 'Wait up to 55 seconds for this Owner jobs to finish; timeout returns current factual progress. Quota rotation stays within the original job deadline.', { job_ids: z.array(z.string()).max(100).optional(), timeout_ms: z.number().int().min(0).max(55000).optional().default(10000), mode: z.enum(['all', 'any']).optional().default('all') }, args => supervisor.call('wait', { jobIds: args.job_ids, timeoutMs: args.timeout_ms, mode: args.mode }), true);
tool('gemini_output', 'Read credential-redacted stdout and stderr for an owned job. A worker report is not independent file/test proof.', { job_id: z.string(), max_chars: z.number().int().min(1000).max(100000).optional().default(24000) }, args => supervisor.call('output', { jobId: args.job_id, maxChars: args.max_chars }), true);
tool('gemini_continue', 'Continue a terminal job in its exact saved session and original project. Preserves its model unless explicitly changed; can use another available account.', followupShape, args => supervisor.call('continue', { jobId: args.job_id, modelFamily: args._modelFamily, prompt: args.prompt, options: convertOptions(args) }));
tool('gemini_retry', 'Retry a finished job in a fresh session, preserving its model unless explicitly changed. Earlier actions can repeat; prefer continuation when a saved session exists.', followupShape, args => supervisor.call('retry', { jobId: args.job_id, modelFamily: args._modelFamily, options: { ...convertOptions(args), ...(args.prompt ? { prompt: args.prompt } : {}) } }));
tool('gemini_abort', 'Stop the exact owned queued, running or switching job. Prevents any further account failover.', { job_id: z.string() }, args => supervisor.call('abort', { jobId: args.job_id }));
tool('gemini_set_concurrency', 'Set the daemon concurrency to 1-8. Account/session/workspace locks still serialize conflicting jobs.', { concurrency: z.number().int().min(1).max(8) }, args => supervisor.call('setConcurrency', args));

// Both families use one daemon, account vault, Owner, and workspace/session locks.
// Claude follow-ups inherit an owned Claude job rather than silently switching it.
const claudeModel = z.enum([CLAUDE_MODEL, CLAUDE_OPUS_MODEL]).optional();
for (const entry of [...definitions]) {
  const suffix = entry.name.slice('gemini_'.length);
  const followup = ['continue', 'retry'].includes(suffix);
  let shape = entry.inputSchema;
  if (shape?.model) shape = { ...shape, model: claudeModel };
  if (suffix === 'batch_dispatch') shape = { ...shape, jobs: z.array(z.object({ ...jobShape, model: claudeModel })).min(1).max(20) };
  tool(`claude_${suffix}`, `Claude through Antigravity CLI with Google login. Sonnet 4.6 defaults; Opus 4.6 Thinking is selectable. ${entry.description}`, shape, args => {
    if (suffix === 'batch_dispatch') args = { ...args, jobs: args.jobs.map(job => ({ ...job, model: job.model || CLAUDE_MODEL })) };
    else if (entry.inputSchema?.model && !followup) args = { ...args, model: args.model || CLAUDE_MODEL };
    if (followup) args = { ...args, _modelFamily: 'claude' };
    return entry.action(args);
  }, entry.readOnly);
}

await server.connect(new StdioServerTransport());
