import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GEMINI_OAUTH_CLIENT_ID = '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com';
const ANTIGRAVITY_CLIENTS = new Set([
  '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
  '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com',
]);

function parseJson(text) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '').trim()); }
  catch { throw new Error('Invalid OAuth credential JSON. No credential contents were logged.'); }
}

export function identityClaims(idToken) {
  try { return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')); }
  catch { return {}; }
}

export function normalizeOAuth(raw, { source = 'gemini', email = '', clientId } = {}) {
  let value = raw;
  if (typeof value === 'string') {
    value = value.replace(/^\uFEFF/, '').trim();
    if (value.startsWith('go-keyring-base64:')) value = Buffer.from(value.slice(18), 'base64').toString('utf8');
    value = parseJson(value);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid OAuth credential object.');
  if (['antigravity', 'antigravity-account-tray'].includes(value.source_app)) source = 'antigravity';
  const token = value.token || value;
  if (!token || typeof token !== 'object') throw new Error('Invalid OAuth token container.');
  const idToken = token.id_token || value.id_token || token.idToken || value.idToken;
  const claims = identityClaims(idToken || '');
  const access = token.access_token;
  const refresh = token.refresh_token;
  if ((!access || typeof access !== 'string') && (!refresh || typeof refresh !== 'string')) throw new Error('The profile has no access or refresh token.');
  let expiry = token.expiry_date ?? token.expiry ?? token.expires_at;
  if (typeof expiry === 'string' && !/^\d+(\.\d+)?$/.test(expiry)) expiry = Date.parse(expiry);
  else expiry = Number(expiry);
  if (Number.isFinite(expiry) && expiry > 0 && expiry < 1e11) expiry *= 1000;
  const issuer = clientId || value.oauth_client?.client_id || value.client_id || token.client_id || claims.aud
    || (source === 'gemini' ? GEMINI_OAUTH_CLIENT_ID : null);
  if (issuer !== GEMINI_OAUTH_CLIENT_ID && !ANTIGRAVITY_CLIENTS.has(issuer) && !(issuer === null && source === 'antigravity')) throw new Error('Unknown OAuth issuing app. Sign in with Gemini CLI for this profile.');
  const fallbackEmail = value.id_token_email || token.id_token_email || value.email || token.email;
  return {
    source, email: String(claims.email || (typeof fallbackEmail === 'string' ? fallbackEmail : '') || email || '').trim(), clientId: issuer,
    credentials: {
      ...(access ? { access_token: access } : {}), ...(refresh ? { refresh_token: refresh } : {}),
      ...(idToken ? { id_token: idToken } : {}), token_type: token.token_type || 'Bearer',
      ...(Number.isFinite(expiry) && expiry > 0 ? { expiry_date: expiry } : {}),
      ...(typeof token.scope === 'string' ? { scope: token.scope } : {}),
    },
    ...(value.oauth_client?.client_secret || value.client_secret ? { clientSecret: value.oauth_client?.client_secret || value.client_secret } : {}),
  };
}

const installedClientCandidates = new Map();
function antigravityClientCandidates(clientId) {
  if (!ANTIGRAVITY_CLIENTS.has(clientId)) return [];
  if (installedClientCandidates.has(clientId)) return installedClientCandidates.get(clientId);
  // These are the installed desktop application's public OAuth client constants,
  // not account credentials. Never expose them through status or command output.
  const files = process.platform === 'darwin'
    ? [fileURLToPath(new URL('../.runtime/agy/agy', import.meta.url))]
    : [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
      fileURLToPath(new URL('../.runtime/agy/agy.exe', import.meta.url))];
  const candidates = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const binary = readFileSync(file).toString('latin1');
    if (binary.includes(clientId)) candidates.push(...(binary.match(/GOCSPX-[A-Za-z0-9_-]{28}/g) || []));
  }
  const unique = [...new Set(candidates)];
  installedClientCandidates.set(clientId, unique);
  return unique;
}

export async function refreshImportedOAuth(profile, { fetchImpl = fetch, candidates } = {}) {
  if (!ANTIGRAVITY_CLIENTS.has(profile.clientId) && !(profile.clientId === null && profile.source === 'antigravity')) throw new Error('This refresh adapter accepts Antigravity profiles only.');
  if (!profile.credentials.refresh_token) throw new Error('Google sign-in is required: the imported profile has no refresh token.');
  const clients = profile.clientId ? [profile.clientId] : [...ANTIGRAVITY_CLIENTS];
  const pairs = clients.flatMap(clientId => (profile.clientSecret ? [profile.clientSecret] : (candidates || antigravityClientCandidates(clientId))).map(secret => ({ clientId, secret })));
  if (!pairs.length) throw new Error('Google sign-in is required: the OAuth issuing app is not installed. Use the account login menu for this profile.');
  for (const { clientId, secret } of pairs.slice(0, 8)) {
    let response;
    try {
      response = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: profile.credentials.refresh_token, client_id: clientId, client_secret: secret }),
        signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error('Google OAuth token refresh could not reach Google. Retry or sign in with Gemini CLI.'); }
    let result;
    try { result = await response.json(); } catch { throw new Error('Google OAuth returned an invalid refresh response.'); }
    if (!response.ok) {
      if (result.error === 'invalid_client' || result.error === 'unauthorized_client' || (!profile.clientId && result.error === 'invalid_grant')) continue;
      throw new Error(`Google sign-in is required: OAuth refresh failed (${['invalid_grant', 'access_denied'].includes(result.error) ? result.error : 'rejected'}).`);
    }
    if (typeof result.access_token !== 'string' || !result.access_token || !Number.isFinite(Number(result.expires_in)) || Number(result.expires_in) <= 0) throw new Error('Google OAuth refresh did not return a usable access token.');
    return { ...profile, clientId, clientSecret: secret, credentials: {
      ...profile.credentials, access_token: result.access_token, expiry_date: Date.now() + Number(result.expires_in) * 1000,
      ...(result.refresh_token ? { refresh_token: result.refresh_token } : {}), ...(result.id_token ? { id_token: result.id_token } : {}),
      ...(typeof result.scope === 'string' ? { scope: result.scope } : {}),
    } };
  }
  throw new Error('Google sign-in is required: no installed OAuth client matched this imported profile.');
}

export async function importedAccessToken(profile, options = {}) {
  if (profile.clientId && profile.clientSecret && profile.credentials.access_token && profile.credentials.expiry_date > Date.now() + 120000) return profile;
  // An unknown expiry must be refreshed, never fabricated as one hour in the future.
  return refreshImportedOAuth(profile, options);
}
