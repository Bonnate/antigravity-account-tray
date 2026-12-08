import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore } from '../src/accounts.mjs';
import { UnifiedAccountCatalog } from '../src/unified-catalog.mjs';
import { GeminiCliSupervisor } from '../src/supervisor.mjs';
import { AGY_MODEL, CLAUDE_MODEL } from '../src/agy-model-policy.mjs';
import { accountUsage } from '../src/account-routing.mjs';

function fixture(t) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'shared-account-routing-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true }); });
  const desktopRoot = path.join(temp, 'desktop');
  const store = new AccountStore(path.join(temp, 'state'), undefined, { desktopRoot }); store.initialize();
  const catalog = new UnifiedAccountCatalog({ store, desktopRoot, aliasesFile: path.join(temp, 'aliases.json') });
  const supervisor = new GeminiCliSupervisor({ stateDir: store.stateDir });
  supervisor.accounts = store; supervisor.runtime = 'agy'; supervisor.model = AGY_MODEL;
  const ago = hours => new Date(Date.now() - hours * 3600000).toISOString();
  const add = (id, ideHours, cliHours, label = id) => {
    const row = store.create({ id, email: id + '@example.invalid', label, source: 'antigravity' });
    const cache = path.join(row.home, '.gemini', 'antigravity-cli'); mkdirSync(cache, { recursive: true });
    writeFileSync(path.join(cache, 'antigravity-oauth-token'), 'fixture only, never opened by routing');
    const directory = path.join(desktopRoot, 'Profiles', row.email); mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'last_used.txt'), ago(ideHours));
    writeFileSync(path.join(directory, 'token.json'), 'fixture only, never opened by routing');
    store.mutate(document => { document.accounts.find(account => account.id === id).lastUsedAt = ago(cliHours); });
    return row;
  };
  const oldest = add('oldest', 60, 48, 'Z old account');
  const ideRecent = add('ide-recent', 12, 96, 'B IDE recent');
  const cliRecent = add('cli-recent', 72, 6, 'A CLI recent');
  const active = add('active', 120, 144, '0 active IDE');
  writeFileSync(path.join(desktopRoot, 'active_profile.txt'), active.email);
  store.select(cliRecent.id);
  return { store, catalog, supervisor, desktopRoot, oldest, ideRecent, cliRecent, active };
}

test('IDE and CLI histories form one routing order and refresh in both directions without copying credentials', t => {
  const ctx = fixture(t);
  const order = () => ctx.catalog.snapshot().accounts.map(account => account.cliAccountId);
  assert.deepEqual(order(), ['oldest', 'ide-recent', 'cli-recent', 'active']);
  assert.deepEqual(ctx.supervisor.availableAccounts().map(account => account.id), order());
  assert.deepEqual(ctx.supervisor.listAccounts().filter(account => account.ready).map(account => account.id), order());
  const records = ctx.catalog.snapshot().accounts;
  assert.equal(records[1].lastUsedAt, records[1].ideLastUsedAt);
  assert.equal(records[2].lastUsedAt, records[2].cliLastUsedAt);
  const sidecar = path.join(ctx.desktopRoot, 'Profiles', ctx.oldest.email, 'last_used.txt');
  const oldSidecar = readFileSync(sidecar, 'utf8');
  ctx.store.touchUsed(ctx.oldest.id);
  assert.deepEqual(order(), ['ide-recent', 'cli-recent', 'oldest', 'active']);
  assert.equal(readFileSync(sidecar, 'utf8'), oldSidecar);
  const cliBefore = ctx.store.get(ctx.ideRecent.id).lastUsedAt;
  writeFileSync(path.join(ctx.desktopRoot, 'Profiles', ctx.ideRecent.email, 'last_used.txt'), new Date(Date.now() + 1000).toISOString());
  assert.deepEqual(order(), ['cli-recent', 'oldest', 'ide-recent', 'active']);
  assert.deepEqual(ctx.supervisor.availableAccounts([], CLAUDE_MODEL).map(account => account.id), order());
  assert.equal(ctx.store.get(ctx.ideRecent.id).lastUsedAt, cliBefore);
  assert.equal(readFileSync(path.join(ctx.desktopRoot, 'Profiles', ctx.oldest.email, 'token.json'), 'utf8'), 'fixture only, never opened by routing');
});

test('automatic initial routing and failover prefer shared least-recent use while explicit choices and exclusions are respected', t => {
  const { store, supervisor, oldest, ideRecent, cliRecent } = fixture(t);
  const before = store.get(cliRecent.id).lastUsedAt;
  store.select(cliRecent.id);
  assert.equal(store.get(cliRecent.id).lastUsedAt, before, 'selecting a default is not model usage');
  assert(store.get(cliRecent.id).lastSelectedAt);
  assert.equal(supervisor.chooseAccount(undefined, true).id, oldest.id);
  assert.equal(supervisor.chooseAccount(undefined, false).id, cliRecent.id);
  assert.equal(supervisor.chooseAccount(cliRecent.id, true).id, cliRecent.id);
  assert.equal(supervisor.availableAccounts([oldest.id])[0].id, ideRecent.id);
  supervisor.busyAccounts.add(oldest.id);
  assert.equal(supervisor.chooseAccount(undefined, true).id, ideRecent.id);
  supervisor.busyAccounts.clear();
  store.setEnabled(oldest.id, false);
  assert.equal(supervisor.chooseAccount(undefined, true, CLAUDE_MODEL).id, ideRecent.id);
  store.setEnabled(oldest.id, true);
  store.markQuota(oldest.id, { model: AGY_MODEL, source: 'agy_usage', quotaType: 'account_exhausted', retrySeconds: 120 });
  assert.equal(supervisor.chooseAccount(undefined, true).id, ideRecent.id);
  assert.equal(supervisor.chooseAccount(undefined, true, CLAUDE_MODEL).id, oldest.id);
});

test('shared usage compares actual timestamps across local and UTC formats, with unknown CLI history left empty', () => {
  const row = accountUsage({ lastUsedAt: '2026-10-02T08:00:00Z' }, { lastUsedAt: '2026-10-02T18:00:00+09:00', active: false });
  assert.equal(row.lastUsedAt, '2026-10-02T09:00:00.000Z');
  assert.equal(accountUsage({}).lastUsedAt, null);
});
