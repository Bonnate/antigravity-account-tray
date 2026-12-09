import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, profileIo, protectProfile } from '../src/accounts.mjs';
import { UnifiedAccountCatalog } from '../src/unified-catalog.mjs';
import { normalizeOAuth } from '../src/oauth-profile.mjs';

const windows = process.platform === 'win32';
const root = fileURLToPath(new URL('../../',import.meta.url));
const issuer = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
function oauth(email, marker = 'current') {
  return normalizeOAuth({ token:{access_token:'fake-access-' + marker,refresh_token:'fake-refresh-' + marker,expiry:'2030-01-01T00:00:00Z'},
    id_token:'fake.' + Buffer.from(JSON.stringify({email,aud:issuer})).toString('base64url') + '.fake' },{source:'antigravity'});
}
function context(t) {
  const temp=mkdtempSync(path.join(os.tmpdir(),'antigravity-unified-test-'));
  t.after(()=>{assert.equal(path.dirname(path.resolve(temp)),path.resolve(os.tmpdir()));rmSync(temp,{recursive:true,force:true});});
  const store=new AccountStore(path.join(temp,'state'));
  const desktopRoot=path.join(temp,'desktop');
  const aliasesFile=path.join(temp,'aliases.json');
  const subscriptionsFile=path.join(temp,'subscriptions.json');
  mkdirSync(path.join(desktopRoot,'Profiles'),{recursive:true});
  writeFileSync(aliasesFile,JSON.stringify({'untouched@example.invalid':'Keep this alias'}));
  const catalog=new UnifiedAccountCatalog({store,desktopRoot,aliasesFile,subscriptionsFile});
  return {temp,store,desktopRoot,aliasesFile,subscriptionsFile,catalog};
}
function account(store,email) {
  const row=store.create({email,label:email,source:'antigravity'});
  store.saveCredential(row.id,oauth(email));return row;
}
function desktop(ctx,email) {
  const dir=path.join(ctx.desktopRoot,'Profiles',email);
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,'token.json'),JSON.stringify({token:{access_token:'fake-old-desktop',refresh_token:'fake-desktop-refresh',expiry:'2030-01-01T00:00:00Z'},id_token:oauth(email).credentials.id_token}));
  writeFileSync(path.join(dir,'preferences.json'),'{"workspace":"desktop state preserved"}');
  return dir;
}
test('one catalog merges matching email while IDE selection, CLI default and running account remain independent',{skip:!windows},t=>{
  const ctx=context(t), a=account(ctx.store,'a@example.invalid'),b=account(ctx.store,'b@example.invalid');
  desktop(ctx,'a@example.invalid');desktop(ctx,'b@example.invalid');
  const activeFile=path.join(ctx.desktopRoot,'active_profile.txt');writeFileSync(activeFile,'a@example.invalid');
  writeFileSync(path.join(ctx.store.stateDir,'jobs.json'),JSON.stringify({jobs:[{jobId:'job-c',state:'running',accountId:a.id,ownerLabel:'another conversation'}]}));
  ctx.store.select(b.id);
  const snapshot=ctx.catalog.snapshot();assert.equal(snapshot.accounts.length,2);
  assert.equal(snapshot.accounts.find(row=>row.ideActive).email,'a@example.invalid');
  assert.equal(snapshot.accounts.find(row=>row.cliSelected).email,'b@example.invalid');
  assert.equal(snapshot.activeJobs[0].accountId,a.id);assert.equal(readFileSync(activeFile,'utf8'),'a@example.invalid');
  assert.doesNotMatch(JSON.stringify(snapshot),/fake-access|fake-refresh|id_token/);
});
test('linking saved IDE accounts preserves newer CLI credentials and imports only missing accounts',{skip:!windows},t=>{
  const ctx=context(t), a=account(ctx.store,'a@example.invalid');
  const aDir=desktop(ctx,'a@example.invalid');desktop(ctx,'new@example.invalid');
  const nativeBefore=readFileSync(path.join(aDir,'token.json'),'utf8');
  const result=ctx.catalog.sync();assert.equal(result.added,1);assert.equal(result.skipped,1);
  assert.equal(ctx.store.credential(a.id).credentials.access_token,'fake-access-current');
  assert.equal(readFileSync(path.join(aDir,'token.json'),'utf8'),nativeBefore);
  assert.equal(ctx.catalog.snapshot().readyCLICount,2);
});
test('refresh preserves an explicitly archived CLI registration without reimporting its saved IDE profile',{skip:!windows},t=>{
  const ctx=context(t),a=account(ctx.store,'archived@example.invalid');
  const dir=desktop(ctx,'archived@example.invalid');
  const nativeBefore=readFileSync(path.join(dir,'token.json'),'utf8');
  ctx.store.remove(a.id);
  for (let i=0;i<2;i++) {
    const result=ctx.catalog.sync();assert.equal(result.added,0);assert.equal(result.skipped,1);
    assert.equal(ctx.catalog.snapshot().accounts.find(row=>row.email==='archived@example.invalid').cliAccountId,undefined);
    assert.equal(ctx.catalog.snapshot().readyCLICount,0);
  }
  assert.equal(readFileSync(path.join(dir,'token.json'),'utf8'),nativeBefore);
  const again=ctx.catalog.sync({restore:['archived@example.invalid']});
  assert.equal(again.added,1);
  const row=ctx.catalog.snapshot().accounts.find(row=>row.email==='archived@example.invalid');
  assert.ok(row.cliAccountId);assert.equal(row.cliReady,true);
  assert.equal(ctx.catalog.sync({restore:['archived@example.invalid']}).updated,1);
});
test('the recent history limit never hides an older active MCP job',{skip:!windows},t=>{
  const ctx=context(t);
  const jobs=[{jobId:'older-active',state:'running'},{jobId:'older-finished',state:'succeeded'},
    ...Array.from({length:100},(_,i)=>({jobId:'recent-'+i,state:'succeeded'}))];
  writeFileSync(path.join(ctx.store.stateDir,'jobs.json'),JSON.stringify({jobs}));
  const snapshot=ctx.catalog.snapshot();
  assert.deepEqual(snapshot.activeJobs.map(job=>job.jobId),['older-active']);
  assert.equal(snapshot.jobs.length,101);
  assert.equal(snapshot.jobs[0].jobId,'recent-99');
  assert(!snapshot.jobs.some(job=>job.jobId==='older-finished'));
});
test('shared alias rename updates both views and preserves unrelated settings and active selections',{skip:!windows},t=>{
  const ctx=context(t), a=account(ctx.store,'a@example.invalid');desktop(ctx,'a@example.invalid');ctx.store.select(a.id);
  const activeFile=path.join(ctx.desktopRoot,'active_profile.txt');writeFileSync(activeFile,'a@example.invalid');
  ctx.catalog.rename(a.id,'仕事 "アカウント"');
  assert.equal(ctx.store.get(a.id).label,'仕事 "アカウント"');assert.equal(ctx.catalog.snapshot().accounts[0].label,'仕事 "アカウント"');
  assert.equal(JSON.parse(readFileSync(ctx.aliasesFile,'utf8'))['untouched@example.invalid'],'Keep this alias');
  assert.equal(ctx.store.read().activeId,a.id);assert.equal(readFileSync(activeFile,'utf8'),'a@example.invalid');
  writeFileSync(ctx.aliasesFile,'invalid settings');
  assert.throws(()=>ctx.catalog.rename(a.id,'discarded'),/Invalid account settings/);
  assert.equal(ctx.store.get(a.id).label,'仕事 "アカウント"');
});
test('unified backup preserves IDE payload, restores current CLI credentials and keeps CLI-only accounts out of IDE profiles',{skip:!windows},t=>{
  const ctx=context(t),a=account(ctx.store,'a@example.invalid'),b=account(ctx.store,'cli-only@example.invalid');ctx.store.select(a.id);ctx.store.setEnabled(b.id,false);
  const zip=path.join(ctx.temp,'unified.zip');
  profileIo({action:'write-zip',path:zip,files:{
    'manifest.json':encode({app:'antigravity-account-tray',version:1}),
    'profiles/a@example.invalid/token.json':encode({token:{access_token:'fake-old-desktop',refresh_token:'fake-old-refresh',expiry:'2030-01-01T00:00:00Z'},id_token:oauth('a@example.invalid').credentials.id_token}),
    'profiles/a@example.invalid/User/preferences.json':encode('{"source":"original IDE"}'),
  }});
  assert.equal(ctx.catalog.appendBackup(zip).cliAccounts,2);
  const inspection=ctx.catalog.inspectBackup(zip);assert.deepEqual(inspection.desktopProfiles,['a@example.invalid']);
  const target=new AccountStore(path.join(ctx.temp,'target-state'),path.join(ctx.temp,'target-legacy'));
  const restored=new UnifiedAccountCatalog({store:target,desktopRoot:path.join(ctx.temp,'target-desktop'),aliasesFile:path.join(ctx.temp,'target-aliases.json')});
  const result=restored.importBackup(zip);assert.equal(result.added,2);
  const rows=target.list({runtime:'agy'});assert.equal(rows.find(row=>row.active).email,'a@example.invalid');
  assert.equal(target.credential(rows.find(row=>row.email==='a@example.invalid').id).credentials.access_token,'fake-access-current');
  assert.equal(rows.find(row=>row.email==='cli-only@example.invalid').enabled,false);
  assert.equal(existsSync(path.join(ctx.temp,'target-desktop','Profiles','cli-only@example.invalid')),false);
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const verify=path.join(ctx.temp,'verify-zip.ps1');writeFileSync(verify,"param([string]$Zip)\nAdd-Type -AssemblyName System.IO.Compression.FileSystem\n$a=[IO.Compression.ZipFile]::OpenRead($Zip)\ntry {$r=New-Object IO.StreamReader($a.GetEntry('profiles/a@example.invalid/User/preferences.json').Open());try{$r.ReadToEnd()}finally{$r.Dispose()}}finally{$a.Dispose()}\n");
  const source=spawnSync(shell,['-NoProfile','-ExecutionPolicy','Bypass','-File',verify,zip],{encoding:'utf8',windowsHide:true});
  assert.equal(source.status,0,source.stderr);assert.equal(JSON.parse(source.stdout).source,'original IDE');
});
test('existing selected account and exclusion settings survive an import that skips existing accounts',{skip:!windows},t=>{
  const ctx=context(t),a=account(ctx.store,'a@example.invalid');ctx.store.select(a.id);ctx.store.setEnabled(a.id,false);
  const zip=path.join(ctx.temp,'accounts.zip');ctx.store.exportZip(zip);
  const result=ctx.catalog.importBackup(zip);assert.equal(result.skipped,1);
  assert.equal(ctx.store.read().activeId,a.id);assert.equal(ctx.store.list({runtime:'agy'}).find(row=>row.id===a.id).enabled,false);
});
test('Windows unified menu selection changes only the CLI default and renders real cached quota',{skip:!windows},t=>{
  const ctx=context(t);const scriptFile=path.join(ctx.temp,'menu-test.ps1');
  writeFileSync(scriptFile,[
    "param([string]$Root)","$ErrorActionPreference='Stop'","Add-Type -AssemblyName System.Windows.Forms","Add-Type -AssemblyName System.Drawing",
    "$AppDir=$Root",". (Join-Path $Root 'i18n.ps1')","Set-TrayLanguage 'en'",". (Join-Path $Root 'unified-cli.ps1')",
    "function New-NativeItem($Text,$OnClick) {$m=New-Object Windows.Forms.MenuItem($Text);if($OnClick){$m.Add_Click($OnClick)};return $m}",
    "function Update-SwitchMenuItems($Menu) {$Menu.MenuItems.Add('IDE A')|Out-Null}",
    "function Update-Tooltip {}","function Reset-AliasCache {}",
    "function Show-UnifiedError($Record) {throw $Record.Exception.Message}",
    "$script:Chosen='a';$script:IDE='IDE A'",
    "function Invoke-UnifiedCommand($Arguments) {if($Arguments[0] -eq 'select'){$script:Chosen=$Arguments[1];return @{}};return [pscustomobject]@{accounts=@([pscustomobject]@{key='a';label='A';cliAccountId='a';cliReady=$true;cliSelected=($script:Chosen -eq 'a')},[pscustomobject]@{key='b';label='B';cliAccountId='b';cliReady=$true;cliSelected=($script:Chosen -eq 'b')});activeJobs=@();rotation=@{enabled=$true}}}",
    "$menu=Build-UnifiedNativeMenu",
    "if($script:CliSwitchMenu.MenuItems.Count -ne 2 -or -not $script:CliRotationItem.Checked -or $script:CliRotationItem.Text -notlike '*5% or less*'){throw 'Invalid integrated menu'}",
    "$script:CliSwitchMenu.MenuItems[1].PerformClick()",
    "if($script:Chosen -ne 'b' -or $script:IDE -ne 'IDE A'){throw 'CLI selection affected IDE'}",
    "$form=New-UnifiedAccountForm",
    "if($script:UnifiedGrid.Rows.Count -ne 2){throw 'Shared account grid lost rows'}",
    "$script:UnifiedGrid.CurrentCell=$script:UnifiedGrid.Rows[0].Cells[0]",
    "$buttons=@($form.Controls|Where-Object {$_ -is [Windows.Forms.FlowLayoutPanel]}|ForEach-Object {$_.Controls})",
    "if($buttons.Count -ne 11){throw 'Missing account controls'}",
    "$buttons[1].GetType().GetMethod('OnClick',[Reflection.BindingFlags]'Instance,NonPublic').Invoke($buttons[1],@([EventArgs]::Empty))",
    "if($script:Chosen -ne 'a' -or $script:IDE -ne 'IDE A'){throw 'Account grid selection affected IDE'}",
    "$form.Dispose()",
    "$quota=Format-UnifiedQuota ([pscustomobject]@{quota=@{checkedAt='2026-10-02T00:00:00Z';buckets=@(@{id='gemini-weekly';remainingPercent=79.9},@{id='gemini-5h';remainingPercent=77.6})}})",
    "if($quota -notlike '*79.9%*77.6%*'){throw 'Invalid cached quota'}",
    "$menu.Dispose();Write-Output 'UNIFIED_MENU_OK'",
  ].join('\n'),{encoding:'utf8'});
  // Native ContextMenu needs Windows PowerShell/.NET Framework, as run-tray.vbs uses.
  const source=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptFile,root],{encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(source.status,0,source.stderr);assert.match(source.stdout,/UNIFIED_MENU_OK/);
});

