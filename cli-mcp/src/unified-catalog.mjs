import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AccountStore, profileIo } from './accounts.mjs';
import { stateRoot, resolveCliHome, desktopRoot as defaultDesktopRoot } from './google-login.mjs';
import { compareAccountRouting, readDesktopUsage } from './account-routing.mjs';

const activeStates = new Set(['queued','starting','running','switching_account']);
const IDE_SWITCH_THRESHOLD = 0.05;
const IDE_QUOTA_BUCKETS = ['gemini-weekly', 'gemini-5h'];
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('Invalid account settings. Existing files were preserved.'); }
}
function atomicJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, file);
}

function ideQuotaBalances(quota) {
  return IDE_QUOTA_BUCKETS.map(id => quota?.buckets?.find(bucket => bucket.id === id)?.remainingFraction);
}

export function ideQuotaIsLow(quota) {
  return ideQuotaBalances(quota).some(value => Number.isFinite(value) && value >= 0 && value <= IDE_SWITCH_THRESHOLD);
}

export function selectIdeSwitchTarget(snapshot, liveQuotas) {
  const active = snapshot.accounts.find(row => row.ideActive);
  if (!snapshot.ideAutoSwitchEnabled || !active?.ideProfileName || !ideQuotaIsLow(liveQuotas.get(active.cliAccountId))) return null;
  const candidates = snapshot.accounts.filter(row => row.ideProfileName && !row.ideActive && row.ideHasCredential &&
    row.cliReady && !row.cliInUse && ideQuotaBalances(liveQuotas.get(row.cliAccountId))
      .every(value => Number.isFinite(value) && value > IDE_SWITCH_THRESHOLD && value <= 1));
  const plan = active.subscription?.toLowerCase();
  const next = (plan && candidates.find(row => row.subscription?.toLowerCase() === plan)) || candidates[0];
  return next ? { from: active.ideProfileName, to: next.ideProfileName, label: next.label } : null;
}

