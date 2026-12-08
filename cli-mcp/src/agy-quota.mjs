import { spawn } from 'node:child_process';
import { agyCommand, AGY_MODEL } from './agy-runtime.mjs';
import { credentialRedactor } from './redact.mjs';
import { resolveAgyModel, agyQuotaFamily, agyQuotaBucketIds } from './agy-model-policy.mjs';

// agy 1.2.14 exposes this read-only command as structured JSON without creating
// a conversation or performing model generation. Only accept that envelope.
export function parseAgyQuota(payload, { now = Date.now(), model = AGY_MODEL } = {}) {
  model = resolveAgyModel(model);
  if (payload?.status !== 'SUCCESS' || !['usage','quota'].includes(payload.command?.name) || payload.conversation_id || payload.num_turns !== 0 || payload.usage?.total_tokens !== 0 || !Array.isArray(payload.command?.data?.groups)) throw new Error('AGY did not return the expected non-agent quota response.');
  const buckets = payload.command.data.groups.flatMap(group => (group.buckets || []).map(bucket => {
    const fraction = bucket.remaining_fraction;
    return {
      group: group.name, id: bucket.id, name: bucket.name, window: bucket.window,
      remainingFraction: typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null,
      remainingPercent: typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? Math.round(fraction * 1000) / 10 : null,
      resetAt: typeof bucket.reset_time === 'string' && Number.isFinite(Date.parse(bucket.reset_time)) ? new Date(bucket.reset_time).toISOString() : null,
    };
  }));
  const requiredIds = agyQuotaBucketIds(model);
  const applicable = buckets.filter(bucket => requiredIds.includes(bucket.id));
  const exhausted = applicable.filter(bucket => bucket.remainingFraction === 0);
  const known = requiredIds.every(id => applicable.some(bucket => bucket.id === id && bucket.remainingFraction !== null));
  const latestReset = Math.max(0, ...exhausted.map(bucket => Date.parse(bucket.resetAt || '') || 0));
  const resetAt = latestReset > now ? new Date(latestReset).toISOString() : null;
  return {
    runtime: 'agy', model, quotaFamily: agyQuotaFamily(model), checkedAt: new Date(now).toISOString(), source: 'official agy --output-format json --print /usage',
    status: exhausted.length ? 'exhausted' : known ? 'available' : 'unknown',
    exhausted: exhausted.length > 0, exhaustedBucketIds: exhausted.map(bucket => bucket.id),
    resetAt, retrySeconds: resetAt ? Math.ceil((latestReset - now) / 1000) : null,
    buckets, verification: 'live authenticated non-agent quota command; zero model tokens',
  };
}

export function evaluateQuotaThreshold(quota, minRemainingPercent = 0, { now = Date.now(), model } = {}) {
  const thresholdPercent = typeof minRemainingPercent === 'number' && Number.isFinite(minRemainingPercent) && minRemainingPercent > 0 ? minRemainingPercent : 0;
  if (!quota || !Array.isArray(quota.buckets)) {
    return {
      triggered: Boolean(quota?.exhausted),
      thresholdPercent,
      bucketIds: Array.isArray(quota?.exhaustedBucketIds) ? quota.exhaustedBucketIds : [],
      resetAt: quota?.resetAt || null,
      retrySeconds: quota?.retrySeconds ?? null,
    };
  }
  const requiredIds = agyQuotaBucketIds(resolveAgyModel(model || quota.model || AGY_MODEL));
  const applicable = quota.buckets.filter(bucket => requiredIds.includes(bucket.id));
  const limitFraction = thresholdPercent > 0 ? (thresholdPercent / 100) + 1e-9 : 0;
  const matched = applicable.filter(bucket => typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
    && (thresholdPercent > 0 ? bucket.remainingFraction <= limitFraction : bucket.remainingFraction === 0));
  const latestReset = Math.max(0, ...matched.map(bucket => Date.parse(bucket.resetAt || '') || 0));
  const resetAt = latestReset > now ? new Date(latestReset).toISOString() : (quota.resetAt || null);
  const retrySeconds = latestReset > now ? Math.ceil((latestReset - now) / 1000) : (quota.retrySeconds ?? null);
  return {
    triggered: Boolean(quota.exhausted || matched.length > 0),
    thresholdPercent,
    bucketIds: matched.length ? matched.map(bucket => bucket.id) : (Array.isArray(quota.exhaustedBucketIds) ? quota.exhaustedBucketIds : []),
    resetAt,
    retrySeconds,
  };
}

export async function queryAgyQuota(lease, { timeoutMs = 20000, onChild, model = AGY_MODEL } = {}) {
  const executable = agyCommand();
  const redact = credentialRedactor(lease.profile);
  const output = await new Promise((resolve, reject) => {
    const child = spawn(executable.command, [...executable.prefix, '--output-format', 'json', '--print', '/usage'], { env: lease.env, cwd: lease.home, windowsHide: true, detached: process.platform === 'darwin', stdio: ['ignore','pipe','pipe'] });
    onChild?.(child);
    let stdout = '', stderr = '', problem;
    const timer = setTimeout(() => { problem = 'AGY quota query timed out.'; child.__killTree?.(); child.kill(); }, Math.max(1, timeoutMs));
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => { stdout += text; if (stdout.length > 2 * 1024 * 1024) { problem = 'AGY quota response exceeded the size limit.'; child.__killTree?.(); child.kill(); } });
    child.stderr.on('data', text => { stderr = (stderr + text).slice(-12000); });
    child.once('error', error => { problem = error.message; });
    child.once('close', code => {
      clearTimeout(timer);
      if (problem || code !== 0) { reject(new Error(problem || redact(stderr).slice(-2000) || `AGY quota query exited ${code}.`)); return; }
      try { resolve(JSON.parse(stdout.trim())); }
      catch { reject(new Error('AGY quota query returned invalid JSON.')); }
    });
  });
  return parseAgyQuota(output, { model });
}
