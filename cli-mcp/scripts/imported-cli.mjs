// Bootstrap the official CLI using the public OAuth2Client API. Installed CLI
// files are never patched. The issuing application's client owns token refresh.
import { pathToFileURL } from 'node:url';
import { initializeImportedOAuth } from '../src/native-oauth.mjs';

const [cli, ...args] = process.argv.slice(2);
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 2097152) throw new Error('Imported credential input exceeds its limit.');
}
try {
  const profile = JSON.parse(input);
  input = '';
  await initializeImportedOAuth(cli, profile);
  process.argv = [process.execPath, cli, ...args];
  await import(pathToFileURL(cli).href);
} catch {
  // Google auth errors sometimes embed HTTP request credentials.
  process.stderr.write('Imported Google authentication failed. Re-login this account with Gemini CLI, or retry with a supported installed CLI.\n');
  process.exitCode = 1;
}
