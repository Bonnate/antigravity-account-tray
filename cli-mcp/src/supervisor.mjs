import { EventEmitter } from "node:events";
import { compareAccountRouting } from './account-routing.mjs';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  openSync, readSync, closeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AccountStore } from "./accounts.mjs";
import { credentialRedactor } from "./redact.mjs";
import { classifyFailure, nativeAgyError } from "./quota.mjs";
import { queryAgyQuota, evaluateQuotaThreshold } from './agy-quota.mjs';
import { resolveAgyModel, configuredAgyModels } from './agy-model-policy.mjs';
import { AGY_MODEL, configuredRuntime, agyCommand, agyModels, createAgyArgs, prepareAgy, finishAgy, captureAgy, agyTokenFile, assertAgyProjectSettings, normalizeCliEvent } from './agy-runtime.mjs';
import {
  createGeminiCliArgs,
  GEMINI_MODEL,
  GEMINI_THINKING_LEVEL,
} from "./model-policy.mjs";
import {
  assertGoogleLoginProjectSettings,
  createGoogleLoginEnvironment,
  ensureGoogleLoginSettings,
  GOOGLE_LOGIN_AUTH_TYPE,
  googleLoginStatus,
  resolveCliHome,
  stateRoot,
} from "./google-login.mjs";

const ACTIVE = new Set(["queued", "starting", "running", "switching_account"]);
const TERMINAL = new Set(["succeeded", "failed", "quota_exhausted", "authentication_required", "provider_unsupported", "stopped", "timed_out", "interrupted"]);
const QUOTA_PATTERN = /\b429\b|RESOURCE_EXHAUSTED|quota.{0,40}(exceed|exhaust|limit)|rate.?limit|too many requests|resource exhausted/i;
const AUTH_PATTERN = /invalid_grant|unauthenticated|authentication (?:failed|required)|not (?:logged|signed) in|login required|sign[ -]?in (?:is )?required|manual authorization is required|re-?authenticat|run.*(?:gemini|login).*auth/i;

function isoNow() {
  return new Date().toISOString();
}

function tail(value, max = 24000) {
  const text = String(value ?? "");
  return text.length <= max ? text : text.slice(-max);
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

export function resolveGeminiCli() {
  if (process.env.GEMINI_SUPERVISOR_CLI_JS) return process.env.GEMINI_SUPERVISOR_CLI_JS;
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const installed = path.join(appData, "npm", "node_modules", "@google", "gemini-cli", "bundle", "gemini.js");
  if (existsSync(installed)) return installed;
  return null;
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'darwin') {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    return;
  }
  try {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    });
  } catch {}
}

