import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountStore, profileIo } from '../src/accounts.mjs';
import { GEMINI_OAUTH_CLIENT_ID, normalizeOAuth, refreshImportedOAuth, importedAccessToken } from '../src/oauth-profile.mjs';
import { credentialRedactor } from '../src/redact.mjs';
import { GeminiCliSupervisor } from '../src/supervisor.mjs';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { connectIssuingClient } from '../src/native-oauth.mjs';
import { AGY_MODEL, CLAUDE_MODEL } from '../src/agy-model-policy.mjs';

const windows = process.platform === 'win32';
const antigravityId = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
const jwt = (aud, email) => `fake.${Buffer.from(JSON.stringify({ aud, email })).toString('base64url')}.fake`;
function native(email) { return normalizeOAuth({ access_token: `fake-access-${email}`, refresh_token: `fake-refresh-${email}`, id_token: jwt(GEMINI_OAUTH_CLIENT_ID, email), expiry_date: Date.now() + 3600000 }); }
function context(t) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'gemini-account-vault-test-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true }); });
  const store = new AccountStore(path.join(temp, 'state'), path.join(temp, 'legacy-home'));
  store.initialize();
  return { temp, store };
}

test('legacy native Gemini cooldown migrates without blocking Claude or discarding its cached quota', { skip: !windows }, t => {
  const { store } = context(t); const row = store.create({ id: 'legacy-quota', source: 'antigravity' });
  const until = new Date(Date.now() + 3600000).toISOString();
  store.mutate(document => Object.assign(document.accounts.find(a => a.id === row.id), { cooldownUntil: until, quotaReason: 'quota', lastQuotaSource: 'agy_usage', lastQuotaType: 'account_exhausted', quota: { runtime: 'agy', model: AGY_MODEL, status: 'exhausted', exhausted: true } }));
  assert.equal(store.list({ runtime: 'agy', model: CLAUDE_MODEL }).find(a => a.id === row.id).cooldownUntil, null);
  store.recordQuota(row.id, { runtime: 'agy', model: CLAUDE_MODEL, status: 'available', exhausted: false });
  const gemini = store.list({ runtime: 'agy' }).find(a => a.id === row.id);
  assert.equal(gemini.cooldownUntil, until); assert.equal(gemini.quota.model, AGY_MODEL); assert.equal(gemini.quota.status, 'exhausted');
  assert.equal(store.list({ runtime: 'agy', model: CLAUDE_MODEL }).find(a => a.id === row.id).cooldownUntil, null);
  store.recordQuota(row.id, { runtime: 'agy', model: AGY_MODEL, status: 'available', exhausted: false });
  assert.equal(store.list({ runtime: 'agy' }).find(a => a.id === row.id).cooldownUntil, null);
});

test('nested, flat and macOS-wrapped OAuth profiles retain the issuing app and real expiry', () => {
  const raw = { token: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token', expiry: '2030-01-02T03:04:05Z' }, id_token: jwt(antigravityId, 'a@example.invalid') };
  const nested = normalizeOAuth(raw, { source: 'antigravity' });
  const wrapped = normalizeOAuth(`go-keyring-base64:${encode(raw)}`, { source: 'antigravity' });
  assert.deepEqual(nested, wrapped);
  assert.equal(nested.clientId, antigravityId);
  assert.equal(nested.credentials.expiry_date, Date.parse('2030-01-02T03:04:05Z'));
  assert.equal(normalizeOAuth({ access_token: 'fake-token', id_token: raw.id_token }, { source: 'antigravity' }).credentials.expiry_date, undefined);
  assert.throws(() => normalizeOAuth('private-invalid-json'), /Credential|credential/);
});

test('foreign OAuth refresh uses its issuing client and preserves refresh credentials', async () => {
  const profile = normalizeOAuth({ token: { access_token: 'old-fake-access', refresh_token: 'old-fake-refresh' }, id_token: jwt(antigravityId, 'a@example.invalid') }, { source: 'antigravity' });
  const requests = [];
  const refreshed = await refreshImportedOAuth(profile, {
    candidates: ['fake-wrong-client-secret', 'fake-right-client-secret'],
    fetchImpl: async (url, options) => {
      requests.push({ url, body: Object.fromEntries(options.body) });
      return options.body.get('client_secret').includes('wrong')
        ? { ok: false, json: async () => ({ error: 'invalid_client' }) }
        : { ok: true, json: async () => ({ access_token: 'new-fake-access', expires_in: 3600 }) };
    },
  });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.url === 'https://oauth2.googleapis.com/token' && request.body.client_id === antigravityId));
  assert.equal(refreshed.credentials.refresh_token, 'old-fake-refresh');
  assert.equal(refreshed.clientSecret, 'fake-right-client-secret');
  assert.equal(refreshed.credentials.access_token, 'new-fake-access');
  assert.equal(await importedAccessToken(refreshed, { fetchImpl: () => { throw new Error('Unexpected refresh'); } }), refreshed);
  await assert.rejects(refreshImportedOAuth(profile, { candidates: ['fake'], fetchImpl: async () => ({ ok: false, json: async () => ({ error: 'invalid_grant', error_description: 'PRIVATE-TOKEN-TEXT' }) }) }), error => !error.message.includes('PRIVATE-TOKEN-TEXT') && /invalid_grant/.test(error.message));
});

