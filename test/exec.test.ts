import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerpt, execCommand } from '../src/exec.ts';
import { parsePorcelain, toTsPath } from '../src/git.ts';

test('excerpt drops npm echoes, progress dots and blank lines', () => {
  assert.equal(excerpt('\n> ramda@1 test\n> mocha\n\n  ․․․․\n  12 passing (1s)\n  1 failing\n'), '  1 failing');
});

test('excerpt caps the length', () => {
  const text = excerpt('x'.repeat(1000), 600);
  assert.equal(text.length, 600);
  assert.ok(text.endsWith('…'));
});

test('execCommand writes the given input to standard input, and gives none without it', async () => {
  const piped = await execCommand('/bin/cat', [], '.', { input: 'a long body\nwith `quotes` and $vars\n', timeoutMs: 10_000 });
  assert.deepEqual(piped, { exitCode: 0, stdout: 'a long body\nwith `quotes` and $vars\n', stderr: '' });
  assert.deepEqual(await execCommand('/bin/cat', [], '.'), { exitCode: 0, stdout: '', stderr: '' });
});

test('execCommand captures output and exit code', async () => {
  const result = await execCommand('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], '.');
  assert.deepEqual(result, { exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
});

test('execCommand kills a program and its children once the time limit passes', async () => {
  const startedAt = Date.now();
  const result = await execCommand('/bin/sh', ['-c', 'echo started; sleep 30 & sleep 30'], '.', { timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, 'started\n');
  assert.ok(Date.now() - startedAt < 5_000);
});

test('execCommand within its time limit reports no timeout', async () => {
  assert.deepEqual(await execCommand('/bin/sh', ['-c', 'echo ok'], '.', { timeoutMs: 5_000 }), { exitCode: 0, stdout: 'ok\n', stderr: '' });
});

test('execCommand reports a missing program', async () => {
  const result = await execCommand('lamplighter-no-such-program', [], '.');
  assert.equal(result.exitCode, 127);
});

test('parsePorcelain lists both sides of a rename and quoted paths', () => {
  assert.deepEqual(parsePorcelain('R  source/a.js -> source/a.ts\n M source/b.js\n?? "source/odd name.js"\n'), [
    'source/a.js',
    'source/a.ts',
    'source/b.js',
    'source/odd name.js',
  ]);
});

test('toTsPath swaps the extension', () => {
  assert.equal(toTsPath('source/internal/_curry1.js'), 'source/internal/_curry1.ts');
});
