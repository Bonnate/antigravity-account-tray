import { UnifiedAccountCatalog, ideQuotaIsLow, selectIdeSwitchTarget } from '../src/unified-catalog.mjs';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';

async function queryQuota(client, row) {
  const accountId = row.cliAccountId;
  try {
    const info = await client.call('quota', { accountId });
    return { accountId, email: row.email, refresh: info.refresh, error: info.error || null,
      quota: info.refresh === 'live' ? info.quota : null };
  } catch (error) {
    return { accountId, email: row.email, refresh: 'failed', error: error.message || 'Quota check failed.', quota: null };
  }
}

async function queryQuotas(targets, client) {
  const results = [];
  const concurrency = 3;
  let index = 0;
  const worker = async () => {
    while (index < targets.length) {
      results.push(await queryQuota(client, targets[index++]));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return results;
}

async function queryAllQuotas(catalog, client) {
  const targets = catalog.snapshot().accounts.filter(row => row.cliAccountId && row.cliReady);
  const results = await queryQuotas(targets, client);
  return {
    checkedAt: new Date().toISOString(),
    total: targets.length,
    succeeded: results.filter(row => row.refresh === 'live').length,
    skipped: results.filter(row => row.refresh && row.refresh !== 'live' && row.refresh !== 'failed').length,
    failed: results.filter(row => row.refresh === 'failed').length,
    results: results.map(({ quota, ...result }) => result),
  };
}

async function checkIdeAutoSwitch(catalog, client, expectedProfile) {
  const snapshot = catalog.snapshot();
  if (!snapshot.ideAutoSwitchEnabled || !expectedProfile || snapshot.ideActiveProfile !== expectedProfile) return { target: null };
  const active = snapshot.accounts.find(row => row.ideActive && row.cliAccountId && row.cliReady && !row.cliInUse);
  if (!active) return { target: null };
  const current = await queryQuota(client, active);
  if (!ideQuotaIsLow(current.quota)) return { target: null };
  const candidates = snapshot.accounts.filter(row => row.ideProfileName && !row.ideActive && row.ideHasCredential &&
    row.cliAccountId && row.cliReady && !row.cliInUse);
  const results = await queryQuotas(candidates, client);
  const latest = catalog.snapshot();
  if (latest.ideActiveProfile !== expectedProfile) return { target: null };
  const liveQuotas = new Map([current, ...results].filter(row => row.quota).map(row => [row.accountId, row.quota]));
  return { target: selectIdeSwitchTarget(latest, liveQuotas) };
}

const [command = 'snapshot', ...args] = process.argv.slice(2);
if (process.platform === 'darwin') process.umask(0o077);
try {
  const catalog = new UnifiedAccountCatalog();
  const store = catalog.store;
  const remote = () => new RemoteGeminiSupervisor({ ownerId: 'tray:antigravity-account-tray' });
  let result;
  switch (command) {
    case 'snapshot': result = catalog.snapshot(); break;
    case 'sync': result = catalog.sync({ restore: args }); break;
    case 'select': result = store.select(args[0]); break;
    case 'rename': result = catalog.rename(args[0],args[1]); break;
    case 'set-subscription': result = catalog.setSubscription(args[0], args[1] ?? ''); break;
    case 'quota': result = await remote().call('quota', { accountId: args[0] }); break;
    case 'quota-all': result = await queryAllQuotas(catalog, remote()); break;
    case 'ide-auto-switch-check': result = await checkIdeAutoSwitch(catalog, remote(), args[0]); break;
    case 'ide-auto-switch':
      if (!['on', 'off'].includes(args[0])) throw new Error('Use ide-auto-switch on or off.');
      result = catalog.setIdeAutoSwitch(args[0] === 'on');
      break;
    case 'rotation': result = store.setPolicy({ enabled: args[0] === 'on' }); break;
    case 'failover':
      if (!['on', 'off'].includes(args[0])) throw new Error('Use failover on or off.');
      result = store.setPolicy({ accountFailover: args[0] === 'on' });
      break;
    case 'enabled': result = store.setEnabled(args[0], args[1] === 'true'); break;
    case 'cooldown-clear': result = store.clearCooldown(args[0]); break;
    case 'archive-cli': result = store.remove(args[0]); break;
    case 'inspect-backup': result = catalog.inspectBackup(args[0]); break;
    case 'append-backup': result = catalog.appendBackup(args[0]); break;
    case 'export-cli': catalog.syncAliases(); result = store.exportZip(args[0]); break;
    case 'import-backup': result = catalog.importBackup(args[0]); break;
    default: throw new Error('Unsupported unified tray operation.');
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message || 'Unified account operation failed.'); process.exitCode = 1;
}
