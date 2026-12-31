#!/usr/bin/env node
// antigravity-crew: run Antigravity CLI (agy) work as background jobs from Claude Code or any shell.
// Jobs live in the tray's shared daemon (state in %LOCALAPPDATA%\GeminiCliSupervisorMcp), so they keep
// running when the calling agent, its shell or its context goes away. When the account running a job
// dies (quota, lost sign-in, ineligible account, crash or stall) the daemon continues the exact
// conversation on the next saved account.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';
import { normalizeCliEvent } from '../src/agy-runtime.mjs';

const VERSION = '1.0.0';
const OWNER_ID = 'crew:antigravity';
const OWNER_LABEL = 'antigravity-crew';
const TERMINAL = new Set(['succeeded', 'failed', 'quota_exhausted', 'authentication_required', 'provider_unsupported', 'stopped', 'timed_out', 'interrupted']);
const HANDOFF = '\n\n---\nYou are a background worker. Nobody can answer questions while you work: make reasonable decisions and keep going. When you finish, end with a short handoff: what you changed, the files, the checks you ran and their results, and anything left open.';
const SELF = fileURLToPath(import.meta.url);
const crewHome = process.env.ANTIGRAVITY_CREW_HOME || path.join(os.homedir(), '.antigravity-crew');

function usage() {
  return `antigravity-crew ${VERSION}

  start [prompt] -C <dir> -n <name> --owner <agent> [--prompt-file f] [-m model] [--account id]
        [--mode yolo|plan|auto_edit|default] [--timeout min] [--stall sec] [--no-failover]
        [--pin] [--worktree] [--raw] [--wait]
  wait <id...> [--any] [--timeout sec]       block until done (default 540 s); exit 2 = still running
  list [--active] [--all] [--owner agent]    jobs of the last 24 h
  status <id>                                one job, with every account it used
  result <id> [--full]                       final answer, account switches, git changes
  tail <id> [-n 30]                          what the worker is doing now
  send <id> <prompt> [--account id] [--wait] same conversation, new turn (new id)
  resume <id> [extra] [--account id] [--wait] continue a failed, stopped or interrupted job (new id)
  cancel <id>
  accounts                                   saved accounts, quota and availability
  doctor
  install-skill                              register the Claude Code skill`;
}

function parse(argv) {
  const flags = {}; const rest = [];
  const valued = new Set(['C', 'n', 'owner', 'prompt-file', 'm', 'account', 'mode', 'timeout', 'stall', 'n-lines']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { rest.push(...argv.slice(i + 1)); break; }
    const long = /^--([a-z-]+)$/.exec(arg); const short = /^-([A-Za-z])$/.exec(arg);
    const key = long?.[1] || short?.[1];
    if (!key) { rest.push(arg); continue; }
    if (key === 'n' && rest.length && ['tail'].includes(rest[0])) { flags['n-lines'] = argv[++i]; continue; }
    if (valued.has(key)) { if (i + 1 >= argv.length) throw new Error(`${arg} needs a value.`); flags[key] = argv[++i]; }
    else flags[key] = true;
  }
  return { flags, rest };
}

let remote;
async function daemon() {
  if (remote) return remote;
  remote = new RemoteGeminiSupervisor({ ownerId: OWNER_ID });
  remote.ownerLabel = OWNER_LABEL;
  await remote.initialize();
  if (remote.ownerLabel !== OWNER_LABEL) { await remote.call('ownerLabel', { label: OWNER_LABEL }); remote.ownerLabel = OWNER_LABEL; }
  return remote;
}
const call = async (method, args) => (await daemon()).call(method, args);

function meta(id, value) {
  const file = path.join(crewHome, 'jobs', `${id}.json`);
  if (value === undefined) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } }
  mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2));
}

async function allJobs() { return (await call('status', { limit: 500 })).jobs; }
async function resolve(id) {
  if (!id) throw new Error('Give a job id (or its first characters).');
  const jobs = await allJobs();
  const found = jobs.filter(job => job.jobId === id || job.jobId.startsWith(id));
  if (found.length === 1) return found[0];
  throw new Error(found.length ? `${id} matches ${found.length} jobs; give more characters.` : `No antigravity-crew job ${id}. Run list --all.`);
}

const short = id => String(id || '').slice(0, 8);
function ago(iso) {
  if (!iso) return '-';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`;
}
const dur = ms => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`; };

let accountNames;
async function accountName(id) {
  if (!id) return '-';
  if (!accountNames) {
    accountNames = new Map();
    try { for (const row of (await call('accounts', {})).accounts) accountNames.set(row.id, row.email && row.label && row.label !== row.email ? `${row.label} <${row.email}>` : row.email || row.label || row.id); } catch {}
  }
  return accountNames.get(id) || id;
}

