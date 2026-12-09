export const AGY_MODEL = 'gemini-4-hydrogen-high';
export const CLAUDE_MODEL = 'claude-sonnet-4-6';
export const CLAUDE_OPUS_MODEL = 'claude-opus-4-6-thinking';
export const AGY_SUPPORTED_MODELS = Object.freeze([AGY_MODEL, CLAUDE_MODEL, CLAUDE_OPUS_MODEL]);

export function resolveAgyModel(model = AGY_MODEL) {
  if (!AGY_SUPPORTED_MODELS.includes(model)) throw new Error(`Unsupported Antigravity model: ${model}. Use ${AGY_SUPPORTED_MODELS.join(', ')} after checking the live model catalog.`);
  return model;
}
// Also classifies records saved under retired model ids; new runs are checked by resolveAgyModel.
export function agyQuotaFamily(model = AGY_MODEL) { return String(model).startsWith('claude-') ? '3p' : 'gemini'; }
export function agyQuotaBucketIds(model = AGY_MODEL) { const family = agyQuotaFamily(model); return [`${family}-weekly`, `${family}-5h`]; }
export function configuredAgyModels() { return AGY_SUPPORTED_MODELS.map(model => ({ model, thinkingLevel: 'HIGH', quotaFamily: agyQuotaFamily(model) })); }