test('native IDE and CLI menus group by subscription with separators, sort by weekly then 5h quota, and omit relative time',{skip:!windows},t=>{
  const ctx=context(t), a=account(ctx.store,'a@example.invalid'), b=account(ctx.store,'b@example.invalid'), c=account(ctx.store,'c@example.invalid'), d=account(ctx.store,'d@example.invalid');
  for (const row of [a,b,c,d]) desktop(ctx,row.email);
  writeFileSync(path.join(ctx.desktopRoot,'active_profile.txt'),c.email);ctx.store.select(b.id);
  ctx.catalog.setSubscription(a.id,'Jio');
  ctx.catalog.setSubscription(b.id,'Pro');
  ctx.catalog.setSubscription(c.id,'Pro');
  ctx.catalog.setSubscription(d.id,'Jio');
  const quotaObj=(w,h)=>({runtime:'agy',model:'gemini-4-hydrogen-high',checkedAt:'2026-11-22T01:00:00Z',status:'available',exhausted:false,buckets:[{id:'gemini-weekly',remainingPercent:w},{id:'gemini-5h',remainingPercent:h}]});
  ctx.store.recordQuota(b.id,quotaObj(100,40));
  ctx.store.recordQuota(c.id,quotaObj(100,90));
  ctx.store.recordQuota(a.id,quotaObj(70,100));
  ctx.store.recordQuota(d.id,quotaObj(95,50));
  const snapFile=path.join(ctx.temp,'grouped-snapshot.json');
  writeFileSync(snapFile,JSON.stringify(ctx.catalog.snapshot()));
  const scriptFile=path.join(ctx.temp,'shared-menu-test.ps1');
  writeFileSync(scriptFile,[
    'param([string]$Root,[string]$Desktop,[string]$SubPath,[string]$Snap)',
    "$ErrorActionPreference='Stop';$env:ANTIGRAVITY_TRAY_SUBSCRIPTIONS_FILE=$SubPath;. (Join-Path $Root 'tray.ps1') -NoRun;Set-TrayLanguage 'en'",
    "$ProfilesPath=Join-Path $Desktop 'Profiles';$ActiveFile=Join-Path $Desktop 'active_profile.txt';$script:SnapshotFile=$Snap",
    "function Refresh-UnifiedSnapshot {$script:UnifiedSnapshot=Get-Content -LiteralPath $script:SnapshotFile -Raw|ConvertFrom-Json;$script:UnifiedCliError=''}",
    "$menu=Build-UnifiedNativeMenu",
    "$ideSeq=@($script:SwitchMenu.MenuItems|ForEach-Object { if($_.Text -eq '-'){ '-' } else { $_.Tag } })",
    "$cliSeq=@($script:CliSwitchMenu.MenuItems|ForEach-Object { if($_.Text -eq '-'){ '-' } else { $id=$_.Tag; ($script:UnifiedSnapshot.accounts|Where-Object cliAccountId -eq $id).ideProfileName } })",
    "$expected='c@example.invalid,b@example.invalid,-,d@example.invalid,a@example.invalid'",
    "if(($ideSeq -join ',') -ne $expected){throw ('Unexpected IDE grouped order: ' + ($ideSeq -join ','))}",
    "if(($cliSeq -join ',') -ne $expected){throw ('Unexpected CLI grouped order: ' + ($cliSeq -join ','))}",
    "foreach($item in @($script:SwitchMenu.MenuItems) + @($script:CliSwitchMenu.MenuItems)){",
    "  if($item.Text -eq '-'){continue}",
    "  if($item.Text -match 'ago|just now'){throw ('Relative time still present: ' + $item.Text)}",
    "  if($item.Text -notmatch 'Weekly [0-9.]+% / 5h [0-9.]+%'){throw ('Missing weekly/5h quota text: ' + $item.Text)}",
    "}",
    "$activeIde=$script:SwitchMenu.MenuItems[0]",
    "if($activeIde.Enabled -or -not $activeIde.Checked -or $activeIde.Text -notlike '*in use*'){throw 'IDE active state lost'}",
    "$menu.Dispose();Write-Output 'SHARED_ROUTING_MENU_OK'",
  ].join('\n'),{encoding:'utf8'});
  const source=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptFile,root,ctx.desktopRoot,ctx.subscriptionsFile,snapFile],{encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(source.status,0,source.stderr);assert.match(source.stdout,/SHARED_ROUTING_MENU_OK/);
});
test('actual unified PowerShell backup and restore roundtrip keeps IDE data and never creates a CLI-only IDE profile',{skip:!windows},t=>{
  const ctx=context(t);account(ctx.store,'ide@example.invalid');account(ctx.store,'cli-only@example.invalid');
  const appdata=path.join(ctx.temp,'appdata'),profile=path.join(appdata,'Antigravity','Profiles','ide@example.invalid');
  mkdirSync(profile,{recursive:true});writeFileSync(path.join(profile,'preferences.json'),'{"layout":"original desktop"}');
  const raw={auth_method:'consumer',token:{access_token:'fake-ide-access',refresh_token:'fake-ide-refresh',expiry:'2030-01-01T00:00:00Z'},id_token:oauth('ide@example.invalid').credentials.id_token};
  writeFileSync(path.join(profile,'credential.blob'),protectProfile(raw));
  const scriptFile=path.join(ctx.temp,'native-roundtrip.ps1'),zip=path.join(ctx.temp,'native-unified.zip');
  const targetAppData=path.join(ctx.temp,'restored-appdata'),targetState=path.join(ctx.temp,'restored-state');
  writeFileSync(scriptFile,[
    "param([string]$Root,[string]$Data,[string]$State,[string]$AliasPath,[string]$Zip,[string]$TargetData,[string]$TargetState)",
    "$ErrorActionPreference='Stop';$env:APPDATA=$Data;$env:GEMINI_SUPERVISOR_STATE_DIR=$State;$env:ANTIGRAVITY_TRAY_ALIASES_FILE=$AliasPath",
    ". (Join-Path $Root 'tray.ps1') -NoRun",
    "$AliasesFile=$AliasPath;Reset-AliasCache",
    "$backup=Export-UnifiedProfiles $Zip",
    "if($backup.IDEAccounts -ne 1 -or $backup.CLIAccounts -ne 2){throw 'Incomplete unified backup'}",
    "try {Export-UnifiedProfiles $Zip|Out-Null;throw 'Existing backup was overwritten'} catch {if($_.Exception.Message -eq 'Existing backup was overwritten'){throw}}",
    "$env:APPDATA=$TargetData;$env:GEMINI_SUPERVISOR_STATE_DIR=$TargetState",
    "$AntigravityData=Join-Path $TargetData 'Antigravity';$ProfilesPath=Join-Path $AntigravityData 'Profiles';$ActiveFile=Join-Path $AntigravityData 'active_profile.txt'",
    "$restored=Import-UnifiedProfiles $Zip",
    "if($restored.IDEAdded -ne 1 -or $restored.CLIAdded -ne 2){throw 'Incomplete unified restore'}",
    "$prefs=Get-Content -LiteralPath (Join-Path $ProfilesPath 'ide@example.invalid\\preferences.json') -Raw|ConvertFrom-Json",
    "if($prefs.layout -ne 'original desktop'){throw 'IDE data was lost'}",
    "if(Test-Path -LiteralPath (Join-Path $ProfilesPath 'cli-only@example.invalid')){throw 'CLI-only account got a false IDE profile'}",
    "Write-Output 'UNIFIED_BACKUP_OK'",
  ].join('\n'),{encoding:'utf8'});
  const source=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptFile,root,appdata,ctx.store.stateDir,ctx.aliasesFile,zip,targetAppData,targetState],{encoding:'utf8',windowsHide:true,timeout:60000});
  assert.equal(source.status,0,source.stderr);assert.match(source.stdout,/UNIFIED_BACKUP_OK/);
});

