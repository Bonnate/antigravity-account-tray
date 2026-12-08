import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { stateRoot } from './google-login.mjs';

export class RemoteGeminiSupervisor {
  constructor({ stateDir = stateRoot(), ownerId } = {}) {
    this.stateDir = path.resolve(stateDir);
    const thread = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
    this.ownerId = ownerId || (thread ? `codex:${createHash('sha256').update(thread).digest('hex').slice(0, 32)}` : `client:${randomUUID()}`);
    if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(this.ownerId)) throw new Error('Invalid Gemini Owner ID.');
    this.ownerLabel = 'Codex · Gemini CLI';
  }
  async initialize() {
    if (this.connecting) return this.connecting;
    this.connecting = this.connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  async connect() {
    let spawned = false;
    let lastError = 'No Gemini daemon endpoint.';
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const endpoint = JSON.parse(readFileSync(path.join(this.stateDir, 'daemon.json'), 'utf8'));
        if (endpoint.version !== '0.6.0' || endpoint.stateDir !== this.stateDir || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw new Error('Gemini daemon metadata needs a compatible restart.');
        this.secret = readFileSync(path.join(this.stateDir, 'daemon.secret'), 'utf8').trim();
        this.port = endpoint.port;
        if (!/^[a-f0-9]{64}$/.test(this.secret)) throw new Error('Invalid local daemon secret.');
        const owner = await this.request('ownerInfo', {}, 1500);
        this.ownerLabel = owner.label;
        return;
      } catch (error) { lastError = error.message; }
      if (!spawned) {
        spawned = true; mkdirSync(this.stateDir, { recursive: true });
        const log = openSync(path.join(this.stateDir, 'daemon.log'), 'a', 0o600);
        try {
          const child = spawn(process.execPath, [fileURLToPath(new URL('./daemon.mjs', import.meta.url))], {
            cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, GEMINI_SUPERVISOR_STATE_DIR: this.stateDir },
            detached: true, windowsHide: true, stdio: ['ignore', log, log],
          });
          child.on('error', () => {}); child.unref();
        } finally { closeSync(log); }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Cannot connect to Gemini CLI daemon: ${lastError}. Check ${path.join(this.stateDir, 'daemon.log')}.`);
  }
  async request(method, args = {}, timeoutMs = 65000) {
    const response = await fetch(`http://127.0.0.1:${this.port}/rpc`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, args, owner: { id: this.ownerId, label: this.ownerLabel, proof: createHmac('sha256', this.secret).update(this.ownerId).digest('hex') } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const value = await response.json();
    if (!response.ok || value.error) throw new Error(value.error || `Gemini daemon HTTP ${response.status}.`);
    return value.result;
  }
  async call(method, args = {}) {
    // Never blindly retry a mutation after a transport failure: dispatch may have succeeded.
    await this.initialize();
    return this.request(method, args);
  }
  async resumeOwner(recoveryToken) {
    const owner = await this.call('ownerResume', { recoveryToken });
    this.ownerId = owner.id; this.ownerLabel = owner.label; return owner;
  }
}
