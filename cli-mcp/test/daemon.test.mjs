import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';
import { AccountStore } from '../src/accounts.mjs';
import { ensureGoogleLoginSettings } from '../src/google-login.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
test('one daemon survives bridge disconnects and enforces Owner scope, recovery and workspace exclusion', { skip: process.platform !== 'win32' }, async t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'gemini-daemon-test-'));
  const stateDir = path.join(temp, 'state'); const cliHome = path.join(temp, 'home'); const cwd = path.join(temp, 'project'); mkdirSync(cwd);
  ensureGoogleLoginSettings(cliHome); writeFileSync(path.join(cliHome, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'a@example.invalid', old: [] }));
  const store = new AccountStore(stateDir, cliHome); store.initialize();
  const second = store.create({ id: 'second', email: 'b@example.invalid' });
  writeFileSync(path.join(second.home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'b@example.invalid', old: [] }));
  const clients = [];
  const env = { ...process.env, GEMINI_SUPERVISOR_STATE_DIR: stateDir, GEMINI_SUPERVISOR_CLI_HOME: cliHome, GEMINI_SUPERVISOR_CLI_JS: path.join(root, 'fixtures', 'fake-gemini-cli.mjs'), GEMINI_SUPERVISOR_TEST_MARKER: path.join(temp, 'attempts.jsonl'), GEMINI_SUPERVISOR_TEST_MODE: 'hang' };
  async function connect(thread) {
    const client = new Client({ name: 'owner-test', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'server.mjs')], env: { ...env, CODEX_THREAD_ID: thread } });
    await client.connect(transport); clients.push(client); return client;
  }
  async function call(client, name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) throw new Error(response.content[0].text);
    return response.structuredContent || JSON.parse(response.content[0].text);
  }
  const a = await connect('fixture-owner-a'); const b = await connect('fixture-owner-b');
  t.after(async () => {
    const jobs = JSON.parse(readFileSync(path.join(stateDir, 'jobs.json'), 'utf8')).jobs;
    const control = new RemoteGeminiSupervisor({ stateDir });
    for (const job of jobs) {
      control.ownerId = job.ownerId;
      try { await control.call('abort', { jobId: job.jobId }); await control.call('wait', { jobIds: [job.jobId], timeoutMs: 3000 }); } catch {}
    }
    for (const client of clients) await client.close();
    await new Promise(resolve => setTimeout(resolve, 250)); await control.call('shutdown');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)); rmSync(temp, { recursive: true, force: true });
  });
  const ha = await call(a, 'gemini_health'); const hb = await call(b, 'gemini_health'); assert.equal(ha.daemonPid, hb.daemonPid); assert.notEqual(ha.owner.id, hb.owner.id);
  const info = await call(a, 'gemini_owner_info', { include_recovery_token: true }); assert.ok(info.recoveryToken); assert.equal((await call(b, 'gemini_owner_info')).recoveryToken, undefined);
  await call(a, 'gemini_owner_set_label', { label: 'Codex · Gemini · ownership test' });
  const job = await call(a, 'gemini_dispatch', { cwd, prompt: 'Inspect.', timeout_seconds: 30, approval_mode: 'plan' });
  assert.equal(job.ownerId, ha.owner.id); assert.ok(['queued', 'starting', 'running'].includes(job.state));
  for (const [tool, args] of [
    ['gemini_status', { job_ids: [job.jobId] }], ['gemini_output', { job_id: job.jobId }], ['gemini_abort', { job_id: job.jobId }],
    ['gemini_wait', { job_ids: [job.jobId], timeout_ms: 0 }], ['gemini_continue', { job_id: job.jobId }], ['gemini_retry', { job_id: job.jobId }],
  ]) await assert.rejects(call(b, tool, args), /Unknown job in this Owner/);
  assert.deepEqual((await call(b, 'gemini_status')).jobs, []);
  await assert.rejects(call(b, 'gemini_dispatch', { cwd, prompt: 'Inspect.' }), /another conversation/);
  await a.close();
  const recovered = await connect('fixture-owner-c');
  await assert.rejects(call(recovered, 'gemini_owner_resume', { recovery_token: 'invalid' }), /Invalid Owner recovery/);
  const owner = await call(recovered, 'gemini_owner_resume', { recovery_token: info.recoveryToken }); assert.equal(owner.id, ha.owner.id);
  const stillRunning = (await call(recovered, 'gemini_status', { job_ids: [job.jobId] })).jobs[0]; assert.ok(['starting', 'running'].includes(stillRunning.state));
  await call(recovered, 'gemini_abort', { job_id: job.jobId });
  assert.equal((await call(recovered, 'gemini_wait', { job_ids: [job.jobId], timeout_ms: 5000 })).jobs[0].state, 'stopped');
  const before = (await call(recovered, 'gemini_status')).jobs.length;
  await assert.rejects(call(recovered, 'gemini_batch_dispatch', { jobs: [{ cwd, prompt: 'valid' }, { cwd: path.join(temp, 'missing'), prompt: 'invalid' }] }), /cwd does not exist/);
  assert.equal((await call(recovered, 'gemini_status')).jobs.length, before);
  const endpoint = JSON.parse(readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
  const forbidden = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, { method: 'POST', body: '{}' }); assert.equal(forbidden.status, 403);
  const secret = readFileSync(path.join(stateDir, 'daemon.secret'), 'utf8');
  const crossOrigin = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, Origin: 'https://example.invalid' }, body: '{}' }); assert.equal(crossOrigin.status, 403);
});
