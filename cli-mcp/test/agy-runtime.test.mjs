import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeminiCliSupervisor } from '../src/supervisor.mjs';
import { AGY_MODEL, createAgyEnvironment, createAgyArgs, agyTokenFile, assertAgyProjectSettings, captureAgy, normalizeCliEvent } from '../src/agy-runtime.mjs';
import { normalizeOAuth } from '../src/oauth-profile.mjs';
import { CLAUDE_MODEL, CLAUDE_OPUS_MODEL } from '../src/agy-model-policy.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const skip = process.platform !== 'win32';
const clientId = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
async function setup(t, mode = 'quota-once') {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agy-supervisor-test-'));
  const cwd = path.join(temp, 'project'); mkdirSync(cwd);
  const marker = path.join(temp, 'attempts.jsonl');
  const env = { GEMINI_SUPERVISOR_RUNTIME: 'agy', GEMINI_SUPERVISOR_AGY_TEST_JS: path.join(root, 'fixtures', 'fake-agy-cli.mjs'), GEMINI_SUPERVISOR_TEST_MARKER: marker, GEMINI_SUPERVISOR_TEST_MODE: mode, GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS: '', GEMINI_SUPERVISOR_TEST_QUOTA_LOW_EMAILS: '', GEMINI_SUPERVISOR_TEST_3P_EMPTY_EMAILS: '', GEMINI_API_KEY: 'fake-excluded-key', AGY_LLM_GATEWAY_API_KEY: 'fake-excluded-gateway' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  const supervisor = new GeminiCliSupervisor({ stateDir: path.join(temp, 'state') }); await supervisor.initialize();
  for (let i = 0; i < 3; i++) {
    const email = `${i}@example.invalid`;
    const row = supervisor.accounts.create({ id: `agy-${i}`, email });
    const profile = normalizeOAuth({ token: { access_token: `fake-private-access-${i}`, refresh_token: `fake-private-refresh-${i}`, expiry: new Date(Date.now() + 3600000).toISOString() }, id_token: `fake.${Buffer.from(JSON.stringify({ aud: clientId, email })).toString('base64url')}.fake`, oauth_client: { client_secret: 'fake-private-client' } }, { source: 'antigravity' });
    supervisor.accounts.saveCredential(row.id, profile);
  }
  supervisor.accounts.select('agy-0');
  t.after(async () => {
    for (const job of supervisor.jobs.values()) supervisor.abort(job.jobId);
    if (supervisor.runningCount) await new Promise(resolve => setTimeout(resolve, 500));
    clearTimeout(supervisor.queueTimer);
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true });
  });
  return { supervisor, cwd, marker, attempts: () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}
