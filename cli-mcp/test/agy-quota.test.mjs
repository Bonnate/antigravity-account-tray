import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyQuota, evaluateQuotaThreshold } from '../src/agy-quota.mjs';
import { classifyFailure, nativeAgyError, DEFAULT_ROTATION, rotationPolicy } from '../src/quota.mjs';
import { CLAUDE_MODEL, CLAUDE_OPUS_MODEL } from '../src/agy-model-policy.mjs';
const now = Date.parse('2026-10-02T04:00:00Z');
function payload(weekly = 0.8, fiveHour = 0.7, other = 0) {
  return { status:'SUCCESS',conversation_id:'',num_turns:0,usage:{total_tokens:0},command:{name:'usage',data:{groups:[
    {name:'Gemini Models',buckets:[{id:'gemini-weekly',remaining_fraction:weekly,reset_time:'2026-10-07T01:00:00Z'},{id:'gemini-5h',remaining_fraction:fiveHour,reset_time:'2026-10-02T06:00:00Z'}]},
    {name:'Claude and GPT models',buckets:[{id:'3p-weekly',remaining_fraction:other,reset_time:'2026-10-09T00:00:00Z'},{id:'3p-5h',remaining_fraction:other,reset_time:'2026-10-02T08:00:00Z'}]},
  ]}}};
}
test('native quota records use real Gemini weekly/five-hour buckets and ignore other model groups', () => {
  const quota = parseAgyQuota(payload(),{now}); assert.equal(quota.status,'available'); assert.equal(quota.exhausted,false); assert.equal(quota.buckets[0].remainingPercent,80); assert.equal(quota.buckets[1].remainingPercent,70);
  assert.equal(quota.checkedAt,'2026-10-02T04:00:00.000Z');
  assert.equal(parseAgyQuota(payload(0.0001,0.0001),{now}).exhausted,false,'rounding to 0 percent is not exhaustion');
});
test('either Gemini bucket can block work and the latest exhausted reset governs recovery', () => {
  const short = parseAgyQuota(payload(0.8,0),{now}); assert.equal(short.status,'exhausted'); assert.deepEqual(short.exhaustedBucketIds,['gemini-5h']); assert.equal(short.retrySeconds,7200);
  const both = parseAgyQuota(payload(0,0),{now}); assert.equal(both.resetAt,'2026-10-07T01:00:00.000Z'); assert.equal(both.retrySeconds,421200);
});
test('missing, invalid or unrecognized quota data stays unknown; no agent result is accepted as quota', () => {
  for(const value of [undefined,null,-1,2,'0',NaN]) { const data=payload();data.command.data.groups[0].buckets[0].remaining_fraction=value; assert.equal(parseAgyQuota(data,{now}).status,'unknown'); }
  const incomplete=payload();incomplete.command.data.groups[0].buckets.pop(); assert.equal(parseAgyQuota(incomplete,{now}).status,'unknown');
  for(const changed of [{conversation_id:'some-conversation'},{num_turns:1},{usage:{total_tokens:12}},{command:{name:'not-usage',data:{groups:[]}}}]) assert.throws(()=>parseAgyQuota({...payload(),...changed}),/non-agent/);
});
test('reset parsing retains native seconds, multi-day limits and canonical quota-only messages', () => {
  assert.equal(classifyFailure('Individual quota reached. Resets in 2h42m39s.',now).retrySeconds,9759);
  assert.equal(classifyFailure('RESOURCE_EXHAUSTED: Individual quota reached. Resets in 167h39m40s.',now).retrySeconds,603580);
  assert.equal(classifyFailure('quota reached resets in 2d3h4m5s',now).retrySeconds,183845);
  assert.equal(classifyFailure({status:'RESOURCE_EXHAUSTED',retryDelay:'45s'},now).retrySeconds,45);
  assert.equal(classifyFailure({status:'RESOURCE_EXHAUSTED',reset_time:'2026-10-02T06:00:00Z'},now).retrySeconds,7200);
  assert.equal(classifyFailure('HTTP 429 per-minute limit retry in 5s',now).quotaType,'rate_limit');
  assert.equal(classifyFailure('Individual quota reached.',now).quotaType,'account_exhausted');
});
test('only an anchored native AGY_ERROR envelope is accepted as a trusted live signal', () => {
  const error={status:'RESOURCE_EXHAUSTED',code:429,retryable:true,message:'Individual quota reached'};
  assert.deepEqual(nativeAgyError('AGY_ERROR: '+JSON.stringify(error)),error); assert.deepEqual(nativeAgyError('[agy] AGY_ERROR: '+JSON.stringify(error)),error);
  assert.equal(nativeAgyError('The docs mention AGY_ERROR: '+JSON.stringify(error)),null); assert.equal(nativeAgyError('AGY_ERROR: invalid'),null);
});

test('Claude uses third-party buckets even when Gemini is exhausted, with unknown data kept explicit', () => {
  for (const model of [CLAUDE_MODEL, CLAUDE_OPUS_MODEL]) {
    const available = parseAgyQuota(payload(0, 0, 0.9), { now, model });
    assert.equal(available.status, 'available'); assert.equal(available.quotaFamily, '3p'); assert.equal(available.model, model);
    const data = payload(1, 1, 0.9); data.command.data.groups[1].buckets[1].remaining_fraction = 0;
    const exhausted = parseAgyQuota(data, { now, model }); assert.deepEqual(exhausted.exhaustedBucketIds, ['3p-5h']); assert.equal(exhausted.retrySeconds, 14400);
    data.command.data.groups[1].buckets.pop(); assert.equal(parseAgyQuota(data, { now, model }).status, 'unknown');
  }
});

test('5% low-quota threshold triggers at <= 5% for applicable family buckets and preserves raw status', () => {
  assert.equal(DEFAULT_ROTATION.minRemainingPercent, 5);
  assert.equal(rotationPolicy({ minRemainingPercent: 10 }).minRemainingPercent, 10);
  assert.throws(() => rotationPolicy({ minRemainingPercent: 60 }), /minRemainingPercent/);
  const atFive = parseAgyQuota(payload(0.8, 0.05), { now });
  assert.equal(atFive.exhausted, false);
  const hit = evaluateQuotaThreshold(atFive, 5, { now });
  assert.equal(hit.triggered, true);
  assert.deepEqual(hit.bucketIds, ['gemini-5h']);
  assert.equal(hit.retrySeconds, 7200);
  const aboveFive = parseAgyQuota(payload(0.8, 0.051), { now });
  assert.equal(evaluateQuotaThreshold(aboveFive, 5, { now }).triggered, false);
  assert.equal(evaluateQuotaThreshold(atFive, 0, { now }).triggered, false);
  const claudeLow = parseAgyQuota(payload(0.8, 0.7, 0.04), { now, model: CLAUDE_MODEL });
  assert.equal(evaluateQuotaThreshold(claudeLow, 5, { now, model: CLAUDE_MODEL }).triggered, true);
});