test('Windows tray saves, validates and syncs Antigravity credentials using id_token_email without id_token',{skip:!windows},t=>{
  const ctx=context(t);
  const appdata=path.join(ctx.temp,'save-appdata');
  const userDir=path.join(appdata,'Antigravity','User');
  mkdirSync(userDir,{recursive:true});
  writeFileSync(path.join(userDir,'preferences.json'),'{"theme":"saved"}');
  const scriptFile=path.join(ctx.temp,'save-new-format.ps1');
  writeFileSync(scriptFile,[
    "param([string]$Root,[string]$Data,[string]$State,[string]$AliasPath)",
    "$ErrorActionPreference='Stop';$env:APPDATA=$Data;$env:GEMINI_SUPERVISOR_STATE_DIR=$State;$env:ANTIGRAVITY_TRAY_ALIASES_FILE=$AliasPath",
    ". (Join-Path $Root 'tray.ps1') -NoRun",
    "$newJson=@{auth_method='consumer';id_token_email='newformat@example.invalid';writer_id='w1';token=@{access_token='fake-access-new';refresh_token='fake-refresh-new';expires_in=3599;expiry='2030-01-01T00:00:00.1234567+09:00';token_type='Bearer'}}|ConvertTo-Json -Depth 5 -Compress",
    "$newBytes=[Text.Encoding]::UTF8.GetBytes($newJson)",
    "if(-not (Test-TokenBlob $newBytes)){throw 'New format rejected by Test-TokenBlob'}",
    "if((Get-CredEmail $newBytes) -ne 'newformat@example.invalid'){throw 'Email not extracted from id_token_email'}",
    "$emptyEmailBytes=[Text.Encoding]::UTF8.GetBytes($(@{auth_method='consumer';id_token_email='';token=@{}}|ConvertTo-Json -Compress))",
    "if(Test-TokenBlob $emptyEmailBytes){throw 'Tokenless id_token_email object falsely accepted'}",
    "function Read-CredBlob { return ,$newBytes }",
    "$saved=Save-CurrentAccount",
    "if($saved -ne 'newformat@example.invalid'){throw ('Unexpected save result: ' + $saved)}",
    "$meta=Get-ProfileMeta 'newformat@example.invalid'",
    "if(-not $meta.TokenOk -or $meta.Email -ne 'newformat@example.invalid'){throw 'Saved profile metadata invalid'}",
    "$minimalBytes=[Text.Encoding]::UTF8.GetBytes($(@{token=@{access_token='fake-min-access';refresh_token='fake-min-refresh'}}|ConvertTo-Json -Compress))",
    "if(-not (Test-TokenBlob $minimalBytes)){throw 'Minimal OAuth token rejected'}",
    "function Read-CredBlob { return ,$minimalBytes }",
    "$promptSaved=Save-CurrentAccount -Prompter { 'prompted@example.invalid' }",
    "if($promptSaved -ne 'prompted@example.invalid'){throw 'Prompter fallback failed'}",
    "$exportZip=Join-Path $Data 'newformat.zip'",
    "if((Export-AllProfiles $exportZip) -ne 2){throw 'Export-AllProfiles failed for new format'}",
    "Remove-Item -LiteralPath (Join-Path $ProfilesPath 'newformat@example.invalid') -Recurse -Force",
    "if((Import-AllProfiles $exportZip).Added -ne 1){throw 'Import-AllProfiles failed for new format'}",
    "Write-Output 'NEW_FORMAT_SAVE_OK'",
  ].join('\n'),{encoding:'utf8'});
  const source=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptFile,root,appdata,ctx.store.stateDir,ctx.aliasesFile],{encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(source.status,0,source.stderr);assert.match(source.stdout,/NEW_FORMAT_SAVE_OK/);
  const desktopRoot=path.join(appdata,'Antigravity');
  const catalog=new UnifiedAccountCatalog({store:ctx.store,desktopRoot,aliasesFile:ctx.aliasesFile});
  const syncResult=catalog.sync();
  assert.equal(syncResult.added,2);
  assert.equal(syncResult.snapshot.readyCLICount,2);
  const syncedEmails=syncResult.snapshot.accounts.map(row=>row.email).filter(Boolean).sort();
  assert.deepEqual(syncedEmails,['newformat@example.invalid','prompted@example.invalid']);
});