test('AGY child environment excludes external auth and arguments resume only the exact conversation', () => {
  const env = createAgyEnvironment('C:\\isolated', { GEMINI_API_KEY: 'secret', GOOGLE_API_KEY: 'secret', AGY_LLM_GATEWAY_BASE_URL: 'https://invalid', AGY_ADC_AUTH: 'true', ANTIGRAVITY_CSRF_TOKEN: 'secret', USERPROFILE: 'C:\\real-user' });
  assert.equal(env.USERPROFILE, 'C:\\isolated'); assert.equal(env.HOME, env.USERPROFILE); assert.ok(env.SSH_CONNECTION);
  for (const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','AGY_LLM_GATEWAY_BASE_URL','AGY_ADC_AUTH','ANTIGRAVITY_CSRF_TOKEN']) assert.equal(env[key], undefined);
  const args = createAgyArgs({ prompt: 'Inspect', approvalMode: 'plan', sessionId: 'exact-conversation' });
  assert.ok(args.includes('--conversation')); assert.equal(args[args.indexOf('--conversation') + 1], 'exact-conversation'); assert.ok(!args.includes('--continue')); assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--disable-slash-commands'), '--mode plan requires native slash expansion');
});
test('native AGY event stream switches accounts while preserving conversation and completed work', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t);
  const job = supervisor.createJob({ cwd, prompt: 'Finish', timeoutSeconds: 15, approvalMode: 'plan' });
  const ended = (await supervisor.wait([job.jobId], 13000)).jobs[0];
  assert.equal(ended.state, 'succeeded', ended.lastError); assert.equal(ended.runtime, 'agy'); assert.equal(ended.accountSwitches, 1); assert.equal(ended.model, AGY_MODEL);
  assert.equal(ended.actualCwd, cwd); assert.equal(ended.actualModel, AGY_MODEL); assert.equal(ended.lastText, 'AGY finished'); assert.deepEqual(ended.usage, { input_tokens: 12, output_tokens: 4 });
  const rows = attempts(); assert.deepEqual(rows.map(row => row.email), ['0@example.invalid','1@example.invalid']); assert.equal(rows[1].resume, 'test-agy-conversation'); assert.equal(rows[0].home, rows[1].home); assert.equal(rows[1].progress, 'first-step-completed');
  assert.ok(rows.every(row => !row.effort && row.model === AGY_MODEL && !row.apiKeyPresent));
  assert.equal(readFileSync(path.join(cwd, 'completed-work.txt'), 'utf8'), 'preserve AGY completed work'); assert.equal(existsSync(agyTokenFile(rows[0].home)), false);
  const internal = supervisor.jobs.get(job.jobId); assert.ok(!readFileSync(path.join(path.dirname(internal.stdoutPath), 'native-debug.log'), 'utf8').includes('fake-private-access'));
  assert.equal(supervisor.accounts.read().activeId, 'agy-0'); assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, false);
  const child = supervisor.continueJob(job.jobId, 'Continue', { accountId: 'agy-2' }); const continued = (await supervisor.wait([child.jobId], 13000)).jobs[0];
  assert.equal(continued.state, 'succeeded', continued.lastError); assert.equal(attempts()[2].resume, ended.sessionId); assert.equal(existsSync(agyTokenFile(rows[0].home)), false);
  assert.equal((await supervisor.modelsInfo()).verification, 'live authenticated official agy models response');
});
test('AGY quota exhaustion is bounded; with failover off auth stops, and a different-runtime continuation never rotates', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-all');
  const job = supervisor.createJob({ cwd, prompt: 'Finish', timeoutSeconds: 15, maxAccountSwitches: 1 });
  const ended = (await supervisor.wait([job.jobId], 13000)).jobs[0]; assert.equal(ended.state, 'quota_exhausted'); assert.equal(attempts().length, 2);
  supervisor.jobs.get(job.jobId).runtime = 'gemini'; assert.throws(() => supervisor.continueJob(job.jobId, 'Continue'), /different CLI runtime/);
  supervisor.accounts.clearCooldown('agy-0'); supervisor.accounts.markProviderUnsupported('agy-0', 'gemini');
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, true, 'retired Gemini client support must not disable AGY');
  process.env.GEMINI_SUPERVISOR_TEST_MODE = 'auth';
  const auth = supervisor.createJob({ cwd, prompt: 'Finish', timeoutSeconds: 15, accountId: 'agy-0', failover: false });
  const failed = (await supervisor.wait([auth.jobId], 13000)).jobs[0]; assert.equal(failed.state, 'authentication_required'); assert.equal(failed.accountSwitches, 0);
});
test('credential renewal resumes the same account without consuming quota switch allowance', { skip }, async t => {
  const { supervisor, cwd } = await setup(t, 'success');
  let calls = 0;
  supervisor.runAttempt = async job => { calls++; job.sessionId = 'renewed-session'; return calls === 1 ? { renewCredential: true, exitCode: -1 } : { exitCode: 0, finalStatus: 'success' }; };
  const job = supervisor.createJob({ cwd, prompt: 'Continue', timeoutSeconds: 10, maxAccountSwitches: 0 });
  const ended = (await supervisor.wait([job.jobId], 8000)).jobs[0]; assert.equal(ended.state, 'succeeded'); assert.equal(ended.credentialRenewals, 1); assert.equal(ended.accountSwitches, 0); assert.deepEqual(ended.triedAccountIds, ['agy-0']);
});
test('project gateway override is rejected without modifying project settings', { skip }, t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agy-project-settings-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true }); });
  mkdirSync(path.join(temp,'.gemini','antigravity-cli'), { recursive: true }); const file = path.join(temp,'.gemini','antigravity-cli','settings.json');
  const original = JSON.stringify({ modelProvider: { baseUrl: 'https://invalid' } }); writeFileSync(file, original); assert.throws(() => assertAgyProjectSettings(temp), /another AGY provider/); assert.equal(readFileSync(file,'utf8'), original);
});
test('a fresh AGY login replaces the old OAuth issuer without borrowing its client secret', { skip }, async t => {
  const { supervisor } = await setup(t, 'success');
  const row = supervisor.accounts.get('agy-0');
  const otherClient = '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com';
  mkdirSync(path.dirname(agyTokenFile(row.home)), { recursive: true });
  writeFileSync(agyTokenFile(row.home), JSON.stringify({ auth_method: 'consumer', token: { access_token: 'new-fake-access', refresh_token: 'new-fake-refresh', expiry: new Date(Date.now() + 3600000).toISOString() }, id_token: `fake.${Buffer.from(JSON.stringify({ aud: otherClient, email: 'changed@example.invalid' })).toString('base64url')}.fake` }));
  assert.equal(captureAgy(supervisor.accounts, row.id), true);
  const saved = supervisor.accounts.credential(row.id); assert.equal(saved.clientId, otherClient); assert.equal(saved.clientSecret, undefined); assert.equal(saved.email, 'changed@example.invalid'); assert.equal(existsSync(agyTokenFile(row.home)), false);
  writeFileSync(agyTokenFile(row.home), 'private-invalid-token-json');
  assert.throws(() => captureAgy(supervisor.accounts, row.id), error => /Invalid native AGY/.test(error.message) && !error.message.includes('private-invalid-token-json'));
});
test('daemon restart seals orphaned auth but preserves a cache used by a surviving CLI child', { skip }, async t => {
  const { supervisor } = await setup(t, 'success');
  const row = supervisor.accounts.get('agy-0'); const tokenFile = agyTokenFile(row.home);
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  const profile = supervisor.accounts.credential(row.id);
  const content = JSON.stringify({ auth_method: 'consumer', token: { access_token: 'replacement-fake-access', refresh_token: profile.credentials.refresh_token, expiry: new Date(Date.now() + 3600000).toISOString() }, id_token: profile.credentials.id_token });
  writeFileSync(tokenFile, content);
  const lease = supervisor.accounts.lease(row.id);
  writeFileSync(lease.file, JSON.stringify({ pid: 2147483647, childPid: process.pid, token: lease.token }));
  const restarted = new GeminiCliSupervisor({ stateDir: supervisor.stateDir }); await restarted.initialize();
  assert.equal(existsSync(tokenFile), true, 'surviving child owns the cache');
  supervisor.accounts.release(lease);
  const recovered = new GeminiCliSupervisor({ stateDir: supervisor.stateDir }); await recovered.initialize();
  assert.equal(existsSync(tokenFile), false); assert.equal(recovered.accounts.credential(row.id).credentials.access_token, 'replacement-fake-access');
});
test('a newly exhausted resumed account is skipped before generation and the exact conversation continues automatically', { skip }, async t => {
  const { supervisor,cwd,attempts }=await setup(t,'success');
  const parent=supervisor.createJob({cwd,prompt:'Remember the work',timeoutSeconds:30}); assert.equal((await supervisor.wait([parent.jobId],25000)).jobs[0].state,'succeeded');
  writeFileSync(path.join(cwd,'completed-work.txt'),'preserve completed parent work');
  process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS='0@example.invalid';
  const followup=supervisor.continueJob(parent.jobId,'Finish only the remaining work',{timeoutSeconds:30});
  const ended=(await supervisor.wait([followup.jobId],25000)).jobs[0]; assert.equal(ended.state,'succeeded',ended.lastError); assert.equal(ended.accountSwitches,1);
  assert.equal(ended.accountAttempts[0].quotaDetection.source,'agy_usage'); assert.equal(ended.quotaDetection.quotaType,'account_exhausted');
  assert.deepEqual(attempts().map(row=>row.email),['0@example.invalid','1@example.invalid']); assert.equal(attempts()[1].resume,parent.sessionId||supervisor.getJob(parent.jobId).sessionId);
  assert.equal(attempts()[0].home,attempts()[1].home); assert.equal(readFileSync(path.join(cwd,'completed-work.txt'),'utf8'),'preserve completed parent work');
  assert.equal(supervisor.accounts.read().activeId,'agy-0');
});
test('all empty quota preflights stop without any model calls and authoritative recovery restores availability', { skip }, async t => {
  const { supervisor,cwd,attempts }=await setup(t,'success'); process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS='0@example.invalid,1@example.invalid,2@example.invalid';
  const job=supervisor.createJob({cwd,prompt:'Inspect',timeoutSeconds:30}); const ended=(await supervisor.wait([job.jobId],25000)).jobs[0]; assert.equal(ended.state,'quota_exhausted'); assert.equal(ended.attemptCount,3); assert.equal(attempts().length,0);
  assert.ok(['agy-0','agy-1','agy-2'].every(id => !supervisor.accounts.get(id).lastUsedAt), 'non-agent quota reads must not count as model usage');
  process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS=''; const recovered=await supervisor.quotaInfo('agy-0'); assert.equal(recovered.quota.status,'available'); assert.equal(supervisor.listAccounts().find(row=>row.id==='agy-0').available,true);
  supervisor.accounts.markQuota('agy-0',{kind:'quota',source:'AGY_ERROR',quotaType:'rate_limit',retrySeconds:120}); await supervisor.quotaInfo('agy-0'); assert.equal(supervisor.listAccounts().find(row=>row.id==='agy-0').available,false,'positive coarse buckets do not clear a per-minute cooldown');
});
test('current native stderr or agent logs stop hidden retries and resume another account before the deadline', { skip }, async t => {
  for(const mode of ['stderr-quota','log-quota']) await t.test(mode,async sub=>{
    const {supervisor,cwd,attempts}=await setup(sub,mode); const started=Date.now();
    const job=supervisor.createJob({cwd,prompt:'Finish the task',timeoutSeconds:30}); const ended=(await supervisor.wait([job.jobId],25000)).jobs[0];
    assert.equal(ended.state,'succeeded',ended.lastError); assert.equal(ended.accountSwitches,1); assert.ok(Date.now()-started<25000);
    assert.equal(ended.quotaDetection.source,mode==='stderr-quota'?'AGY_ERROR':'native_agent_log'); assert.equal(ended.quotaDetection.retrySeconds,9759);
    assert.equal(attempts()[1].resume,'test-agy-conversation'); assert.equal(readFileSync(path.join(cwd,'completed-work.txt'),'utf8'),'preserve AGY completed work');
  });
});
test('unavailable usage service does not falsely exhaust an account or block an otherwise successful run', { skip }, async t=>{
  const {supervisor,cwd}=await setup(t,'usage-unavailable');const job=supervisor.createJob({cwd,prompt:'Inspect',timeoutSeconds:20});const ended=(await supervisor.wait([job.jobId],18000)).jobs[0];
  assert.equal(ended.state,'succeeded',ended.lastError);assert.equal(ended.quotaBeforeRun.status,'unknown');assert.equal(ended.accountSwitches,0);assert.ok(supervisor.listAccounts().find(row=>row.id==='agy-0').quotaCheckError);
});
test('a historical quota result after a completed response and quota prose in warnings do not quarantine healthy accounts', { skip }, async t=>{
  const {supervisor,cwd}=await setup(t,'success');const parent=supervisor.createJob({cwd,prompt:'Inspect',timeoutSeconds:20});await supervisor.wait([parent.jobId],18000);
  process.env.GEMINI_SUPERVISOR_TEST_MODE='stale-quota';const job=supervisor.continueJob(parent.jobId,'Continue');const ended=(await supervisor.wait([job.jobId],18000)).jobs[0];
  assert.equal(ended.state,'failed');assert.match(ended.lastError,/historical-looking/);assert.equal(ended.accountSwitches,0);assert.equal(supervisor.listAccounts().find(row=>row.id==='agy-0').cooldownUntil,null);
  process.env.GEMINI_SUPERVISOR_TEST_MODE='success-warning';const ok=supervisor.createJob({cwd,prompt:'Inspect',timeoutSeconds:20});assert.equal((await supervisor.wait([ok.jobId],18000)).jobs[0].state,'succeeded');
});