function readTail(file, maxChars) {
  try {
    const text = readFileSync(file, "utf8");
    return tail(text, maxChars);
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

export function summarizeJob(job) {
  return {
    jobId: job.jobId,
    parentJobId: job.parentJobId ?? null,
    title: job.title,
    cwd: job.cwd,
    state: job.state,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt ?? null,
    updatedAt: job.updatedAt,
    endedAt: job.endedAt ?? null,
    elapsedMs: job.startedAt ? Math.max(0, Date.parse(job.endedAt || isoNow()) - Date.parse(job.startedAt)) : 0,
    attemptCount: job.attemptCount ?? 0,
    accountId: job.accountId ?? null,
    initialAccountId: job.initialAccountId ?? job.accountId ?? null,
    ownerId: job.ownerId ?? null,
    ownerLabel: job.ownerLabel ?? null,
    group: job.group ?? null,
    runtime: job.runtime || 'gemini',
    authentication: job.authType === GOOGLE_LOGIN_AUTH_TYPE ? `Google account (${job.runtime === 'agy' ? 'Antigravity' : 'Gemini'} CLI OAuth)` : "legacy API-key job",
    accountSwitches: job.accountSwitches ?? Math.max(0, (job.attemptCount ?? 0) - 1),
    triedAccountIds: job.triedAccountIds ?? [],
    accountAttempts: job.accountAttempts ?? [],
    automaticAccountSwitching: job.autoRotate ?? false,
    maxAccountSwitches: job.maxAccountSwitches ?? 0,
    accountFailover: job.failover ?? false,
    failureSwitches: job.failureSwitches ?? 0,
    accountFailures: job.accountFailures ?? [],
    stallSeconds: job.stallSeconds ?? 0,
    waitingReason: job.waitingReason ?? null,
    sessionRootJobId: job.sessionRootJobId ?? job.jobId,
    model: job.model || GEMINI_MODEL,
    thinkingLevel: GEMINI_THINKING_LEVEL,
    actualModel: job.actualModel ?? null,
    actualCwd: job.actualCwd ?? null,
    usage: job.usage ?? null,
    credentialRenewals: job.credentialRenewals ?? 0,
    quotaBeforeRun: job.quotaBeforeRun ?? null,
    quotaDetection: job.quotaDetection ?? null,
    sessionId: job.sessionId ?? null,
    promptPreview: job.promptPreview,
    lastText: tail(job.lastText, 500),
    lastError: job.lastError ?? null,
    exitCode: job.exitCode ?? null,
    timeoutSeconds: job.timeoutSeconds,
  };
}

export class GeminiCliSupervisor extends EventEmitter {
  constructor({ stateDir = stateRoot(), cliHome, concurrency = process.env.GEMINI_SUPERVISOR_CONCURRENCY } = {}) {
    super();
    this.runtime = configuredRuntime();
    this.model = this.runtime === 'agy' ? AGY_MODEL : GEMINI_MODEL;
    this.stateDir = path.resolve(stateDir);
    this.cliHome = resolveCliHome(this.stateDir, cliHome);
    this.accounts = new AccountStore(this.stateDir, this.cliHome);
    this.busyAccounts = new Set();
    this.busyHomes = new Set();
    this.busyWorkspaces = new Set();
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.jobsFile = path.join(this.stateDir, "jobs.json");
    this.jobs = new Map();
    this.children = new Map();
    this.queue = [];
    this.runningCount = 0;
    this.concurrency = Math.min(8, Math.max(1, Number.parseInt(concurrency || "2", 10) || 2));
  }

  async initialize() {
    if (!['win32', 'darwin'].includes(process.platform)) throw new Error('This supervisor supports Windows and macOS.');
    if (process.platform === 'darwin') process.umask(0o077);
    for (const dir of [this.stateDir, this.jobsDir]) mkdirSync(dir, { recursive: true });
    ensureGoogleLoginSettings(this.cliHome);
    this.accounts.initialize();
    if (existsSync(this.jobsFile)) {
      const saved = JSON.parse(readFileSync(this.jobsFile, "utf8"));
      for (const job of Array.isArray(saved.jobs) ? saved.jobs : []) {
        if (ACTIVE.has(job.state)) {
          job.state = "interrupted";
          job.updatedAt = isoNow();
          job.endedAt = job.updatedAt;
          job.lastError = "The MCP server restarted during this run. Continue the saved Gemini session with gemini_continue.";
        }
        this.jobs.set(job.jobId, job);
      }
      this.persist();
    }
    if (this.runtime === 'agy') {
      const homes = new Map();
      for (const account of this.accounts.read().accounts.filter(row => !row.deletedAt)) homes.set(account.home, account.id);
      // The last job for a lineage owns any interrupted native token cache.
      for (const job of this.jobs.values()) if (job.runtime === 'agy') homes.set(job.homeDir, job.accountId);
      for (const [home, id] of homes) if (existsSync(agyTokenFile(home)) && !this.accounts.isInUse(id)) {
        const lease = this.accounts.lease(id);
        try { captureAgy(this.accounts, id, home); }
        finally { this.accounts.release(lease); }
      }
    }
  }

  resolveModel(model = this.model) {
    if (this.runtime === 'agy') return resolveAgyModel(model);
    if (model !== this.model) throw new Error('Claude models require the Antigravity CLI runtime.');
    return model;
  }

  listAccounts(model = this.model) {
    model = this.resolveModel(model);
    return this.accounts.list({ runtime: this.runtime, ...(this.runtime === 'agy' ? { model } : {}) }).sort(compareAccountRouting);
  }

  assertProject(cwd) {
    if (this.runtime === 'agy') assertAgyProjectSettings(cwd);
    else assertGoogleLoginProjectSettings(cwd);
  }

  health(model = this.model) {
    model = this.resolveModel(model);
    let cli = this.runtime === 'agy' ? null : resolveGeminiCli();
    let version = null;
    let cliError = null;
    if (this.runtime === 'agy') {
      try { const executable = agyCommand(); cli = executable.command; version = executable.version; }
      catch (error) { cliError = safeError(error); }
    } else if (cli && existsSync(cli)) {
      const result = spawnSync(process.execPath, [cli, "--version"], {
        env: createGoogleLoginEnvironment(this.cliHome),
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
      version = (result.stdout || "").trim().split(/\r?\n/).at(-1) || null;
      if (result.error || result.status !== 0) cliError = safeError(result.error || result.stderr || `exit ${result.status}`);
    } else {
      cliError = "Gemini CLI JavaScript entrypoint was not found. Reinstall it with npm install -g @google/gemini-cli.";
    }
    let accounts = [];
    let accountError = null;
    try { accounts = this.listAccounts(model); } catch (error) { accountError = safeError(error); }
    return {
      ok: Boolean(cli && version && !cliError),
      cliPath: cli,
      cliVersion: version,
      cliError,
      nodeVersion: process.version,
      stateDir: this.stateDir,
      concurrency: this.concurrency,
      runtime: this.runtime,
      model,
      configuredModels: this.runtime === 'agy' ? configuredAgyModels() : [{ model: this.model, thinkingLevel: GEMINI_THINKING_LEVEL }],
      thinkingLevel: GEMINI_THINKING_LEVEL,
      authentication: `Google account (${this.runtime === 'agy' ? 'Antigravity' : 'Gemini'} CLI OAuth)`,
      credentialIsolation: this.runtime === 'agy' ? 'Pinned native remote-session file storage in a per-job home with an encrypted CLI vault between runs.' : 'Per-job Gemini CLI home',
      providerCompatibility: { personalAccountSupportEnded: '2026-06-18', personalAccounts: 'Google no longer serves individual, Pro or Ultra accounts through legacy Gemini CLI. Use the official Antigravity CLI.', enterpriseAccounts: 'Requires an eligible Gemini Code Assist license and any required Cloud project.', source: 'https://github.com/google-gemini/gemini-cli/discussions/28017' },
      cliHome: this.cliHome,
      activeAccountId: this.accounts.read().activeId,
      automaticAccountSwitching: this.accounts.policy().enabled,
      rotation: this.accounts.policy(),
      loginCommand: "npm run login",
      accounts,
      readyAccountCount: accounts.filter((row) => row.ready).length,
      availableAccountCount: accounts.filter((row) => row.available).length,
      readyForJobs: Boolean(cli && version && !cliError && accounts.some((row) => row.available)),
      accountError,
      jobCounts: [...this.jobs.values()].reduce((out, job) => {
        out[job.state] = (out[job.state] || 0) + 1;
        return out;
      }, {}),
    };
  }

  persist() {
    const jobs = [...this.jobs.values()].slice(-500).map((job) => {
      const { prompt, ...stored } = job;
      return stored;
    });
    const temp = `${this.jobsFile}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, updatedAt: isoNow(), jobs }, null, 2)}\n`, "utf8");
    renameSync(temp, this.jobsFile);
  }

  publish(job) {
    job.updatedAt = isoNow();
    this.persist();
    this.emit("change", summarizeJob(job));
  }

  validateCwd(cwd) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("cwd must be an absolute path.");
    let stat;
    try { stat = statSync(cwd); } catch (error) { throw new Error(`cwd does not exist: ${safeError(error)}`); }
    if (!stat.isDirectory()) throw new Error("cwd must point to a directory.");
    return path.resolve(cwd);
  }

  requireReadyAccount(accountId = this.accounts.read().activeId, model = this.model) {
    const account = this.listAccounts(model).find(row => row.id === accountId);
    if (!account) throw new Error("Google sign-in is required. Select or add a CLI account with npm run accounts. No API key is needed.");
    if (account.error) throw new Error(`Google login configuration error: ${account.error}`);
    if (!account.ready) throw new Error(`Google sign-in is required. Run npm run login and finish Sign in with Google in the official ${this.runtime === 'agy' ? 'Antigravity' : 'Gemini'} CLI, then try again. No API key is needed.`);
    return account;
  }

  availableAccounts(excluded = [], model = this.model) {
    return this.listAccounts(model).filter(row => row.available && !row.error && !excluded.includes(row.id))
      .map(row => ({ ...row, routingInUse: row.routingInUse || this.busyAccounts.has(row.id) }))
      .sort(compareAccountRouting);
  }

  chooseAccount(accountId, autoRotate, model = this.model) {
    if (accountId) {
      const account = this.requireReadyAccount(accountId, model);
      if (account.providerUnsupported) throw new Error(`Google rejected this account in ${this.runtime} with UNSUPPORTED_CLIENT. This is a provider eligibility error; changing cooldown does not restore access.`);
      if (!account.available) throw new Error(`Account ${accountId} is disabled or cooling down until ${account.cooldownUntil || '(disabled)'}. Select another account or explicitly clear its cooldown.`);
      return account;
    }
    const selected = this.listAccounts(model).find(row => row.id === this.accounts.read().activeId && row.available);
    const account = autoRotate ? this.availableAccounts([], model)[0] : selected;
    if (account) return account;
    if (!this.listAccounts(model).some(row => row.ready)) this.requireReadyAccount(undefined, model);
    throw new Error('No available Google account: all saved accounts require login, are disabled, or are cooling down. Inspect gemini_accounts.');
  }

  async modelsInfo(model = this.model) {
    model = this.resolveModel(model);
    if (this.runtime === 'agy') {
      const account = this.availableAccounts([], model).find(row => row.active && !row.inUse) || this.availableAccounts([], model).find(row => !row.inUse);
      if (!account) return { runtime: 'agy', defaultModel: model, defaultThinkingLevel: 'HIGH', configuredModels: configuredAgyModels(), availableModels: [], verification: 'not checked: no idle available signed-in account' };
      return agyModels(this.accounts, account.id, model);
    }
    return { defaultModel: GEMINI_MODEL, defaultThinkingLevel: GEMINI_THINKING_LEVEL, models: [{ model: GEMINI_MODEL, thinkingLevel: GEMINI_THINKING_LEVEL }], verification: 'fixed CLI configuration; actual provider access is checked when a job runs' };
  }

  async quotaInfo(accountId = this.accounts.read().activeId, model = this.model) {
    model = this.resolveModel(model);
    if (this.runtime !== 'agy') throw new Error('Live /usage quota checking requires Antigravity CLI.');
    this.accounts.get(accountId);
    if (this.accounts.isInUse(accountId) || this.busyAccounts.has(accountId)) return { accountId, model, refresh: 'not performed: account is in use', quota: this.listAccounts(model).find(row => row.id === accountId)?.quota || null };
    let lease;
    try {
      lease = await prepareAgy(this.accounts, accountId, undefined, model);
      const quota = await queryAgyQuota(lease, { model, onChild: child => { this.accounts.setLeaseChild(lease, child.pid); child.__killTree = () => killTree(child.pid); } });
      this.accounts.recordQuota(accountId, quota);
      return { accountId, refresh: 'live', quota };
    } catch (error) {
      const message = lease ? credentialRedactor(lease.profile)(safeError(error)) : safeError(error);
      this.accounts.recordQuotaError(accountId, message, model);
      return { accountId, refresh: 'failed', quota: null, error: message };
    } finally { if (lease) finishAgy(this.accounts, lease); }
  }

  createJob({ cwd, prompt, title, model, accountId, timeoutSeconds = 21600, maxAccountSwitches, autoRotate, failover, stallSeconds, approvalMode = "yolo", ownerId, ownerLabel, group, validateOnly = false }) {
    model = this.resolveModel(model);
    const cli = this.runtime === 'agy' ? agyCommand().command : resolveGeminiCli();
    if (!cli || !existsSync(cli)) throw new Error("CLI is not installed. Run scripts/install-agy.ps1 for Antigravity CLI.");
    const projectDir = this.validateCwd(cwd);
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt must contain an instruction.");
    if (prompt.length > 100000) throw new Error("prompt is longer than 100000 characters.");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) throw new Error("timeout_seconds must be between 1 and 86400.");
    if (!["default", "auto_edit", "yolo", "plan"].includes(approvalMode)) throw new Error("approval_mode must be default, auto_edit, yolo, or plan.");
    const policy = this.accounts.policy();
    autoRotate ??= policy.enabled;
    maxAccountSwitches ??= policy.maxAccountSwitches;
    if (typeof autoRotate !== 'boolean' || !Number.isInteger(maxAccountSwitches) || maxAccountSwitches < 0 || maxAccountSwitches > 100) throw new Error('Invalid account rotation options.');
    ({ failover, stallSeconds } = this.failoverOptions({ failover, stallSeconds }));
    const account = this.chooseAccount(accountId, autoRotate, model);
    this.assertProject(projectDir);
    if (validateOnly) return { valid: true };
    const jobId = randomUUID();
    const jobDir = path.join(this.jobsDir, jobId);
    const homeDir = path.join(jobDir, 'session-home');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, 'prompt.txt'), prompt, { mode: 0o600 });
    const job = {
      jobId,
      parentJobId: null,
      title: String(title || prompt.trim().split(/\r?\n/, 1)[0]).slice(0, 120),
      cwd: projectDir,
      prompt,
      promptPreview: prompt.trim().replace(/\s+/g, " ").slice(0, 240),
      runtime: this.runtime,
      model,
      authType: GOOGLE_LOGIN_AUTH_TYPE,
      approvalMode,
      state: "queued",
      queuedAt: isoNow(),
      startedAt: null,
      updatedAt: isoNow(),
      endedAt: null,
      timeoutSeconds,
      deadlineAt: Date.now() + timeoutSeconds * 1000,
      accountId: account.id,
      initialAccountId: account.id,
      ownerId, ownerLabel, group,
      autoRotate, maxAccountSwitches, failover, stallSeconds, failureSwitches: 0,
      accountSwitches: 0,
      accountAttempts: [],
      triedAccountIds: [],
      attemptCount: 0,
      sessionId: null,
      homeDir,
      sessionRootJobId: jobId,
      sessionHomeManaged: true,
      stdoutPath: path.join(jobDir, "stdout.jsonl"),
      stderrPath: path.join(jobDir, "stderr.log"),
      lastText: "",
      lastError: null,
      exitCode: null,
      quotaDetected: false,
    };
    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    this.publish(job);
    this.pumpQueue();
    return summarizeJob(job);
  }

  continueJob(jobId, prompt, options = {}) {
    const parent = this.jobs.get(jobId);
    if (!parent) throw new Error(`Unknown job_id: ${jobId}`);
    if (!TERMINAL.has(parent.state)) throw new Error("gemini_continue requires a finished job; use gemini_abort before continuing an active run.");
    if ((parent.runtime || 'gemini') !== this.runtime) throw new Error('This session belongs to a different CLI runtime. Use gemini_retry for a fresh session on the current runtime.');
    const model = this.resolveModel(options.model ?? parent.model ?? this.model);
    let savedAccount;
    try { savedAccount = this.accounts.get(parent.accountId || "google-login"); } catch {}
    const managedHome = path.join(this.jobsDir, parent.sessionRootJobId || parent.jobId, 'session-home');
    if (parent.authType !== GOOGLE_LOGIN_AUTH_TYPE || !savedAccount || (parent.homeDir !== savedAccount.home && parent.homeDir !== managedHome)) {
      throw new Error("This saved job belongs to a different or legacy API-key CLI home. Create a new Google-login job; old sessions and credentials are left intact.");
    }
    if (!parent.sessionId) throw new Error("This job has no saved Gemini session ID. Create a new job instead of resuming an unrelated latest session.");
    const autoRotate = options.autoRotate ?? parent.autoRotate ?? this.accounts.policy().enabled;
    const selectedAccountId = options.accountId || (this.listAccounts(model).find(row => row.id === savedAccount.id)?.available ? savedAccount.id : undefined);
    const account = this.chooseAccount(selectedAccountId, autoRotate, model);
    if (parent.homeDir !== managedHome && account.id !== savedAccount.id) throw new Error('This legacy job uses an account-specific CLI home. Continue with its original account after cooldown recovery.');
    this.assertProject(parent.cwd);
    const instruction = String(prompt || "Continue the original task from the saved CLI conversation. Inspect the current project state first, preserve completed work, and finish only what remains.").trim();
    if (!instruction) throw new Error("prompt cannot be empty.");
    if (instruction.length > 100000) throw new Error("prompt is longer than 100000 characters.");
    const maxAccountSwitches = options.maxAccountSwitches ?? parent.maxAccountSwitches ?? this.accounts.policy().maxAccountSwitches;
    if (!Number.isInteger(maxAccountSwitches) || maxAccountSwitches < 0 || maxAccountSwitches > 100) throw new Error('Invalid max_account_switches.');
    const timeoutSeconds = options.timeoutSeconds ?? parent.timeoutSeconds ?? 21600;
    const approvalMode = options.approvalMode ?? parent.approvalMode ?? "yolo";
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) throw new Error("timeout_seconds must be between 1 and 86400.");
    if (!["default", "auto_edit", "yolo", "plan"].includes(approvalMode)) throw new Error("approval_mode must be default, auto_edit, yolo, or plan.");
    const { failover, stallSeconds } = this.failoverOptions({ failover: options.failover ?? parent.failover, stallSeconds: options.stallSeconds ?? parent.stallSeconds });
    const childId = randomUUID();
    const jobDir = path.join(this.jobsDir, childId);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, 'prompt.txt'), instruction, { mode: 0o600 });
    const job = {
      jobId: childId,
      parentJobId: parent.jobId,
      title: String(options.title || `${parent.title} continued`).slice(0, 120),
      cwd: parent.cwd,
      prompt: instruction,
      promptPreview: instruction.replace(/\s+/g, " ").slice(0, 240),
      runtime: this.runtime,
      model,
      authType: GOOGLE_LOGIN_AUTH_TYPE,
      approvalMode,
      state: "queued",
      queuedAt: isoNow(),
      startedAt: null,
      updatedAt: isoNow(),
      endedAt: null,
      timeoutSeconds,
      deadlineAt: Date.now() + timeoutSeconds * 1000,
      accountId: account.id,
      initialAccountId: account.id,
      ownerId: parent.ownerId, ownerLabel: parent.ownerLabel, group: options.group ?? parent.group,
      autoRotate: autoRotate && parent.homeDir === managedHome, maxAccountSwitches, failover, stallSeconds, failureSwitches: 0,
      accountSwitches: 0, accountAttempts: [],
      triedAccountIds: [],
      attemptCount: 0,
      sessionId: parent.sessionId,
      homeDir: parent.homeDir,
      sessionRootJobId: parent.sessionRootJobId || parent.jobId,
      sessionHomeManaged: parent.homeDir === managedHome,
      stdoutPath: path.join(jobDir, "stdout.jsonl"),
      stderrPath: path.join(jobDir, "stderr.log"),
      lastText: "",
      lastError: null,
      exitCode: null,
      quotaDetected: false,
    };
    this.jobs.set(childId, job);
    this.queue.push(childId);
    this.publish(job);
    this.pumpQueue();
    return { ...summarizeJob(job), continuedFromJobId: parent.jobId, mode: "session" };
  }

  failoverOptions({ failover, stallSeconds } = {}) {
    const policy = this.accounts.policy();
    failover ??= policy.accountFailover;
    stallSeconds ??= policy.stallSeconds;
    if (typeof failover !== 'boolean') throw new Error('failover must be a boolean.');
    if (!Number.isInteger(stallSeconds) || stallSeconds < 0 || stallSeconds > 86400) throw new Error('stall_seconds must be between 0 and 86400.');
    return { failover, stallSeconds };
  }

  pumpQueue() {
    while (this.runningCount < this.concurrency && this.queue.length) {
      const available = this.queue.findIndex(id => {
        const job = this.jobs.get(id);
        return job?.state === 'queued' && !this.busyAccounts.has(job.accountId) && !this.accounts.isInUse(job.accountId) && !this.busyHomes.has(job.homeDir) && !this.busyWorkspaces.has(job.cwd.toLowerCase());
      });
      if (available < 0) break;
      const [jobId] = this.queue.splice(available, 1);
      const job = this.jobs.get(jobId);
      if (!job || job.state !== "queued") continue;
      this.runningCount += 1;
      this.busyAccounts.add(job.accountId);
      this.busyHomes.add(job.homeDir);
      this.busyWorkspaces.add(job.cwd.toLowerCase());
      this.runJob(job).catch((error) => {
        job.state = job.cancelRequested ? 'stopped' : AUTH_PATTERN.test(safeError(error)) ? "authentication_required" : "failed";
        job.lastError = safeError(error);
        job.endedAt = isoNow();
        this.publish(job);
      }).finally(() => {
        this.runningCount = Math.max(0, this.runningCount - 1);
        this.busyAccounts.delete(job.accountId);
        this.busyHomes.delete(job.homeDir);
        this.busyWorkspaces.delete(job.cwd.toLowerCase());
        this.pumpQueue();
      });
    }
    if (this.queue.length && !this.queueTimer) {
      this.queueTimer = setTimeout(() => {
        this.queueTimer = null;
        this.queue = this.queue.filter(id => {
          const job = this.jobs.get(id);
          if (job.state !== 'queued') return false;
          if (Date.now() >= job.deadlineAt) {
            job.state = 'timed_out'; job.endedAt = isoNow(); job.lastError = 'Job deadline expired while queued.'; this.publish(job); return false;
          }
          return true;
        });
        this.pumpQueue();
      }, 250);
      this.queueTimer.unref?.();
    }
  }

  async runJob(job) {
    job.startedAt ||= isoNow();
    while (!job.cancelRequested && Date.now() < job.deadlineAt) {
      let account;
      try { account = this.requireReadyAccount(job.accountId, job.model); }
      catch (error) {
        // The account lost its sign-in while the job waited or between attempts.
        if (await this.failoverAccount(job, null, 'authentication', safeError(error))) continue;
        throw error;
      }
      if (!account.available) {
        if (!await this.rotateAccount(job)) { job.state = 'quota_exhausted'; job.lastError = 'The queued account became unavailable and no permitted replacement is available.'; break; }
        continue;
      }
      if (!job.triedAccountIds.includes(account.id)) job.triedAccountIds.push(account.id);
      job.attemptCount += 1;
      job.state = 'starting'; job.lastError = null; job.waitingReason = null;
      const attempt = { accountId: account.id, startedAt: isoNow(), resumedSessionId: job.sessionId || null };
      job.accountAttempts.push(attempt);
      this.publish(job);
      const prompt = job.attemptCount > 1 && job.sessionId
        ? 'Continue the interrupted task from this exact saved session. The supervisor restarted the CLI on an account after a quota, sign-in, crash or stall problem, or after a credential renewal. Inspect the current project state before further actions, preserve completed work, and finish only what remains. Original instruction:\n\n' + job.prompt
        : job.prompt;
      const result = await this.runAttempt(job, prompt);
      if (job.quotaBeforeRun) attempt.quotaBeforeRun = job.quotaBeforeRun;
      job.exitCode = result.exitCode;
      const failureMessage = result.errorText || result.stderrTail || `Gemini CLI exited with code ${result.exitCode}.`;
      attempt.endedAt = isoNow(); attempt.exitCode = result.exitCode;
      if (result.usage) attempt.usage = result.usage;
      if (result.timedOut || Date.now() >= job.deadlineAt) {
        job.state = 'timed_out'; job.lastError = `Gemini CLI exceeded ${job.timeoutSeconds} seconds.`;
      } else if (result.aborted || job.cancelRequested) {
        job.state = 'stopped'; job.lastError = 'Stopped by gemini_abort.';
      } else if (result.renewCredential) {
        if ((!job.sessionId && job.toolsExecuted) || (job.credentialRenewals || 0) >= 32) {
          job.state = 'failed'; job.lastError = 'Credential renewal cannot safely resume this run; inspect its saved session and project before retrying.';
        } else {
          job.credentialRenewals = (job.credentialRenewals || 0) + 1;
          attempt.failureKind = 'credential_renewal';
          continue;
        }
      } else if (result.exitCode === 0 && result.finalStatus !== 'error' && !result.errorText) {
        this.accounts.markSuccess(account.id, this.runtime);
        job.state = 'succeeded'; job.lastError = null;
      } else {
        const classified = result.quotaClassification || classifyFailure(failureMessage);
        attempt.failureKind = classified.kind; attempt.error = tail(failureMessage, 1200);
        if (classified.kind === 'quota') {
          // Some native versions return an old quota error after a newly
          // completed resumed response. Never quarantine healthy accounts on
          // that ambiguous result or mark it as success without provider proof.
          if (result.ambiguousHistoricalQuota) {
            job.state = 'failed'; job.lastError = 'AGY returned a completed response together with a historical-looking quota error. No account was quarantined or switched; inspect the saved output before continuing.'; break;
          }
          const cooled = this.accounts.markQuota(account.id, { ...classified, ...(this.runtime === 'agy' ? { model: job.model } : {}) });
          job.quotaDetection = { ...classified, accountId: account.id, cooldownUntil: cooled.cooldownUntil };
          attempt.quotaDetection = job.quotaDetection;
          attempt.cooldownUntil = cooled.cooldownUntil;
          job.quotaDetected = true;
          if ((!job.sessionId && job.toolsExecuted) || !await this.rotateAccount(job)) {
            job.state = 'quota_exhausted';
            job.lastError = `Account quota exhausted; no permitted available replacement or saved session. Inspect gemini_accounts, then use gemini_continue after recovery. ${tail(failureMessage, 1200)}`;
          } else continue;
        } else if (classified.kind === 'provider_unsupported') {
          this.accounts.markProviderUnsupported(account.id, this.runtime);
          if (await this.failoverAccount(job, attempt, 'provider_unsupported', failureMessage)) continue;
          job.state = 'provider_unsupported'; job.lastError = `Google returned UNSUPPORTED_CLIENT for ${this.runtime}. This account or CLI is not eligible; quota rotation cannot resolve it. ${tail(failureMessage, 1200)}`;
        } else if (classified.kind === 'authentication') {
          this.accounts.markAuthRequired(account.id);
          if (await this.failoverAccount(job, attempt, 'authentication', failureMessage)) continue;
          job.state = 'authentication_required'; job.lastError = `Google sign-in must be completed again for ${account.id}. Run npm run login -- --account ${account.id}. ${tail(failureMessage, 1200)}`;
        } else {
          // A crashed, stalled or unpreparable account run: the CLI itself died, not the task.
          const died = result.stalled ? 'stalled' : result.prepareFailed ? 'prepare_failed' : result.generationStarted && result.exitCode !== 0 ? 'crashed' : null;
          if (died) attempt.failureKind = died;
          if (died && await this.failoverAccount(job, attempt, died, failureMessage)) continue;
          job.state = 'failed'; job.lastError = tail(result.stalled ? `The CLI produced no output for ${job.stallSeconds} seconds and was stopped. ${failureMessage}` : failureMessage, 2000);
        }
      }
      break;
    }
    if (job.cancelRequested) { job.state = 'stopped'; job.lastError = 'Stopped by gemini_abort.'; }
    else if (!TERMINAL.has(job.state)) { job.state = 'timed_out'; job.lastError = `Job exceeded ${job.timeoutSeconds} seconds.`; }
    job.endedAt = isoNow();
    job.prompt = undefined;
    this.publish(job);
  }

  async failoverAccount(job, attempt, kind, message) {
    const policy = this.accounts.policy();
    if (!job.failover || !policy.accountFailover) return false;
    // Without a saved conversation, a run that already used tools cannot be resumed safely.
    if (!job.sessionId && job.toolsExecuted) return false;
    const budgeted = !['authentication', 'provider_unsupported'].includes(kind);
    if (budgeted && (job.failureSwitches || 0) >= policy.maxFailureSwitches) return false;
    const from = job.accountId;
    if (!await this.rotateAccount(job, { failure: true })) return false;
    if (budgeted) job.failureSwitches = (job.failureSwitches || 0) + 1;
    job.accountFailures = [...(job.accountFailures || []), { accountId: from, nextAccountId: job.accountId, kind, at: isoNow(), error: tail(String(message || ''), 300) }];
    if (attempt) attempt.failedOverTo = job.accountId;
    this.publish(job);
    return true;
  }

  async rotateAccount(job, { failure = false } = {}) {
    const policy = this.accounts.policy();
    if (!job.autoRotate || !job.sessionHomeManaged || !(failure ? policy.accountFailover : policy.enabled) || job.accountSwitches >= job.maxAccountSwitches) return false;
    job.state = 'switching_account';
    this.publish(job);
    while (!job.cancelRequested && Date.now() < job.deadlineAt) {
      const candidates = this.availableAccounts([...job.triedAccountIds, job.accountId], job.model);
      if (!candidates.length) return false;
      const next = candidates.find(row => !this.busyAccounts.has(row.id) && !row.inUse);
      if (next) {
        this.busyAccounts.delete(job.accountId);
        this.busyAccounts.add(next.id);
        job.accountId = next.id; job.accountSwitches += 1; job.waitingReason = null;
        this.publish(job);
        return true;
      }
      job.waitingReason = 'Available replacement accounts are in use; waiting until the original job deadline.';
      this.publish(job);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
  }

  async runAttempt(job, prompt) {
    let lease;
    try { this.assertProject(job.cwd); }
    catch (error) { return { exitCode: -1, finalStatus: "error", errorText: safeError(error), stderrTail: "", timedOut: false, aborted: false }; }
    try {
      if (this.runtime === 'agy') lease = await prepareAgy(this.accounts, job.accountId, job.homeDir, job.model);
      else { ensureGoogleLoginSettings(job.homeDir); lease = await this.accounts.prepare(job.accountId, { home: job.homeDir }); }
    } catch (error) {
      // The saved account could not be opened (vault, token or profile problem).
      return { exitCode: -1, finalStatus: "error", errorText: safeError(error), stderrTail: "", timedOut: false, aborted: false, prepareFailed: true };
    }
    const redact = credentialRedactor(lease.profile);
    try {
      if (this.runtime === 'agy' && !job.cancelRequested) {
        try {
          const quota = await queryAgyQuota(lease, { model: job.model, timeoutMs: Math.min(20000, Math.max(1, job.deadlineAt - Date.now())), onChild: child => {
            this.children.set(job.jobId, child); this.accounts.setLeaseChild(lease, child.pid);
            child.__killTree = () => killTree(child.pid);
          } });
          this.accounts.recordQuota(job.accountId, quota);
          job.quotaBeforeRun = { accountId: job.accountId, ...quota };
          const policy = this.accounts.policy();
          const threshold = job.autoRotate && policy.enabled ? policy.minRemainingPercent : 0;
          const limit = evaluateQuotaThreshold(quota, threshold, { model: job.model });
          if (limit.triggered) {
            const reason = quota.exhausted ? 'empty' : `low (<=${threshold}%)`;
            return { exitCode: -1, finalStatus: 'error', errorText: `RESOURCE_EXHAUSTED: official /usage reports ${reason} buckets ${limit.bucketIds.join(', ')}.`, quotaClassification: { kind: 'quota', quotaType: 'account_exhausted', source: 'agy_usage', exhaustedBucketIds: limit.bucketIds, thresholdPercent: threshold, retrySeconds: limit.retrySeconds, resetAt: limit.resetAt, detectedAt: quota.checkedAt } };
          }
        } catch (error) {
          const message = redact(safeError(error)); this.accounts.recordQuotaError(job.accountId, message, job.model);
          job.quotaBeforeRun = { accountId: job.accountId, status: 'unknown', checkedAt: isoNow(), error: message };
          const failure = classifyFailure(message);
          if (['authentication','provider_unsupported'].includes(failure.kind)) return { exitCode: -1, finalStatus: 'error', errorText: message };
        } finally { this.children.delete(job.jobId); }
      }
      if (job.cancelRequested) return { exitCode: -1, aborted: true };
      if (Date.now() >= job.deadlineAt) return { exitCode: -1, timedOut: true };
      this.publish(job);
      const result = await new Promise((resolve) => {
      const nativeAgy = this.runtime === 'agy';
      const executable = nativeAgy ? agyCommand() : { command: process.execPath, prefix: [] };
      let args = nativeAgy ? [...executable.prefix, ...createAgyArgs({ prompt, model: job.model, approvalMode: job.approvalMode, sessionId: job.sessionId, logFile: path.join(path.dirname(job.stdoutPath), 'native-debug.log') })]
        : createGeminiCliArgs({ cli: resolveGeminiCli(), prompt, approvalMode: job.approvalMode, sessionId: job.sessionId });
      const env = lease.env;
      const importedBootstrap = !nativeAgy && lease.imported;
      if (importedBootstrap) {
        args = [fileURLToPath(new URL("../scripts/imported-cli.mjs", import.meta.url)), ...args];
        delete env.GOOGLE_CLOUD_ACCESS_TOKEN;
        delete env.GOOGLE_GENAI_USE_GCA;
      }
      env.NO_BROWSER = "true";
      const nativeLog = path.join(path.dirname(job.stdoutPath), 'native-debug.log');
      let logOffset = existsSync(nativeLog) ? statSync(nativeLog).size : 0;
      let child;
      try {
        if (job.cancelRequested || job.state === "stopped") { resolve({ exitCode: -1, aborted: true }); return; }
        child = spawn(executable.command, args, { cwd: job.cwd, env, stdio: [importedBootstrap ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform === 'darwin' });
        if (importedBootstrap) { child.stdin.on("error", () => {}); child.stdin.end(JSON.stringify(lease.profile)); }
      } catch (error) {
        resolve({ exitCode: -1, finalStatus: "error", errorText: safeError(error), stderrTail: "", timedOut: false, aborted: false });
        return;
      }
      this.children.set(job.jobId, child);
      this.accounts.setLeaseChild(lease, child.pid);
      if (child.pid) this.accounts.touchUsed(job.accountId);
      job.processId = child.pid ?? null;
      job.state = "running";
      this.publish(job);
      let stdoutBuffer = "";
      let stderrTail = "";
      let stderrBuffer = "";
      let errorText = "";
      let finalStatus = null;
      let spawnError = null;
      let timedOut = false;
      let aborted = false;
      let renewCredential = false;
      let usage = null;
      let liveQuota = null, currentProviderError = false, responseCompleted = false;
      let stalled = false, lastActivity = Date.now();
      const stallMs = (job.stallSeconds || 0) * 1000;
      const stallTimer = stallMs ? setInterval(() => {
        if (Date.now() - lastActivity < stallMs) return;
        stalled = true; killTree(child.pid); try { child.kill(); } catch {}
      }, Math.min(1000, stallMs)) : null;
      const observeProviderError = (value, source) => {
        if (!value || finalStatus === 'success') return;
        currentProviderError = true;
        const message = typeof value === 'object' ? JSON.stringify(value) : String(value);
        const classified = classifyFailure(message);
        if (classified.kind === 'quota' && classified.quotaType === 'account_exhausted' && !liveQuota) {
          liveQuota = { ...classified, source };
          errorText = message;
          // Stop native retries of an exhausted account; keep the exact saved
          // conversation on disk, then return through the normal failover path.
          killTree(child.pid); try { child.kill(); } catch {}
        }
      };
      const processEvent = raw => {
        const event = normalizeCliEvent(raw);
        if (event.type === 'init') {
          if (event.session_id) job.sessionId = String(event.session_id);
          if (event.cwd) job.actualCwd = event.cwd;
          if (event.actualModel) job.actualModel = event.actualModel;
        }
        if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') job.lastText = tail(job.lastText + event.content, 2000);
        if (event.type === 'message' && event.state === 'DONE') responseCompleted = true;
        if (event.type === 'provider_error') { currentProviderError = true; observeProviderError(event.error, 'native_error_event'); }
        if (event.type === 'tool_use' || event.type === 'tool_result') job.toolsExecuted = true;
        if (event.type === 'result') {
          finalStatus = event.status || null;
          if (event.error) errorText = tail(JSON.stringify(event.error), 12000);
          if (typeof event.response === 'string') job.lastText = tail(event.response, 2000);
        }
        if (event.usage) { usage = event.usage; job.usage = event.usage; }
        if (event.type === 'error' && event.error) errorText = tail(JSON.stringify(event.error), 12000);
        if (event.session_id) job.sessionId = String(event.session_id);
        job.updatedAt = isoNow();
      };
      const remainingMs = Math.max(1, job.deadlineAt - Date.now());
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        try { child.kill(); } catch {}
      }, remainingMs);
      // Refresh using the original OAuth issuing app before native AGY would
      // refresh a desktop-imported token with a different client ID.
      const renewalDelay = nativeAgy ? lease.profile.credentials.expiry_date - Date.now() - 5 * 60 * 1000 : Infinity;
      const renewalTimer = nativeAgy && renewalDelay < remainingMs ? setTimeout(() => {
        renewCredential = true; killTree(child.pid); try { child.kill(); } catch {}
      }, Math.max(1, renewalDelay)) : null;
      let logBuffer = '';
      const logTimer = nativeAgy ? setInterval(() => {
        if (liveQuota || finalStatus) return;
        try {
          const size = statSync(nativeLog).size;
          if (size < logOffset) { logOffset = 0; logBuffer = ''; }
          if (size === logOffset) return;
          lastActivity = Date.now();
          const fd = openSync(nativeLog, 'r'); const data = Buffer.alloc(Math.min(size - logOffset, 128 * 1024));
          try { logOffset += readSync(fd, data, 0, data.length, logOffset); } finally { closeSync(fd); }
          logBuffer += data.toString('utf8');
          const lines = logBuffer.split(/\r?\n/); logBuffer = lines.pop().slice(-24000);
          for (const line of lines) if (/\bagent executor error:\s*/i.test(line)) observeProviderError(redact(line), 'native_agent_log');
        } catch (error) { if (!['ENOENT','EBUSY','EACCES'].includes(error.code)) logBuffer = ''; }
      }, 500) : null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        lastActivity = Date.now();
        stdoutBuffer += chunk;
        let lineEnd;
        while ((lineEnd = stdoutBuffer.indexOf("\n")) >= 0) {
          const line = redact(stdoutBuffer.slice(0, lineEnd)).trim();
          stdoutBuffer = stdoutBuffer.slice(lineEnd + 1);
          appendFileSync(job.stdoutPath, `${line}\n`, "utf8");
          if (!line) continue;
          try {
            processEvent(JSON.parse(line));
          } catch {
            // Gemini CLI can emit a diagnostic line alongside the JSON stream.
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        lastActivity = Date.now();
        stderrBuffer += chunk;
        let newline;
        while ((newline = stderrBuffer.indexOf("\n")) >= 0) {
          const line = redact(stderrBuffer.slice(0, newline + 1));
          stderrBuffer = stderrBuffer.slice(newline + 1);
          appendFileSync(job.stderrPath, line, "utf8");
          stderrTail = tail(stderrTail + line, 24000);
          if (nativeAgy) { const structured = nativeAgyError(line.trim()); if (structured) observeProviderError(structured, 'AGY_ERROR'); }
        }
      });
      child.on("error", (error) => { spawnError = error; });
      child.on("close", (code) => {
        clearTimeout(timer);
        clearTimeout(renewalTimer);
        clearInterval(logTimer);
        clearInterval(stallTimer);
        this.children.delete(job.jobId);
        job.processId = null;
        if (stderrBuffer) {
          const text = redact(stderrBuffer);
          appendFileSync(job.stderrPath, text, "utf8");
          stderrTail = tail(stderrTail + text, 24000);
          if (nativeAgy) { const structured = nativeAgyError(text.trim()); if (structured) observeProviderError(structured, 'AGY_ERROR'); }
        }
        if (stdoutBuffer.trim()) {
          stdoutBuffer = redact(stdoutBuffer);
          appendFileSync(job.stdoutPath, `${stdoutBuffer}\n`, "utf8");
          try {
            processEvent(JSON.parse(stdoutBuffer.trim()));
          } catch {}
        }
        if (code !== 0 && !errorText && QUOTA_PATTERN.test(stderrTail)) errorText = stderrTail;
        if (spawnError) errorText = safeError(spawnError);
        if (nativeAgy && code === 0 && !finalStatus) {
          finalStatus = 'error';
          errorText ||= 'AGY exited without a final result. Inspect gemini_output before continuing.';
        }
        const combinedError = [errorText, stderrTail].filter(Boolean).join('\n');
        const ambiguousHistoricalQuota = nativeAgy && job.sessionId && responseCompleted && code === 0 && !currentProviderError && finalStatus === 'error' && classifyFailure(errorText).kind === 'quota' && job.quotaBeforeRun?.status === 'available';
        this.publish(job);
        resolve({
          exitCode: typeof code === "number" ? code : -1,
          finalStatus,
          errorText: errorText || liveQuota || code !== 0 || finalStatus === 'error' || stalled ? combinedError || (stalled ? 'The CLI stopped producing output.' : '') : '',
          stalled: stalled && !timedOut && !aborted && !renewCredential && !liveQuota,
          stderrTail,
          timedOut,
          aborted,
          renewCredential,
          usage,
          quotaClassification: liveQuota,
          ambiguousHistoricalQuota,
          generationStarted: Boolean(child.pid),
        });
      });
      child.__markAborted = () => { aborted = true; };
    });
      if (result.generationStarted) this.accounts.touchUsed(job.accountId);
      return result;
    } finally {
      if (this.runtime === 'agy') {
        try {
          const log = path.join(path.dirname(job.stdoutPath), 'native-debug.log');
          if (existsSync(log)) writeFileSync(log, redact(readFileSync(log, 'utf8')), { mode: 0o600 });
        } finally { finishAgy(this.accounts, lease); }
      } else this.accounts.finish(lease);
    }
  }

  abort(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job_id: ${jobId}`);
    if (!ACTIVE.has(job.state)) return summarizeJob(job);
    job.cancelRequested = true;
    const child = this.children.get(jobId);
    if (child?.pid) {
      child.__markAborted?.();
      killTree(child.pid);
      try { child.kill(); } catch {}
    } else {
      job.state = "stopped";
      job.endedAt = isoNow();
      job.lastError = "Stopped while queued.";
      this.publish(job);
    }
    return summarizeJob(job);
  }

  retryJob(jobId, options = {}) {
    const parent = this.jobs.get(jobId);
    if (!parent || !TERMINAL.has(parent.state)) throw new Error('gemini_retry requires a finished job.');
    const prompt = options.prompt || readFileSync(path.join(this.jobsDir, jobId, 'prompt.txt'), 'utf8');
    const job = this.createJob({ cwd: parent.cwd, prompt, model: options.model ?? parent.model, title: options.title || `${parent.title} retry`, accountId: options.accountId, autoRotate: options.autoRotate ?? parent.autoRotate, maxAccountSwitches: options.maxAccountSwitches ?? parent.maxAccountSwitches, timeoutSeconds: options.timeoutSeconds ?? parent.timeoutSeconds, approvalMode: options.approvalMode ?? parent.approvalMode, failover: options.failover ?? parent.failover, stallSeconds: options.stallSeconds ?? parent.stallSeconds, ownerId: parent.ownerId, ownerLabel: parent.ownerLabel, group: parent.group });
    this.jobs.get(job.jobId).parentJobId = jobId; this.persist();
    return { ...this.getJob(job.jobId), mode: 'fresh-session' };
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job_id: ${jobId}`);
    return summarizeJob(job);
  }

  listJobs(jobIds, limit = 50) {
    if (jobIds?.length) return jobIds.map((id) => this.getJob(id));
    return [...this.jobs.values()].slice(-limit).reverse().map(summarizeJob);
  }

  output(jobId, maxChars = 24000) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job_id: ${jobId}`);
    const limit = Math.min(100000, Math.max(1000, maxChars));
    return {
      job: summarizeJob(job),
      stdout: readTail(job.stdoutPath, limit),
      stderr: readTail(job.stderrPath, Math.min(limit, 30000)),
    };
  }

  wait(jobIds, timeoutMs = 10000, mode = "all") {
    const selected = jobIds?.length ? jobIds : [...this.jobs.keys()].slice(-1);
    if (!selected.length) return Promise.resolve({ completed: true, jobs: [] });
    const snapshot = () => selected.map((id) => this.getJob(id));
    const complete = (rows) => mode === "any" ? rows.some((row) => TERMINAL.has(row.state)) : rows.every((row) => TERMINAL.has(row.state));
    let rows = snapshot();
    if (complete(rows) || timeoutMs === 0) return Promise.resolve({ completed: complete(rows), jobs: rows });
    return new Promise((resolve) => {
      let timer;
      const onChange = () => {
        rows = snapshot();
        if (complete(rows)) finish(true);
      };
      const finish = (completed) => {
        clearTimeout(timer);
        this.off("change", onChange);
        resolve({ completed, jobs: snapshot() });
      };
      timer = setTimeout(() => finish(false), timeoutMs);
      this.on("change", onChange);
    });
  }
}
