import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GeminiCliSupervisor } from "../src/supervisor.mjs";
import { createGoogleLoginEnvironment, ensureGoogleLoginSettings, googleLoginStatus } from "../src/google-login.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "fixtures", "fake-gemini-cli.mjs");
const windowsOnly = process.platform !== "win32";

async function setup(t, { signedIn = true, mode = "success" } = {}) {
  const temp = mkdtempSync(path.join(os.tmpdir(), "gemini-google-login-test-"));
  const stateDir = path.join(temp, "state");
  const cliHome = path.join(temp, "cli-home");
  const cwd = path.join(temp, "project");
  const marker = path.join(temp, "attempts.jsonl");
  mkdirSync(cwd, { recursive: true });
  ensureGoogleLoginSettings(cliHome);
  if (signedIn) writeFileSync(path.join(cliHome, ".gemini", "google_accounts.json"), JSON.stringify({ active: "test@example.invalid", old: [] }));
  const changes = {
    GEMINI_SUPERVISOR_CLI_JS: fixture,
    GEMINI_SUPERVISOR_TEST_MARKER: marker,
    GEMINI_SUPERVISOR_TEST_MODE: mode,
    GEMINI_API_KEY: "fake-inherited-key",
    GOOGLE_API_KEY: "fake-inherited-key",
    GEMINI_SUPERVISOR_API_KEY_TEST: "fake-inherited-key",
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:1",
  };
  const previous = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]));
  Object.assign(process.env, changes);
  const supervisor = new GeminiCliSupervisor({ stateDir, cliHome, concurrency: 1 });
  await supervisor.initialize();
  t.after(async () => {
    for (const job of supervisor.jobs.values()) {
      if (["queued", "starting", "running"].includes(job.state)) {
        supervisor.abort(job.jobId);
        await supervisor.wait([job.jobId], 3000);
      }
    }
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const resolvedTemp = path.resolve(temp);
    assert.ok(resolvedTemp.startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(resolvedTemp, { recursive: true, force: true });
  });
  return { supervisor, stateDir, cliHome, cwd, marker };
}

test("Google login blocks dispatch without a sign-in cache, even when old API-key files exist", { skip: windowsOnly }, async (t) => {
  const { supervisor, stateDir, cwd, marker } = await setup(t, { signedIn: false });
  const secrets = path.join(stateDir, "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(path.join(secrets, "old.dpapi"), "legacy ciphertext retained");
  writeFileSync(path.join(stateDir, "accounts.json"), JSON.stringify({ accounts: [{ id: "old", secretFile: "old.dpapi" }] }));
  assert.throws(() => supervisor.createJob({ cwd, prompt: "Inspect this folder." }), /Google sign-in is required/);
  assert.equal(supervisor.jobs.size, 0);
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(path.join(secrets, "old.dpapi"), "utf8"), "legacy ciphertext retained");
});

test("Google-login jobs run without API keys or an auth proxy and keep a dedicated session home", { skip: windowsOnly }, async (t) => {
  const { supervisor, cliHome, cwd, marker, stateDir } = await setup(t);
  const created = supervisor.createJob({ cwd, prompt: "Inspect this folder.", approvalMode: "plan", timeoutSeconds: 10 });
  const waited = await supervisor.wait([created.jobId], 8000);
  assert.equal(waited.completed, true);
  assert.equal(waited.jobs[0].state, "succeeded", waited.jobs[0].lastError);
  assert.equal(waited.jobs[0].accountSwitches, 0);
  assert.equal(waited.jobs[0].sessionId, "test-google-session");
  const attempt = JSON.parse(readFileSync(marker, "utf8").trim());
  assert.equal(attempt.home, path.join(stateDir, 'jobs', created.jobId, 'session-home'));
  assert.equal(googleLoginStatus(cliHome).ready, true);
  assert.equal(attempt.authentication, "oauth-personal");
  assert.equal(attempt.apiKeyPresent, false);
  assert.equal(attempt.proxyEnabled, false);
  assert.equal(attempt.model, "gemini-3.1-pro-preview");
  assert.equal(attempt.thinkingLevel, "HIGH");
  const stored = JSON.parse(readFileSync(path.join(stateDir, "jobs.json"), "utf8"));
  assert.equal(stored.jobs[0].authType, "oauth-personal");
  assert.equal(stored.jobs[0].prompt, undefined);
});

