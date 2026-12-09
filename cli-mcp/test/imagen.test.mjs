import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agyQuotaFamily, resolveAgyModel } from '../src/agy-model-policy.mjs';
import { buildPrompt, findImage, parse } from '../scripts/imagen.mjs';

test('imagen options are validated', () => {
  const options = parse(['a', 'red boat', '-n', '3', '-a', '16:9', '--no-clean']);
  assert.equal(options.description, 'a red boat');
  assert.equal(options.count, 3);
  assert.equal(options.clean, false);
  assert.throws(() => parse([]), /description/);
  assert.throws(() => parse(['x', '-n', '9']), /count/);
  assert.throws(() => parse(['x', '-r', 'missing.png']), /not found/);
  assert.throws(() => parse(['x', '--name', '../up']), /plain file name/);
});

test('imagen prompt asks for one generated image', () => {
  const prompt = buildPrompt({ description: 'a boat', aspect: '1:1' }, ['reference-1.png']);
  assert.match(prompt, /exactly once/);
  assert.match(prompt, /reference-1\.png/);
  assert.ok(prompt.endsWith('a boat'));
});

test('imagen result skips logs and reference copies', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'imagen-test-'));
  mkdirSync(path.join(root, 'brain', '.system_generated'), { recursive: true });
  writeFileSync(path.join(root, 'brain', '.system_generated', 'log.png'), 'x');
  writeFileSync(path.join(root, 'reference-1.png'), 'x');
  assert.equal(findImage(root, new Set(['reference-1.png'])), null);
  writeFileSync(path.join(root, 'brain', 'boat.jpg'), 'x');
  assert.equal(path.basename(findImage(root, new Set(['reference-1.png']))), 'boat.jpg');
});

test('records saved under a retired model id stay readable', () => {
  assert.equal(agyQuotaFamily('gemini-3.1-pro-high'), 'gemini');
  assert.throws(() => resolveAgyModel('gemini-3.1-pro-high'), /Unsupported/);
});
