import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("0.61.0-test\n");
  process.exit(0);
}
const marker = process.env.GEMINI_SUPERVISOR_TEST_MARKER;
const home = process.env.GEMINI_CLI_HOME;
if (!marker || !home) {
  process.stderr.write("test fixture environment is incomplete\n");
  process.exit(20);
}
const settings = JSON.parse(readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"));
const modelIndex = args.indexOf("--model");
const resumeIndex = args.indexOf("--resume");
const sessionFile = path.join(home, '.gemini', 'fixture-session.json');
const savedSession = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : null;
const email = JSON.parse(readFileSync(path.join(home, '.gemini', 'google_accounts.json'), 'utf8')).active;
const attempt = existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\r?\n/).filter(Boolean).length + 1 : 1;
appendFileSync(marker, `${JSON.stringify({
  args,
  home,
  email,
  cwd: process.cwd(),
  preservedProgress: savedSession?.progress || null,
  model: modelIndex >= 0 ? args[modelIndex + 1] : null,
  resume: resumeIndex >= 0 ? args[resumeIndex + 1] : null,
  authentication: settings.security?.auth?.selectedType,
  configuredModel: settings.model?.name,
  thinkingLevel: settings.modelConfigs?.overrides?.at(-1)?.modelConfig?.generateContentConfig?.thinkingConfig?.thinkingLevel,
  apiKeyPresent: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || Object.keys(process.env).some((name) => /^GEMINI_SUPERVISOR_API_KEY_/i.test(name))),
  proxyEnabled: Boolean(process.env.GOOGLE_GEMINI_BASE_URL),
})}\n`, "utf8");

const mode = process.env.GEMINI_SUPERVISOR_TEST_MODE || "success";
if (resumeIndex >= 0 && (!savedSession || args[resumeIndex + 1] !== savedSession.id)) {
  process.stderr.write('the exact saved Gemini session was not found in this CLI home\n'); process.exit(21);
}
if (mode !== "no-session" && !(mode === 'quota-before-init' && attempt === 1)) {
  writeFileSync(sessionFile, JSON.stringify({ id: 'test-google-session', progress: 'completed-first-step' }));
  process.stdout.write(`${JSON.stringify({ type: "init", session_id: "test-google-session" })}\n`);
}
// Accounts listed here die during the run: after real work, the CLI hangs, crashes,
// loses its sign-in or is rejected, depending on GEMINI_SUPERVISOR_TEST_DEAD_KIND.
const dead = (process.env.GEMINI_SUPERVISOR_TEST_DEAD_EMAILS || '').split(',').includes(email);
const deadKind = process.env.GEMINI_SUPERVISOR_TEST_DEAD_KIND || 'crash';
if (dead) {
  writeFileSync(path.join(process.cwd(), 'completed-work.txt'), 'preserve this completed work');
  process.stdout.write(`${JSON.stringify({ type: 'tool_use', tool_name: 'write_file' })}\n`);
  if (deadKind === 'hang') setInterval(() => {}, 1000);
  else if (deadKind === 'auth') { process.stdout.write(`${JSON.stringify({ type: 'result', status: 'error', error: { type: 'invalid_grant', message: 'Google authentication failed' } })}\n`); process.exitCode = 1; }
  else if (deadKind === 'unsupported') { process.stdout.write(`${JSON.stringify({ type: 'result', status: 'error', error: { type: 'IneligibleTierError', message: 'UNSUPPORTED_CLIENT' } })}\n`); process.exitCode = 1; }
  else { process.stderr.write('fatal: the CLI process crashed\n'); process.exit(3); }
} else if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "auth") {
  process.stdout.write(`${JSON.stringify({ type: "result", status: "error", error: { type: "invalid_grant", message: "Google authentication failed" } })}\n`);
  process.exitCode = 1;
} else if ((['quota-once', 'quota-before-init', 'quota-edit'].includes(mode) && attempt === 1) || mode === "no-session" || mode === 'quota-all' || (process.env.GEMINI_SUPERVISOR_TEST_QUOTA_EMAILS || '').split(',').includes(email)) {
  if (mode === 'quota-edit') {
    writeFileSync(path.join(process.cwd(), 'completed-work.txt'), 'preserve this completed work');
    process.stdout.write(`${JSON.stringify({ type: 'tool_use', tool_name: 'write_file' })}\n`);
  }
  process.stdout.write(`${JSON.stringify({ type: "result", status: "error", error: { type: "RESOURCE_EXHAUSTED", message: "test Google account quota exhausted" } })}\n`);
  process.exitCode = 1;
} else if (mode === 'failure') {
  process.stdout.write(`${JSON.stringify({ type: 'result', status: 'error', error: { type: 'InternalError', message: 'HTTP 500 server unavailable' } })}\n`); process.exitCode = 1;
} else if (mode === 'unsupported') {
  process.stdout.write(`${JSON.stringify({ type: 'result', status: 'error', error: { type: 'IneligibleTierError', message: 'UNSUPPORTED_CLIENT: This client is no longer supported.' } })}\n`); process.exitCode = 1;
} else {
  process.stdout.write(`${JSON.stringify({ type: "message", role: "assistant", content: mode === 'success-quota-prose' ? 'The source explains RESOURCE_EXHAUSTED and quota limits.' : "finished with Google login" })}\n`);
  process.stdout.write(`${JSON.stringify({ type: "result", status: "success", session_id: "test-google-session" })}\n`);
}