test("quota stops after one account and an explicit continuation resumes the exact session after restart", { skip: windowsOnly }, async (t) => {
  const { supervisor, stateDir, cliHome, cwd, marker } = await setup(t, { mode: "quota-once" });
  const created = supervisor.createJob({ cwd, prompt: "Finish remaining work.", timeoutSeconds: 10 });
  const first = await supervisor.wait([created.jobId], 8000);
  assert.equal(first.jobs[0].state, "quota_exhausted");
  assert.equal(first.jobs[0].attemptCount, 1);
  assert.equal(first.jobs[0].accountSwitches, 0);
  assert.equal(readFileSync(marker, "utf8").trim().split(/\r?\n/).length, 1);
  const restarted = new GeminiCliSupervisor({ stateDir, cliHome, concurrency: 1 });
  await restarted.initialize();
  assert.equal(restarted.listAccounts()[0].available, false);
  assert.throws(() => restarted.continueJob(created.jobId), /No available Google account/);
  restarted.accounts.clearCooldown('google-login');
  const continued = restarted.continueJob(created.jobId);
  const second = await restarted.wait([continued.jobId], 8000);
  assert.equal(second.jobs[0].state, "succeeded", second.jobs[0].lastError);
  const attempts = readFileSync(marker, "utf8").trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].home, attempts[0].home);
  assert.equal(attempts[1].resume, "test-google-session");
  assert.equal(second.jobs[0].accountSwitches, 0);
});

test("expired Google authentication reports a sign-in requirement", { skip: windowsOnly }, async (t) => {
  const { supervisor, cwd } = await setup(t, { mode: "auth" });
  const created = supervisor.createJob({ cwd, prompt: "Inspect.", timeoutSeconds: 10 });
  const waited = await supervisor.wait([created.jobId], 8000);
  assert.equal(waited.jobs[0].state, "authentication_required");
  assert.match(waited.jobs[0].lastError, /npm run login/);
});

test("continuation refuses an unrelated latest session or legacy API-key home", { skip: windowsOnly }, async (t) => {
  const { supervisor, cwd } = await setup(t, { mode: "no-session" });
  const created = supervisor.createJob({ cwd, prompt: "Inspect.", timeoutSeconds: 10 });
  await supervisor.wait([created.jobId], 8000);
  assert.throws(() => supervisor.continueJob(created.jobId), /no saved Gemini session ID/);
  supervisor.jobs.get(created.jobId).authType = "gemini-api-key";
  assert.throws(() => supervisor.continueJob(created.jobId), /legacy API-key/);
});

test("Google-login settings preserve unrelated settings and do not parse credential files", async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "gemini-google-settings-test-"));
  t.after(() => {
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(temp, { recursive: true, force: true });
  });
  const dir = path.join(temp, ".gemini");
  mkdirSync(dir);
  const settingsPath = path.join(dir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ ui: { theme: "custom" }, security: { folderTrust: { enabled: true }, auth: { selectedType: "gemini-api-key" } } }));
  const opaqueCredential = "opaque native CLI credential data - must never be parsed";
  writeFileSync(path.join(dir, "oauth_creds.json"), opaqueCredential);
  ensureGoogleLoginSettings(temp);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings.ui.theme, "custom");
  assert.equal(settings.security.folderTrust.enabled, true);
  assert.equal(settings.security.auth.selectedType, "oauth-personal");
  assert.equal(googleLoginStatus(temp).ready, true);
  assert.match(googleLoginStatus(temp).verification, /local-cache-only/);
  assert.equal(readFileSync(path.join(dir, "oauth_creds.json"), "utf8"), opaqueCredential);
});

test("Google login removes inherited API auth while retaining organization Cloud project settings", () => {
  const env = createGoogleLoginEnvironment(path.resolve("test-home"), {
    GEMINI_API_KEY: "fake", GOOGLE_API_KEY: "fake", GOOGLE_APPLICATION_CREDENTIALS: "fake.json",
    GEMINI_SUPERVISOR_API_KEY_A: "fake", GOOGLE_GENAI_USE_VERTEXAI: "true",
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:1", GOOGLE_CLOUD_PROJECT: "organization-project",
    GOOGLE_CLOUD_PROJECT_ID: "organization-project-id",
  });
  for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_SUPERVISOR_API_KEY_A", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GEMINI_BASE_URL"]) assert.equal(env[name], undefined);
  assert.equal(env.GOOGLE_CLOUD_PROJECT, "organization-project");
  assert.equal(env.GOOGLE_CLOUD_PROJECT_ID, "organization-project-id");
});
