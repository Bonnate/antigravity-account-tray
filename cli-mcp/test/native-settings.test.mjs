import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertGoogleLoginProjectSettings, createGoogleLoginEnvironment, ensureGoogleLoginSettings } from "../src/google-login.mjs";

// The pinned dev dependency (npm ci) comes first; a global install is the fallback.
const bundleDir = [
  fileURLToPath(new URL("../node_modules/@google/gemini-cli/bundle", import.meta.url)),
  path.join(process.env.APPDATA || "", "npm", "node_modules", "@google", "gemini-cli", "bundle"),
].find((dir) => existsSync(dir)) || "";
const loader = existsSync(bundleDir) ? readdirSync(bundleDir)
  .filter((name) => name.startsWith("chunk-") && name.endsWith(".js"))
  .map((name) => path.join(bundleDir, name))
  .find((file) => {
    const source = readFileSync(file, "utf8");
    return source.includes("function loadSettings(") && /\bloadSettings,\r?\n/.test(source);
  }) : null;

test("Google login blocks conflicting project auth, and the installed CLI loads the account settings", { skip: !loader }, (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "gemini-native-settings-test-"));
  t.after(() => {
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(temp, { recursive: true, force: true });
  });
  const cliHome = path.join(temp, "cli-home");
  const cwd = path.join(temp, "project");
  mkdirSync(path.join(cwd, ".gemini"), { recursive: true });
  writeFileSync(path.join(cwd, ".gemini", "settings.json"), JSON.stringify({
    security: { auth: { selectedType: "gemini-api-key", enforcedType: "gemini-api-key" } },
    advanced: { ignoreLocalEnv: false },
    model: { name: "gemini-2.5-flash" },
    modelConfigs: { overrides: [{ match: { model: "gemini-3.1-pro-preview" }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: "LOW" } } } }] },
  }));
  ensureGoogleLoginSettings(cliHome);
  assert.throws(() => assertGoogleLoginProjectSettings(cwd), /different Gemini authentication method/);
  writeFileSync(path.join(cwd, ".gemini", "settings.json"), JSON.stringify({ ui: { theme: "Default" } }));
  assertGoogleLoginProjectSettings(cwd);
  const script = `
    import { pathToFileURL } from "node:url";
    const { loadSettings } = await import(pathToFileURL(process.argv[1]).href);
    const loaded = loadSettings(process.argv[2]);
    if (loaded.errors.length) console.error(JSON.stringify(loaded.errors));
    const settings = loaded.computeMergedSettings(true);
    console.log(JSON.stringify({
      auth: settings.security.auth.selectedType,
      enforced: settings.security.auth.enforcedType,
      ignoreLocalEnv: settings.advanced.ignoreLocalEnv,
      autoUpdate: settings.general.enableAutoUpdate,
      model: settings.model.name,
      thinking: settings.modelConfigs.overrides.filter((entry) => entry.match.model === "gemini-3.1-pro-preview").at(-1).modelConfig.generateContentConfig.thinkingConfig.thinkingLevel,
      errors: loaded.errors.length,
    }));
    process.exit(0);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, loader, cwd], {
    cwd, env: createGoogleLoginEnvironment(cliHome), encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const settings = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(settings.errors, 0, result.stderr);
  assert.deepEqual(settings, {
    auth: "oauth-personal", enforced: "oauth-personal", ignoreLocalEnv: true,
    autoUpdate: false, model: "gemini-3.1-pro-preview", thinking: "HIGH", errors: 0,
  });
});
