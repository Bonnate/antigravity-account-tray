import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeminiCliSupervisor } from '../src/supervisor.mjs';
import { ensureGoogleLoginSettings } from '../src/google-login.mjs';
import { classifyFailure } from '../src/quota.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const skip = process.platform !== 'win32';
async function setup(t, mode = 'quota-once', count = 3) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'gemini-rotation-'));
  const cwd = path.join(temp, 'project'); mkdirSync(cwd);
  const marker = path.join(temp, 'attempts.jsonl');
  const changes = { GEMINI_SUPERVISOR_CLI_JS: path.join(root, 'fixtures', 'fake-gemini-cli.mjs'), GEMINI_SUPERVISOR_TEST_MARKER: marker, GEMINI_SUPERVISOR_TEST_MODE: mode };
  const previous = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]])); Object.assign(process.env, changes);
  const supervisor = new GeminiCliSupervisor({ stateDir: path.join(temp, 'state'), concurrency: 2 }); await supervisor.initialize();
  for (let i = 0; i < count; i++) {
    const account = supervisor.accounts.create({ id: `account-${i}`, email: `${i}@example.invalid` });
    ensureGoogleLoginSettings(account.home);
    writeFileSync(path.join(account.home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: `${i}@example.invalid`, old: [] }));
  }
  supervisor.accounts.select('account-0');
  t.after(async () => {
    for (const job of supervisor.jobs.values()) if (['queued', 'starting', 'running', 'switching_account'].includes(job.state)) supervisor.abort(job.jobId);
    if (supervisor.runningCount) await new Promise(resolve => setTimeout(resolve, 500));
    clearTimeout(supervisor.queueTimer);
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)); rmSync(temp, { recursive: true, force: true });
  });
  const attempts = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split(/\r?\n/).map(JSON.parse) : [];
  return { supervisor, cwd, temp, attempts };
}
test('quota failover preserves the exact session, completed work, cwd, and source account selection', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-edit');
  const job = supervisor.createJob({ cwd, prompt: 'Finish the task.', timeoutSeconds: 10 });
  const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0];
  assert.equal(ended.state, 'succeeded', ended.lastError); assert.equal(ended.accountSwitches, 1); assert.equal(ended.attemptCount, 2);
  const rows = attempts(); assert.deepEqual(rows.map(row => row.email), ['0@example.invalid', '1@example.invalid']);
  assert.equal(rows[0].home, rows[1].home); assert.equal(rows[1].resume, 'test-google-session'); assert.equal(rows[1].preservedProgress, 'completed-first-step');
  assert.ok(rows.every(row => row.cwd === cwd)); assert.equal(readFileSync(path.join(cwd, 'completed-work.txt'), 'utf8'), 'preserve this completed work');
  assert.equal(supervisor.accounts.read().activeId, 'account-0');
  const exhausted = supervisor.listAccounts().find(row => row.id === 'account-0'); assert.equal(exhausted.available, false); assert.ok(Date.parse(exhausted.cooldownUntil) > Date.now());
  supervisor.accounts.markSuccess('account-0'); assert.equal(supervisor.listAccounts().find(row => row.id === 'account-0').cooldownUntil, exhausted.cooldownUntil);
  const followup = supervisor.continueJob(job.jobId, 'Continue.', { accountId: 'account-2' });
  const finished = (await supervisor.wait([followup.jobId], 8000)).jobs[0]; assert.equal(finished.state, 'succeeded', finished.lastError);
  assert.equal(attempts()[2].home, rows[0].home); assert.equal(attempts()[2].email, '2@example.invalid'); assert.equal(attempts()[2].resume, 'test-google-session');
});
test('all exhausted accounts are attempted once and remain cooled down across restart', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-all');
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 10 });
  const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0]; assert.equal(ended.state, 'quota_exhausted');
  assert.equal(ended.attemptCount, 3); assert.equal(ended.accountSwitches, 2); assert.equal(new Set(attempts().map(row => row.email)).size, 3);
  const restarted = new GeminiCliSupervisor({ stateDir: supervisor.stateDir }); await restarted.initialize();
  assert.equal(restarted.availableAccounts().length, 0); assert.throws(() => restarted.createJob({ cwd, prompt: 'Inspect.' }), /No available Google account/);
});
test('rotation limit and exclusions are honored, and a new job avoids the cooled selected account', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-all', 4);
  supervisor.accounts.setEnabled('account-1', false);
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 10, maxAccountSwitches: 1 });
  const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0]; assert.equal(ended.state, 'quota_exhausted'); assert.equal(ended.accountSwitches, 1);
  assert.deepEqual(attempts().map(row => row.email), ['0@example.invalid', '2@example.invalid']);
  const next = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 10 }); assert.equal(next.initialAccountId, 'account-3');
  await supervisor.wait([next.jobId], 8000);
});
test('with account failover off, auth and general failures stop without rotating; successful quota prose stays successful', { skip }, async t => {
  for (const [mode, state] of [['auth', 'authentication_required'], ['failure', 'failed'], ['unsupported', 'provider_unsupported'], ['success-quota-prose', 'succeeded']]) {
    await t.test(mode, async sub => {
      const { supervisor, cwd, attempts } = await setup(sub, mode);
      supervisor.accounts.setPolicy({ accountFailover: false });
      const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 10 });
      const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0]; assert.equal(ended.state, state, ended.lastError); assert.equal(attempts().length, 1);
    });
  }
});
test('quota before session initialization may retry the untouched original instruction', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-before-init');
  const job = supervisor.createJob({ cwd, prompt: 'Inspect only.', timeoutSeconds: 10 });
  const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0]; assert.equal(ended.state, 'succeeded', ended.lastError);
  assert.equal(attempts()[1].resume, null); assert.equal(attempts()[1].args[attempts()[1].args.indexOf('--prompt') + 1], 'Inspect only.');
});
test('abort during account switching prevents another attempt', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t);
  supervisor.busyAccounts.add('account-1'); supervisor.busyAccounts.add('account-2');
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 10 });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no switching event')), 4000);
    supervisor.on('change', function onChange(row) {
      if (row.jobId === job.jobId && row.state === 'switching_account') { supervisor.off('change', onChange); clearTimeout(timer); supervisor.abort(job.jobId); resolve(); }
    });
  });
  const ended = (await supervisor.wait([job.jobId], 4000)).jobs[0]; assert.equal(ended.state, 'stopped');
  await new Promise(resolve => setTimeout(resolve, 350)); assert.equal(attempts().length, 1);
});
test('job deadline applies to replacement-account wait and CLI timeout', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'hang');
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 1 });
  const ended = (await supervisor.wait([job.jobId], 4000)).jobs[0]; assert.equal(ended.state, 'timed_out'); assert.equal(attempts().length, 1);
});
test('quota classification reads retry hints without rotating ordinary failures', () => {
  assert.equal(classifyFailure('HTTP 403 forbidden').kind, 'failure'); assert.equal(classifyFailure('invalid_grant').kind, 'authentication');
  assert.equal(classifyFailure('RESOURCE_EXHAUSTED retryDelay: "120s"').retrySeconds, 120);
  assert.equal(classifyFailure('TerminalQuotaError daily quota reset after 2h30m').retrySeconds, 9000);
  assert.equal(classifyFailure('429 retry in 1500ms').retrySeconds, 2);
  assert.equal(classifyFailure('RESOURCE_EXHAUSTED "retryDelayMs": 45000').retrySeconds, 45);
});

