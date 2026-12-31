import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeminiCliSupervisor } from '../src/supervisor.mjs';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';
import { normalizeOAuth } from '../src/oauth-profile.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const crew = path.join(root, 'scripts', 'antigravity-crew.mjs');
const clientId = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';

test('antigravity-crew runs, waits, reports, fails over a dead account and continues the same conversation', { skip: process.platform !== 'win32' }, async t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agy-crew-test-'));
  const stateDir = path.join(temp, 'state'); const cwd = path.join(temp, 'project'); mkdirSync(cwd);
  const env = {
    GEMINI_SUPERVISOR_STATE_DIR: stateDir, ANTIGRAVITY_CREW_HOME: path.join(temp, 'crew'),
    GEMINI_SUPERVISOR_RUNTIME: 'agy', GEMINI_SUPERVISOR_AGY_TEST_JS: path.join(root, 'fixtures', 'fake-agy-cli.mjs'),
    GEMINI_SUPERVISOR_TEST_MARKER: path.join(temp, 'attempts.jsonl'), GEMINI_SUPERVISOR_TEST_MODE: 'success',
    GEMINI_SUPERVISOR_TEST_DEAD_EMAILS: '0@example.invalid',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  const setup = new GeminiCliSupervisor({ stateDir }); await setup.initialize();
  for (let i = 0; i < 3; i++) {
    const email = `${i}@example.invalid`;
    const row = setup.accounts.create({ id: `agy-${i}`, email });
    setup.accounts.saveCredential(row.id, normalizeOAuth({ token: { access_token: `fake-access-${i}`, refresh_token: `fake-refresh-${i}`, expiry: new Date(Date.now() + 3600000).toISOString() }, id_token: `fake.${Buffer.from(JSON.stringify({ aud: clientId, email })).toString('base64url')}.fake`, oauth_client: { client_secret: 'fake-client' } }, { source: 'antigravity' }));
  }
  const run = (args, extra = {}) => new Promise(resolve => execFile(process.execPath, [crew, ...args], { env: { ...process.env, ...extra }, timeout: 60000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr })));
  t.after(async () => {
    const control = new RemoteGeminiSupervisor({ stateDir, ownerId: 'crew:antigravity' });
    try { await control.call('shutdown'); } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(temp, { recursive: true, force: true });
  });

  const id = out => /started ([0-9a-f]{8})|as ([0-9a-f]{8})/.exec(out).slice(1).find(Boolean);
  const healthy = await run(['start', 'Write the report.', '-C', cwd, '-n', 'healthy job', '--owner', 'tester', '--account', 'agy-1']);
  assert.equal(healthy.code, 0, healthy.stderr);
  const done = await run(['wait', id(healthy.stdout)]);
  assert.equal(done.code, 0, done.stderr); assert.match(done.stdout, /\[succeeded\]/); assert.match(done.stdout, /AGY finished/);

  const dying = await run(['start', 'Finish the task.', '-C', cwd, '-n', 'dying account', '--owner', 'tester', '--account', 'agy-0']);
  assert.equal(dying.code, 0, dying.stderr);
  const finished = await run(['wait', id(dying.stdout)]);
  assert.equal(finished.code, 0, finished.stderr); assert.match(finished.stdout, /\[succeeded\]/);
  assert.match(finished.stdout, /<0@example\.invalid> → crashed, continued on [^\n]*<[12]@example\.invalid>/);
  assert.equal(readFileSync(path.join(cwd, 'completed-work.txt'), 'utf8'), 'preserve AGY completed work');
  const attempts = readFileSync(env.GEMINI_SUPERVISOR_TEST_MARKER, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(attempts.at(-1).resume, 'test-agy-conversation'); assert.notEqual(attempts.at(-1).email, '0@example.invalid');

  const listed = await run(['list', '--owner', 'tester']);
  assert.match(listed.stdout, /healthy job/); assert.match(listed.stdout, /dying account/);
  const followed = await run(['send', id(dying.stdout), 'Add a summary.', '--wait']);
  assert.equal(followed.code, 0, followed.stderr); assert.match(followed.stdout, /same conversation test-agy-conversation/); assert.match(followed.stdout, /\[succeeded\]/);
  const resumeDone = await run(['resume', id(healthy.stdout)]);
  assert.notEqual(resumeDone.code, 0); assert.match(resumeDone.stderr, /already succeeded/);

  const home = path.join(temp, 'home'); mkdirSync(home);
  const installed = await run(['install-skill'], { USERPROFILE: home, HOME: home });
  assert.equal(installed.code, 0, installed.stderr);
  const skill = readFileSync(path.join(home, '.claude', 'skills', 'antigravity-crew', 'SKILL.md'), 'utf8');
  assert.ok(skill.includes(crew.replaceAll('\\', '/'))); assert.ok(!skill.includes('{{CREW}}'));
  assert.ok(existsSync(path.join(temp, 'crew', 'jobs')));
});
