import test from "node:test";
import assert from "node:assert/strict";
import {
  createGeminiCliArgs,
  createGeminiSettings,
  GEMINI_MODEL,
  GEMINI_THINKING_LEVEL,
} from "../src/model-policy.mjs";

test("Gemini dispatch is pinned to the top Pro model and HIGH thinking", () => {
  const settings = createGeminiSettings();
  const args = createGeminiCliArgs({
    cli: "gemini.js",
    prompt: "inspect the project",
    approvalMode: "plan",
    sessionId: "saved-session",
  });

  assert.equal(GEMINI_MODEL, "gemini-3.1-pro-preview");
  assert.equal(GEMINI_THINKING_LEVEL, "HIGH");
  assert.equal(settings.security.auth.selectedType, "oauth-personal");
  assert.equal(settings.security.auth.enforcedType, "oauth-personal");
  assert.equal(settings.advanced.ignoreLocalEnv, true);
  assert.equal(settings.model.name, GEMINI_MODEL);
  assert.equal(settings.modelConfigs.overrides[0].match.model, GEMINI_MODEL);
  assert.equal(settings.modelConfigs.overrides[0].modelConfig.generateContentConfig.thinkingConfig.thinkingLevel, "HIGH");
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", GEMINI_MODEL]);
  assert.deepEqual(args.slice(-2), ["--resume", "saved-session"]);
});