test('manual subscriptions and usage dropdown render plan badges, quota summaries and randomized auto-refresh toggle',{skip:!windows},t=>{
  const ctx=context(t), a=account(ctx.store,'001@example.invalid'), b=account(ctx.store,'jio@example.invalid');
  desktop(ctx,'001@example.invalid'); desktop(ctx,'jio@example.invalid');
  writeFileSync(path.join(ctx.desktopRoot,'active_profile.txt'),'001@example.invalid');
  ctx.catalog.setSubscription(a.id,'Pro');
  ctx.catalog.setSubscription(b.id,'Jio');
  const snap1=ctx.catalog.snapshot();
  assert.equal(snap1.accounts.find(row=>row.email==='001@example.invalid').subscription,'Pro');
  assert.equal(snap1.accounts.find(row=>row.email==='jio@example.invalid').subscription,'Jio');
  ctx.catalog.setSubscription(b.id,'');
  assert.equal(ctx.catalog.snapshot().accounts.find(row=>row.email==='jio@example.invalid').subscription,'');
  ctx.catalog.setSubscription(b.id,'Jio');

  const scriptFile=path.join(ctx.temp,'usage-sub-menu.ps1');
  writeFileSync(scriptFile,[
    "param([string]$Root,[string]$SubPath)",
    "$ErrorActionPreference='Stop';$env:ANTIGRAVITY_TRAY_SUBSCRIPTIONS_FILE=$SubPath",
    ". (Join-Path $Root 'tray.ps1') -NoRun;Set-TrayLanguage 'en'",
    "function Refresh-UnifiedSnapshot {",
    "  $script:UnifiedSnapshot=[pscustomobject]@{",
    "    cliActiveAccountId='a'; rotation=@{enabled=$true}; activeJobs=@();",
    "    accounts=@(",
    "      [pscustomobject]@{key='001@example.invalid';email='001@example.invalid';label='001@example.invalid';subscription='Pro';ideProfileName='001@example.invalid';ideActive=$true;cliAccountId='a';cliReady=$true;cliSelected=$true;cliEnabled=$true;quota=@{checkedAt='2026-11-22T01:26:34Z';buckets=@(@{id='gemini-weekly';remainingPercent=85.7},@{id='gemini-5h';remainingPercent=52.1},@{id='3p-weekly';remainingPercent=100},@{id='3p-5h';remainingPercent=100})}},",
    "      [pscustomobject]@{key='jio@example.invalid';email='jio@example.invalid';label='jio@example.invalid';subscription='Jio';ideProfileName='jio@example.invalid';ideActive=$false;cliAccountId='b';cliReady=$true;cliSelected=$false;cliEnabled=$true;quota=$null}",
    "    )",
    "  }; $script:UnifiedCliError=''",
    "}",
    "$menu=Build-UnifiedNativeMenu",
    "$cliTexts=@($script:CliSwitchMenu.MenuItems|ForEach-Object {$_.Text})",
    "if(-not ($cliTexts -match '^\\[Pro\\] 001@example\\.invalid')){throw 'CLI menu missing Pro plan badge'}",
    "if(-not ($cliTexts -match '^\\[Jio\\] jio@example\\.invalid')){throw 'CLI menu missing Jio plan badge'}",
    "$usageTexts=@($script:UsageMenu.MenuItems|ForEach-Object {$_.Text})",
    "if(-not ($usageTexts -match '\\[Pro\\] 001@example\\.invalid.*85\\.7%.*52\\.1%.*100%')){throw ('Usage menu missing Pro quota: ' + ($usageTexts -join ' || '))}",
    "if(-not ($usageTexts -match '\\[Jio\\] jio@example\\.invalid.*not checked')){throw 'Usage menu missing Jio account'}",
    "if(-not ($usageTexts -match 'Refresh all usage now') -or -not ($usageTexts -match 'Auto refresh about every 10 min')){throw 'Usage menu missing refresh controls'}",
    "$delays=1..200|ForEach-Object{Get-QuotaAutoRefreshDelayMs};if(($delays|Measure-Object -Minimum).Minimum -lt 420000 -or ($delays|Measure-Object -Maximum).Maximum -gt 780000 -or @($delays|Select-Object -Unique).Count -lt 20){throw 'Auto-refresh delay must be 10 minutes plus or minus a random 3 minutes'}",
    "$form=New-UnifiedAccountForm",
    "if($script:UnifiedGrid.Columns['plan'].HeaderText -ne 'Plan'){throw 'Missing subscription column in account grid'}",
    "if($script:UnifiedGrid.Rows[0].Cells[1].Value -ne 'Pro' -or $script:UnifiedGrid.Rows[1].Cells[1].Value -ne 'Jio'){throw 'Subscription cells mismatch'}",
    "$form.Dispose();$menu.Dispose();Write-Output 'SUB_AND_USAGE_MENU_OK'",
  ].join('\n'),{encoding:'utf8'});
  const source=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptFile,root,ctx.subscriptionsFile],{encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(source.status,0,source.stderr);assert.match(source.stdout,/SUB_AND_USAGE_MENU_OK/);
});

