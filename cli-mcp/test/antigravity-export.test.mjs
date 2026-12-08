import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, profileIo } from '../src/accounts.mjs';

const source = path.resolve('..', 'tray.ps1');
test('actual Antigravity exporter keeps the original backup and adds a CLI-compatible sidecar', { skip: process.platform !== 'win32' || !existsSync(source) }, t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'gemini-antigravity-export-test-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); rmSync(temp, { recursive: true, force: true }); });
  const profiles = path.join(temp, 'source-profiles');
  const profile = path.join(profiles, 'a@example.invalid');
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(profile, 'preferences.json'), '{"source":"preserved"}');
  const zip = path.join(temp, 'actual-export.zip');
  const scriptFile = path.join(temp, 'test-export.ps1');
  const script = String.raw`
param([string]$Source,[string]$ProfileRoot,[string]$Destination)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.IO.Compression.FileSystem
$tokens = $null; $errors = $null
$tree = [Management.Automation.Language.Parser]::ParseFile($Source,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'Source has parser errors' }
foreach ($name in @('ConvertTo-GeminiOAuthCredentials','Export-AllProfiles','Copy-ProfileData')) {
    $definition = $tree.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Invoke-Expression $definition.Extent.Text
}
$ProfilesPath = $ProfileRoot
$global:ProfileSidecarFiles = @('credential.blob','last_used.txt','token.json','oauth_creds.json')
function Get-Profiles { return [pscustomobject]@{Name='a@example.invalid'} }
function Read-Aliases { return @{'a@example.invalid'='Profile A'} }
$claims = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"aud":"1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com","email":"a@example.invalid"}')).TrimEnd('=').Replace('+','-').Replace('/','_')
$token = @{token=@{access_token='fake-source-access';refresh_token='fake-source-refresh';expiry='2030-01-01T00:00:00Z'};id_token=('fake.' + $claims + '.fake')} | ConvertTo-Json -Depth 5 -Compress
if (-not (ConvertTo-GeminiOAuthCredentials $token)) {
    $definition = $tree.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'ConvertTo-GeminiOAuthCredentials' }, $true)
    Invoke-Expression ($definition.Extent.Text.Replace('} catch { return $null }', '} catch { throw }'))
    ConvertTo-GeminiOAuthCredentials $token | Out-Null
    throw 'Fixture credential conversion failed'
}
$blob = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($token),$null,'CurrentUser')
$file = Join-Path $ProfilesPath 'a@example.invalid/credential.blob'
[IO.File]::WriteAllBytes($file,$blob)
$before = [Convert]::ToBase64String([IO.File]::ReadAllBytes($file))
$count = Export-AllProfiles $Destination
if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -ne $before) { throw 'Source credentials changed' }
[Console]::Write($count)
`;
  writeFileSync(scriptFile, script);
  const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, source, profiles, zip], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '1');
  const files = profileIo({ action: 'read-zip', path: zip }).files;
  assert.ok(files['profiles/a@example.invalid/oauth_creds.json'], `Archive credential entries: ${Object.keys(files).join(', ')}`);
  const decode = key => JSON.parse(Buffer.from(files[key], 'base64').toString('utf8').replace(/^\uFEFF/, ''));
  const flat = decode('profiles/a@example.invalid/oauth_creds.json');
  assert.equal(flat.client_id, '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com');
  assert.equal(flat.expiry_date, Date.parse('2030-01-01T00:00:00Z'));
  assert.equal(decode('profiles/a@example.invalid/token.json').token.refresh_token, 'fake-source-refresh');
  assert.ok(decode('manifest.json').compatible_apps.includes('gemini-cli-account-supervisor-mcp'));
  const store = new AccountStore(path.join(temp, 'cli-state'), path.join(temp, 'cli-home'));
  store.initialize();
  const imported = store.importZip(zip);
  assert.equal(imported.added, 1);
  assert.equal(store.list()[1].label, 'Profile A');
  assert.equal(readFileSync(path.join(profile, 'preferences.json'), 'utf8'), '{"source":"preserved"}');
});
