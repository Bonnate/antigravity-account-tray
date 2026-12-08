import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGeminiSettings, GEMINI_MODEL, GEMINI_THINKING_LEVEL } from "./model-policy.mjs";

export const GOOGLE_LOGIN_AUTH_TYPE = "oauth-personal";

function nativeSystemSettingsPath() {
  if (process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (process.platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  if (process.platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  return "/etc/gemini-cli/settings.json";
}

function mergePolicy(existing, policy) {
  return {
    ...existing,
    general: { ...existing.general, ...policy.general },
    security: { ...existing.security, auth: { ...existing.security?.auth, ...policy.security.auth } },
    advanced: {
      ...existing.advanced, ...policy.advanced,
      excludedEnvVars: [...new Set([...(existing.advanced?.excludedEnvVars || []), ...policy.advanced.excludedEnvVars])],
    },
    model: { ...existing.model, ...policy.model },
    modelConfigs: {
      ...existing.modelConfigs,
      overrides: [
        ...(existing.modelConfigs?.overrides || []).filter((entry) => entry.match?.model !== policy.model.name),
        ...policy.modelConfigs.overrides,
      ],
    },
  };
}

function writeSettings(file, settings) {
  const content = `${JSON.stringify(settings, null, 2)}\n`;
  if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
    writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
  }
}

export function stateRoot() {
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return process.env.GEMINI_SUPERVISOR_STATE_DIR || path.join(base, "GeminiCliSupervisorMcp");
}

export function desktopRoot() {
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : (process.env.APPDATA || '');
  return path.join(base, 'Antigravity');
}

export function resolveCliHome(stateDir, configuredHome = process.env.GEMINI_SUPERVISOR_CLI_HOME) {
  if (configuredHome && !path.isAbsolute(configuredHome)) {
    throw new Error("GEMINI_SUPERVISOR_CLI_HOME must be an absolute home directory (not its .gemini subdirectory).");
  }
  return path.resolve(configuredHome || path.join(stateDir, "google-login"));
}

export function ensureGoogleLoginSettings(cliHome) {
  const settingsDir = path.join(cliHome, ".gemini");
  const settingsFile = path.join(settingsDir, "settings.json");
  let existing = {};
  if (existsSync(settingsFile)) {
    existing = JSON.parse(readFileSync(settingsFile, "utf8"));
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error(`Invalid Gemini settings: ${settingsFile}`);
    }
  }
  const policy = createGeminiSettings();
  const settings = mergePolicy(existing, policy);
  if (Object.hasOwn(settings, "selectedAuthType")) settings.selectedAuthType = GOOGLE_LOGIN_AUTH_TYPE;
  mkdirSync(settingsDir, { recursive: true });
  const originalSystemPath = nativeSystemSettingsPath();
  let systemSettings = {};
  if (existsSync(originalSystemPath)) {
    systemSettings = JSON.parse(readFileSync(originalSystemPath, "utf8"));
    if (!systemSettings || typeof systemSettings !== "object" || Array.isArray(systemSettings)) throw new Error(`Invalid Gemini system settings: ${originalSystemPath}`);
    const enforcedType = systemSettings.security?.auth?.enforcedType;
    if (enforcedType && enforcedType !== GOOGLE_LOGIN_AUTH_TYPE) {
      throw new Error("The Gemini system configuration enforces a different authentication method. Google login cannot override that administrator setting.");
    }
  }
  writeSettings(settingsFile, settings);
  return settingsFile;
}

export function assertGoogleLoginProjectSettings(cwd) {
  const file = path.join(cwd, ".gemini", "settings.json");
  if (!existsSync(file)) return;
  const settings = JSON.parse(readFileSync(file, "utf8"));
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Invalid project .gemini/settings.json.");
  const authTypes = [settings.security?.auth?.selectedType, settings.security?.auth?.enforcedType, settings.selectedAuthType].filter(Boolean);
  if (authTypes.some((value) => value !== GOOGLE_LOGIN_AUTH_TYPE)) {
    throw new Error("This project selects a different Gemini authentication method. Use oauth-personal in its .gemini/settings.json before dispatching a Google-login job. No API key will be requested.");
  }
  if (settings.advanced?.ignoreLocalEnv === false) {
    throw new Error("This project enables local .env loading. Remove its advanced.ignoreLocalEnv override before dispatching a Google-login job, to keep API-key auth disabled.");
  }
  for (const override of settings.modelConfigs?.overrides || []) {
    if (override.match?.model !== GEMINI_MODEL) continue;
    const config = override.modelConfig;
    const thinkingLevel = config?.generateContentConfig?.thinkingConfig?.thinkingLevel;
    if ((config?.model && config.model !== GEMINI_MODEL) || (thinkingLevel && thinkingLevel !== GEMINI_THINKING_LEVEL)) {
      throw new Error("This project's Gemini model override conflicts with gemini-3.1-pro-preview / HIGH. Remove the conflicting override before dispatching.");
    }
  }
}

function hasNonemptyFile(file) {
  try { return statSync(file).isFile() && statSync(file).size > 0; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

export function googleLoginStatus(cliHome) {
  const settingsDir = path.join(cliHome, ".gemini");
  let selectedAuthType = null;
  let accountMetadataPresent = false;
  let error = null;
  try {
    const settingsFile = path.join(settingsDir, "settings.json");
    if (existsSync(settingsFile)) {
      const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
      selectedAuthType = settings.security?.auth?.selectedType || settings.selectedAuthType || null;
    }
    const accountsFile = path.join(settingsDir, "google_accounts.json");
    if (existsSync(accountsFile)) {
      // This file contains account metadata, not access or refresh tokens.
      const metadata = JSON.parse(readFileSync(accountsFile, "utf8"));
      accountMetadataPresent = typeof metadata.active === "string" && Boolean(metadata.active.trim());
    }
  } catch (failure) { error = failure.message; }
  // Never read, decrypt, copy, or return OAuth credentials. Gemini CLI owns them.
  let credentialFilePresent = false;
  try { credentialFilePresent = hasNonemptyFile(path.join(settingsDir, "oauth_creds.json")); }
  catch (failure) { error ||= failure.message; }
  const cached = !error && (credentialFilePresent || accountMetadataPresent);
  const ready = cached && selectedAuthType === GOOGLE_LOGIN_AUTH_TYPE;
  return {
    authentication: "Google account (Gemini CLI OAuth)",
    selectedAuthType,
    cliHome,
    ready,
    status: error ? "configuration_error" : ready ? "cached" : "sign_in_required",
    verification: "local-cache-only; Gemini CLI validates credentials when started",
    error,
    loginCommand: "npm run login",
  };
}

export function createGoogleLoginEnvironment(cliHome, base = process.env) {
  const env = { ...base };
  const excluded = new Set([
    "gemini_api_key", "google_api_key", "google_application_credentials",
    "google_genai_use_vertexai", "google_genai_use_gca", "google_gemini_base_url", "google_vertex_base_url",
    "cloud_shell",
    "google_cloud_access_token", "gemini_force_encrypted_file_storage",
  ]);
  for (const name of Object.keys(env)) {
    if (excluded.has(name.toLowerCase()) || /^GEMINI_SUPERVISOR_API_KEY_/i.test(name)) delete env[name];
  }
  env.GEMINI_CLI_HOME = cliHome;
  // Require the user to complete browser sign-in interactively before any job.
  env.GEMINI_CLI_NO_RELAUNCH = "1";
  if (process.platform === "win32") {
    const root = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const inheritedPath = env.PATH || env.Path || "";
    const paths = [
      path.join(root, "System32"), root, path.join(root, "System32", "Wbem"),
      path.join(root, "System32", "WindowsPowerShell", "v1.0"), path.dirname(process.execPath),
      env.APPDATA ? path.join(env.APPDATA, "npm") : null,
      env.ProgramFiles ? path.join(env.ProgramFiles, "Git", "cmd") : null,
      ...inheritedPath.split(path.delimiter),
    ].filter(Boolean);
    const seen = new Set();
    const normalized = [];
    for (const item of paths) {
      const value = item.trim();
      if (!value || seen.has(value.toLowerCase()) || normalized.join(path.delimiter).length + value.length + 1 > 7600) continue;
      seen.add(value.toLowerCase());
      normalized.push(value);
    }
    for (const name of Object.keys(env)) if (["path", "comspec"].includes(name.toLowerCase())) delete env[name];
    env.PATH = normalized.join(path.delimiter);
    env.ComSpec = path.join(root, "System32", "cmd.exe");
    env.PSModulePath = path.join(root, "System32", "WindowsPowerShell", "v1.0", "Modules");
  }
  return env;
}