async function line(job) {
  const m = meta(job.jobId);
  const switches = job.accountSwitches ? ` · ${job.accountSwitches} switch${job.accountSwitches > 1 ? 'es' : ''}` : '';
  return `${short(job.jobId)}  ${job.state.padEnd(22)} ${String(m.name || job.title).slice(0, 40).padEnd(40)} ${String(job.group || '-').padEnd(12)} ${await accountName(job.accountId)}${switches}  ${ago(job.updatedAt)} ago`;
}

async function attemptsText(job) {
  const out = [];
  for (const [i, attempt] of (job.accountAttempts || []).entries()) {
    const what = attempt.failureKind ? ` → ${attempt.failureKind}${attempt.failedOverTo ? `, continued on ${await accountName(attempt.failedOverTo)}` : ''}` : attempt.endedAt ? (attempt.exitCode === 0 ? ' → ok' : ` → exit ${attempt.exitCode}`) : ' → running';
    out.push(`  ${i + 1}. ${await accountName(attempt.accountId)}${attempt.resumedSessionId ? ' (resumed)' : ''}${what}`);
  }
  return out;
}

function events(stdout) {
  const rows = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let value; try { value = JSON.parse(raw); } catch { continue; }
    const step = value.step_update;
    const event = normalizeCliEvent(value);
    if (event.type === 'tool_use') {
      if (step?.state === 'ACTIVE' || !step?.state) rows.push({ kind: 'tool', text: `${event.tool_name}${step?.tool_info?.parameters ? ' ' + JSON.stringify(step.tool_info.parameters).slice(0, 160) : ''}` });
      else if (step?.state === 'ERROR') rows.push({ kind: 'tool-error', text: `${event.tool_name}: ${JSON.stringify(step.tool_info?.error || {}).slice(0, 200)}` });
    } else if (event.type === 'message' && event.content) {
      const last = rows.at(-1);
      if (last?.kind === 'text') last.text += event.content; else rows.push({ kind: 'text', text: event.content });
    } else if (event.type === 'result') rows.push({ kind: 'result', text: event.response || '', error: event.error });
    else if (event.type === 'provider_error') rows.push({ kind: 'error', text: JSON.stringify(event.error).slice(0, 300) });
  }
  return rows;
}

function gitChanges(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'status', '--short', '--untracked-files=all'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 });
    return out.trim() ? out.trimEnd().split(/\r?\n/) : [];
  } catch { return null; }
}

async function report(job, { full = false } = {}) {
  const m = meta(job.jobId);
  const out = [`${short(job.jobId)}  ${m.name || job.title}  [${job.state}]`, `  id ${job.jobId}`, `  folder ${job.cwd}`];
  if (m.worktree) out.push(`  worktree branch ${m.branch} (${m.worktree})`);
  out.push(`  model ${job.model} · ${dur(job.elapsedMs)} · conversation ${job.sessionId || '-'}`);
  out.push(`  accounts:`, ...await attemptsText(job));
  if (job.lastError) out.push(`  error: ${String(job.lastError).slice(0, full ? 4000 : 600)}`);
  let rows = [];
  try { rows = events((await call('output', { jobId: job.jobId, maxChars: 100000 })).stdout); } catch {}
  const final = [...rows].reverse().find(row => row.kind === 'result' && row.text)?.text || [...rows].reverse().find(row => row.kind === 'text')?.text || job.lastText || '';
  if (full) {
    const tools = rows.filter(row => row.kind.startsWith('tool'));
    if (tools.length) out.push('', `steps (${tools.length}):`, ...tools.map(row => `  ${row.kind === 'tool-error' ? '!' : '-'} ${row.text}`));
  }
  out.push('', final.trim() ? (full ? final.trim() : final.trim().slice(-6000)) : '(no final answer)');
  const changes = TERMINAL.has(job.state) ? gitChanges(job.cwd) : null;
  if (changes) out.push('', changes.length ? `git changes in ${job.cwd}:` : 'git: no uncommitted changes', ...changes.slice(0, full ? 500 : 40).map(row => `  ${row}`));
  return out.join('\n');
}

async function waitFor(ids, { any = false, seconds = 540 } = {}) {
  const deadline = Date.now() + seconds * 1000;
  let jobs;
  for (;;) {
    const left = deadline - Date.now();
    const result = await call('wait', { jobIds: ids, timeoutMs: Math.max(0, Math.min(55000, left)), mode: any ? 'any' : 'all' });
    jobs = result.jobs;
    if (result.completed || left <= 0) break;
  }
  for (const job of jobs.filter(job => TERMINAL.has(job.state))) console.log(await report(job), '\n');
  const running = jobs.filter(job => !TERMINAL.has(job.state));
  for (const job of running) console.log(`${short(job.jobId)} still ${job.state} (${await accountName(job.accountId)}). Run wait again.`);
  const done = any ? running.length < jobs.length : !running.length;
  process.exitCode = done ? 0 : 2;
}

