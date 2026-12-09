// Image generation from the command line on the shared account pool.
// Each image is one agy job, so the tray's account routing and quota switching apply.
// An optional local post-processor (IMAGEN_CLEANER_DIR) runs on the results.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { describePool, markImageQuota, readImageQuota, summarizePool } from '../src/pool-status.mjs';
import { classifyFailure } from '../src/quota.mjs';

const IMAGE = /\.(png|jpe?g|webp)$/i;
const USAGE = `usage: imagen "description" [options]
  -o, --out DIR        output folder (default: current folder)
  -n, --count N        number of images, 1-8 (default 1)
  clean FILE...        only remove the watermark from existing files (png, jpg, webp, mp4)
  -r, --ref FILE       reference image (repeatable, up to 3)
  -a, --aspect RATIO   e.g. 16:9, 9:16, 1:1
      --name NAME      output file name without extension
      --timeout SEC    limit per run (default 600)
      --no-clean       skip the post-processor
      --json           print the result as JSON`;

export function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' }, count: { type: 'string', short: 'n', default: '1' },
      ref: { type: 'string', short: 'r', multiple: true, default: [] }, aspect: { type: 'string', short: 'a' },
      name: { type: 'string' }, timeout: { type: 'string', default: '600' },
      'no-clean': { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return { help: true };
  const description = positionals.join(' ').trim();
  const count = Number(values.count);
  const timeout = Number(values.timeout);
  if (!description) throw new Error('A description is required.');
  if (!Number.isInteger(count) || count < 1 || count > 8) throw new Error('--count must be 1-8.');
  if (!Number.isInteger(timeout) || timeout < 30 || timeout > 3600) throw new Error('--timeout must be 30-3600.');
  if (values.ref.length > 3) throw new Error('At most 3 reference images.');
  const refs = values.ref.map(file => path.resolve(file));
  for (const file of refs) if (!IMAGE.test(file) || !existsSync(file)) throw new Error(`Reference image not found: ${file}`);
  if (values.name && /[\\/:*?"<>|]/.test(values.name)) throw new Error('--name must be a plain file name.');
  return { description, count, timeout, refs, aspect: values.aspect, name: values.name,
    out: path.resolve(values.out || '.'), clean: !values['no-clean'], json: values.json };
}

export function buildPrompt({ description, aspect }, refNames) {
  return [
    'Call your image generation tool (generate_image) exactly once.',
    refNames.length ? `Use these files in the current directory as reference images: ${refNames.join(', ')}.` : '',
    aspect ? `Aspect ratio: ${aspect}.` : '',
    'Do not run shell commands and do not create, edit or read any other files.',
    'If the tool is unavailable or fails, say exactly why and stop. Do not draw the image with code.',
    'Image description:',
    description,
  ].filter(Boolean).join('\n');
}

// Newest generated image under a folder; logs and the reference copies are not results.
export function findImage(root, skip = new Set()) {
  let best = null;
  const visit = dir => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== '.system_generated') visit(file); }
      else if (IMAGE.test(entry.name) && !skip.has(entry.name)) {
        const time = statSync(file).mtimeMs;
        if (!best || time > best.time) best = { file, time };
      }
    }
  };
  visit(root);
  return best?.file ?? null;
}

function freeName(dir, base, ext) {
  let file = path.join(dir, `${base}${ext}`);
  for (let i = 2; existsSync(file); i++) file = path.join(dir, `${base}-${i}${ext}`);
  return file;
}

async function cleanFiles(files) {
  const dir = process.env.IMAGEN_CLEANER_DIR
    || fileURLToPath(new URL('../../imagen-helper', import.meta.url));
  const python = path.join(dir, '.venv', 'Scripts', 'python.exe');
  const script = path.join(dir, 'imagen_helper.py');
  if (!existsSync(python) || !existsSync(script)) return { note: `post-processor not installed: ${dir}` };
  try {
    const { stdout } = await promisify(execFile)(python, [script, '--json', '--in-place', ...files], { windowsHide: true, timeout: 300000 });
    return { rows: JSON.parse(stdout) };
  } catch (error) {
    return { note: `post-processing failed: ${String(error.stderr || error.message).trim().slice(-300)}` };
  }
}

// imagen clean FILE...: remove the watermark from existing images/videos with the same local cleaner.
async function cleanOnly(files) {
  if (!files.length) throw new Error('imagen clean needs at least one file.');
  const cleaned = await cleanFiles(files.map(file => path.resolve(file)));
  console.log(JSON.stringify({ results: cleaned.rows ?? [], note: cleaned.note ?? null }));
  if (cleaned.note || cleaned.rows?.some(row => row.error)) process.exitCode = 1;
}

