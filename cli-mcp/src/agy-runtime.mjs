import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createGoogleLoginEnvironment } from './google-login.mjs';
import { importedAccessToken, refreshImportedOAuth, normalizeOAuth, identityClaims, GEMINI_OAUTH_CLIENT_ID } from './oauth-profile.mjs';
import { credentialRedactor } from './redact.mjs';
import { agyQuotaFamily, AGY_MODEL, resolveAgyModel, configuredAgyModels } from './agy-model-policy.mjs';

export { AGY_MODEL } from './agy-model-policy.mjs';
export const AGY_VERSION = '1.2.14';
export function configuredRuntime() {
  const runtime = process.env.GEMINI_SUPERVISOR_RUNTIME || (process.env.GEMINI_SUPERVISOR_CLI_JS ? 'gemini' : 'agy');
  if (!['agy', 'gemini'].includes(runtime)) throw new Error('GEMINI_SUPERVISOR_RUNTIME must be agy or gemini.');
  return runtime;
}
export function resolveAgyCli() {
  if (process.env.GEMINI_SUPERVISOR_AGY_EXE) return path.resolve(process.env.GEMINI_SUPERVISOR_AGY_EXE);
  if (process.platform === 'darwin') {
    const local = fileURLToPath(new URL('../.runtime/agy/agy', import.meta.url));
    return existsSync(local) ? local : null;
  }
  const local = fileURLToPath(new URL('../.runtime/agy/agy.exe', import.meta.url));
  if (existsSync(local)) return local;
  const installed = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  return existsSync(installed) ? installed : null;
}
export function agyTokenFile(home) { return path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'); }
export function agyCommand() {
  if (process.env.GEMINI_SUPERVISOR_AGY_TEST_JS) return { command: process.execPath, prefix: [process.env.GEMINI_SUPERVISOR_AGY_TEST_JS], version: 'fixture' };
  const mac = process.platform === 'darwin';
  if (mac && process.arch !== 'arm64') throw new Error('The pinned macOS AGY runtime requires Apple silicon and native ARM64 Node.js.');
  const installer = mac ? 'macos/install-startup.sh' : 'scripts/install-agy.ps1';
  const command = resolveAgyCli();
  if (!command) throw new Error(`Antigravity CLI is not installed. Run ${installer}.`);
  const version = spawnSync(command, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (version.status !== 0 || version.stdout?.trim() !== AGY_VERSION) throw new Error(`AGY ${AGY_VERSION} is required for the verified isolated credential storage. Run ${installer}.`);
  const releaseFile = mac ? 'agy-release-macos-arm64.json' : 'agy-release.json';
  const release = JSON.parse(readFileSync(new URL(`../resources/${releaseFile}`, import.meta.url), 'utf8'));
  if (createHash('sha512').update(readFileSync(command)).digest('hex') !== release.sha512) throw new Error('AGY executable checksum does not match the verified official release.');
  return { command, prefix: [], version: AGY_VERSION };
}
function atomic(file, data) { mkdirSync(path.dirname(file), { recursive: true }); const temp = `${file}.${randomUUID()}.tmp`; writeFileSync(temp, data, { mode: 0o600 }); renameSync(temp, file); }
export function createAgyEnvironment(home, inherited = process.env) {
  const env = createGoogleLoginEnvironment(home, inherited);
  for (const key of Object.keys(env)) if (/^(?:AGY_ADC_AUTH|AGY_LLM_GATEWAY_|ANTIGRAVITY_(?:LS_|CSRF_TOKEN|PROJECT_ID|EXECUTABLE_DATA_DIR)|JETSKI_OAUTH_TOKEN|GOOGLE_CREDENTIALS)/i.test(key)) delete env[key];
  Object.assign(env, {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    // The native remote-session storage path avoids reading/writing the user's
    // Windows keyring. Verified against agy 1.2.14, not a CLI profile-selector API.
    SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2', SSH_CLIENT: '127.0.0.1 1 2', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  });
  return env;
}
export function ensureAgySettings(home, model = AGY_MODEL) {
  model = resolveAgyModel(model);
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const existing = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  if (existing.modelProvider) throw new Error('This AGY profile selects another provider. Account login requires the default provider.');
  atomic(file, JSON.stringify({ ...existing, initialSetupDone: true, model, effort: 'high' }, null, 2));
}
export function assertAgyProjectSettings(cwd) {
  const file = path.join(cwd, '.gemini', 'antigravity-cli', 'settings.json');
  if (!existsSync(file)) return;
  const settings = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (settings.modelProvider) throw new Error('This project selects another AGY provider. Remove the modelProvider override to use Google account login.');
}
export function createAgyArgs({ prompt, approvalMode, sessionId, logFile, model = AGY_MODEL }) {
  const args = ['--prompt', prompt, '--output-format', 'stream-json', '--model', resolveAgyModel(model)];
  // Gemini model ids already carry the effort level and agy rejects the flag for them.
  if (agyQuotaFamily(model) !== 'gemini') args.push('--effort', 'high');
  if (logFile) args.push('--log-file', logFile);
  if (sessionId) args.push('--conversation', sessionId);
  if (approvalMode === 'yolo') args.push('--dangerously-skip-permissions', '--disable-slash-commands');
  else if (approvalMode === 'plan' || approvalMode === 'auto_edit') args.push('--mode', approvalMode === 'plan' ? 'plan' : 'accept-edits');
  else args.push('--disable-slash-commands');
  return args;
}
export async function prepareAgy(store, id, home, model = AGY_MODEL) {
  model = resolveAgyModel(model);
  const lease = store.lease(id);
  try {
    const row = store.get(id); home ||= row.home;
    const relative = path.relative(path.join(store.stateDir, 'jobs'), home);
    if (home !== row.home && (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !/^[a-f0-9-]{36}[\\/]session-home$/.test(relative))) throw new Error('Invalid AGY job session home.');
    const credential = store.credential(id);
    if (!credential || credential.clientId === GEMINI_OAUTH_CLIENT_ID) throw new Error('Antigravity CLI account login is required. Add a new account with npm run login -- --new.');
    const profile = credential.credentials.expiry_date < Date.now() + 15 * 60 * 1000
      ? await refreshImportedOAuth(credential) : await importedAccessToken(credential);
    store.saveCredential(id, profile);
    ensureAgySettings(home, model);
    atomic(agyTokenFile(home), JSON.stringify({ auth_method: 'consumer', token: {
      access_token: profile.credentials.access_token, refresh_token: profile.credentials.refresh_token,
      token_type: profile.credentials.token_type || 'Bearer', expiry: new Date(profile.credentials.expiry_date).toISOString(),
    }, id_token: profile.credentials.id_token }));
    return { ...lease, home, env: createAgyEnvironment(home), profile, imported: true, runtime: 'agy' };
  } catch (error) { store.release(lease); throw error; }
}
export function captureAgy(store, id, home = store.get(id).home) {
  const file = agyTokenFile(home);
  if (!existsSync(file)) return false;
  const existing = store.credential(id);
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('Invalid native AGY login cache. No credential contents were logged.'); }
  const clientId = identityClaims(raw.id_token || raw.token?.id_token || '').aud
    || (existing?.clientId !== GEMINI_OAUTH_CLIENT_ID ? existing?.clientId : undefined);
  const profile = normalizeOAuth(raw, { source: 'antigravity', email: existing?.email || store.get(id).email, ...(clientId ? { clientId } : {}) });
  if (existing?.clientSecret && profile.clientId === existing.clientId) profile.clientSecret = existing.clientSecret;
  store.saveCredential(id, profile); unlinkSync(file); return true;
}
export function finishAgy(store, lease) {
  try { captureAgy(store, lease.id, lease.home); }
  finally { store.release(lease); }
}
export async function agyModels(store, accountId, model = AGY_MODEL) {
  model = resolveAgyModel(model);
  const executable = agyCommand();
  const lease = await prepareAgy(store, accountId);
  try {
    const result = spawnSync(executable.command, [...executable.prefix, 'models'], { env: lease.env, cwd: lease.home, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(credentialRedactor(lease.profile)(result.stderr || result.error?.message || 'AGY model catalog request failed.'));
    const models = result.stdout.trim().split(/\r?\n/).map(line => { const [model, ...label] = line.split(/\t+/); return { model: model.trim(), label: label.join(' ').trim() }; });
    return { runtime: 'agy', defaultModel: model, defaultThinkingLevel: 'HIGH', configuredModels: configuredAgyModels(), availableModels: models, accountId, verification: 'live authenticated official agy models response' };
  } finally { finishAgy(store, lease); }
}

export function normalizeCliEvent(event) {
  if (!event.event) return event;
  if (event.event === 'init') return { type: 'init', session_id: event.conversation_id || event.init?.conversation_id, cwd: event.init?.cwd, actualModel: event.init?.model };
  if (event.event === 'result') {
    const value = event.result || {};
    let error = value.status === 'SUCCESS' ? null : typeof value.error === 'object' ? value.error : { type: value.status, message: value.error || `AGY result ${value.status}` };
    if (value.status === 'SUCCESS' && Array.isArray(value.denied_actions) && value.denied_actions.length) {
      error = { type: 'PERMISSION_DENIED', message: 'AGY denied tool permissions in headless mode. Inspect gemini_output; the requested work is incomplete.' };
    } else if (value.status === 'SUCCESS' && (typeof value.response !== 'string' || !value.response.trim())) {
      error = { type: 'EMPTY_RESPONSE', message: 'AGY returned an empty final response. Inspect gemini_output before continuing.' };
    }
    return { type: 'result', session_id: value.conversation_id, status: value.status === 'SUCCESS' && !error ? 'success' : 'error', response: value.response, usage: value.usage, error };
  }
  if (event.event === 'step_update') {
    const step = event.step_update || {};
    if (step.step_type === 'agent_response') return { type: 'message', role: 'assistant', content: step.text_delta || '', session_id: step.conversation_id, state: step.state, usage: step.usage };
    if (step.step_type === 'error_message') return { type: 'provider_error', error: step.error || step.error_message || step.text_delta || step.text || null, session_id: step.conversation_id };
    // Native tool steps use operation-specific types (view_file, run_command,
    // etc.), not a single universal "tool" event. Conservatively treat unknown
    // step types as actions before considering a retry without a session ID.
    if (step.step_type && !['user_input', 'planner_response', 'system_message'].includes(step.step_type)) return { type: 'tool_use', tool_name: step.tool_name || step.step_type, session_id: step.conversation_id };
  }
  if (event.event === 'error') return { type: 'provider_error', error: event.error || event.message || null };
  return { type: event.event };
}
