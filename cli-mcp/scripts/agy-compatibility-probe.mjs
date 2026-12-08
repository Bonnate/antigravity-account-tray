import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AccountStore } from '../src/accounts.mjs';
import { resolveCliHome, stateRoot, createGoogleLoginEnvironment } from '../src/google-login.mjs';
import { importedAccessToken } from '../src/oauth-profile.mjs';
import { credentialRedactor } from '../src/redact.mjs';

const store = new AccountStore(stateRoot(), resolveCliHome(stateRoot()));
const id = process.argv[2] || store.read().activeId;
const lease = store.lease(id);
const home = path.join(store.stateDir, 'verification', `agy-probe-${randomUUID()}`);
const directory = path.join(home, '.gemini', 'antigravity-cli');
const tokenFile = path.join(directory, 'antigravity-oauth-token');
try {
  const profile = await importedAccessToken(store.credential(id));
  store.saveCredential(id, profile);
  mkdirSync(directory, { recursive: true });
  writeFileSync(tokenFile, JSON.stringify({ auth_method: 'consumer', token: { access_token: profile.credentials.access_token, refresh_token: profile.credentials.refresh_token, token_type: profile.credentials.token_type || 'Bearer', expiry: new Date(profile.credentials.expiry_date).toISOString() }, id_token: profile.credentials.id_token }), { mode: 0o600 });
  const env = createGoogleLoginEnvironment(home);
  Object.assign(env, { USERPROFILE: home, HOME: home, SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2', SSH_CLIENT: '127.0.0.1 1 2', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  const redact = credentialRedactor(profile);
  const log = path.join(home, 'probe.log');
  const result = spawnSync(path.resolve('.runtime', 'agy', 'agy.exe'), ['--log-file', log, 'models'], { env, cwd: home, encoding: 'utf8', windowsHide: true, timeout: 45000, maxBuffer: 2 * 1024 * 1024 });
  const logs = existsSync(log) ? readFileSync(log, 'utf8') : '';
  console.log(JSON.stringify({ accountId: id, home, exitCode: result.status, error: result.error?.message, fileStorageConfirmed: /Using file-based token storage because SSH session detected/.test(logs), models: redact(result.stdout || ''), stderr: redact(result.stderr || ''), diagnostic: redact(logs.split('\n').filter(line => /keyringAuth:|authentication|stored token invalid|invalid_grant/.test(line)).slice(-8).join('\n')) }, null, 2));
} finally { if (existsSync(tokenFile)) unlinkSync(tokenFile); store.release(lease); }
