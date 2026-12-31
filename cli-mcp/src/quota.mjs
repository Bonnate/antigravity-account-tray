// Only provider errors should reach this classifier, never successful assistant prose.
export function classifyFailure(text, now = Date.now()) {
  const message = typeof text === 'object' && text ? JSON.stringify(text) : String(text || '');
  if (/UNSUPPORTED_CLIENT|client is no longer supported|IneligibleTierError/i.test(message)) return { kind: 'provider_unsupported' };
  // The account must be verified again in a browser before it can serve requests.
  if (/Eligibility check failed|not eligible for Antigravity|verify your account (?:to|in)/i.test(message)) return { kind: 'authentication' };
  if (/invalid_grant|unauthenticated|authentication (?:failed|required)|not (?:logged|signed) in|login required|sign[ -]?in (?:is )?required|manual authorization is required|re-?authenticat|run.*(?:gemini|login).*auth/i.test(message)) return { kind: 'authentication' };
  if (!/\b429\b|RESOURCE_EXHAUSTED|TerminalQuotaError|RetryableQuotaError|Individual quota reached|quota.{0,60}(exceed|exhaust|limit|reached|deplet)|rate.?limit|too many requests|resource exhausted/i.test(message)) return { kind: 'failure' };
  const daily = /TerminalQuotaError|daily|per.?day|24\s*h|reset.*tomorrow/i.test(message);
  let retrySeconds = null;
  const duration = /(?:retryDelay|retry_after|retryAfter|retry.after|try again in|retry in)["'\s:=]+(?:\{\s*"seconds"\s*:\s*")?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?)?/i.exec(message);
  if (duration) {
    const factor = /^ms|milliseconds?/i.test(duration[2] || '') ? 0.001 : /^m/i.test(duration[2] || '') ? 60 : /^h/i.test(duration[2] || '') ? 3600 : 1;
    retrySeconds = Math.ceil(Number(duration[1]) * factor);
  }
  const milliseconds = /retryDelayMs["'\s:=]+(\d+)/i.exec(message);
  if (milliseconds) retrySeconds = Math.ceil(Number(milliseconds[1]) / 1000);
  // Some CLI versions include a duration such as "reset after 2h30m".
  const reset = /(?:reset|retry|available).{0,20}(\d+)h(?:(\d+)m)?/i.exec(message);
  if (reset) retrySeconds = Number(reset[1]) * 3600 + Number(reset[2] || 0) * 60;
  const compound = /(?:resets? (?:in|after)|try again in|retry in)\s*((?:(?:\d+(?:\.\d+)?)[dhms](?![a-z])\s*)+)/i.exec(message);
  if (compound) retrySeconds = Math.ceil([...compound[1].matchAll(/(\d+(?:\.\d+)?)([dhms])/ig)].reduce((sum, match) => sum + Number(match[1]) * ({ d:86400,h:3600,m:60,s:1 })[match[2].toLowerCase()], 0));
  const absolute = /(?:reset_time|resetTime|resetAt|retryAt)["'\s:=]+([0-9T:.+Z-]+)/i.exec(message);
  if (absolute && Number.isFinite(Date.parse(absolute[1]))) retrySeconds = Math.max(1, Math.ceil((Date.parse(absolute[1]) - now) / 1000));
  const hardCap = /Individual quota reached|TerminalQuotaError|daily|weekly|per.?day|billing|prepaid|credits? (?:exhausted|depleted)|quota (?:exhausted|exceeded|reached)/i.test(message) || retrySeconds > 30;
  return { kind: 'quota', quotaType: hardCap ? 'account_exhausted' : 'rate_limit', daily, retrySeconds, resetAt: retrySeconds === null ? null : new Date(now + retrySeconds * 1000).toISOString(), detectedAt: new Date(now).toISOString() };
}

// Trusted stderr envelope from the native CLI, not tool output or assistant text.
export function nativeAgyError(line) {
  const match = /^\s*(?:\[agy\]\s*)?AGY_ERROR:\s*(\{.*\})\s*$/i.exec(line);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

// accountFailover: when the account running a job dies (sign-in lost, account not eligible,
// the CLI crashed or stopped producing output), continue the exact conversation on the next
// account. Crashes and stalls may not be the account's fault, so they spend a small budget
// (maxFailureSwitches); sign-in and eligibility failures are always the account's.
export const DEFAULT_ROTATION = Object.freeze({ enabled: true, maxAccountSwitches: 20, quotaCooldownSeconds: 3600, dailyCooldownSeconds: 86400, minRemainingPercent: 5, accountFailover: true, maxFailureSwitches: 2, stallSeconds: 900 });

export function rotationPolicy(value = {}) {
  const policy = { ...DEFAULT_ROTATION, ...value };
  if (typeof policy.enabled !== 'boolean') throw new Error('rotation.enabled must be a boolean.');
  if (typeof policy.accountFailover !== 'boolean') throw new Error('rotation.accountFailover must be a boolean.');
  if (!Number.isInteger(policy.maxFailureSwitches) || policy.maxFailureSwitches < 0 || policy.maxFailureSwitches > 20) throw new Error('Invalid rotation setting: maxFailureSwitches.');
  if (!Number.isInteger(policy.stallSeconds) || policy.stallSeconds < 0 || policy.stallSeconds > 86400) throw new Error('Invalid rotation setting: stallSeconds.');
  for (const key of ['maxAccountSwitches', 'quotaCooldownSeconds', 'dailyCooldownSeconds']) {
    const minimum = key === 'maxAccountSwitches' ? 0 : 1;
    const maximum = key === 'maxAccountSwitches' ? 100 : 604800;
    if (!Number.isInteger(policy[key]) || policy[key] < minimum || policy[key] > maximum) throw new Error(`Invalid rotation setting: ${key}.`);
  }
  if (typeof policy.minRemainingPercent !== 'number' || !Number.isFinite(policy.minRemainingPercent) || policy.minRemainingPercent < 0 || policy.minRemainingPercent > 50) {
    throw new Error('Invalid rotation setting: minRemainingPercent.');
  }
  return policy;
}
