import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult, Exec } from '../src/exec.ts';
import { inspect } from '../src/inspector.ts';
import { tempDir, testConfig, testCrew, writeFiles } from './helpers.ts';

const DONE = { outcome: 'done', durationMs: 1 } as const;
const RENAMED = 'R  source/a.js -> source/a.ts\n';
const ok = (stdout = ''): CommandResult => ({ exitCode: 0, stdout, stderr: '' });

/** A repo where source/a.js became source/a.ts, and an Exec that answers from a table. */
function setup(answers: Record<string, CommandResult>, tsSource = 'export default function a(x: number): number {\n  return x;\n}\n') {
  const repo = tempDir('inspect');
  writeFiles(repo, { 'source/a.ts': tsSource });
  const calls: string[] = [];
  const exec: Exec = async (file, args) => {
    const key = file === '/bin/sh' ? args[1] : [file, ...args].join(' ');
    calls.push(key);
    return answers[key] ?? ok();
  };
  const crew = testCrew(testConfig(repo, { typecheck: 'tsc', test: 'mocha' }), { exec });
  return { crew, calls };
}

const STATUS = 'git status --porcelain --untracked-files=all';

test('passes a clean rename that typechecks and tests', async () => {
  const { crew, calls } = setup({ [STATUS]: ok(RENAMED) });
  assert.deepEqual(await inspect(crew, 'source/a.js', DONE), { passed: true });
  assert.deepEqual(calls, [STATUS, 'tsc', 'mocha']);
});

test('fails without checking anything when the Lamplighter did not finish', async () => {
  const { crew, calls } = setup({});
  const result = await inspect(crew, 'source/a.js', { outcome: 'gave_up', reason: 'too hard', durationMs: 1 });
  assert.deepEqual(result, { passed: false, failedCheck: 'lamplight', reason: 'too hard' });
  assert.deepEqual(calls, []);
});

test('fails when other files were touched', async () => {
  const { crew } = setup({ [STATUS]: ok(`${RENAMED} M source/b.js\n?? source/notes.md\n`) });
  assert.deepEqual(await inspect(crew, 'source/a.js', DONE), {
    passed: false,
    failedCheck: 'files',
    reason: 'touched other files: source/b.js, source/notes.md',
  });
});

test('accepts an unstaged delete plus a new file as the rename', async () => {
  const { crew } = setup({ [STATUS]: ok(' D source/a.js\n?? source/a.ts\n') });
  assert.deepEqual(await inspect(crew, 'source/a.js', DONE), { passed: true });
});

test('fails when the .ts file is missing', async () => {
  const { crew } = setup({ [STATUS]: ok(' M source/b.ts\n') }, '');
  const result = await inspect(crew, 'source/b.js', DONE);
  assert.deepEqual(result, { passed: false, failedCheck: 'files', reason: 'source/b.ts was not created' });
});

test('fails on type-check suppressions before running any command', async () => {
  const { crew, calls } = setup({ [STATUS]: ok(RENAMED) }, '// @ts-nocheck\nexport default 1;\n');
  assert.deepEqual(await inspect(crew, 'source/a.js', DONE), {
    passed: false,
    failedCheck: 'suppressions',
    reason: 'uses @ts-nocheck',
  });
  assert.deepEqual(calls, [STATUS]);
});

test('fails on a type error with an excerpt, and does not run the tests', async () => {
  const tscOutput = '\n> tsc --noEmit\n\nsource/a.ts(2,3): error TS2322: Type string is not assignable to type number.\n';
  const { crew, calls } = setup({ [STATUS]: ok(RENAMED), tsc: { exitCode: 2, stdout: tscOutput, stderr: '' } });
  assert.deepEqual(await inspect(crew, 'source/a.js', DONE), {
    passed: false,
    failedCheck: 'typecheck',
    reason: 'source/a.ts(2,3): error TS2322: Type string is not assignable to type number.',
  });
  assert.deepEqual(calls, [STATUS, 'tsc']);
});

test('fails on failing tests with a short excerpt', async () => {
  const mochaOutput = `  ${'․'.repeat(80)}\n\n  1500 passing (1s)\n  1 failing\n\n  1) adjust\n${'     at stack frame\n'.repeat(100)}`;
  const { crew } = setup({ [STATUS]: ok(RENAMED), mocha: { exitCode: 1, stdout: mochaOutput, stderr: '' } });
  const result = await inspect(crew, 'source/a.js', DONE);
  assert.equal(result.failedCheck, 'test');
  assert.ok(result.reason?.startsWith('  1 failing\n  1) adjust\n'));
  assert.ok((result.reason?.length ?? 0) <= 600);
});
