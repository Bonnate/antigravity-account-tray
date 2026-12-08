// Read-only Google authentication / Code Assist probe. No prompt, model generation,
// worker dispatch, project onboarding, or account switch is performed.
import { AccountStore } from '../src/accounts.mjs';
import { resolveCliHome, stateRoot, createGoogleLoginEnvironment } from '../src/google-login.mjs';
import { importedAccessToken, GEMINI_OAUTH_CLIENT_ID } from '../src/oauth-profile.mjs';
import { initializeImportedOAuth } from '../src/native-oauth.mjs';
import { resolveGeminiCli } from '../src/supervisor.mjs';

const store = new AccountStore(stateRoot(), resolveCliHome(stateRoot()));
const id = process.argv[2] || store.read().activeId;
let lease;
try {
  const row = store.get(id);
  lease = store.lease(id);
  const existing = store.credential(id);
  if (!existing || existing.clientId === GEMINI_OAUTH_CLIENT_ID) throw new Error('Choose an imported Antigravity account for this compatibility probe.');
  const profile = await importedAccessToken(existing);
  store.saveCredential(id, profile);
  const cleanEnvironment = createGoogleLoginEnvironment(row.home);
  for (const key of Object.keys(process.env)) if (!(key in cleanEnvironment)) delete process.env[key];
  Object.assign(process.env, cleanEnvironment);
  const client = await initializeImportedOAuth(resolveGeminiCli(), profile);
  const info = await client.getTokenInfo(profile.credentials.access_token);
  const response = await client.request({
    url: 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', method: 'POST',
    data: { metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }, timeout: 15000,
  });
  console.log(JSON.stringify({ accountId: id, oauthRefreshSupported: true, nativeCliOAuthConnected: true,
    issuingClientMatches: info.aud === profile.clientId, codeAssistHttpStatus: response.status,
    hasAccountTier: Boolean(response.data.currentTier), hasProject: Boolean(response.data.cloudaicompanionProject), modelRequestPerformed: false }));
} catch (error) {
  console.log(JSON.stringify({ accountId: id, ok: false, httpStatus: error?.response?.status || null,
    error: 'Imported account authentication or Code Assist access could not be verified. Use this account’s Gemini CLI login menu if required.', modelRequestPerformed: false }));
  process.exitCode = 1;
} finally { if (lease) store.release(lease); }