async function deadAccount(t, kind, extra = {}) {
  const ctx = await setup(t, 'success');
  process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS = '0@example.invalid'; process.env.GEMINI_SUPERVISOR_TEST_DEAD_KIND = kind;
  t.after(() => { delete process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS; delete process.env.GEMINI_SUPERVISOR_TEST_DEAD_KIND; });
  const job = ctx.supervisor.createJob({ cwd: ctx.cwd, prompt: 'Finish the task.', timeoutSeconds: 20, ...extra });
  const ended = (await ctx.supervisor.wait([job.jobId], 15000)).jobs[0];
  return { ...ctx, ended };
}
for (const [kind, failureKind, budgeted] of [['crash', 'crashed', true], ['hang', 'stalled', true], ['auth', 'authentication', false], ['unsupported', 'provider_unsupported', false]]) {
  test(`a ${kind} account hands the exact session to the next account, which finishes the job`, { skip }, async t => {
    const { supervisor, cwd, attempts, ended } = await deadAccount(t, kind, kind === 'hang' ? { stallSeconds: 1 } : {});
    assert.equal(ended.state, 'succeeded', ended.lastError); assert.equal(ended.accountId, 'account-1'); assert.equal(ended.attemptCount, 2);
    assert.equal(ended.failureSwitches, budgeted ? 1 : 0);
    assert.equal(ended.accountFailures.length, 1); assert.equal(ended.accountFailures[0].kind, failureKind);
    assert.equal(ended.accountFailures[0].accountId, 'account-0'); assert.equal(ended.accountFailures[0].nextAccountId, 'account-1');
    const rows = attempts(); assert.deepEqual(rows.map(row => row.email), ['0@example.invalid', '1@example.invalid']);
    assert.equal(rows[1].home, rows[0].home); assert.equal(rows[1].resume, 'test-google-session');
    assert.equal(readFileSync(path.join(cwd, 'completed-work.txt'), 'utf8'), 'preserve this completed work');
    const first = supervisor.listAccounts().find(row => row.id === 'account-0');
    // Sign-in and eligibility failures take the account out of the pool; a crash or stall does not.
    assert.equal(first.available, budgeted);
  });
}
test('crash failover spends a bounded budget across accounts', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'failure', 4);
  supervisor.accounts.setPolicy({ maxFailureSwitches: 2 });
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 20 });
  const ended = (await supervisor.wait([job.jobId], 15000)).jobs[0];
  assert.equal(ended.state, 'failed'); assert.equal(ended.failureSwitches, 2); assert.equal(attempts().length, 3);
  assert.equal(supervisor.availableAccounts().length, 4);
});
test('sign-in failures move through every account and stop when none is left', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'auth');
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 20 });
  const ended = (await supervisor.wait([job.jobId], 15000)).jobs[0];
  assert.equal(ended.state, 'authentication_required'); assert.equal(attempts().length, 3); assert.equal(supervisor.availableAccounts().length, 0);
});
test('per-job failover off and a pinned account keep the job on its account', { skip }, async t => {
  for (const options of [{ failover: false }, { autoRotate: false }]) {
    await t.test(JSON.stringify(options), async sub => {
      const { ended, attempts } = await deadAccount(sub, 'crash', options);
      assert.equal(ended.state, 'failed'); assert.equal(attempts().length, 1);
    });
  }
});
test('a crash after tool use without a saved session is not repeated on another account', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'success');
  process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS = '0@example.invalid';
  t.after(() => { delete process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS; });
  // Simulate a CLI that never reported its conversation id.
  const original = supervisor.runAttempt.bind(supervisor);
  supervisor.runAttempt = async (row, ...args) => { const result = await original(row, ...args); row.sessionId = null; return result; };
  const job = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 20 });
  const ended = (await supervisor.wait([job.jobId], 15000)).jobs[0];
  assert.equal(ended.state, 'failed'); assert.equal(attempts().length, 1);
});
test('an eligibility check failure is treated as a lost sign-in', () => {
  assert.equal(classifyFailure('error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.').kind, 'authentication');
});
