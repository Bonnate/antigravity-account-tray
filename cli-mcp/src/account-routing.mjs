import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export function usageTime(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : 0;
}
function normalizedTime(value) { const time = usageTime(value); return time ? new Date(time).toISOString() : null; }
export function readDesktopUsage(desktopRoot) {
  const activeFile = path.join(desktopRoot, 'active_profile.txt');
  const activeProfile = existsSync(activeFile) ? readFileSync(activeFile, 'utf8').replace(/^\uFEFF/, '').trim() : '';
  const profilesRoot = path.join(desktopRoot, 'Profiles');
  const profiles = !existsSync(profilesRoot) ? [] : readdirSync(profilesRoot, { withFileTypes: true })
    .filter(item => item.isDirectory() && !item.isSymbolicLink()).map(item => {
      const directory = path.join(profilesRoot, item.name);
      const sidecar = path.join(directory, 'last_used.txt');
      let lastUsedAt = existsSync(sidecar) ? normalizedTime(readFileSync(sidecar, 'utf8').replace(/^\uFEFF/, '').trim()) : null;
      // Preserve the tray's legacy history fallback without opening credentials.
      if (!lastUsedAt) {
        const credential = path.join(directory, 'credential.blob');
        try { lastUsedAt = statSync(existsSync(credential) ? credential : directory).mtime.toISOString(); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return { name: item.name, email: item.name.includes('@') ? item.name : '', lastUsedAt,
        active: item.name === activeProfile,
        hasCredential: ['credential.blob', 'token.json', 'keychain.txt'].some(name => existsSync(path.join(directory, name))) };
    });
  return { activeProfile, profiles, byEmail: new Map(profiles.filter(profile => profile.email).map(profile => [profile.email.toLowerCase(), profile])) };
}
export function accountUsage(account, desktopProfile) {
  const cliLastUsedAt = normalizedTime(account.cliLastUsedAt ?? account.lastUsedAt);
  const ideLastUsedAt = desktopProfile?.lastUsedAt || null;
  const latest = Math.max(usageTime(cliLastUsedAt), usageTime(ideLastUsedAt));
  return { cliLastUsedAt, ideLastUsedAt, lastUsedAt: latest ? new Date(latest).toISOString() : null,
    ideActive: Boolean(desktopProfile?.active), routingInUse: Boolean(desktopProfile?.active || account.inUse) };
}
export function compareAccountRouting(a, b) {
  const key = account => String(account.email || account.key || account.id || '').toLowerCase();
  return Number(Boolean(a.routingInUse)) - Number(Boolean(b.routingInUse))
    || usageTime(a.lastUsedAt) - usageTime(b.lastUsedAt) || key(a).localeCompare(key(b));
}
