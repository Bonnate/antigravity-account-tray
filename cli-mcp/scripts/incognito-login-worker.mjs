import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, cpSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { agyCommand, createAgyEnvironment, ensureAgySettings, agyTokenFile, AGY_MODEL } from '../src/agy-runtime.mjs';
import { parseAgyQuota } from '../src/agy-quota.mjs';
import { normalizeOAuth, identityClaims } from '../src/oauth-profile.mjs';
import { protectProfile } from '../src/accounts.mjs';
import { UnifiedAccountCatalog } from '../src/unified-catalog.mjs';
import { credentialRedactor } from '../src/redact.mjs';

const SIDECAR_FILES = new Set(['credential.blob', 'profile.json', 'last_used.txt', 'keychain.txt', 'token.json', 'oauth_creds.json']);
const BOX_EDGE_RE = /^[\s│┃┆┇┊┋║┌┐└┘├┤┬┴┼─━═╭╮╰╯|]+|[\s│┃┆┇┊┋║┌┐└┘├┤┬┴┼─━═╭╮╰╯|]+$/g;

export function extractAuthCode(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  const urlMatch = /[?&]code=([^&\s#]+)/i.exec(text);
  if (urlMatch) {
    try { return decodeURIComponent(urlMatch[1]).trim(); } catch { return urlMatch[1].trim(); }
  }
  return text.split(/\r?\n/)[0].trim();
}

export function extractAuthUrl(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = lines[i].replace(BOX_EDGE_RE, '').trim();
    const match = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>]+/i.exec(cleaned);
    if (!match) continue;
    let url = match[0];
    // Rejoin URL segments wrapped across terminal rows inside TUI boxes.
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      const next = lines[j].replace(BOX_EDGE_RE, '').trim();
      if (!next) break;
      if (/^(?:waiting|or,|press|paste|enter|ctrl|esc|http:\/\/|https:\/\/)/i.test(next)) break;
      if (!/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/.test(next)) break;
      url += next;
    }
    return url;
  }
  return null;
}

export function extractVerificationUrl(text) {
  const str = String(text || '');
  if (!/verif|action is required|eligible|account|onboard|terms|tos/i.test(str)) return null;
  const match = /https:\/\/(?:accounts\.google\.com|myaccount\.google\.com|antigravity\.google|support\.google\.com)\/[^\s"'<>)]+/i.exec(str);
  return match ? match[0] : null;
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      return;
    } catch {}
  }
  try { process.kill(pid); } catch {}
}

function findIncognitoBrowser() {
  if (process.platform === 'darwin') {
    for (const directory of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      for (const [app, flag] of [['Google Chrome', '--incognito'], ['Microsoft Edge', '--inprivate']]) {
        const exe = path.join(directory, app + '.app', 'Contents', 'MacOS', app);
        if (existsSync(exe)) return { name: app, exe, args: [flag, '--new-window'] };
      }
    }
    return null;
  }
  if (process.platform !== 'win32') return null;
  const chromeCandidates = [
    path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const exe of chromeCandidates) {
    if (exe && existsSync(exe)) return { name: 'Chrome Incognito window', exe, args: ['--incognito', '--new-window'] };
  }
  const edgeCandidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  for (const exe of edgeCandidates) {
    if (exe && existsSync(exe)) return { name: 'Edge InPrivate window', exe, args: ['--inprivate', '--new-window'] };
  }
  return null;
}

function openIncognito(url) {
  const browser = findIncognitoBrowser();
  if (browser) {
    const p = spawn(browser.exe, [...browser.args, url], { detached: true, stdio: 'ignore', windowsHide: false });
    p.unref();
    return browser.name;
  }
  return '';
}

async function resolveUserInfoEmail(accessToken) {
  if (!accessToken || typeof accessToken !== 'string') return '';
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return '';
    const data = await res.json();
    return typeof data?.email === 'string' ? data.email.trim() : '';
  } catch {
    return '';
  }
}

