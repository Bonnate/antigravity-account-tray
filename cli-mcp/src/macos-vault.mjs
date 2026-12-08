import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';

const security = '/usr/bin/security';
const service = 'com.antigravity.account-tray.cli-vault';
const account = userInfo().username;
const identity = ['-a', account, '-s', service];
const header = Buffer.from('AGY1');
let cachedKey;

function readKey() {
  const result = spawnSync(security, ['find-generic-password', ...identity, '-w'], { encoding: 'utf8', timeout: 5000 });
  const value = result.stdout?.trim();
  return result.status === 0 && /^[a-f0-9]{64}$/.test(value) ? Buffer.from(value, 'hex') : null;
}

function key(create) {
  if (cachedKey) return cachedKey;
  cachedKey = readKey();
  if (!cachedKey && create) {
    const secret = randomBytes(32).toString('hex');
    // Feed the new key through stdin so it never appears in process arguments.
    const command = ['add-generic-password', '-a', JSON.stringify(account), '-s', service, '-T', security, '-w', secret].join(' ');
    spawnSync(security, ['-i'], { input: command + '\n', encoding: 'utf8', timeout: 5000 });
    cachedKey = readKey();
  }
  if (!cachedKey) throw new Error('The macOS CLI vault key is unavailable. Open the tray in the logged-in desktop session with the login keychain unlocked.');
  return cachedKey;
}

export function protectMacProfile(data) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(true), iv);
  cipher.setAAD(header);
  const contents = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), contents]);
}

export function unprotectMacProfile(data) {
  if (data.length < 32 || !data.subarray(0, 4).equals(header)) throw new Error('This credential does not belong to a macOS CLI vault.');
  const decipher = createDecipheriv('aes-256-gcm', key(false), data.subarray(4, 16));
  decipher.setAAD(header);
  decipher.setAuthTag(data.subarray(16, 32));
  return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
}