async function main() {
  if (process.argv[2] === 'clean') return cleanOnly(process.argv.slice(3));
  const options = parse(process.argv.slice(2));
  if (options.help) return console.log(USAGE);
  const stateDir = process.env.GEMINI_SUPERVISOR_STATE_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'GeminiCliSupervisorMcp');
  mkdirSync(options.out, { recursive: true });
  const runDir = mkdtempSync(path.join(os.tmpdir(), 'antigravity-imagen-'));
  // One folder per image: jobs in the same folder would run one after another.
  const jobs = Array.from({ length: options.count }, (_, index) => {
    const cwd = path.join(runDir, String(index + 1));
    mkdirSync(cwd);
    const refNames = options.refs.map((file, i) => {
      const name = `reference-${i + 1}${path.extname(file).toLowerCase()}`;
      copyFileSync(file, path.join(cwd, name));
      return name;
    });
    return { cwd, refNames, prompt: buildPrompt(options, refNames) };
  });

  const client = new Client({ name: 'antigravity-imagen', version: '1.0.0' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env, stderr: 'inherit' }));
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 65000 });
    const text = response.content?.find(item => item.type === 'text')?.text;
    if (response.isError) throw new Error(text || `${name} failed`);
    return response.structuredContent || JSON.parse(text);
  };

  const ids = [];
  let finished = false;
  const abort = async () => { for (const id of ids) await call('gemini_abort', { job_id: id }).catch(() => {}); };
  process.once('SIGINT', async () => { await abort(); process.exit(130); });
  try {
    await call('gemini_owner_set_label', { label: 'imagen CLI' });
    const poolBefore = summarizePool((await call('gemini_accounts')).accounts, Date.now(), readImageQuota(stateDir));
    console.error(describePool(poolBefore));
    if (poolBefore.imageExhaustedUntil) throw new Error(`Image model quota is used up on every account; earliest reset ${poolBefore.imageExhaustedUntil}.`);
    if (poolBefore.blocked) throw new Error('No account can take a job: every account is switched off or needs sign-in. Add or sign in an account in the tray first.');
    for (const job of jobs) {
      const row = await call('gemini_dispatch', { cwd: job.cwd, prompt: job.prompt, title: `image: ${options.description.slice(0, 80)}`, approval_mode: 'auto_edit', timeout_seconds: options.timeout, ...(poolBefore.imageQuota ? { account_id: (poolBefore.rows.find(account => account.state === 'ready') ?? poolBefore.rows.find(account => account.state === 'busy'))?.id } : {}) });
      ids.push(row.jobId);
    }
    console.error(`queued ${ids.length} job(s)`);
    let rows = [];
    let labels = new Map(poolBefore.rows.map(row => [row.id, row.label]));
    const seen = new Map();
    const report = () => {
      rows.forEach((row, index) => {
        const label = labels.get(row.accountId) ?? row.accountId ?? '-';
        const line = `[${index + 1}/${rows.length}] ${row.state}${row.accountId ? ` on ${label}` : ''}${row.accountSwitches ? ` (switched ${row.accountSwitches}x)` : ''}`;
        if (seen.get(row.jobId) !== line) { seen.set(row.jobId, line); console.error(line); }
      });
    };
    const end = Date.now() + (options.timeout + 30) * 1000;
    while (!finished && Date.now() < end) {
      const state = await call('gemini_wait', { job_ids: ids, timeout_ms: 30000, mode: 'all' });
      rows = state.jobs;
      finished = state.completed;
      report();
    }
    // Account labels and limits after the run, so the report shows what is left.
    let poolAfter = poolBefore;
    try { poolAfter = summarizePool((await call('gemini_accounts')).accounts, Date.now(), readImageQuota(stateDir)); labels = new Map(poolAfter.rows.map(row => [row.id, row.label])); } catch {}

    const results = [];
    for (const [index, job] of jobs.entries()) {
      const row = rows.find(item => item.jobId === ids[index]) ?? {};
      let found2 = null;
      let found = findImage(path.join(stateDir, 'jobs', ids[index], 'session-home'), new Set(job.refNames))
        ?? findImage(job.cwd, new Set(job.refNames));
      const result = { output: null, jobId: ids[index], state: row.state ?? 'unknown', account: labels.get(row.accountId) ?? null, accountSwitches: row.accountSwitches ?? 0, watermark: null, error: null, error_code: null, quota_reset_at: null };
      if (found) {
        const base = options.name || `image-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
        result.output = freeName(options.out, jobs.length > 1 ? `${base}-${index + 1}` : base, path.extname(found).toLowerCase());
        copyFileSync(found, result.output);
      } else {
        const text = await call('gemini_output', { job_id: ids[index], max_chars: 2000 }).catch(() => null);
        result.error = String(row.lastError || row.lastText || text?.stdout || 'no image was produced').slice(-500);
        // The model quota of an account can be used up while its general limits look fine, and the job still ends
        // "succeeded" with the 429 only in its text. Treat that as a quota failure and try the other accounts.
        const full = `${result.error} ${text?.stdout ?? ''} ${text?.stderr ?? ''}`;
        const quota = classifyFailure(full);
        if (quota.kind === 'quota') {
          result.error_code = 'quota_exhausted';
          result.quota_reset_at = quota.resetAt ?? null;
          markImageQuota(stateDir, row.accountId, result.quota_reset_at);
          const tried = new Set([row.accountId].filter(Boolean));
          const spare = () => poolAfter.rows.filter(account => ['ready', 'busy'].includes(account.state) && !tried.has(account.id));
          let next;
          while (!found2 && (next = spare()[0])) {
            tried.add(next.id);
            console.error(`[${index + 1}/${jobs.length}] model quota used up on ${labels.get(row.accountId) ?? '?'}; retrying on ${next.label}`);
            const again = await call('gemini_dispatch', { cwd: job.cwd, prompt: job.prompt, title: `image: ${options.description.slice(0, 80)}`, approval_mode: 'auto_edit', timeout_seconds: options.timeout, account_id: next.id, auto_rotate: false });
            ids.push(again.jobId);
            let done = { completed: false, jobs: [] };
            const limit = Date.now() + (options.timeout + 30) * 1000;
            while (!done.completed && Date.now() < limit) done = await call('gemini_wait', { job_ids: [again.jobId], timeout_ms: 30000, mode: 'all' });
            const second = done.jobs?.[0] ?? {};
            found2 = findImage(path.join(stateDir, 'jobs', again.jobId, 'session-home'), new Set(job.refNames)) ?? findImage(job.cwd, new Set(job.refNames));
            result.jobId = again.jobId; result.account = next.label; result.state = second.state ?? result.state;
            if (found2) { result.error = null; result.error_code = null; result.quota_reset_at = null; break; }
            const more = await call('gemini_output', { job_id: again.jobId, max_chars: 2000 }).catch(() => null);
            const q2 = classifyFailure(`${second.lastError ?? ''} ${second.lastText ?? ''} ${more?.stdout ?? ''} ${more?.stderr ?? ''}`);
            if (q2.kind !== 'quota') { result.error = String(second.lastError || second.lastText || more?.stdout || 'no image was produced').slice(-500); result.error_code = null; break; }
            markImageQuota(stateDir, next.id, q2.resetAt);
            if (q2.resetAt && (!result.quota_reset_at || q2.resetAt < result.quota_reset_at)) result.quota_reset_at = q2.resetAt;
          }
          if (!found2 && result.error_code === 'quota_exhausted') result.state = 'quota_exhausted';
          if (result.error_code === 'quota_exhausted') result.error = `Image model quota is used up on every account${result.quota_reset_at ? `; earliest reset ${result.quota_reset_at}` : ''}. ${result.error}`.slice(0, 500);
        }
      }
      if (found2) {
        const base2 = options.name || `image-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
        result.output = freeName(options.out, jobs.length > 1 ? `${base2}-${index + 1}` : base2, path.extname(found2).toLowerCase());
        copyFileSync(found2, result.output);
      }
      results.push(result);
    }

    const made = results.filter(result => result.output);
    let note = null;
    if (options.clean && made.length) {
      const cleaned = await cleanFiles(made.map(result => result.output));
      note = cleaned.note ?? null;
      cleaned.rows?.forEach((item, i) => { made[i].watermark = item.watermark; made[i].error = item.error; });
    }
    const pool = { text: describePool(poolAfter), ...Object.fromEntries(['total', 'ready', 'busy', 'cooling', 'off', 'login', 'lowestFiveHour'].map(key => [key, poolAfter[key]])), accounts: poolAfter.rows };
    if (options.json) console.log(JSON.stringify({ results, note, pool }));
    else {
      for (const result of results) {
        const mark = result.watermark === true ? '  (watermark removed)' : result.watermark === false ? '  (no watermark found)' : '';
        const via = result.account ? `  [${result.account}${result.accountSwitches ? `, switched ${result.accountSwitches}x` : ''}]` : '';
        console.log(result.output ? `OK   ${result.output}${mark}${via}` : `FAIL ${result.state}: ${result.error}${via}`);
      }
      if (note) console.log(`note: ${note}`);
      console.log(pool.text);
    }
    if (results.some(result => !result.output || result.error)) process.exitCode = 1;
  } finally {
    if (!finished) await abort();
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`${error.message}\n${USAGE}`); process.exitCode = 1; });
}