export function saveDesktopProfile(desktopRoot, email, rawTokenObj) {
  if (!email || email === '.' || email === '..' || /[\\/:*?"<>|]/.test(email)) {
    throw new Error('Invalid email address for desktop profile directory.');
  }
  const profilesRoot = path.join(desktopRoot, 'Profiles');
  const userDataDir = path.join(desktopRoot, 'User');
  const targetDir = path.join(profilesRoot, email);
  const mac = process.platform === 'darwin';
  const credentialFile = path.join(targetDir, mac ? 'keychain.txt' : 'credential.blob');
  const existed = existsSync(credentialFile);
  mkdirSync(targetDir, { recursive: true });
  if (!existed && existsSync(userDataDir)) {
    for (const entry of readdirSync(userDataDir, { withFileTypes: true })) {
      if (SIDECAR_FILES.has(entry.name)) continue;
      try {
        cpSync(path.join(userDataDir, entry.name), path.join(targetDir, entry.name), { recursive: true, force: true });
      } catch {}
    }
  }
  const tok = rawTokenObj?.token || rawTokenObj || {};
  const expiresIn = Number.isFinite(Number(tok.expires_in)) && Number(tok.expires_in) > 0 ? Math.round(Number(tok.expires_in)) : 3599;
  const desktopPayload = {
    token: {
      access_token: String(tok.access_token || ''),
      token_type: String(tok.token_type || 'Bearer'),
      refresh_token: String(tok.refresh_token || ''),
      expiry: String(tok.expiry || new Date(Date.now() + expiresIn * 1000).toISOString()),
      expires_in: expiresIn,
    },
    auth_method: String(rawTokenObj?.auth_method || 'consumer'),
    id_token_email: email,
    writer_id: String(rawTokenObj?.writer_id || randomBytes(32).toString('base64url')),
  };
  // Antigravity 2.0 on Windows stores plain UTF-8 JSON (no go-keyring-base64: prefix, no bulky id_token).
  const value = JSON.stringify(desktopPayload);
  const temporary = credentialFile + '.' + randomBytes(12).toString('hex') + '.tmp';
  writeFileSync(temporary, mac ? value + '\n' : protectProfile(value), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, credentialFile);
  writeFileSync(path.join(targetDir, 'last_used.txt'), new Date().toISOString(), 'utf8');
  return { existed, targetDir };
}

export async function completeIncognitoSave({
  rawTokenObj,
  usagePayload = null,
  subscription = '',
  catalog = new UnifiedAccountCatalog(),
  desktopRoot = catalog.desktopRoot,
} = {}) {
  const token = rawTokenObj?.token || rawTokenObj || {};
  const idToken = token.id_token || rawTokenObj?.id_token || '';
  const claims = identityClaims(idToken);
  let email = String(claims.email || rawTokenObj?.id_token_email || token.id_token_email || rawTokenObj?.email || '').trim();
  if (!email) email = await resolveUserInfoEmail(token.access_token);
  if (!email) throw new Error('Could not determine the account email from the login token.');

  const enrichedRaw = {
    ...rawTokenObj,
    auth_method: rawTokenObj?.auth_method || 'consumer',
    id_token_email: email,
  };
  const profile = normalizeOAuth(enrichedRaw, {
    source: 'antigravity',
    email,
    ...(claims.aud ? { clientId: claims.aud } : {}),
  });

  // 1. Save Antigravity Desktop IDE profile
  const { existed } = saveDesktopProfile(desktopRoot, email, enrichedRaw);

  // 2. Save or update CLI vault account (works even if previously archived)
  const store = catalog.store;
  const activeRows = store.list({ runtime: 'agy', desktopRoot });
  const existingCli = activeRows.find(row => row.email && row.email.toLowerCase() === email.toLowerCase());
  let cliId;
  if (existingCli) {
    store.assertIdle(existingCli.id);
    store.saveCredential(existingCli.id, profile);
    store.resetProviderStatus(existingCli.id);
    cliId = existingCli.id;
  } else {
    const created = store.create({ label: email, email, source: 'antigravity' });
    store.saveCredential(created.id, profile);
    cliId = created.id;
  }

  // 3. Record live quota if /usage succeeded
  let quota = null;
  if (usagePayload) {
    try {
      quota = parseAgyQuota(usagePayload, { model: AGY_MODEL });
      store.recordQuota(cliId, quota);
    } catch {}
  }

  // 4. Save subscription if specified
  const cleanPlan = String(subscription || '').trim();
  if (cleanPlan) {
    catalog.setSubscription(email, cleanPlan);
  }

  return {
    email,
    cliAccountId: cliId,
    existed,
    subscription: cleanPlan,
    quota: quota ? {
      status: quota.status,
      buckets: quota.buckets.map(b => ({ id: b.id, remainingPercent: b.remainingPercent, resetAt: b.resetAt })),
    } : null,
  };
}

async function probeUsageInTempHome(executable, tempHome) {
  const env = createAgyEnvironment(tempHome);
  env.NO_BROWSER = 'true';
  return await new Promise(resolve => {
    const child = spawn(executable.command, [...executable.prefix, '--output-format', 'json', '--print', '/usage'], {
      cwd: tempHome, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { killTree(child.pid); }, 25000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('close', code => {
      clearTimeout(timer);
      let payload = null;
      if (stdout.trim()) { try { payload = JSON.parse(stdout.trim()); } catch {} }
      resolve({ code, payload, stderr });
    });
  });
}

async function runInteractive() {
  if (process.platform === 'darwin') process.umask(0o077);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Incognito sign-in must be run in an interactive terminal.');
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
  const tempHome = opt('--temp-home') || mkdtempSync(path.join(os.tmpdir(), 'agy-incognito-'));
  const cleanupTemp = !opt('--temp-home');
  const executable = agyCommand();
  let child = null;

  try {
    ensureAgySettings(tempHome);
    const env = createAgyEnvironment(tempHome);
    delete env.NO_BROWSER;

    console.log('==================================================================');
    console.log('  Add a new Antigravity & CLI account (incognito sign-in)');
    console.log('==================================================================');
    console.log('1. When the sign-in link appears, open it in a Chrome Incognito window.');
    console.log('2. Sign in with the new Google account there, copy the authorization code from the final page,');
    console.log('   paste it into this window and press Enter. (No 60-second limit.)');
    console.log('3. For a first-time Antigravity account, a Terms of Service (ToS) or identity check');
    console.log('   may follow. When it is done, type /exit at the prompt.');
    console.log('==================================================================\n');

    child = spawn(executable.command, [...executable.prefix, '--model', AGY_MODEL, '--effort', 'high'], {
      cwd: tempHome,
      env,
      stdio: 'inherit',
      windowsHide: false,
    });

    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve());
    });
    child = null;

    const tokenFile = agyTokenFile(tempHome);
    if (!existsSync(tokenFile)) {
      console.error('\n[Cancelled] No saved login token. Complete the sign-in, then quit with /exit.');
      process.exitCode = 1;
      return;
    }

    const rawTokenObj = JSON.parse(readFileSync(tokenFile, 'utf8').replace(/^\uFEFF/, ''));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let usagePayload = null;

    try {
      console.log('\n[1/3] Checking the new account activation and live remaining quota (/usage)...');
      for (let attempt = 1; attempt <= 3; attempt++) {
        const probe = await probeUsageInTempHome(executable, tempHome);
        if (probe.code === 0 && probe.payload?.status === 'SUCCESS') {
          usagePayload = probe.payload;
          console.log('      Live remaining quota retrieved.');
          break;
        }
        const combined = `${probe.stderr || ''}\n${JSON.stringify(probe.payload || '')}`;
        const verifyUrl = extractVerificationUrl(combined);
        if (verifyUrl) {
          console.log('\n[Verification required] This is a first-time Antigravity account, so identity/account verification is needed.');
          console.log(`Verification link: ${verifyUrl}`);
          const browserName = openIncognito(verifyUrl);
          if (browserName) console.log(`→ Opened the verification page in ${browserName}. Complete it in the Incognito window you just signed in with.`);
          const ans = (await rl.question('Press Enter when verification is done (check again), or type S to do it later: ')).trim().toLowerCase();
          if (ans === 's') break;
        } else {
          const redact = credentialRedactor(null);
          const brief = redact(probe.stderr || '').trim().split(/\r?\n/).slice(-3).join(' ');
          console.log(`[Info] Skipping the immediate usage check${brief ? `: ${brief.slice(0, 200)}` : '.'}`);
          console.log('       (For a first-time account, switch to it in the Antigravity app and complete the terms/verification once.)');
          break;
        }
      }

      console.log('\n[2/3] Choose a subscription plan:');
      console.log('      1) Pro   2) Jio   3) None   (or type a plan name)');
      const planInput = (await rl.question('Plan [default: Pro]: ')).trim();
      let subscription = 'Pro';
      if (planInput === '1' || planInput.toLowerCase() === 'pro' || planInput === '') subscription = 'Pro';
      else if (planInput === '2' || planInput.toLowerCase() === 'jio') subscription = 'Jio';
      else if (planInput === '3' || planInput.toLowerCase() === 'none' || planInput === '\uc5c6\uc74c') subscription = ''; // escaped: "none" typed in Korean
      else subscription = planInput;

      console.log('\n[3/3] Saving to the Antigravity IDE profile and the CLI vault...');
      const saved = await completeIncognitoSave({ rawTokenObj, usagePayload, subscription });

      console.log('\n==================================================================');
      console.log(`  Registered: ${saved.email}${saved.subscription ? ` [${saved.subscription}]` : ''}`);
      console.log(`  Status: ${saved.existed ? 'Login token of an existing account updated' : 'Newly registered in Antigravity IDE + CLI'}`);
      if (saved.quota?.buckets?.length) {
        const w = saved.quota.buckets.find(b => b.id === 'gemini-weekly')?.remainingPercent;
        const h = saved.quota.buckets.find(b => b.id === 'gemini-5h')?.remainingPercent;
        console.log(`  Live remaining quota: weekly ${w ?? '?'}% · 5h ${h ?? '?'}%`);
      }
      console.log('==================================================================');
    } finally {
      rl.close();
    }
  } catch (error) {
    const redact = credentialRedactor(null);
    console.error('\n[Error]', redact(error?.message || 'An error occurred while registering the new account.'));
    process.exitCode = 1;
  } finally {
    if (child?.pid) killTree(child.pid);
    if (cleanupTemp) {
      try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  await runInteractive();
}
