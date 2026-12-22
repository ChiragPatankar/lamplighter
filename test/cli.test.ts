import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.ts';

const CLI = resolve(import.meta.dirname, '..', 'src/cli.ts');
const TSX = import.meta.resolve('tsx');

/** Runs the CLI in `cwd` and returns its exit status and output. */
function cli(cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('trace-check shows what Future AGI would receive from a local stand-in, without key values', () => {
  const work = tempDir('cli');
  writeFileSync(join(work, '.env'), 'FI_API_KEY=key-from-dotenv\nFI_SECRET_KEY=secret-from-dotenv\n');
  const result = cli(work, 'trace-check');
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^Omega sent \d+ trace uploads? \(\d+ spans?\) to the local Future AGI stand-in at http:\/\/127\.0\.0\.1:\d+\/tracer\/v1\/traces, with the X-Api-Key and X-Secret-Key headers\./,
  );
  for (const value of ['test-api-key', 'test-secret-key', 'key-from-dotenv', 'secret-from-dotenv', 'api.futureagi.com']) {
    assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), value);
  }
});

test('path options inside the working directory are accepted', () => {
  const work = tempDir('cli');
  const result = cli(work, 'status', '--state-dir', 'nested/../state');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No ledger yet/);
});

test('path options that leave the working directory are refused with an error', () => {
  const work = tempDir('cli');
  const cases: Array<[string[], RegExp]> = [
    [['status', '--state-dir', '../elsewhere'], /--state-dir must stay inside .*, got "\.\.\/elsewhere"/],
    [['ledger', '--runs-dir', '/tmp'], /--runs-dir must stay inside .*, got "\/tmp"/],
    [['ledger', '--state-dir', `../${work.split('/').at(-1)}-evil`], /--state-dir must stay inside/],
    [['night', '--config', '../lamplighter.config.json'], /--config must stay inside/],
  ];
  for (const [args, message] of cases) {
    const result = cli(work, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
});

test('a config whose repo leaves the workspace is refused before the night starts', () => {
  const work = join(tempDir('cli'), 'lamplighter');
  mkdirSync(work);
  writeFileSync(join(work, 'lamplighter.config.json'), JSON.stringify({ repo: '../../../outside' }));
  const result = cli(work, 'night');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /repo must stay inside/);
});
