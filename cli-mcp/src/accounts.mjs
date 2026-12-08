import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ensureGoogleLoginSettings, googleLoginStatus, resolveCliHome, createGoogleLoginEnvironment, desktopRoot as defaultDesktopRoot } from './google-login.mjs';
import { protectMacProfile, unprotectMacProfile } from './macos-vault.mjs';
import { normalizeOAuth, importedAccessToken, GEMINI_OAUTH_CLIENT_ID } from './oauth-profile.mjs';
import { rotationPolicy } from './quota.mjs';
import { evaluateQuotaThreshold } from './agy-quota.mjs';
import { AGY_MODEL, agyQuotaFamily } from './agy-model-policy.mjs';
import { accountUsage, readDesktopUsage } from './account-routing.mjs';

const ioScript = fileURLToPath(new URL('../scripts/profile-io.ps1', import.meta.url));
const ACTIVE = new Set(['queued', 'starting', 'running', 'switching_account']);
const now = () => new Date().toISOString();
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
function json(text) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('Invalid profile data. Credential contents are omitted.'); }
}
function atomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600 });
  renameSync(temporary, file);
}
function legacyQuotaFamily(row) {
  if (row.lastQuotaType === 'rate_limit') return null;
  if (row.quota?.runtime === 'agy' || ['agy_usage', 'AGY_ERROR', 'native_agent_log', 'native_error_event'].includes(row.lastQuotaSource)) return agyQuotaFamily(row.quota?.model || AGY_MODEL);
  return null;
}
function migrateQuotaCooldown(row) {
  const family = legacyQuotaFamily(row);
  if (!family || !row.cooldownUntil) return;
  row.quotaCooldowns ||= {};
  const previous = row.quotaCooldowns[family];
  if (!previous || Date.parse(previous.until) < Date.parse(row.cooldownUntil)) row.quotaCooldowns[family] = { until: row.cooldownUntil, reason: row.quotaReason || 'quota', source: row.lastQuotaSource || 'provider_error' };
  delete row.cooldownUntil; delete row.quotaReason; delete row.lastQuotaSource; delete row.lastQuotaType;
}
export function profileIo(request) {
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const mac = process.platform === 'darwin';
  const command = mac ? '/usr/bin/python3' : shell;
  const args = mac ? [fileURLToPath(new URL('../scripts/profile-io-macos.py', import.meta.url))]
    : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ioScript];
  const env = { ...process.env };
  if (mac) {
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
  }
  const result = spawnSync(command, args, {
    input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, env,
  });
  if (result.error || result.status !== 0) throw new Error('Profile operation failed. Check archive format, current Windows user, file permissions, and whether the export destination already exists.');
  return json(result.stdout);
}
export function protectProfile(value) {
  if (process.platform === 'darwin') return protectMacProfile(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
  return Buffer.from(profileIo({ action: 'protect', data: encode(value) }).data, 'base64');
}
export function unprotectProfile(bytes) {
  const plain = process.platform === 'darwin' ? unprotectMacProfile(bytes)
    : Buffer.from(profileIo({ action: 'unprotect', data: bytes.toString('base64') }).data, 'base64');
  try { return json(plain.toString('utf8')); }
  finally { plain.fill(0); }
}

export class AccountStore {
  constructor(stateDir, cliHome, { desktopRoot = defaultDesktopRoot() } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.desktopRoot = path.resolve(desktopRoot);
    this.defaultHome = resolveCliHome(this.stateDir, cliHome);
    this.file = path.join(this.stateDir, 'cli-accounts.json');
    this.profilesDir = path.join(this.stateDir, 'profiles');
  }
  read() {
    if (!existsSync(this.file)) return { version: 2, activeId: 'google-login', accounts: [{ id: 'google-login', label: 'Google login', source: 'gemini', createdAt: now(), home: this.defaultHome }] };
    const document = json(readFileSync(this.file, 'utf8'));
    if (document.version !== 2 || !Array.isArray(document.accounts)) throw new Error('Unsupported CLI account registry. Existing files were preserved.');
    const ids = new Set();
    for (const row of document.accounts) {
      this.validateId(row.id);
      if (ids.has(row.id)) throw new Error('Duplicate CLI account ID in registry.');
      ids.add(row.id);
      if (row.id !== 'google-login' && row.home !== this.profileHome(row.id)) throw new Error('Invalid CLI profile home in registry.');
      if (row.id === 'google-login' && row.home !== this.defaultHome) throw new Error('Configured CLI home differs from the migrated default profile.');
    }
    return document;
  }
  initialize() {
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(this.profilesDir, { recursive: true });
    if (!existsSync(this.file)) this.mutate(() => {});
  }
  write(document) { atomic(this.file, `${JSON.stringify(document, null, 2)}\n`); }
  mutate(callback) {
    mkdirSync(this.stateDir, { recursive: true });
    const lock = path.join(this.stateDir, 'cli-accounts.lock');
    if (existsSync(lock)) {
      let owner;
      try { owner = json(readFileSync(lock, 'utf8')); } catch {}
      if (Number.isInteger(owner?.pid) && owner.pid > 0) {
        try { process.kill(owner.pid, 0); }
        catch (error) { if (error.code === 'ESRCH') unlinkSync(lock); else throw new Error('Cannot inspect the CLI registry lock.'); }
      }
    }
    let descriptor;
    for (let attempt = 0; attempt < 20; attempt++) {
      try { descriptor = openSync(lock, 'wx', 0o600); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
    }
    if (descriptor === undefined) throw new Error('CLI account settings are being updated. Retry shortly.');
    try {
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid }));
      const document = this.read();
      const result = callback(document);
      this.write(document);
      return result;
    } finally { closeSync(descriptor); unlinkSync(lock); }
  }
  validateId(id) { if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new Error('Account ID must use 1-64 lowercase letters, digits, underscores or hyphens.'); }
  profileDir(id) { this.validateId(id); return path.join(this.profilesDir, id); }
  profileHome(id) { return path.join(this.profileDir(id), 'home'); }
  vaultFile(id) { return path.join(this.profileDir(id), 'credential.blob'); }
  metadataEmail(row) {
    const file = path.join(row.home, '.gemini', 'google_accounts.json');
    try { return String(json(readFileSync(file, 'utf8')).active || row.email || '').trim(); }
    catch { return row.email || ''; }
  }
  get(id = this.read().activeId) {
    const row = this.read().accounts.find(entry => entry.id === id);
    if (!row || row.deletedAt) throw new Error(`Unknown CLI account: ${id || '(none selected)'}`);
    return row;
  }
  list({ runtime = 'gemini', model = AGY_MODEL, desktopRoot = this.desktopRoot } = {}) {
    const family = runtime === 'agy' ? agyQuotaFamily(model) : 'gemini';
    const document = this.read();
    const desktop = readDesktopUsage(desktopRoot);
    return document.accounts.filter(row => !row.deletedAt).map(row => {
      const native = googleLoginStatus(row.home);
      const vaulted = existsSync(this.vaultFile(row.id));
      const agyCached = existsSync(path.join(row.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
      const ready = runtime === 'agy' ? (vaulted && row.source === 'antigravity') || agyCached : vaulted || native.ready;
      const legacyFamily = legacyQuotaFamily(row);
      const cooldown = [!legacyFamily || legacyFamily === family ? { until: row.cooldownUntil, reason: row.quotaReason, source: row.lastQuotaSource } : null, row.quotaCooldowns?.[family]]
        .filter(value => value && Date.parse(value.until || '') > Date.now()).sort((a, b) => Date.parse(b.until) - Date.parse(a.until))[0];
      const matchingQuota = row.quota && (!row.quota.model || agyQuotaFamily(row.quota.model) === family) ? row.quota : null;
      const matchingError = row.quotaCheckError && (row.quotaCheckError.model ? agyQuotaFamily(row.quotaCheckError.model) === family : family === 'gemini') ? row.quotaCheckError : null;
      const unsupported = Boolean(row.providerUnsupported && (row.unsupportedRuntime || 'gemini') === runtime);
      const email = this.metadataEmail(row);
      const inUse = this.isInUse(row.id);
      return {
        id: row.id, label: row.label, email, source: row.source,
        active: document.activeId === row.id, lastSelectedAt: row.lastSelectedAt || null,
        ...accountUsage({ lastUsedAt: row.lastUsedAt, inUse }, desktop.byEmail.get(email.toLowerCase())),
        cliHome: row.home, runtime, selectedAuthType: 'oauth-personal', authentication: runtime === 'agy' ? 'Google account (Antigravity CLI OAuth)' : 'Google account (Gemini CLI OAuth)',
        ready: ready && !row.authRequired, status: unsupported ? 'provider_unsupported' : row.authRequired ? 'sign_in_required' : ready ? (row.source === 'antigravity' ? 'imported_unverified' : 'cached') : 'sign_in_required',
        verification: 'local-cache-only; the official CLI validates credentials when started',
        error: runtime === 'agy' ? null : native.error, loginCommand: `npm run login -- --account ${row.id}`,
        enabled: row.enabled !== false, available: ready && !row.authRequired && row.enabled !== false && !cooldown && !unsupported,
        providerUnsupported: unsupported, lastProviderErrorAt: row.lastProviderErrorAt || null,
        inUse,
        cooldownUntil: cooldown?.until || null, quotaReason: cooldown ? cooldown.reason || 'quota' : null,
        lastQuotaAt: row.lastQuotaAt || null, lastSuccessAt: row.lastSuccessAt || null,
        quota: row.quotaByFamily?.[family] || matchingQuota, quotaCheckError: row.quotaErrorsByFamily?.[family] || matchingError,
        quotaFamily: family, quotaByFamily: row.quotaByFamily || {}, quotaCooldowns: row.quotaCooldowns || {},
        lastQuotaSource: cooldown?.source || row.lastQuotaSource || null,
      };
    });
  }
  assertIdle(id) {
    const jobsFile = path.join(this.stateDir, 'jobs.json');
    if (existsSync(jobsFile)) {
      const jobs = json(readFileSync(jobsFile, 'utf8')).jobs || [];
      if (jobs.some(job => ACTIVE.has(job.state) && (job.accountId || 'google-login') === id)) throw new Error('This account has queued or running jobs. Finish or stop them before editing credentials or deleting the account.');
    }
    if (this.isInUse(id)) throw new Error('This account is being used by Gemini CLI.');
  }
  isInUse(id) {
    const file = path.join(this.profileDir(id), 'in-use.json');
    if (!existsSync(file)) return false;
    let owner;
    try { owner = json(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return false; throw new Error('Cannot inspect the CLI profile lock.'); }
    for (const pid of [owner.pid, owner.childPid].filter(value => Number.isInteger(value) && value > 0)) {
      try { process.kill(pid, 0); return true; }
      catch (error) { if (error.code !== 'ESRCH') throw new Error('Cannot inspect the CLI profile lock process.'); }
    }
    try { if (json(readFileSync(file, 'utf8')).token === owner.token) unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return false;
  }
  setLeaseChild(lease, childPid) {
    if (!Number.isInteger(childPid) || childPid < 1) return;
    const owner = json(readFileSync(lease.file, 'utf8'));
    if (owner.token !== lease.token) throw new Error('CLI profile lock ownership changed.');
    atomic(lease.file, JSON.stringify({ ...owner, childPid }));
  }
  create({ id = `account-${randomUUID().slice(0, 8)}`, label = 'Google account', email = '', source = 'gemini' } = {}) {
    this.validateId(id);
    const row = { id, label: String(label).trim().slice(0, 120) || id, email, source, createdAt: now(), home: this.profileHome(id) };
    this.mutate(document => {
      if (document.accounts.some(row => row.id === id)) throw new Error('This CLI account ID already exists.');
      ensureGoogleLoginSettings(row.home);
      document.accounts.push(row);
    });
    return row;
  }
  select(id) {
    this.get(id);
    this.mutate(document => {
      if (!document.accounts.some(row => row.id === id && !row.deletedAt)) throw new Error('CLI account no longer exists.');
      document.activeId = id;
      document.accounts.find(row => row.id === id).lastSelectedAt = now();
    });
    return this.list().find(row => row.id === id);
  }
  rename(id, label) {
    this.get(id);
    if (typeof label !== 'string' || !label.trim() || label.length > 120) throw new Error('Account label must contain 1-120 characters.');
    this.mutate(document => { document.accounts.find(row => row.id === id).label = label.trim(); });
    return this.list().find(row => row.id === id);
  }
  touchUsed(id) {
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (row) row.lastUsedAt = now();
    });
  }
  policy() { return rotationPolicy(this.read().rotation); }
  setPolicy(changes) {
    let policy;
    this.mutate(document => {
      policy = rotationPolicy({ ...document.rotation, ...changes });
      document.rotation = policy;
      const threshold = policy.enabled ? policy.minRemainingPercent : 0;
      for (const row of document.accounts) {
        if (row.deletedAt || !row.quotaCooldowns) continue;
        for (const [family, entry] of Object.entries(row.quotaCooldowns)) {
          if (entry?.source !== 'agy_usage') continue;
          const cached = row.quotaByFamily?.[family] || (row.quota && agyQuotaFamily(row.quota.model || AGY_MODEL) === family ? row.quota : null);
          if (cached && cached.status === 'available' && !evaluateQuotaThreshold(cached, threshold, { model: cached.model || AGY_MODEL }).triggered) {
            delete row.quotaCooldowns[family];
          }
        }
      }
    });
    return policy;
  }
  setEnabled(id, enabled) {
    this.get(id);
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean.');
    this.mutate(document => { document.accounts.find(row => row.id === id).enabled = enabled; });
    return this.list().find(row => row.id === id);
  }
  markQuota(id, classification) {
    const policy = this.policy();
    const seconds = Math.max(1, Math.min(604800, classification.retrySeconds ?? (classification.daily ? policy.dailyCooldownSeconds : policy.quotaCooldownSeconds)));
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (!row) return;
      migrateQuotaCooldown(row);
      if (classification.model && classification.quotaType !== 'rate_limit') {
        const family = agyQuotaFamily(classification.model);
        row.quotaCooldowns ||= {};
        row.quotaCooldowns[family] = { until: new Date(Math.max(Date.parse(row.quotaCooldowns[family]?.until || '') || 0, Date.now() + seconds * 1000)).toISOString(), reason: classification.daily ? 'daily_quota' : 'quota', source: classification.source || 'provider_error' };
        row.lastQuotaAt = now();
        return;
      }
      row.cooldownUntil = new Date(Math.max(Date.parse(row.cooldownUntil || '') || 0, Date.now() + seconds * 1000)).toISOString();
      row.lastQuotaAt = now();
      row.quotaReason = classification.daily ? 'daily_quota' : 'quota';
      row.lastQuotaSource = classification.source || 'provider_error';
      row.lastQuotaType = classification.quotaType || 'account_exhausted';
    });
    return this.list({ runtime: classification.model ? 'agy' : 'gemini', ...(classification.model ? { model: classification.model } : {}) }).find(row => row.id === id);
  }
  recordQuota(id, quota) {
    this.get(id);
    const family = agyQuotaFamily(quota.model || AGY_MODEL);
    const policy = this.policy();
    const threshold = policy.enabled ? policy.minRemainingPercent : 0;
    const limit = evaluateQuotaThreshold(quota, threshold, { model: quota.model || AGY_MODEL });
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id);
      migrateQuotaCooldown(row);
      row.quotaByFamily ||= {};
      if (row.quota) row.quotaByFamily[agyQuotaFamily(row.quota.model || AGY_MODEL)] ||= row.quota;
      if (row.quotaCheckError) { row.quotaErrorsByFamily ||= {}; row.quotaErrorsByFamily[agyQuotaFamily(row.quotaCheckError.model || AGY_MODEL)] ||= row.quotaCheckError; }
      row.quotaByFamily[family] = quota;
      if (row.quotaErrorsByFamily) delete row.quotaErrorsByFamily[family];
      row.quota = quota; delete row.quotaCheckError;
      // Authoritative recovery clears only cooldowns from the same /usage
      // buckets. A separate per-minute rate-limit cooldown must remain.
      if (!limit.triggered && quota.status === 'available' && row.quotaCooldowns?.[family]?.source === 'agy_usage') {
        delete row.quotaCooldowns[family];
      }
    });
    if (limit.triggered) this.markQuota(id, { source: 'agy_usage', model: quota.model || AGY_MODEL, quotaType: 'account_exhausted', retrySeconds: limit.retrySeconds });
  }
  recordQuotaError(id, message, model = AGY_MODEL) {
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id);
      if (row) { row.quotaCheckError = { model, checkedAt: now(), message: String(message).slice(0, 1000) }; row.quotaErrorsByFamily ||= {}; row.quotaErrorsByFamily[agyQuotaFamily(model)] = row.quotaCheckError; }
    });
  }
  clearCooldown(id) {
    this.get(id);
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id);
      delete row.cooldownUntil; delete row.quotaReason; delete row.quotaCooldowns;
    });
    return this.list().find(row => row.id === id);
  }
  markSuccess(id, runtime = 'gemini') {
    // A concurrent success or token refresh must not clear a quota cooldown.
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (row) { row.lastSuccessAt = now(); row.authRequired = false; if ((row.unsupportedRuntime || 'gemini') === runtime) { delete row.providerUnsupported; delete row.unsupportedRuntime; } }
    });
  }
  markProviderUnsupported(id, runtime = 'gemini') {
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (row) { row.providerUnsupported = true; row.unsupportedRuntime = runtime; row.lastProviderErrorAt = now(); }
    });
  }
  resetProviderStatus(id) {
    this.get(id);
    this.mutate(document => { delete document.accounts.find(row => row.id === id).providerUnsupported; });
  }
  remove(id) {
    const row = this.get(id);
    this.assertIdle(id);
    this.mutate(document => {
    const selected = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
    if (!selected) throw new Error('CLI account no longer exists.');
    selected.deletedAt = now();
    if (document.activeId === id) document.activeId = document.accounts.find(entry => !entry.deletedAt)?.id || null;
    // Move the entire managed profile to a recoverable archive, never remove a user home.
    const directory = this.profileDir(id);
    if (existsSync(directory)) {
      const archiveRoot = path.join(this.stateDir, 'archived-profiles');
      mkdirSync(archiveRoot, { recursive: true });
      const absolute = path.resolve(directory);
      if (path.dirname(absolute) !== path.resolve(this.profilesDir)) throw new Error('Profile archive containment check failed.');
      const destination = path.resolve(archiveRoot, `${id}-${randomUUID()}`);
      if (path.dirname(destination) !== path.resolve(archiveRoot)) throw new Error('Profile archive destination check failed.');
      renameSync(absolute, destination);
    }
    });
    return { removed: id, archived: true, cliHomePreserved: id === 'google-login' ? row.home : null };
  }
  saveCredential(id, profile) {
    const encrypted = protectProfile(profile);
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (!row) throw new Error('CLI account no longer exists.');
      atomic(this.vaultFile(id), encrypted);
      row.email = profile.email || row.email;
      row.source = profile.clientId === GEMINI_OAUTH_CLIENT_ID ? 'gemini' : 'antigravity';
      row.authRequired = false;
      row.updatedAt = now();
    });
  }
  credential(id) {
    if (existsSync(this.vaultFile(id))) return unprotectProfile(readFileSync(this.vaultFile(id)));
    const row = this.get(id);
    const file = path.join(row.home, '.gemini', 'oauth_creds.json');
    if (existsSync(file)) return normalizeOAuth(readFileSync(file, 'utf8'), { email: this.metadataEmail(row) });
    return null;
  }
  lease(id) {
    const directory = this.profileDir(id);
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'in-use.json');
    this.isInUse(id);
    let descriptor;
    try { descriptor = openSync(file, 'wx', 0o600); }
    catch { throw new Error('This account is already in use. Retry when its CLI session finishes.'); }
    const token = randomUUID();
    try { writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: now() })); }
    finally { closeSync(descriptor); }
    return { id, token, file };
  }
  release(lease) {
    if (existsSync(lease.file) && json(readFileSync(lease.file, 'utf8')).token === lease.token) unlinkSync(lease.file);
  }
  materializeNative(id, home) {
    const row = this.get(id);
    home ||= row.home;
    const profile = this.credential(id);
    ensureGoogleLoginSettings(home);
    if (profile?.clientId === GEMINI_OAUTH_CLIENT_ID) {
      atomic(path.join(home, '.gemini', 'oauth_creds.json'), `${JSON.stringify(profile.credentials)}\n`);
    }
    atomic(path.join(home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: profile?.email || this.metadataEmail(row), old: [] }));
    return row;
  }
  captureNative(id, { allowImported = false, home } = {}) {
    const row = this.get(id);
    home ||= row.home;
    const file = path.join(home, '.gemini', 'oauth_creds.json');
    if (!existsSync(file)) return false;
    const existing = this.credential(id);
    const profile = normalizeOAuth(readFileSync(file, 'utf8'), { email: existing?.email || this.metadataEmail(row), ...(allowImported && existing ? { source: existing.source, clientId: existing.clientId } : {}) });
    if (!allowImported && profile.clientId !== GEMINI_OAUTH_CLIENT_ID) throw new Error('The CLI cache belongs to another OAuth app. Import that profile instead.');
    if (allowImported && existing?.clientSecret) profile.clientSecret = existing.clientSecret;
    this.saveCredential(id, profile);
    unlinkSync(file);
    return true;
  }
  async prepare(id, options = {}) {
    const lease = this.lease(id);
    try {
      const row = this.get(id);
      const home = options.home ? path.resolve(options.home) : row.home;
      if (home !== row.home) {
        const relative = path.relative(path.join(this.stateDir, 'jobs'), home);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !/^[a-f0-9-]{36}[\\/]session-home$/.test(relative)) throw new Error('Job CLI home must be inside this supervisor state directory.');
      }
      ensureGoogleLoginSettings(home);
      const env = createGoogleLoginEnvironment(home);
      const profile = this.credential(id);
      if (profile && profile.clientId !== GEMINI_OAUTH_CLIENT_ID) {
        const refreshed = await importedAccessToken(profile, options);
        this.saveCredential(id, refreshed);
        env.GOOGLE_GENAI_USE_GCA = 'true';
        env.GOOGLE_CLOUD_ACCESS_TOKEN = refreshed.credentials.access_token;
        atomic(path.join(home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: refreshed.email || row.email || '', old: [] }));
      } else this.materializeNative(id, home);
      return { ...lease, home, env, imported: Boolean(profile && profile.clientId !== GEMINI_OAUTH_CLIENT_ID), profile: profile ? this.credential(id) : null };
    } catch (error) { this.release(lease); throw error; }
  }
  finish(lease) {
    try { this.captureNative(lease.id, { allowImported: lease.imported, home: lease.home }); }
    finally { this.release(lease); }
  }
  markAuthRequired(id) {
    this.mutate(document => {
      const row = document.accounts.find(entry => entry.id === id && !entry.deletedAt);
      if (row) row.authRequired = true;
    });
  }
  importFiles(files, { overwrite = false, source = 'antigravity' } = {}) {
    const decoded = name => files[name] ? Buffer.from(files[name], 'base64').toString('utf8') : '';
    const manifest = files['manifest.json'] ? json(decoded('manifest.json')) : {};
    const cliState = files['cli-state.json'] ? json(decoded('cli-state.json')) : {};
    const aliases = { ...(files['aliases.json'] ? json(decoded('aliases.json')) : {}), ...(cliState.version === 1 ? cliState.labels : {}) };
    const names = [...new Set(Object.keys(files).map(name => /^(?:cli-profiles|profiles)\/([^/]+)\//.exec(name)?.[1]).filter(Boolean))];
    // Parse every incoming credential before mutating any existing account.
    const incoming = names.map(name => {
      const prefix = Object.keys(files).some(file => file.startsWith('cli-profiles/' + name + '/')) ? 'cli-profiles/' + name + '/' : 'profiles/' + name + '/';
      const raw = decoded(`${prefix}token.json`) || decoded(`${prefix}oauth_creds.json`) || decoded(`${prefix}keychain.txt`);
      let profile;
      if (raw) profile = normalizeOAuth(raw, { source: manifest.app === 'gemini-cli-account-supervisor-mcp' ? 'gemini' : source, email: name });
      else if (files[`${prefix}credential.blob`]) {
        const unprotected = unprotectProfile(Buffer.from(files[`${prefix}credential.blob`], 'base64'));
        profile = unprotected.credentials ? unprotected : normalizeOAuth(unprotected, { source, email: name });
      } else return null;
      const lastUsed = decoded(`${prefix}last_used.txt`).trim();
      return { name, profile, label: String(aliases[name] || profile.email || name), lastUsed: Number.isFinite(Date.parse(lastUsed)) ? new Date(lastUsed).toISOString() : null };
    }).filter(Boolean);
    if (!incoming.length) throw new Error('No compatible account credentials were found in this archive.');
    const results = { added: 0, skipped: 0, updated: 0, accounts: [] };
    for (const item of incoming) {
      const rows = this.list();
      const existing = rows.find(row => row.email && row.email.toLowerCase() === item.profile.email.toLowerCase());
      if (existing && !overwrite) { results.skipped++; continue; }
      if (existing) this.assertIdle(existing.id);
      const row = existing || this.create({ label: item.label, email: item.profile.email, source: item.profile.source });
      this.saveCredential(row.id, item.profile);
      this.mutate(document => {
        const stored = document.accounts.find(entry => entry.id === row.id);
        stored.label = item.label;
        stored.lastUsedAt = item.lastUsed;
      });
      if (existing) results.updated++; else results.added++;
      results.accounts.push(row.id);
    }
    return results;
  }
  importZip(file, options = {}) { return this.importFiles(profileIo({ action: 'read-zip', path: path.resolve(file) }).files, options); }
  migrateAntigravity(directory, aliasesFile) {
    const files = {};
    if (!existsSync(directory)) throw new Error('Antigravity Profiles directory was not found.');
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (!item.isDirectory() || item.isSymbolicLink()) continue;
      for (const name of ['credential.blob', 'token.json', 'keychain.txt', 'last_used.txt']) {
        const file = path.join(directory, item.name, name);
        if (existsSync(file)) files[`profiles/${item.name}/${name}`] = readFileSync(file).toString('base64');
      }
    }
    if (aliasesFile && existsSync(aliasesFile)) files['aliases.json'] = readFileSync(aliasesFile).toString('base64');
    return this.importFiles(files);
  }
  exportFiles() {
    const files = {};
    const aliases = {};
    const names = [];
    for (const row of this.list()) {
      this.assertIdle(row.id);
      const profile = this.credential(row.id);
      if (!profile) continue;
      // Email names match the Antigravity archive layout. Never use untrusted paths.
      const name = /^[^/\\:\x00]+$/.test(profile.email) && !['.', '..'].includes(profile.email) ? profile.email : row.id;
      if (names.includes(name)) throw new Error('Two profiles use the same export name. Rename or remove the duplicate before exporting.');
      names.push(name);
      aliases[name] = row.label;
      const credentials = { ...profile.credentials, source_app: profile.source, oauth_client: { client_id: profile.clientId, ...(profile.clientSecret ? { client_secret: profile.clientSecret } : {}) } };
      files[`profiles/${name}/token.json`] = encode(credentials);
      files[`profiles/${name}/oauth_creds.json`] = encode(profile.credentials);
      files[`profiles/${name}/last_used.txt`] = encode(row.lastUsedAt || '');
    }
    if (!names.length) throw new Error('No signed-in CLI accounts to export.');
    files['aliases.json'] = encode(aliases);
    files['manifest.json'] = encode({ version: 1, app: 'gemini-cli-account-supervisor-mcp', source_platform: 'windows', export_date: now(), accounts_count: names.length, accounts: names });
    return { files, names };
  }
  exportZip(file) {
    const { files, names } = this.exportFiles();
    profileIo({ action: 'write-zip', path: path.resolve(file), files });
    return { exported: names.length, path: path.resolve(file), containsLoginCredentials: true };
  }
}