test('native SUCCESS results require a response and no denied permissions', () => {
  const normalize = result => normalizeCliEvent({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'exact-session', ...result } });
  const denied = normalize({ response: 'I could not read the project.', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] });
  assert.equal(denied.status, 'error'); assert.equal(denied.error.type, 'PERMISSION_DENIED'); assert.equal(denied.session_id, 'exact-session');
  for (const response of ['', ' \n', undefined]) {
    const empty = normalize({ response }); assert.equal(empty.status, 'error'); assert.equal(empty.error.type, 'EMPTY_RESPONSE');
  }
  assert.equal(normalize({ response: 'Project inspected.', denied_actions: [] }).status, 'success');
});

test('zero-exit permission denial and incomplete native output fail without account rotation', { skip }, async t => {
  for (const [mode, reason] of [['permission-denied', /PERMISSION_DENIED/], ['empty-success', /EMPTY_RESPONSE/], ['no-result', /without a final result/]]) await t.test(mode, async sub => {
    const { supervisor, cwd, attempts } = await setup(sub, mode);
    const job = supervisor.createJob({ cwd, prompt: 'Read the project without editing.', approvalMode: 'plan', timeoutSeconds: 15 });
    const ended = (await supervisor.wait([job.jobId], 13000)).jobs[0];
    assert.equal(ended.exitCode, 0); assert.equal(ended.state, 'failed'); assert.match(ended.lastError, reason);
    assert.equal(ended.sessionId, 'test-agy-conversation'); assert.equal(ended.accountSwitches, 0); assert.equal(attempts().length, 1);
    const account = supervisor.listAccounts().find(row => row.id === 'agy-0');
    assert.equal(account.available, true); assert.equal(account.cooldownUntil, null); assert.equal(account.lastSuccessAt, null);
  });
});

