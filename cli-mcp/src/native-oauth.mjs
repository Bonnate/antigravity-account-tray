import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function connectIssuingClient(cachedClient, profile) {
  const issuerClient = new cachedClient.constructor({ clientId: profile.clientId, clientSecret: profile.clientSecret, transporterOptions: { timeout: 15000 } });
  issuerClient.setCredentials(profile.credentials);
  for (const method of ['getAccessToken', 'getRequestHeaders', 'request', 'getTokenInfo']) {
    if (typeof issuerClient[method] !== 'function') throw new Error('Incompatible native OAuth client API.');
    cachedClient[method] = issuerClient[method].bind(issuerClient);
  }
  cachedClient.setCredentials(profile.credentials);
  issuerClient.on('tokens', tokens => {
    const merged = { ...profile.credentials, ...issuerClient.credentials, ...tokens };
    issuerClient.setCredentials(merged);
    cachedClient.setCredentials(merged);
    cachedClient.emit('tokens', merged);
  });
  return cachedClient;
}

export async function initializeImportedOAuth(cli, profile) {
  if (!profile.credentials?.access_token || !profile.clientId || !profile.clientSecret) throw new Error('Incomplete imported profile.');
  const bundle = path.dirname(cli);
  const entrySource = readFileSync(cli, 'utf8');
  const moduleFile = readdirSync(bundle).filter(name => /^chunk-.*\.js$/.test(name) && entrySource.includes(`./${name}`)).map(name => path.join(bundle, name)).find(file => /\bgetOauthClient,\r?\n/.test(readFileSync(file, 'utf8')));
  if (!moduleFile) throw new Error('This installed Gemini CLI does not expose its OAuth initializer.');
  process.env.GOOGLE_GENAI_USE_GCA = 'true';
  process.env.GOOGLE_CLOUD_ACCESS_TOKEN = profile.credentials.access_token;
  try {
    const { getOauthClient } = await import(pathToFileURL(moduleFile).href);
    const cachedClient = await getOauthClient('oauth-personal', { getProxy: () => undefined });
    return connectIssuingClient(cachedClient, profile);
  } finally {
    // Imported tokens must never enter the environment of tools launched by CLI.
    delete process.env.GOOGLE_CLOUD_ACCESS_TOKEN;
    delete process.env.GOOGLE_GENAI_USE_GCA;
  }
}
