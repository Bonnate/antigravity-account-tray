import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const home = process.env.USERPROFILE;
const directory = path.join(home, '.gemini', 'antigravity-cli');
const auth = JSON.parse(readFileSync(path.join(directory, 'antigravity-oauth-token'), 'utf8'));
if (auth.auth_method !== 'consumer' || !process.env.SSH_CONNECTION || process.env.HOME !== home) throw new Error('AGY isolated authentication is missing');
if (args.includes('models')) { process.stdout.write('gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\nclaude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\n'); process.exit(0); }
const marker = process.env.GEMINI_SUPERVISOR_TEST_MARKER;
const claims = JSON.parse(Buffer.from(auth.id_token.split('.')[1], 'base64url').toString('utf8'));
const get = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
if (get('--print') === '/usage') {
  if (process.env.GEMINI_SUPERVISOR_TEST_MODE === 'usage-unavailable') { process.stderr.write('HTTP 503 quota lookup temporarily unavailable\n'); process.exit(1); }
  const exhausted = (process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMPTY_EMAILS || '').split(',').includes(claims.email);
  const low = (process.env.GEMINI_SUPERVISOR_TEST_QUOTA_LOW_EMAILS || '').split(',').includes(claims.email);
  const claudeExhausted = (process.env.GEMINI_SUPERVISOR_TEST_3P_EMPTY_EMAILS || '').split(',').includes(claims.email);
  if (marker) appendFileSync(marker + '.quota', JSON.stringify({ email: claims.email, exhausted, low }) + '\n');
  process.stdout.write(JSON.stringify({ conversation_id: '', status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(Date.now()+86400000).toISOString() },
      { id: 'gemini-5h', window: '5h', remaining_fraction: exhausted ? 0 : low ? 0.04 : 0.7, reset_time: new Date(Date.now()+7200000).toISOString() },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: new Date(Date.now()+86400000).toISOString() },
      { id: '3p-5h', window: '5h', remaining_fraction: claudeExhausted ? 0 : 0.8, reset_time: new Date(Date.now()+7200000).toISOString() },
    ] },
  ] } } }) + '\n'); process.exit(0);
}
const sessionFile = path.join(directory, 'fixture-session.json');
const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : null;
const attempt = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').length + 1 : 1;
const id = saved?.id || 'test-agy-conversation';
if (get('--conversation') && get('--conversation') !== saved?.id) throw new Error('Wrong AGY conversation');
appendFileSync(marker, JSON.stringify({ home, email: claims.email, resume: get('--conversation'), progress: saved?.progress, cwd: process.cwd(), model: get('--model'), effort: get('--effort'), authMethod: auth.auth_method, apiKeyPresent: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.AGY_LLM_GATEWAY_API_KEY), args }) + '\n');
if (get('--log-file')) writeFileSync(get('--log-file'), `Using file-based token storage because SSH session detected\n${auth.token.access_token}\n`);
writeFileSync(sessionFile, JSON.stringify({ id, progress: 'first-step-completed' }));
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
emit({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), model: get('--model'), permission_mode: get('--mode') } });
const mode = process.env.GEMINI_SUPERVISOR_TEST_MODE || 'quota-once';
// Accounts listed here die mid-run after real work: the CLI crashes, or hangs silently.
if ((process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS || '').split(',').includes(claims.email)) {
  writeFileSync(path.join(process.cwd(), 'completed-work.txt'), 'preserve AGY completed work');
  emit({ event: 'step_update', step_update: { step_type: 'write_to_file', conversation_id: id, state: 'DONE' } });
  if (process.env.GEMINI_SUPERVISOR_TEST_DEAD_KIND === 'hang') setInterval(() => {}, 1000);
  else { process.stderr.write('fatal: agy crashed\n'); process.exitCode = 3; setTimeout(() => process.exit(3), 50); }
} else
if (mode === 'permission-denied') {
  emit({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', conversation_id: id, state: 'ERROR', tool_info: { error: { type: 'TOOL_ERROR', message: 'permission check failed: user denied permission to run command' } } } });
  emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: '', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] } });
  process.stderr.write('jetski: no output produced — a tool required the command permission that headless mode cannot prompt for, so it was auto-denied.\n');
} else if (mode === 'empty-success') {
  emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: '  \n' } });
} else if (mode === 'no-result') {
  emit({ event: 'step_update', step_update: { step_type: 'agent_response', conversation_id: id, text_delta: 'unfinished response' } });
} else if (['stderr-quota', 'log-quota'].includes(mode) && attempt === 1) {
  writeFileSync(path.join(process.cwd(),'completed-work.txt'),'preserve AGY completed work');
  emit({ event:'step_update', step_update:{ step_type:'write_to_file', conversation_id:id, state:'DONE' } });
  const message = 'Individual quota reached. Resets in 2h42m39s.';
  if (mode === 'stderr-quota') process.stderr.write('AGY_ERROR: '+JSON.stringify({ status:'RESOURCE_EXHAUSTED',code:429,retryable:true,message })+'\n');
  else appendFileSync(get('--log-file'), 'E1002 00:00:00 agent executor error: RESOURCE_EXHAUSTED (code 429): '+message+'\n');
  setInterval(()=>{},1000);
} else if (mode === 'quota-all' || mode === 'quota-once' && attempt === 1) {
  writeFileSync(path.join(process.cwd(), 'completed-work.txt'), 'preserve AGY completed work');
  emit({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_file', conversation_id: id } });
  emit({ event: 'result', result: { status: 'ERROR', conversation_id: id, error: { code: 'RESOURCE_EXHAUSTED', message: 'daily quota exceeded', retryDelay: '120s' } } });
  process.exitCode = 1;
} else if (mode === 'auth') {
  emit({ event: 'result', result: { status: 'ERROR', error: 'invalid_grant' } }); process.exitCode = 1;
} else {
  emit({ event: 'step_update', step_update: { step_type: 'agent_response', conversation_id: id, text_delta: 'fake native reply' } });
  if (mode === 'stale-quota') {
    emit({ event:'step_update', step_update:{step_type:'agent_response',conversation_id:id,state:'DONE',text_delta:'completed new response'} });
    emit({ event:'result',result:{status:'ERROR',conversation_id:id,response:'completed new response',error:'Individual quota reached. Resets in 2h42m39s.'} });
  } else {
    if (mode === 'success-warning') process.stderr.write('Warning: example quota documentation mentions RESOURCE_EXHAUSTED (429).\n');
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: 'AGY finished', usage: { input_tokens: 12, output_tokens: 4 } } });
  }
}
