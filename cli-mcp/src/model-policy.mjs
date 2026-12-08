export const GEMINI_MODEL = "gemini-3.1-pro-preview";
export const GEMINI_THINKING_LEVEL = "HIGH";

export function createGeminiSettings() {
  return {
    general: { enableAutoUpdate: false },
    security: { auth: { selectedType: "oauth-personal", enforcedType: "oauth-personal" } },
    advanced: { ignoreLocalEnv: true, excludedEnvVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
    model: { name: GEMINI_MODEL },
    modelConfigs: {
      overrides: [{
        match: { model: GEMINI_MODEL },
        modelConfig: {
          model: GEMINI_MODEL,
          generateContentConfig: { thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL } },
        },
      }],
    },
  };
}

export function createGeminiCliArgs({ cli, prompt, approvalMode, sessionId }) {
  const args = [
    cli,
    "--prompt", prompt,
    "--output-format", "stream-json",
    "--approval-mode", approvalMode,
    "--model", GEMINI_MODEL,
    "--skip-trust",
  ];
  if (sessionId) args.push("--resume", sessionId);
  return args;
}