function worktree(cwd, label) {
  const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const branch = `antigravity-crew/${label}`;
  const dir = path.join(path.dirname(top), `${path.basename(top)}.agy-crew`, label);
  execFileSync('git', ['-C', top, 'worktree', 'add', '-b', branch, dir], { stdio: 'ignore' });
  return { dir: path.join(dir, path.relative(top, path.resolve(cwd))), branch, worktree: dir };
}

function promptFrom(flags, rest) {
  if (flags['prompt-file']) return readFileSync(flags['prompt-file'], 'utf8').replace(/^\uFEFF/, '');
  if (rest.length) return rest.join(' ');
  if (!process.stdin.isTTY) { try { return readFileSync(0, 'utf8'); } catch {} }
  return '';
}

function options(flags) {
  const out = {};
  if (flags.m) out.model = flags.m;
  if (flags.account) out.accountId = flags.account;
  if (flags.mode) out.approvalMode = flags.mode;
  if (flags.timeout) out.timeoutSeconds = Math.round(Number(flags.timeout) * 60);
  if (flags.stall) out.stallSeconds = Number(flags.stall);
  if (flags['no-failover']) out.failover = false;
  if (flags.pin) out.autoRotate = false;
  return out;
}

async function start(flags, rest) {
  let prompt = promptFrom(flags, rest).trim();
  if (!prompt) throw new Error('Give the task as text, --prompt-file or stdin.');
  if (!flags.raw) prompt += HANDOFF;
  let cwd = path.resolve(flags.C || process.cwd());
  const name = String(flags.n || prompt.split(/\r?\n/, 1)[0]).slice(0, 120);
  const label = `${new Date().toISOString().replace(/\D/g, '').slice(2, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  let tree = null;
  if (flags.worktree) { tree = worktree(cwd, label); cwd = tree.dir; }
  const job = await call('dispatch', { cwd, prompt, title: name, group: String(flags.owner || 'claude').slice(0, 64), timeoutSeconds: 3600, ...options(flags) });
  meta(job.jobId, { name, owner: flags.owner || null, cwd, ...(tree ? { branch: tree.branch, worktree: tree.worktree } : {}), startedAt: new Date().toISOString() });
  console.log(`started ${short(job.jobId)} (${job.jobId})  ${job.state} on ${await accountName(job.accountId)} · ${job.model}${tree ? `\n  worktree ${tree.worktree} on branch ${tree.branch}` : ''}`);
  if (flags.wait) await waitFor([job.jobId]);
}

async function followup(kind, flags, rest) {
  const job = await resolve(rest[0]);
  if (!TERMINAL.has(job.state)) throw new Error(`${short(job.jobId)} is ${job.state}. Wait for it or cancel it first.`);
  let prompt = rest.slice(1).join(' ').trim() || (flags['prompt-file'] ? readFileSync(flags['prompt-file'], 'utf8') : '');
  if (kind === 'send' && !prompt) throw new Error('send needs the follow-up text.');
  if (kind === 'resume') {
    if (job.state === 'succeeded') throw new Error(`${short(job.jobId)} already succeeded; use send for a follow-up.`);
    prompt = `Continue the original task from this conversation. It stopped (${job.state}${job.lastError ? `: ${String(job.lastError).slice(0, 300)}` : ''}). Inspect the current project state first, keep completed work, and finish only what remains.${prompt ? `\n\n${prompt}` : ''}`;
  }
  if (!flags.raw) prompt += HANDOFF;
  const child = await call('continue', { jobId: job.jobId, prompt, options: options(flags) });
  const parentMeta = meta(job.jobId);
  meta(child.jobId, { ...parentMeta, parent: job.jobId, startedAt: new Date().toISOString() });
  console.log(`${kind === 'send' ? 'sent' : 'resumed'} as ${short(child.jobId)} (${child.jobId})  ${child.state} on ${await accountName(child.accountId)}, same conversation ${child.sessionId}`);
  if (flags.wait) await waitFor([child.jobId]);
}

async function doctor() {
  const health = await call('health', {});
  const skill = path.join(os.homedir(), '.claude', 'skills', 'antigravity-crew', 'SKILL.md');
  console.log([
    `antigravity-crew ${VERSION}`,
    `agy ${health.cliVersion || '-'}${health.cliError ? ` (${health.cliError})` : ''}`,
    `daemon pid ${health.daemonPid} · concurrency ${health.concurrency} · state ${health.stateDir}`,
    `accounts ready ${health.readyAccountCount} · available ${health.availableAccountCount}`,
    `quota switching ${health.rotation.enabled ? 'on' : 'off'} · account failover ${health.rotation.accountFailover ? 'on' : 'off'} (crash/stall budget ${health.rotation.maxFailureSwitches}, stall ${health.rotation.stallSeconds}s)`,
    `skill ${existsSync(skill) ? skill : 'not installed (run install-skill)'}`,
    health.readyForJobs ? 'ready' : 'NOT READY: no available account or agy missing',
  ].join('\n'));
  if (!health.readyForJobs) process.exitCode = 1;
}

async function accounts() {
  const { accounts: rows, rotation } = await call('accounts', {});
  for (const row of rows) {
    const quota = row.quota?.buckets?.map(b => `${b.window} ${b.remainingPercent}%`).join(', ') || 'quota unknown';
    const state = row.available ? 'available' : row.authRequired || !row.ready ? 'needs sign-in' : row.providerUnsupported ? 'not eligible' : row.cooldownUntil ? `cooling until ${row.cooldownUntil}` : row.enabled === false ? 'disabled' : 'unavailable';
    console.log(`${row.id}  ${String(row.label || row.email).padEnd(32)} ${state.padEnd(14)} ${quota}${row.inUse ? ' · in use' : ''}`);
  }
  console.log(`quota switching ${rotation.enabled ? 'on' : 'off'} · account failover ${rotation.accountFailover ? 'on' : 'off'}`);
}

function installSkill() {
  const source = path.join(path.dirname(SELF), '..', 'skills', 'antigravity-crew', 'SKILL.md');
  const target = path.join(os.homedir(), '.claude', 'skills', 'antigravity-crew', 'SKILL.md');
  const text = readFileSync(source, 'utf8').replaceAll('{{CREW}}', SELF.replaceAll('\\', '/'));
  mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text);
  console.log(`installed ${target}`);
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const { flags, rest } = parse([command, ...argv].filter(Boolean));
  rest.shift();
  switch (command) {
    case 'start': return start(flags, rest);
    case 'wait': {
      if (!rest.length) throw new Error('wait needs job ids.');
      const ids = []; for (const id of rest) ids.push((await resolve(id)).jobId);
      return waitFor(ids, { any: Boolean(flags.any), seconds: Number(flags.timeout || 540) });
    }
    case 'list': {
      let jobs = await allJobs();
      if (flags.active) jobs = jobs.filter(job => !TERMINAL.has(job.state));
      else if (!flags.all) jobs = jobs.filter(job => Date.now() - Date.parse(job.updatedAt) < 86400000);
      if (flags.owner) jobs = jobs.filter(job => job.group === flags.owner);
      if (!jobs.length) { console.log('no jobs'); return; }
      for (const job of jobs) console.log(await line(job));
      return;
    }
    case 'status': {
      const job = await resolve(rest[0]);
      console.log([await line(job), `  id ${job.jobId}`, `  folder ${job.cwd}`, `  conversation ${job.sessionId || '-'}`, '  accounts:', ...await attemptsText(job), ...(job.waitingReason ? [`  waiting: ${job.waitingReason}`] : []), ...(job.lastError ? [`  error: ${job.lastError}`] : [])].join('\n'));
      return;
    }
    case 'result': return console.log(await report(await resolve(rest[0]), { full: Boolean(flags.full) }));
    case 'tail': {
      const job = await resolve(rest[0]);
      const rows = events((await call('output', { jobId: job.jobId, maxChars: 100000 })).stdout);
      const count = Number(flags['n-lines'] || 30);
      console.log(`${await line(job)}`);
      for (const row of rows.slice(-count)) console.log(`  ${{ tool: '-', 'tool-error': '!', text: '>', result: '=', error: '!!' }[row.kind]} ${row.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      return;
    }
    case 'send': return followup('send', flags, rest);
    case 'resume': return followup('resume', flags, rest);
    case 'cancel': { const job = await resolve(rest[0]); const out = await call('abort', { jobId: job.jobId }); console.log(`${short(out.jobId)} ${out.state}`); return; }
    case 'accounts': return accounts();
    case 'doctor': return doctor();
    case 'install-skill': return installSkill();
    case undefined: case 'help': case '--help': case '-h': console.log(usage()); return;
    default: throw new Error(`Unknown command ${command}.\n\n${usage()}`);
  }
}

main().catch(error => { console.error(error.message || String(error)); process.exitCode = 1; });
