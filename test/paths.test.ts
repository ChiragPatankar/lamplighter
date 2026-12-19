import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { isGitRepo, resolveInside, resolveRepo } from '../src/paths.ts';
import { tempDir } from './helpers.ts';

const BASE = '/work/lamplighter';

test('resolveInside resolves paths that stay inside the base', () => {
  assert.equal(resolveInside(BASE, 'state'), '/work/lamplighter/state');
  assert.equal(resolveInside(BASE, './runs/night-1'), '/work/lamplighter/runs/night-1');
  assert.equal(resolveInside(BASE, 'runs/../state'), '/work/lamplighter/state');
  assert.equal(resolveInside(BASE, '.'), BASE);
  assert.equal(resolveInside(`${BASE}/`, ''), BASE);
  assert.equal(resolveInside(BASE, '/work/lamplighter/state'), '/work/lamplighter/state');
  assert.equal(resolveInside('/', 'etc'), '/etc');
});

test('resolveInside refuses .. escapes, absolute paths elsewhere and sibling-prefix tricks', () => {
  for (const candidate of ['..', '../ramda', 'state/../../ramda', '/etc/passwd', '/work', '/work/lamplighter-evil', '../lamplighter-evil/state']) {
    assert.throws(() => resolveInside(BASE, candidate, '--state-dir'), /--state-dir must stay inside \/work\/lamplighter, got/, candidate);
  }
});

test('resolveInside refuses NUL bytes in the path or the base', () => {
  assert.throws(() => resolveInside(BASE, 'state\0/../../etc', '--runs-dir'), /--runs-dir must not contain a NUL byte/);
  assert.throws(() => resolveInside('/work/\0', 'state'), /must not contain a NUL byte/);
});

/** workspace/lamplighter/lamplighter.config.json beside workspace/ramda, a git repo. */
function workspace(): { root: string; configPath: string } {
  const root = tempDir('workspace');
  mkdirSync(join(root, 'lamplighter'));
  mkdirSync(join(root, 'ramda', '.git'), { recursive: true });
  const configPath = join(root, 'lamplighter', 'lamplighter.config.json');
  writeFileSync(configPath, '{}');
  return { root, configPath };
}

test('resolveRepo accepts the real layout: a git repo beside lamplighter, named ../ramda', () => {
  const { root, configPath } = workspace();
  assert.equal(resolveRepo(configPath, '../ramda'), join(root, 'ramda'));
  assert.equal(resolveRepo(configPath, join(root, 'ramda')), join(root, 'ramda'));
});

test('resolveRepo accepts the shipped config, whose ../ramda sits beside this checkout', (t) => {
  const configPath = resolve(import.meta.dirname, '..', 'lamplighter.config.json');
  const repo = resolve(dirname(configPath), '../ramda');
  if (!isGitRepo(repo)) {
    t.skip('no ../ramda checkout here');
    return;
  }
  assert.equal(resolveRepo(configPath, '../ramda'), repo);
});

test('resolveRepo refuses a repo outside the workspace, even by a sibling prefix', () => {
  const { root, configPath } = workspace();
  mkdirSync(join(`${root}-evil`, '.git'), { recursive: true });
  for (const repo of ['../..', '../../elsewhere', '/etc', `${root}-evil`, `../../${root.split('/').at(-1)}-evil`]) {
    assert.throws(() => resolveRepo(configPath, repo), /repo must stay inside/, repo);
  }
});

test('resolveRepo refuses a path that is not a git repository directory', () => {
  const { root, configPath } = workspace();
  mkdirSync(join(root, 'plain'));
  writeFileSync(join(root, 'file'), '');
  for (const repo of ['../plain', '../file', '../missing', '.']) {
    assert.throws(() => resolveRepo(configPath, repo), /repo must be a directory holding a git repository/, repo);
  }
  assert.throws(() => resolveRepo(configPath, '../ramda\0'), /repo must not contain a NUL byte/);
});

test('resolveRepo refuses a symbolic link that leads out of the workspace', () => {
  const { root, configPath } = workspace();
  const outside = tempDir('outside');
  mkdirSync(join(outside, '.git'));
  symlinkSync(outside, join(root, 'linked'));
  assert.throws(() => resolveRepo(configPath, '../linked'), new RegExp(`repo must stay inside ${realpathSync(root)}`));
});

test('isGitRepo wants an absolute path to a directory holding .git', () => {
  const { root } = workspace();
  assert.equal(isGitRepo(join(root, 'ramda')), true);
  assert.equal(isGitRepo(join(root, 'lamplighter')), false);
  assert.equal(isGitRepo(join(root, 'missing')), false);
  assert.equal(isGitRepo('ramda'), false);
  assert.equal(isGitRepo(`${join(root, 'ramda')}\0`), false);
});
