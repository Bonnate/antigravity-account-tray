import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { GeminiCliSupervisor } from './supervisor.mjs';

const supervisor = new GeminiCliSupervisor();
const root = supervisor.stateDir;
mkdirSync(root, { recursive: true });
const lockFile = path.join(root, 'daemon.lock');
const endpointFile = path.join(root, 'daemon.json');
const secretFile = path.join(root, 'daemon.secret');
const ownersFile = path.join(root, 'owners.json');
const active = new Set(['queued', 'starting', 'running', 'switching_account']);
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } }
if (existsSync(lockFile)) {
  const previous = JSON.parse(readFileSync(lockFile, 'utf8'));
  if (alive(previous.pid)) process.exit(0);
  unlinkSync(lockFile);
}
let descriptor;
try { descriptor = openSync(lockFile, 'wx', 0o600); }
catch (error) { if (error.code === 'EEXIST') process.exit(0); throw error; }
writeFileSync(descriptor, JSON.stringify({ pid: process.pid })); closeSync(descriptor);
const releaseLock = () => {
  if (existsSync(lockFile) && JSON.parse(readFileSync(lockFile, 'utf8')).pid === process.pid) unlinkSync(lockFile);
};
process.on('exit', releaseLock);
try { writeFileSync(secretFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const secret = readFileSync(secretFile, 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid Gemini daemon secret. Existing state was preserved.');
const owners = new Map(existsSync(ownersFile) ? JSON.parse(readFileSync(ownersFile, 'utf8')).owners.map(row => [row.id, row]) : []);
function atomic(file, value) { const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); renameSync(temp, file); }
function proof(id) { return createHmac('sha256', secret).update(id).digest('hex'); }
function equal(a, b) { return /^[a-f0-9]{64}$/.test(String(a)) && /^[a-f0-9]{64}$/.test(String(b)) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
function requireOwner(input) {
  if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(input?.id || '') || !equal(input.proof, proof(input.id))) throw new Error('Owner authentication rejected.');
  if (!owners.has(input.id)) {
    owners.set(input.id, { id: input.id, label: String(input.label || 'Codex · Gemini CLI').slice(0, 80), createdAt: new Date().toISOString() });
    atomic(ownersFile, { version: 1, owners: [...owners.values()] });
  }
  return owners.get(input.id);
}
function ownJob(id, owner) {
  const job = supervisor.jobs.get(id);
  if (!job || job.ownerId !== owner.id) throw new Error(`Unknown job in this Owner: ${id}`);
  return job;
}
function availableWorkspace(cwd, owner) {
  const target = supervisor.validateCwd(cwd).toLowerCase();
  if ([...supervisor.jobs.values()].some(job => active.has(job.state) && job.ownerId !== owner.id && job.cwd.toLowerCase() === target)) throw new Error('This workspace has an active job owned by another conversation. Wait for that job to finish.');
}
function ownIds(ids, owner, limit = 50) {
  const selected = ids?.length ? ids : [...supervisor.jobs.values()].filter(job => job.ownerId === owner.id).slice(-limit).map(job => job.jobId);
  selected.forEach(id => ownJob(id, owner));
  return selected;
}
async function invoke(method, args, owner) {
  switch (method) {
    case 'health': return { ...supervisor.health(args.model), daemonPid: process.pid, daemonUptimeSeconds: Math.floor(process.uptime()), owner, daemonVersion: '0.6.0' };
    case 'models': return supervisor.modelsInfo(args.model);
    case 'quota': return supervisor.quotaInfo(args.accountId, args.model);
    case 'ownerInfo': return { ...owner, ...(args.includeRecoveryToken ? { recoveryToken: `${owner.id}.${proof(owner.id)}` } : {}) };
    case 'ownerResume': {
      const token = String(args.recoveryToken || '');
      const index = token.lastIndexOf('.');
      const id = token.slice(0, index);
      if (index < 1 || !owners.has(id) || !equal(token.slice(index + 1), proof(id))) throw new Error('Invalid Owner recovery token.');
      return owners.get(id);
    }
    case 'ownerLabel': {
      const label = String(args.label || '').trim();
      if (!label || label.length > 80) throw new Error('Owner label must contain 1-80 characters.');
      owner.label = label;
      for (const job of supervisor.jobs.values()) if (job.ownerId === owner.id) job.ownerLabel = label;
      atomic(ownersFile, { version: 1, owners: [...owners.values()] }); supervisor.persist(); return owner;
    }
    case 'accounts': return { activeAccountId: supervisor.accounts.read().activeId, accounts: supervisor.listAccounts(args.model), rotation: supervisor.accounts.policy(), credentialStorage: process.platform === 'darwin' ? 'AES-256-GCM with a macOS Keychain key' : 'Windows DPAPI (CurrentUser)' };
    case 'accountSelect': return supervisor.accounts.select(args.accountId);
    case 'accountCooldownClear': return supervisor.accounts.clearCooldown(args.accountId);
    case 'accountEnabled': return supervisor.accounts.setEnabled(args.accountId, args.enabled);
    case 'rotation': return args.settings ? supervisor.accounts.setPolicy(args.settings) : supervisor.accounts.policy();
    case 'dispatch': {
      availableWorkspace(args.cwd, owner);
      return supervisor.createJob({ ...args, ownerId: owner.id, ownerLabel: owner.label });
    }
    case 'batch': {
      // Preflight every input before queueing, so validation cannot leave a partial batch.
      if (!Array.isArray(args.jobs) || !args.jobs.length || args.jobs.length > 20) throw new Error('Batch must contain 1-20 jobs.');
      for (const job of args.jobs) {
        availableWorkspace(job.cwd, owner);
        supervisor.createJob({ ...job, validateOnly: true });
      }
      const jobs = args.jobs.map(job => supervisor.createJob({ ...job, group: args.group || job.group, ownerId: owner.id, ownerLabel: owner.label }));
      return { group: args.group || null, jobs };
    }
    case 'status': return { jobs: ownIds(args.jobIds, owner, args.limit || 50).reverse().map(id => supervisor.getJob(id)) };
    case 'wait': return supervisor.wait(ownIds(args.jobIds, owner), args.timeoutMs ?? 10000, args.mode || 'all');
    case 'output': ownJob(args.jobId, owner); return supervisor.output(args.jobId, args.maxChars);
    case 'continue':
    case 'retry': {
      const parent = ownJob(args.jobId, owner);
      if (args.modelFamily === 'claude' && !parent.model?.startsWith('claude-')) throw new Error('Claude continuation/retry requires an owned Claude job. Start with claude_dispatch for a new Claude task.');
      availableWorkspace(parent.cwd, owner);
      return method === 'continue' ? supervisor.continueJob(args.jobId, args.prompt, args.options || {}) : supervisor.retryJob(args.jobId, args.options || {});
    }
    case 'abort': ownJob(args.jobId, owner); return supervisor.abort(args.jobId);
    case 'setConcurrency': {
      if (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 8) throw new Error('concurrency must be 1-8.');
      supervisor.concurrency = args.concurrency; supervisor.pumpQueue(); return { concurrency: supervisor.concurrency };
    }
    case 'shutdown': {
      if ([...supervisor.jobs.values()].some(job => active.has(job.state)) || supervisor.runningCount) throw new Error('Cannot stop daemon while jobs are active.');
      setTimeout(() => http.close(() => process.exit(0)), 50); return { stopped: true };
    }
    default: throw new Error('Unknown Gemini daemon method.');
  }
}

await supervisor.initialize();
const http = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (request.method !== 'POST' || request.url !== '/rpc' || request.headers.origin || !equal(request.headers.authorization?.replace(/^Bearer /, ''), secret)) {
    response.writeHead(403); response.end(JSON.stringify({ error: 'Unauthorized local request.' })); return;
  }
  let body = '';
  try {
    for await (const chunk of request) { body += chunk; if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw new Error('Request too large.'); }
    const value = JSON.parse(body);
    const owner = requireOwner(value.owner);
    const result = await invoke(value.method, value.args || {}, owner);
    response.end(JSON.stringify({ result }));
  } catch (error) { response.writeHead(400); response.end(JSON.stringify({ error: error.message })); }
});
http.requestTimeout = 70000;
await new Promise((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve); });
atomic(endpointFile, { version: '0.6.0', pid: process.pid, port: http.address().port, stateDir: root, startedAt: new Date().toISOString() });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const job of supervisor.jobs.values()) if (active.has(job.state)) supervisor.abort(job.jobId);
  http.close(() => process.exit(0));
});
console.error(`Gemini CLI daemon ready (pid ${process.pid}).`);