test('incognito account addition extracts code/url and saves IDE profile, CLI vault, subscription and live quota together',{skip:!windows},async t=>{
  const ctx=context(t);
  const { extractAuthCode, extractAuthUrl, extractVerificationUrl, completeIncognitoSave } = await import('../scripts/incognito-login-worker.mjs');
  assert.equal(extractAuthCode('  4/0A-sample-code  \n'), '4/0A-sample-code');
  assert.equal(extractAuthCode('https://antigravity.google/oauth-callback?code=4%2F0A-url-code&state=abc'), '4/0A-url-code');
  assert.equal(
    extractAuthUrl('Please visit:\n  https://accounts.google.com/o/oauth2/auth?client_id=123&state=xyz\nWaiting...'),
    'https://accounts.google.com/o/oauth2/auth?client_id=123&state=xyz'
  );
  assert.equal(
    extractAuthUrl('│ https://accounts.google.com/o/oauth2/auth?client_id=123 │\n│ &code_challenge=abc&state=xyz │\n│ Press Enter │'),
    'https://accounts.google.com/o/oauth2/auth?client_id=123&code_challenge=abc&state=xyz'
  );
  assert.equal(
    extractVerificationUrl('Further action is required to verify your account: https://accounts.google.com/signin/continue?sarp=1'),
    'https://accounts.google.com/signin/continue?sarp=1'
  );

  // Archive an old CLI registration for the same email to prove re-adding still succeeds.
  const old = ctx.store.create({ label: 'newbie@example.invalid', email: 'newbie@example.invalid', source: 'antigravity' });
  ctx.store.remove(old.id);

  const clientId = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
  const rawTokenObj = {
    auth_method: 'consumer',
    token: {
      access_token: 'fake-incognito-access',
      refresh_token: 'fake-incognito-refresh',
      token_type: 'Bearer',
      expiry: new Date(Date.now() + 3600000).toISOString(),
    },
    id_token: `fake.${Buffer.from(JSON.stringify({ aud: clientId, email: 'newbie@example.invalid' })).toString('base64url')}.fake`,
  };
  const usagePayload = {
    status: 'SUCCESS', conversation_id: '', num_turns: 0, usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.95, reset_time: '2026-12-01T00:00:00Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 1.0, reset_time: '2026-11-26T05:00:00Z' },
    ] }] } },
  };

  const saved = await completeIncognitoSave({
    rawTokenObj,
    usagePayload,
    subscription: 'Pro',
    catalog: ctx.catalog,
    desktopRoot: ctx.desktopRoot,
  });
  assert.equal(saved.email, 'newbie@example.invalid');
  assert.equal(saved.existed, false);
  assert.equal(saved.subscription, 'Pro');
  assert.equal(saved.quota.buckets[0].remainingPercent, 95);

  const snap = ctx.catalog.snapshot();
  const row = snap.accounts.find(a => a.email === 'newbie@example.invalid');
  assert.ok(row, 'account should appear in unified snapshot');
  assert.equal(row.ideProfileName, 'newbie@example.invalid');
  assert.equal(row.ideHasCredential, true);
  assert.equal(row.cliReady, true);
  assert.equal(row.subscription, 'Pro');
  assert.equal(row.quota.buckets[0].remainingPercent, 95);

  // Verify tray.ps1 can unprotect, validate, and extract email from the saved IDE credential.blob,
  // and that it uses Antigravity 2.0's compact plain-JSON Windows Credential Manager schema (no go-keyring-base64: prefix).
  const verifyScript = path.join(ctx.temp, 'verify-incognito-blob.ps1');
  writeFileSync(verifyScript, [
    "param([string]$Root,[string]$BlobPath)",
    "$ErrorActionPreference='Stop'",
    ". (Join-Path $Root 'tray.ps1') -NoRun",
    "$enc=[IO.File]::ReadAllBytes($BlobPath)",
    "$raw=[Security.Cryptography.ProtectedData]::Unprotect($enc,$null,'CurrentUser')",
    "$txt=[Text.Encoding]::UTF8.GetString($raw)",
    "if($txt.StartsWith('go-keyring-base64:')){throw 'Windows credential.blob must be plain JSON without go-keyring-base64 prefix'}",
    "$doc=$txt|ConvertFrom-Json",
    "if($doc.auth_method -ne 'consumer' -or $doc.id_token_email -ne 'newbie@example.invalid' -or -not $doc.writer_id -or $doc.id_token){throw 'Desktop credential schema mismatch'}",
    "if(-not (Test-TokenBlob $raw)){throw 'Test-TokenBlob failed on incognito credential.blob'}",
    "$email=Get-CredEmail $raw",
    "if($email -ne 'newbie@example.invalid'){throw ('Wrong email: ' + $email)}",
    "Write-Output 'INCOGNITO_BLOB_OK'",
  ].join('\n'), { encoding: 'utf8' });
  const blobPath = path.join(ctx.desktopRoot, 'Profiles', 'newbie@example.invalid', 'credential.blob');
  const check = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', verifyScript, root, blobPath], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /INCOGNITO_BLOB_OK/);
});

