import path from 'node:path';
import { AccountStore } from '../src/accounts.mjs';
import { stateRoot, resolveCliHome } from '../src/google-login.mjs';
import { configuredRuntime, captureAgy } from '../src/agy-runtime.mjs';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';
import { UnifiedAccountCatalog } from '../src/unified-catalog.mjs';
import { fileURLToPath } from 'node:url';

const store = new AccountStore(stateRoot(), resolveCliHome(stateRoot()));
const [command = 'list', ...args] = process.argv.slice(2);
try {
  store.initialize();
  let result;
  switch (command) {
    case 'list': result = { runtime: configuredRuntime(), activeAccountId: store.read().activeId, accounts: store.list({ runtime: configuredRuntime() }), rotation: store.policy() }; break;
    case 'quota': result = await new RemoteGeminiSupervisor().call('quota', { accountId: args[0] }); break;
    case 'rotation': result = args[0] ? store.setPolicy({ enabled: args[0] === 'on' }) : store.policy(); break;
    case 'cooldown-clear': result = store.clearCooldown(args[0]); break;
    case 'enable': result = store.setEnabled(args[0], true); break;
    case 'disable': result = store.setEnabled(args[0], false); break;
    case 'add': result = store.create({ label: args[0] || 'Google account', ...(args[1] ? { id: args[1] } : {}) }); break;
    case 'switch': result = store.select(args[0]); break;
    case 'rename': result = new UnifiedAccountCatalog({ store }).rename(args[0], args[1]); break;
    case 'remove': result = store.remove(args[0]); break;
    case 'save': {
      const id = args[0] || store.read().activeId;
      store.assertIdle(id);
      const lease = store.lease(id);
      try {
        if (!(configuredRuntime() === 'agy' ? captureAgy(store, id) : store.captureNative(id))) throw new Error('Complete Google sign-in in the CLI and exit it before saving this account.');
        result = store.list().find(row => row.id === id);
      } finally { store.release(lease); }
      break;
    }
    case 'import': if (!args[0]) throw new Error('Choose an account ZIP to import.'); result = args.includes('--overwrite') ? store.importZip(args[0], { overwrite: true }) : new UnifiedAccountCatalog({ store }).importBackup(args[0]); break;
    case 'export': if (!args[0]) throw new Error('Choose a new ZIP file path to export.'); result = store.exportZip(args[0]); break;
    case 'migrate-antigravity': result = store.migrateAntigravity(
      args[0] || path.join(process.env.APPDATA || '', 'Antigravity', 'Profiles'),
      args[1] || fileURLToPath(new URL('../../aliases.json', import.meta.url)),
    ); break;
    default: throw new Error('Commands: list, add [label] [id], switch <id>, rename <id> <label>, save [id], remove <id>, import <zip> [--overwrite], export <new-zip>, migrate-antigravity [Profiles] [aliases.json].');
  }
  console.log(JSON.stringify(result));
} catch (error) { console.error(error.message); process.exitCode = 1; }
