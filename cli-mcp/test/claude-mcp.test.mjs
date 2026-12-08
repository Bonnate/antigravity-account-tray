import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AccountStore } from '../src/accounts.mjs';
import { normalizeOAuth } from '../src/oauth-profile.mjs';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';
import { AGY_MODEL, CLAUDE_MODEL, CLAUDE_OPUS_MODEL } from '../src/agy-model-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
test('Claude MCP tools share Owner scope, use native Claude models and preserve them across follow-ups', { skip: process.platform !== 'win32' }, async t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-test-'));
  const stateDir = path.join(temp, 'state'), cliHome = path.join(temp, 'home'), cwd = path.join(temp, 'project'); mkdirSync(cwd);
  const store = new AccountStore(stateDir, cliHome); store.initialize();
  const account = store.create({ id: 'claude-fixture', email: 'claude@example.invalid', source: 'antigravity' });
  store.saveCredential(account.id, normalizeOAuth({ token: { access_token: 'fake-private-claude-access', refresh_token: 'fake-private-claude-refresh', expiry: new Date(Date.now() + 3600000).toISOString() }, oauth_client: { client_secret: 'fake-private-claude-client' }, id_token: 'fake.' + Buffer.from(JSON.stringify({ aud: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com', email: account.email })).toString('base64url') + '.fake' }, { source: 'antigravity' }));
  store.select(account.id);
  const env = { ...process.env, GEMINI_SUPERVISOR_STATE_DIR: stateDir, GEMINI_SUPERVISOR_CLI_HOME: cliHome, GEMINI_SUPERVISOR_RUNTIME: 'agy', GEMINI_SUPERVISOR_AGY_TEST_JS: path.join(root, 'fixtures', 'fake-agy-cli.mjs'), GEMINI_SUPERVISOR_TEST_MARKER: path.join(temp, 'attempts.jsonl'), GEMINI_SUPERVISOR_TEST_MODE: 'success', GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS: '', GEMINI_SUPERVISOR_TEST_3P_EMPTY_EMAILS: '', CODEX_THREAD_ID: 'fixture-claude-owner' };
  const client = new Client({ name: 'claude-mcp-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'server.mjs')], env });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    const remote = new RemoteGeminiSupervisor({ stateDir });
    await remote.call('shutdown'); await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true });
  });
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 45000 });
    if (response.isError) throw new Error(response.content[0].text);
    return response.structuredContent;
  }
  async function ended(job) { const result = (await call('claude_wait', { job_ids: [job.jobId], timeout_ms: 25000 })).jobs[0]; assert.equal(result.state, 'succeeded', result.lastError); return result; }
  assert.equal((await call('claude_health')).model, CLAUDE_MODEL); assert.equal((await call('gemini_health')).model, AGY_MODEL);
  assert.equal((await call('claude_models')).defaultModel, CLAUDE_MODEL);
  assert.equal((await call('claude_owner_info')).id, (await call('gemini_owner_info')).id);
  const quota = await call('claude_quota'); assert.equal(quota.quota.quotaFamily, '3p'); assert.equal(quota.quota.model, CLAUDE_MODEL);
  const first = await ended(await call('claude_dispatch', { cwd, prompt: 'Inspect fixture only.', timeout_seconds: 30 }));
  assert.equal(first.actualModel, CLAUDE_MODEL);
  const continued = await ended(await call('claude_continue', { job_id: first.jobId, prompt: 'Continue fixture only.' }));
  assert.equal(continued.actualModel, CLAUDE_MODEL); assert.equal(continued.sessionId, first.sessionId);
  const opus = await ended(await call('claude_dispatch', { cwd, model: CLAUDE_OPUS_MODEL, prompt: 'Inspect fixture only.', timeout_seconds: 30 }));
  assert.equal(opus.actualModel, CLAUDE_OPUS_MODEL);
  const retry = await ended(await call('claude_retry', { job_id: opus.jobId })); assert.equal(retry.actualModel, CLAUDE_OPUS_MODEL);
  const batch = await call('claude_batch_dispatch', { jobs: [{ cwd, prompt: 'Inspect fixture only.', timeout_seconds: 30 }, { cwd, model: CLAUDE_OPUS_MODEL, prompt: 'Inspect fixture only.', timeout_seconds: 30 }] });
  const batchEnded = (await call('claude_wait', { job_ids: batch.jobs.map(job => job.jobId), timeout_ms: 25000 })).jobs;
  assert.ok(batchEnded.every(job => job.state === 'succeeded')); assert.deepEqual(batchEnded.map(job => job.actualModel), [CLAUDE_MODEL, CLAUDE_OPUS_MODEL]);
  const gemini = await ended(await call('gemini_dispatch', { cwd, prompt: 'Inspect fixture only.', timeout_seconds: 30 })); assert.equal(gemini.actualModel, AGY_MODEL);
  await assert.rejects(call('claude_continue', { job_id: gemini.jobId }), /owned Claude job/);
  await assert.rejects(call('claude_dispatch', { cwd, model: AGY_MODEL, prompt: 'Invalid family.' }), /Invalid|expected one of/i);
});
