import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { GeminiCliSupervisor, resolveGeminiCli } from "../src/supervisor.mjs";
import { createGoogleLoginEnvironment, ensureGoogleLoginSettings } from "../src/google-login.mjs";
import { GEMINI_MODEL } from "../src/model-policy.mjs";
import { agyCommand, createAgyEnvironment, ensureAgySettings, captureAgy } from '../src/agy-runtime.mjs';

const supervisor = new GeminiCliSupervisor();
if (process.platform === 'darwin') process.umask(0o077);
const nativeAgy = supervisor.runtime === 'agy';
let executable;
try { executable = nativeAgy ? agyCommand() : { command: process.execPath, prefix: [resolveGeminiCli()], version: 'legacy' }; }
catch (error) { console.error(error.message); process.exit(1); }
const cli = nativeAgy ? executable.command : resolveGeminiCli();
if (!cli || !existsSync(cli)) {
  console.error("CLI is not installed. Run scripts/install-agy.ps1.");
  process.exit(1);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Google login requires an interactive terminal. Run npm run login in a terminal or scripts/login.ps1 in a PowerShell window.");
  process.exit(1);
}
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const store = supervisor.accounts;
store.initialize();
let account;
let lease;
try {
  account = args.includes('--new') ? store.create({ label: option('--label') || 'Google account' }) : store.get(option('--account') || store.read().activeId);
  store.assertIdle(account.id);
  lease = store.lease(account.id);
  if (nativeAgy) ensureAgySettings(account.home);
  else {
    if (store.credential(account.id)?.clientId?.startsWith('681255809395-')) store.materializeNative(account.id);
    ensureGoogleLoginSettings(account.home);
  }
} catch (error) { if (lease) store.release(lease); console.error(error.message); process.exit(1); }
console.log(`Sign in with Google in the official ${nativeAgy ? 'Antigravity' : 'Gemini'} CLI and finish the browser sign-in.`);
console.log(nativeAgy ? 'Open the displayed authorization URL if the browser does not open. After sign-in, use /exit to close the CLI.' : 'Use /auth to choose an account and /quit to close the CLI.');
console.log(`Account: ${account.label} (${account.id})`);
console.log(`Gemini CLI home: ${account.home}`);
const env = nativeAgy ? createAgyEnvironment(account.home) : createGoogleLoginEnvironment(account.home);
delete env.NO_BROWSER;
const child = spawn(executable.command, nativeAgy ? [...executable.prefix, '--model', supervisor.model, '--effort', 'high'] : [cli, "--model", GEMINI_MODEL, "--skip-trust"], {
  cwd: process.cwd(), env, stdio: "inherit", windowsHide: false,
});
store.setLeaseChild(lease, child.pid);
child.on("error", () => { console.error('Could not start Gemini CLI.'); process.exitCode = 1; });
child.on("close", (code) => {
  try {
    if (nativeAgy ? captureAgy(store, account.id) : store.captureNative(account.id)) {
      store.resetProviderStatus(account.id);
      const saved = store.list().find(row => row.id === account.id);
      const existing = args.includes('--new') && saved.email ? store.list().find(row => row.id !== account.id && row.email.toLowerCase() === saved.email.toLowerCase()) : null;
      if (existing) {
        store.assertIdle(existing.id);
        store.saveCredential(existing.id, store.credential(account.id));
        store.release(lease);
        store.remove(account.id);
        store.select(existing.id);
        console.log('Existing Google account login updated securely; duplicate profile archived.');
      } else { store.select(account.id); console.log('Google account saved securely.'); }
    }
    else console.log('No new login credentials were saved.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { store.release(lease); }
  process.exitCode ||= code ?? 1;
});