test('Claude model selection reaches native arguments and rejects unsupported models', () => {
  for (const model of [CLAUDE_MODEL, CLAUDE_OPUS_MODEL]) {
    const args = createAgyArgs({ prompt: 'Inspect', approvalMode: 'yolo', model, sessionId: 'exact-session' });
    assert.equal(args[args.indexOf('--model') + 1], model); assert.equal(args.includes('--effort') ? args[args.indexOf('--effort') + 1] : null, model.startsWith('claude-') ? 'high' : null);
    assert.equal(args[args.indexOf('--conversation') + 1], 'exact-session');
  }
  assert.throws(() => createAgyArgs({ prompt: 'Inspect', model: 'claude-unknown' }), /Unsupported Antigravity model/);
});

test('Claude preserves its selected model on rotation, continuation and retry while Gemini stays default', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'quota-once');
  const first = supervisor.createJob({ cwd, model: CLAUDE_OPUS_MODEL, prompt: 'Inspect', timeoutSeconds: 20 });
  const ended = (await supervisor.wait([first.jobId], 18000)).jobs[0];
  assert.equal(ended.state, 'succeeded', ended.lastError); assert.equal(ended.model, CLAUDE_OPUS_MODEL); assert.equal(ended.actualModel, CLAUDE_OPUS_MODEL); assert.equal(ended.accountSwitches, 1);
  assert.ok(attempts().every(row => row.model === CLAUDE_OPUS_MODEL)); assert.equal(attempts()[1].resume, ended.sessionId);
  assert.equal(supervisor.listAccounts(CLAUDE_MODEL).find(row => row.id === 'agy-0').available, false);
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, true);
  const continued = supervisor.continueJob(first.jobId, 'Continue', { accountId: 'agy-2', timeoutSeconds: 20 });
  assert.equal((await supervisor.wait([continued.jobId], 18000)).jobs[0].model, CLAUDE_OPUS_MODEL);
  const retried = supervisor.retryJob(continued.jobId, { accountId: 'agy-2', timeoutSeconds: 20 });
  assert.equal((await supervisor.wait([retried.jobId], 18000)).jobs[0].actualModel, CLAUDE_OPUS_MODEL); assert.equal(attempts().at(-1).resume, null);
  const changed = supervisor.continueJob(continued.jobId, 'Use Sonnet explicitly', { model: CLAUDE_MODEL, accountId: 'agy-2', timeoutSeconds: 20 });
  assert.equal((await supervisor.wait([changed.jobId], 18000)).jobs[0].actualModel, CLAUDE_MODEL);
  assert.equal(supervisor.model, AGY_MODEL); assert.equal(supervisor.accounts.read().activeId, 'agy-0');
});

