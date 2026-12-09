// One-line and per-account view of the CLI account pool, from the rows of gemini_accounts.
// Used by the imagen command; the tray computes the same states from its snapshot.
import fs from 'node:fs';
import path from 'node:path';

const FIVE_HOUR = 'gemini-5h';
const WEEKLY = 'gemini-weekly';

function percent(quota, bucketId) {
  const value = quota?.buckets?.find(bucket => bucket.id === bucketId)?.remainingPercent;
  return Number.isFinite(value) ? Math.round(value) : null;
}

// The image model's quota is separate from the 5h/weekly limits and only shows up as a 429 inside a job,
// so imagen records it here (account id -> reset time) for the CLI and the tray to read.
const quotaFile = stateDir => path.join(stateDir, 'imagen-quota.json');
export function readImageQuota(stateDir, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(quotaFile(stateDir), 'utf8'));
    return Object.fromEntries(Object.entries(raw).filter(([, resetAt]) => Date.parse(resetAt) > now));
  } catch { return {}; }
}
export function markImageQuota(stateDir, accountId, resetAt, now = Date.now()) {
  if (!accountId) return;
  if (!Number.isFinite(Date.parse(resetAt))) resetAt = new Date(now + 3600e3).toISOString();
  const current = readImageQuota(stateDir, now);
  current[accountId] = resetAt;
  try { fs.writeFileSync(quotaFile(stateDir), JSON.stringify(current)); } catch {}
}

export function accountState(account, now = Date.now(), imageQuota = {}) {
  if (account.enabled === false) return 'off';
  if (account.ready === false || account.providerUnsupported) return 'login';
  const until = account.cooldownUntil ? Date.parse(account.cooldownUntil) : NaN;
  if (Number.isFinite(until) && until > now) return 'cooling';
  if (Date.parse(imageQuota[account.id]) > now) return 'imageQuota';
  if (account.inUse) return 'busy';
  if (account.available === false) return 'unavailable';
  return 'ready';
}

export function summarizePool(accounts = [], now = Date.now(), imageQuota = {}) {
  const rows = accounts.map(account => ({
    id: account.id,
    label: account.label || account.email || account.id,
    state: accountState(account, now, imageQuota),
    imageQuotaResetAt: imageQuota[account.id] && Date.parse(imageQuota[account.id]) > now ? imageQuota[account.id] : null,
    cooldownMinutes: account.cooldownUntil && Date.parse(account.cooldownUntil) > now ? Math.ceil((Date.parse(account.cooldownUntil) - now) / 60000) : 0,
    fiveHour: percent(account.quota, FIVE_HOUR),
    weekly: percent(account.quota, WEEKLY),
  }));
  const count = state => rows.filter(row => row.state === state).length;
  const usable = rows.filter(row => row.state === 'ready' || row.state === 'busy');
  const lows = usable.map(row => row.fiveHour).filter(value => value !== null);
  return {
    total: rows.length, ready: count('ready'), busy: count('busy'), cooling: count('cooling'),
    imageQuota: count('imageQuota'), off: count('off'), login: count('login'), unavailable: count('unavailable'),
    lowestFiveHour: lows.length ? Math.min(...lows) : null,
    // No account can ever take a job until the user acts (all off or signed out).
    blocked: rows.length === 0 || rows.every(row => row.state === 'off' || row.state === 'login'),
    // Every account that could work is out of image-model quota: nothing to try before the earliest reset.
    imageExhaustedUntil: (() => {
      const live = rows.filter(row => row.state !== 'off' && row.state !== 'login');
      if (!live.length || !live.every(row => row.state === 'imageQuota')) return null;
      return live.map(row => row.imageQuotaResetAt).sort()[0];
    })(),
    rows,
  };
}

export function describePool(summary) {
  if (!summary.total) return 'pool: no accounts';
  const parts = [`${summary.ready} ready`];
  if (summary.busy) parts.push(`${summary.busy} busy`);
  if (summary.cooling) parts.push(`${summary.cooling} cooling down`);
  if (summary.imageQuota) parts.push(`${summary.imageQuota} out of image quota`);
  if (summary.off) parts.push(`${summary.off} off`);
  if (summary.login) parts.push(`${summary.login} need sign-in`);
  if (summary.unavailable) parts.push(`${summary.unavailable} unavailable`);
  const low = summary.lowestFiveHour === null ? '' : `, lowest 5h limit left ${summary.lowestFiveHour}%`;
  return `pool: ${parts.join(', ')} of ${summary.total}${low}`;
}