test('macOS profiles without an identity token discover their issuing app during bounded refresh', async () => {
  const profile = normalizeOAuth({ token: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' } }, { source: 'antigravity', email: 'mac@example.invalid' });
  assert.equal(profile.clientId, null);
  const other = '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com';
  let attempts = 0;
  const refreshed = await importedAccessToken(profile, { candidates: ['fake-secret'], fetchImpl: async (_url, options) => {
    attempts++;
    return options.body.get('client_id') === other
      ? { ok: true, json: async () => ({ access_token: 'new-fake-access', expires_in: 3600 }) }
      : { ok: false, json: async () => ({ error: 'invalid_grant' }) };
  } });
  assert.equal(attempts, 2);
  assert.equal(refreshed.clientId, other);
});

test('new Antigravity credentials with id_token_email and no id_token normalize and refresh across all bounded candidate pairs', async () => {
  const raw = {
    auth_method: 'consumer',
    id_token_email: 'newformat@example.invalid',
    writer_id: 'test-writer-id',
    token: {
      access_token: 'fake-access-token',
      refresh_token: 'fake-refresh-token',
      expires_in: 3599,
      expiry: '2030-01-02T03:04:05.1234567+09:00',
      token_type: 'Bearer',
    },
  };
  const profile = normalizeOAuth(raw, { source: 'antigravity' });
  assert.equal(profile.email, 'newformat@example.invalid');
  assert.equal(profile.clientId, null);
  assert.equal(profile.credentials.id_token, undefined);
  assert.equal(profile.credentials.expiry_date, Date.parse('2030-01-02T03:04:05.1234567+09:00'));

  const other = '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com';
  let attempts = 0;
  const refreshed = await refreshImportedOAuth(profile, {
    candidates: ['fake-s1', 'fake-s2', 'fake-s3'],
    fetchImpl: async (_url, options) => {
      attempts++;
      return options.body.get('client_id') === other && options.body.get('client_secret') === 'fake-s3'
        ? { ok: true, json: async () => ({ access_token: 'new-fake-access', expires_in: 3600 }) }
        : { ok: false, json: async () => ({ error: 'invalid_client' }) };
    },
  });
  assert.equal(attempts, 6);
  assert.equal(refreshed.clientId, other);
  assert.equal(refreshed.clientSecret, 'fake-s3');
});

test('account vault encrypts tokens, isolates homes, and archives removed profiles', { skip: !windows }, t => {
  const { store, temp } = context(t);
  const legacy = path.join(store.stateDir, 'accounts.json');
  writeFileSync(legacy, 'legacy API account file preserved');
  const a = store.create({ id: 'one', label: '最初のアカウント' });
  const b = store.create({ id: 'two', label: '二番目のアカウント' });
  store.saveCredential(a.id, native('a@example.invalid'));
  store.saveCredential(b.id, native('b@example.invalid'));
  assert.equal(readFileSync(store.vaultFile(a.id)).includes(Buffer.from('fake-refresh')), false);
  assert.equal(JSON.stringify(store.list()).includes('fake-refresh'), false);
  assert.notEqual(a.home, b.home);
  assert.equal(existsSync(path.join(a.home, '.gemini', 'oauth_creds.json')), false);
  store.select(a.id);
  const reopened = new AccountStore(store.stateDir, path.join(temp, 'legacy-home'));
  assert.equal(reopened.read().activeId, a.id);
  reopened.rename(b.id, '名前を変更');
  assert.equal(reopened.list().find(row => row.id === b.id).label, '名前を変更');
  const removed = reopened.remove(a.id);
  assert.equal(removed.archived, true);
  assert.equal(reopened.list().some(row => row.id === a.id), false);
  assert.equal(readFileSync(legacy, 'utf8'), 'legacy API account file preserved');
});

test('Antigravity ZIP import preserves aliases and handles duplicates; CLI export round-trips', { skip: !windows }, t => {
  const { store, temp } = context(t);
  const raw = { token: { access_token: 'fake-import-access', refresh_token: 'fake-import-refresh', expiry: '2030-01-01T00:00:00Z' }, id_token: jwt(antigravityId, 'a@example.invalid') };
  const zip = path.join(temp, 'antigravity.zip');
  const files = {
    'manifest.json': encode({ app: 'antigravity-account-tray', version: 1 }),
    'aliases.json': encode({ 'a@example.invalid': 'マイアカウント' }),
    'profiles/a@example.invalid/token.json': encode(`\uFEFF${JSON.stringify(raw)}`),
    'profiles/a@example.invalid/last_used.txt': encode('2026-01-01T00:00:00Z'),
    'profiles/a@example.invalid/User/irrelevant.json': encode({ ignored: true }),
  };
  profileIo({ action: 'write-zip', path: zip, files });
  const result = store.importZip(zip);
  assert.equal(result.added, 1);
  assert.equal(store.list().find(row => row.id === result.accounts[0]).label, 'マイアカウント');
  assert.equal(store.credential(result.accounts[0]).clientId, antigravityId);
  assert.equal(store.importZip(zip).skipped, 1);
  const exported = path.join(temp, 'gemini.zip');
  assert.equal(store.exportZip(exported).exported, 1);
  assert.throws(() => store.exportZip(exported), /destination/);
  const other = new AccountStore(path.join(temp, 'other-state'), path.join(temp, 'other-home'));
  other.initialize();
  assert.equal(other.importZip(exported).added, 1);
  assert.equal(other.list()[1].label, 'マイアカウント');
  assert.equal(other.credential(other.list()[1].id).credentials.refresh_token, 'fake-import-refresh');
});

test('ZIP traversal and duplicate paths are rejected before mutating account state', { skip: !windows }, t => {
  const { store, temp } = context(t);
  const before = readFileSync(store.file, 'utf8');
  const zip = path.join(temp, 'unsafe.zip');
  profileIo({ action: 'write-zip', path: zip, files: { '../outside.json': encode('unsafe') } });
  assert.throws(() => store.importZip(zip), /Profile operation failed/);
  assert.equal(readFileSync(store.file, 'utf8'), before);
  const duplicate = path.join(temp, 'duplicate.zip');
  profileIo({ action: 'write-zip', path: duplicate, files: { 'profiles/a/token.json': encode({}), 'profiles\\a\\token.json': encode({}) } });
  assert.throws(() => store.importZip(duplicate), /Profile operation failed/);
});

test('native account leases protect active credentials and seal them again after use', { skip: !windows }, async t => {
  const { store } = context(t);
  const row = store.create({ id: 'leased' });
  store.saveCredential(row.id, native('lease@example.invalid'));
  const lease = await store.prepare(row.id);
  const file = path.join(row.home, '.gemini', 'oauth_creds.json');
  assert.equal(existsSync(file), true);
  assert.throws(() => store.lease(row.id), /already in use/);
  assert.throws(() => store.remove(row.id), /being used/);
  store.finish(lease);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(lease.file), false);
  assert.equal(store.credential(row.id).credentials.refresh_token, 'fake-refresh-lease@example.invalid');
});

test('queued jobs and continuation retain the original account across manual selection changes', { skip: !windows }, async t => {
  const { store, temp } = context(t);
  const cwd = path.join(temp, 'project');
  const marker = path.join(temp, 'attempts.jsonl');
  mkdirSync(cwd);
  const previous = {};
  const changes = { GEMINI_SUPERVISOR_CLI_JS: path.join(root, 'fixtures', 'fake-gemini-cli.mjs'), GEMINI_SUPERVISOR_TEST_MARKER: marker, GEMINI_SUPERVISOR_TEST_MODE: 'quota-once' };
  for (const [key, value] of Object.entries(changes)) { previous[key] = process.env[key]; process.env[key] = value; }
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const a = store.create({ id: 'first' });
  const b = store.create({ id: 'second' });
  store.saveCredential(a.id, native('first@example.invalid'));
  store.saveCredential(b.id, native('second@example.invalid'));
  store.select(a.id);
  const supervisor = new GeminiCliSupervisor({ stateDir: store.stateDir, cliHome: store.defaultHome, concurrency: 2 });
  await supervisor.initialize();
  const first = supervisor.createJob({ cwd, prompt: 'Inspect.', timeoutSeconds: 15, autoRotate: false });
  store.select(b.id);
  const ended = await supervisor.wait([first.jobId], 12000);
  assert.equal(ended.jobs[0].state, 'quota_exhausted');
  assert.equal(ended.jobs[0].accountId, a.id);
  store.clearCooldown(a.id);
  const continuation = supervisor.continueJob(first.jobId);
  const finished = await supervisor.wait([continuation.jobId], 12000);
  assert.equal(finished.jobs[0].state, 'succeeded', finished.jobs[0].lastError);
  assert.equal(finished.jobs[0].accountId, a.id);
  const attempts = readFileSync(marker, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.ok(attempts.every(attempt => attempt.home === supervisor.jobs.get(first.jobId).homeDir));
  assert.ok(attempts.every(attempt => attempt.email === 'first@example.invalid'));
  assert.equal(attempts[1].resume, 'test-google-session');
  assert.equal(store.read().activeId, b.id);
});

test('credential redaction removes tokens and OAuth client secrets from persisted output', () => {
  const redact = credentialRedactor({ clientSecret: 'private-fake-secret', credentials: { access_token: 'private-fake-access', refresh_token: 'private/fake/refresh' } });
  const output = redact('Bearer new-access-token access_token="private-fake-access" client_secret=private-fake-secret refresh_token=private%2Ffake%2Frefresh');
  assert.ok(!output.includes('private') && !output.includes('new-access-token'));
});

test('native CLI keeps its cached client while requests and token refresh use the issuing app', async () => {
  class OAuthClient extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    setCredentials(credentials) { this.credentials = credentials; }
    async getAccessToken() { return { token: this.credentials.access_token }; }
    async getRequestHeaders() { return { issuer: this.options.clientId }; }
    async request() {
      this.emit('tokens', { access_token: 'new-fake-access', expiry_date: Date.now() + 3600000 });
      return { status: 200, issuer: this.options.clientId };
    }
    async getTokenInfo() { return { aud: this.options.clientId }; }
  }
  const cached = new OAuthClient({ clientId: GEMINI_OAUTH_CLIENT_ID });
  const observed = [];
  cached.on('tokens', tokens => observed.push(tokens));
  const profile = { clientId: antigravityId, clientSecret: 'public-fake-client-secret', credentials: { access_token: 'old-fake-access', refresh_token: 'fake-refresh-token' } };
  assert.equal(connectIssuingClient(cached, profile), cached);
  assert.equal((await cached.getRequestHeaders()).issuer, antigravityId);
  assert.equal((await cached.request()).issuer, antigravityId);
  assert.equal((await cached.getAccessToken()).token, 'new-fake-access');
  assert.equal(observed[0].refresh_token, 'fake-refresh-token');
  assert.equal(cached.credentials.refresh_token, 'fake-refresh-token');
});

test('parallel account management processes preserve every registry addition', { skip: !windows }, async t => {
  const { store } = context(t);
  const children = ['parallel-one', 'parallel-two', 'parallel-three'].map(id => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'accounts.mjs'), 'add', id, id], {
      cwd: root, env: { ...process.env, GEMINI_SUPERVISOR_STATE_DIR: store.stateDir, GEMINI_SUPERVISOR_CLI_HOME: store.defaultHome }, windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', value => { stderr += value; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
  }));
  await Promise.all(children);
  assert.deepEqual(store.list().map(row => row.id).sort(), ['google-login', 'parallel-one', 'parallel-three', 'parallel-two']);
});