test('family quota preflight skips only exhausted models and never clears the other family cooldown', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'success');
  process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS = '0@example.invalid,1@example.invalid,2@example.invalid';
  const claude = supervisor.createJob({ cwd, model: CLAUDE_MODEL, prompt: 'Inspect', timeoutSeconds: 20 });
  const ok = (await supervisor.wait([claude.jobId], 18000)).jobs[0]; assert.equal(ok.state, 'succeeded', ok.lastError); assert.equal(ok.quotaBeforeRun.quotaFamily, '3p');
  const gemini = supervisor.createJob({ cwd, prompt: 'Inspect', timeoutSeconds: 20 });
  assert.equal((await supervisor.wait([gemini.jobId], 18000)).jobs[0].state, 'quota_exhausted'); assert.equal(attempts().length, 1);
  await supervisor.quotaInfo('agy-0', CLAUDE_MODEL); assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, false);
  assert.equal(supervisor.listAccounts(CLAUDE_MODEL).find(row => row.id === 'agy-0').available, true);
  process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS = ''; await supervisor.quotaInfo('agy-0');
  process.env.GEMINI_SUPERVISOR_TEST_3P_EMPTY_EMAILS = '0@example.invalid';
  const rotating = supervisor.createJob({ cwd, model: CLAUDE_MODEL, accountId: 'agy-0', prompt: 'Inspect', timeoutSeconds: 20 });
  const rotated = (await supervisor.wait([rotating.jobId], 18000)).jobs[0]; assert.equal(rotated.state, 'succeeded', rotated.lastError); assert.equal(rotated.accountSwitches, 1); assert.equal(attempts().at(-1).email, '1@example.invalid');
  await supervisor.quotaInfo('agy-0'); assert.equal(supervisor.listAccounts(CLAUDE_MODEL).find(row => row.id === 'agy-0').available, false);
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, true);
  supervisor.accounts.markQuota('agy-0', { model: CLAUDE_MODEL, source: 'AGY_ERROR', quotaType: 'rate_limit', retrySeconds: 120 });
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, false);
  process.env.GEMINI_SUPERVISOR_TEST_3P_EMPTY_EMAILS = ''; await supervisor.quotaInfo('agy-0', CLAUDE_MODEL);
  assert.equal(supervisor.listAccounts(CLAUDE_MODEL).find(row => row.id === 'agy-0').available, false, 'coarse quota recovery must preserve a shared rate limit');
});

test('accounts at or below 5% remaining quota rotate automatically before generation and recover when threshold disabled', { skip }, async t => {
  const { supervisor, cwd, attempts } = await setup(t, 'success');
  process.env.GEMINI_SUPERVISOR_TEST_QUOTA_LOW_EMAILS = '0@example.invalid';
  const job = supervisor.createJob({ cwd, prompt: 'Inspect', timeoutSeconds: 20 });
  const ended = (await supervisor.wait([job.jobId], 18000)).jobs[0];
  assert.equal(ended.state, 'succeeded', ended.lastError);
  assert.equal(ended.accountSwitches, 1);
  assert.equal(ended.accountAttempts[0].quotaDetection.source, 'agy_usage');
  assert.equal(ended.accountAttempts[0].quotaDetection.thresholdPercent, 5);
  assert.deepEqual(attempts().map(row => row.email), ['1@example.invalid']);
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, false);
  supervisor.accounts.setPolicy({ enabled: false });
  assert.equal(supervisor.listAccounts().find(row => row.id === 'agy-0').available, true, 'disabling auto-rotation releases threshold-only cooldown');
});
