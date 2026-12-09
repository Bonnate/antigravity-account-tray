import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(projectRoot, "src", "server.mjs");

test("local MCP stdio handshake lists the fixed-model tools and serves health", { skip: process.platform !== "win32" }, async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "gemini-supervisor-mcp-smoke-"));
  const env = {
    ...process.env,
    GEMINI_SUPERVISOR_STATE_DIR: path.join(tempRoot, "state"),
    GEMINI_SUPERVISOR_CLI_HOME: path.join(tempRoot, "google-home"),
    GEMINI_SUPERVISOR_CLI_JS: path.join(projectRoot, "fixtures", "fake-gemini-cli.mjs"),
  };
  const child = spawn(process.execPath, [serverPath], {
    cwd: projectRoot,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const stderr = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  let nextId = 0;
  const waiters = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === undefined) return;
    const waiter = waiters.get(message.id);
    if (!waiter) return;
    waiters.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  });

  function request(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}. stderr: ${stderr.join("")}`));
      }, 12000);
      waiters.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  try {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "local-smoke", version: "1.0.0" },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tools = await request("tools/list");
    const names = tools.tools.map((tool) => tool.name).sort();
    const geminiNames = [
      "gemini_abort",
      "gemini_account_clear_cooldown",
      "gemini_account_select",
      "gemini_account_set_enabled",
      "gemini_accounts",
      "gemini_batch_dispatch",
      "gemini_continue",
      "gemini_dispatch",
      "gemini_health",
      "gemini_models",
      "gemini_output",
      "gemini_owner_info",
      "gemini_owner_resume",
      "gemini_owner_set_label",
      "gemini_quota",
      "gemini_retry",
      "gemini_rotation",
      "gemini_set_concurrency",
      "gemini_status",
      "gemini_wait",
    ];
    assert.deepEqual(names, [...geminiNames, ...geminiNames.map(name => name.replace('gemini_', 'claude_'))].sort());
    assert.deepEqual(tools.tools.find((tool) => tool.name === "gemini_dispatch").inputSchema.properties.model.enum, ['gemini-4-hydrogen-high', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking']);
    assert.deepEqual(tools.tools.find((tool) => tool.name === "claude_continue").inputSchema.properties.model.enum, ['claude-sonnet-4-6', 'claude-opus-4-6-thinking']);
    assert.equal(tools.tools.find((tool) => tool.name === "gemini_dispatch").inputSchema.properties.max_account_switches.maximum, 100);

    const healthCall = await request("tools/call", { name: "gemini_health", arguments: {} });
    const health = JSON.parse(healthCall.content[0].text);
    assert.equal(health.ok, true);
    assert.equal(health.model, "gemini-3.1-pro-preview");
    assert.equal(health.thinkingLevel, "HIGH");
    assert.equal(health.readyAccountCount, 0);
    assert.equal(health.readyForJobs, false);
    assert.equal(health.accounts[0].status, "sign_in_required");
    assert.equal(health.automaticAccountSwitching, true);
    const dispatch = await request("tools/call", {
      name: "gemini_dispatch", arguments: { cwd: projectRoot, prompt: "Inspect the project.", approval_mode: "plan" },
    });
    assert.equal(dispatch.isError, true);
    assert.match(dispatch.content[0].text, /Google sign-in is required/);
    const status = await request("tools/call", { name: "gemini_status", arguments: {} });
    assert.deepEqual(JSON.parse(status.content[0].text).jobs, []);
    const geminiOwner = await request('tools/call', { name: 'gemini_owner_info', arguments: {} });
    const claudeOwner = await request('tools/call', { name: 'claude_owner_info', arguments: {} });
    assert.equal(geminiOwner.structuredContent.id, claudeOwner.structuredContent.id);
  } finally {
    for (const waiter of waiters.values()) clearTimeout(waiter.timer);
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null) child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("close", resolve);
      setTimeout(resolve, 3000).unref?.();
    });
    lines.close();
    const daemon = new RemoteGeminiSupervisor({ stateDir: env.GEMINI_SUPERVISOR_STATE_DIR });
    try { if ((await daemon.call('health')).daemonPid) await daemon.call('shutdown'); } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(path.resolve(tempRoot).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
