import { RemoteGeminiSupervisor } from "../src/remote-supervisor.mjs";

const supervisor = new RemoteGeminiSupervisor();
const status = await supervisor.call('health');
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(status));
} else {
console.log("=== Gemini CLI Account Supervisor doctor ===");
console.log(`Node: ${status.nodeVersion}`);
console.log(`CLI (${status.runtime}): ${status.cliVersion || "not available"}`);
console.log(`Entrypoint: ${status.cliPath || "not found"}`);
console.log(`Model: ${status.model} (thinking ${status.thinkingLevel})`);
console.log(`State directory: ${status.stateDir}`);
console.log(`Concurrency: ${status.concurrency}`);
console.log(`Authentication: ${status.authentication}`);
console.log(`Legacy default login home: ${status.cliHome}`);
for (const account of status.accounts) console.log(`${account.active ? '*' : ' '} ${account.label} [${account.id}]: ${account.status} (${account.verification})`);
console.log(`Automatic account switching: ${status.automaticAccountSwitching ? 'enabled' : 'disabled'} (${status.availableAccountCount} available accounts)`);
console.log(`Daemon PID: ${status.daemonPid}`);
if (status.cliError) console.error(`CLI error: ${status.cliError}`);
if (status.accountError) console.error(`Profile error: ${status.accountError}`);
if (!status.readyAccountCount) console.log("Run npm run login and complete Sign in with Google in the browser. No API key is required.");
}
process.exitCode = status.ok ? 0 : 1;