export class UnifiedAccountCatalog {
  constructor({
    store = new AccountStore(stateRoot(), resolveCliHome(stateRoot())),
    desktopRoot = defaultDesktopRoot(),
    aliasesFile = process.env.ANTIGRAVITY_TRAY_ALIASES_FILE || fileURLToPath(new URL('../../aliases.json', import.meta.url)),
    subscriptionsFile = process.env.ANTIGRAVITY_TRAY_SUBSCRIPTIONS_FILE || fileURLToPath(new URL('../../subscriptions.json', import.meta.url)),
  } = {}) {
    this.store = store; this.desktopRoot = path.resolve(desktopRoot);
    this.profilesRoot = path.join(this.desktopRoot, 'Profiles');
    this.aliasesFile = path.resolve(aliasesFile);
    this.subscriptionsFile = path.resolve(subscriptionsFile);
    this.ideSwitchFile = path.join(store.stateDir, 'ide-auto-switch.json');
    this.store.initialize();
  }
  ideAutoSwitchEnabled() {
    try { return readJson(this.ideSwitchFile, {})?.enabled === true; }
    catch { return false; }
  }
  setIdeAutoSwitch(enabled) {
    atomicJson(this.ideSwitchFile, { enabled });
    return { enabled };
  }
  aliases() {
    const value = readJson(this.aliasesFile, {});
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('aliases.json must contain an object. Existing settings were preserved.');
    return value;
  }
  subscriptions() {
    const value = readJson(this.subscriptionsFile, {});
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('subscriptions.json must contain an object. Existing settings were preserved.');
    return value;
  }
  desktopProfiles() {
    return readDesktopUsage(this.desktopRoot).profiles;
  }
  snapshot() {
    const aliases = this.aliases();
    const subscriptions = this.subscriptions();
    const cli = this.store.list({ runtime: 'agy', desktopRoot: this.desktopRoot });
    const profiles = this.desktopProfiles();
    const activeFile = path.join(this.desktopRoot, 'active_profile.txt');
    const ideActiveProfile = existsSync(activeFile) ? readFileSync(activeFile, 'utf8').replace(/^\uFEFF/,'').trim() : '';
    const records = new Map();
    for (const profile of profiles) {
      const key = profile.email.toLowerCase() || 'ide:' + profile.name;
      records.set(key, { key, email: profile.email, label: aliases[profile.name] || profile.name, ideProfileName: profile.name, ideActive: profile.name === ideActiveProfile, ideHasCredential: profile.hasCredential,
        ideLastUsedAt: profile.lastUsedAt, cliLastUsedAt: null, lastUsedAt: profile.lastUsedAt, routingInUse: profile.active });
    }
    for (const account of cli) {
      if (!account.email && !account.ready && !account.active && !account.inUse) continue;
      const key = account.email.toLowerCase() || 'cli:' + account.id;
      const record = records.get(key) || { key, email: account.email, ideProfileName: null, ideActive: false, ideHasCredential: false };
      if (record.cliAccountId && !account.active) continue;
      Object.assign(record, { label: aliases[record.ideProfileName] || aliases[account.email] || account.label,
        cliAccountId: account.id, cliSelected: account.active, cliReady: account.ready, cliEnabled: account.enabled,
        cliAvailable: account.available, cliInUse: account.inUse, cliStatus: account.status,
        quota: account.quota, quotaCheckError: account.quotaCheckError, cooldownUntil: account.cooldownUntil,
        lastUsedAt: account.lastUsedAt, ideLastUsedAt: account.ideLastUsedAt, cliLastUsedAt: account.cliLastUsedAt,
        routingInUse: account.routingInUse, providerUnsupported: account.providerUnsupported });
      records.set(key, record);
    }
    const jobs = this.jobs();
    const accounts = [...records.values()].sort(compareAccountRouting).map((account, index) => ({
      ...account,
      subscription: String(subscriptions[account.ideProfileName] || subscriptions[account.email] || subscriptions[account.key] || '').trim(),
      routingRank: index + 1,
    }));
    return { ideActiveProfile, ideAutoSwitchEnabled: this.ideAutoSwitchEnabled(), cliActiveAccountId: this.store.read().activeId, accounts,
      activeJobs: jobs.filter(job => activeStates.has(job.state)), jobs, rotation: this.store.policy(),
      readyCLICount: cli.filter(row => row.ready).length, availableCLICount: cli.filter(row => row.available).length,
      desktopProfileCount: profiles.length, routingPolicy: 'Shared IDE/CLI last use, oldest first; currently used accounts last',
      credentialStorage: 'Separate IDE profiles and encrypted CLI vaults; shared account catalog, usage history and aliases' };
  }
  jobs() {
    const value = readJson(path.join(this.store.stateDir, 'jobs.json'), { jobs: [] });
    const all = value.jobs || [];
    const recent = all.slice(-100);
    const recentIds = new Set(recent.map(job => job.jobId));
    const visible = [...all.filter(job => activeStates.has(job.state) && !recentIds.has(job.jobId)), ...recent];
    return visible.reverse().map(job => ({
      jobId: job.jobId, title: job.title, state: job.state, ownerLabel: job.ownerLabel,
      accountId: job.accountId, cwd: job.cwd, sessionId: job.sessionId || null,
      accountSwitches: job.accountSwitches || 0, startedAt: job.startedAt || null, endedAt: job.endedAt || null,
      lastText: job.lastText || '', lastError: job.lastError || null,
    }));
  }
  // restore: accounts the user has just signed in to or saved. They are registered (again) with
  // that login even if they were archived or already had an older one.
  sync({ restore = [] } = {}) {
    const wanted = new Set(restore.map(email => String(email).toLowerCase()).filter(Boolean));
    const restored = {};
    const current = this.store.list({ runtime: 'agy' });
    const archivedEmails = new Set(this.store.read().accounts.filter(row => row.deletedAt && row.email).map(row => row.email.toLowerCase()));
    const files = {};
    let skipped = 0;
    for (const profile of this.desktopProfiles()) {
      const explicit = wanted.has(profile.email.toLowerCase());
      if (!explicit && (archivedEmails.has(profile.email.toLowerCase()) || current.some(row => row.ready && row.email.toLowerCase() === profile.email.toLowerCase() && profile.email))) { skipped++; continue; }
      for (const name of ['credential.blob','token.json','keychain.txt','last_used.txt']) {
        const file = path.join(this.profilesRoot, profile.name, name);
        if (existsSync(file)) (explicit ? restored : files)['profiles/' + profile.name + '/' + name] = readFileSync(file).toString('base64');
      }
    }
    if (existsSync(this.aliasesFile)) files['aliases.json'] = restored['aliases.json'] = readFileSync(this.aliasesFile).toString('base64');
    const incoming = Object.keys(files).some(name => name.startsWith('profiles/'));
    const result = incoming ? this.store.importFiles(files) : { added: 0, skipped: 0, updated: 0, accounts: [] };
    if (Object.keys(restored).some(name => name.startsWith('profiles/'))) {
      const again = this.store.importFiles(restored, { overwrite: true });
      result.added += again.added; result.updated += again.updated; result.accounts.push(...again.accounts);
    }
    result.skipped += skipped;
    this.syncAliases();
    const doc = this.store.read();
    const hasActive = doc.accounts.some(row => row.id === doc.activeId && !row.deletedAt);
    if (!hasActive) {
      const snap = this.snapshot();
      const preferred = snap.accounts.find(row => row.ideActive && row.cliAccountId && row.cliReady)
        || snap.accounts.find(row => row.cliAccountId && row.cliReady);
      if (preferred) this.store.select(preferred.cliAccountId);
    }
    return { ...result, snapshot: this.snapshot() };
  }
  syncAliases() {
    const aliases = this.aliases();
    const changes = this.store.list({ runtime: 'agy' }).filter(row => aliases[row.email] && aliases[row.email] !== row.label);
    if (changes.length) this.store.mutate(document => {
      for (const row of document.accounts) if (aliases[row.email]) row.label = String(aliases[row.email]).slice(0,120);
    });
  }
  rename(keyOrId, label) {
    const record = this.snapshot().accounts.find(row => row.key === keyOrId || row.cliAccountId === keyOrId);
    if (!record) throw new Error('The selected account no longer exists.');
    label = String(label || '').trim();
    if (!label || label.length > 120) throw new Error('Account name must contain 1-120 characters.');
    const aliases = this.aliases();
    const aliasKey = record.ideProfileName || record.email || record.key;
    if (record.cliAccountId) this.store.rename(record.cliAccountId, label);
    try { atomicJson(this.aliasesFile, { ...aliases, [aliasKey]: label }); }
    catch (error) { if (record.cliAccountId) this.store.rename(record.cliAccountId, record.label); throw error; }
    return this.snapshot();
  }
  setSubscription(keyOrId, plan) {
    const record = this.snapshot().accounts.find(row => row.key === keyOrId || row.cliAccountId === keyOrId || row.email === keyOrId || row.ideProfileName === keyOrId);
    if (!record) throw new Error('The selected account no longer exists.');
    const value = String(plan ?? '').trim();
    if (value.length > 60) throw new Error('Subscription plan must be 60 characters or fewer.');
    const current = { ...this.subscriptions() };
    const subKey = record.ideProfileName || record.email || record.key;
    if (value) current[subKey] = value;
    else delete current[subKey];
    atomicJson(this.subscriptionsFile, current);
    return this.snapshot();
  }
  inspectBackup(file) {
    const archive = profileIo({ action: 'read-zip', path: path.resolve(file) });
    return { desktopProfiles: archive.desktopProfiles || [], hasDesktopProfiles: !!archive.desktopProfiles?.length,
      hasCLICredentials: Object.keys(archive.files).some(name => /^(?:cli-profiles|profiles)\/[^/]+\/(?:token\.json|oauth_creds\.json|credential\.blob|keychain\.txt)$/.test(name)) };
  }
  appendBackup(file) {
    this.syncAliases();
    const { files, names } = this.store.exportFiles();
    const cliFiles = {};
    for (const [name, value] of Object.entries(files)) if (name.startsWith('profiles/')) cliFiles['cli-' + name] = value;
    const rows = this.store.list({ runtime: 'agy' });
    cliFiles['cli-state.json'] = encode({ version: 1, runtime: 'agy', selectedEmail: rows.find(row => row.active)?.email || '',
      rotation: this.store.policy(), labels: Object.fromEntries(rows.filter(row => row.email).map(row => [row.email,row.label])),
      enabled: Object.fromEntries(rows.filter(row => row.email).map(row => [row.email,row.enabled])) });
    profileIo({ action: 'append-zip', path: path.resolve(file), files: cliFiles });
    return { cliAccounts: names.length };
  }
  importBackup(file) {
    const before = this.store.list({ runtime: 'agy' });
    const result = this.store.importZip(file);
    const metadata = profileIo({ action: 'read-zip', path: path.resolve(file) }).files['cli-state.json'];
    const state = metadata ? JSON.parse(Buffer.from(metadata,'base64').toString('utf8').replace(/^\uFEFF/,'')) : {};
    if (state.version === 1) {
      for (const id of result.accounts) {
        const row = this.store.list({ runtime: 'agy' }).find(row => row.id === id);
        if (typeof state.enabled?.[row.email] === 'boolean') this.store.setEnabled(id, state.enabled[row.email]);
      }
    }
    const active = before.find(row => row.active);
    if (!active?.ready && !active?.inUse) {
      const rows = this.store.list({ runtime: 'agy' });
      const selected = rows.find(row => row.ready && row.email === state.selectedEmail) || rows.find(row => row.available);
      if (selected) this.store.select(selected.id);
    }
    this.syncAliases();
    return result;
  }
}
