import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { tempDir } from './helpers.ts';

/** A config file in workspace/lamplighter, beside git repos workspace/ramda and workspace/target. */
function configFile(contents: Record<string, unknown>): string {
  const workspace = tempDir('config');
  for (const repo of ['ramda', 'target']) {
    mkdirSync(join(workspace, repo, '.git'), { recursive: true });
  }
  mkdirSync(join(workspace, 'lamplighter'));
  const path = join(workspace, 'lamplighter', 'lamplighter.config.json');
  writeFileSync(path, JSON.stringify(contents));
  return path;
}

const SABOTEUR_COMMAND = 'BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs --timeout 20000';

test('the Saboteur is on by default, with the mocha command for one test file and a time limit', () => {
  assert.deepEqual(loadConfig(configFile({}), {}).saboteur, { enabled: true, command: SABOTEUR_COMMAND, timeoutSeconds: 120 });
});

test('the shipped config gives slow property tests room', () => {
  assert.deepEqual(loadConfig('lamplighter.config.json', {}).saboteur, { enabled: true, command: SABOTEUR_COMMAND, timeoutSeconds: 120 });
});

test('a saboteur section overrides only the settings it names', () => {
  const config = loadConfig(configFile({ repo: '../target', saboteur: { enabled: false } }), {});
  assert.equal(config.saboteur.enabled, false);
  assert.equal(config.saboteur.command, SABOTEUR_COMMAND);
  assert.equal(config.saboteur.timeoutSeconds, 120);
  assert.ok(config.repo.endsWith('/target'));
});

const SONAR_DEFAULTS = {
  enabled: true,
  host: 'https://sonarcloud.io',
  projectKey: 'ChiragPatankar_ramda',
  branch: 'master',
  workBranch: 'night-shift',
  batchSize: 8,
  analysisTimeoutMinutes: 20,
  maxFixAttempts: 1,
  settleAfterBatches: 3,
};

test('the SonarQube Watch watches the Ramda fork on SonarQube Cloud by default, and in the shipped config', () => {
  assert.deepEqual(loadConfig(configFile({}), {}).sonar, SONAR_DEFAULTS);
  assert.deepEqual(loadConfig('lamplighter.config.json', {}).sonar, SONAR_DEFAULTS);
});

test('a sonar section overrides only the settings it names', () => {
  const config = loadConfig(configFile({ sonar: { batchSize: 3, maxFixAttempts: 0 } }), {});
  assert.deepEqual(config.sonar, { ...SONAR_DEFAULTS, batchSize: 3, maxFixAttempts: 0 });
});

test('settleAfterBatches is a whole number of 0 or more, and 0 turns settling off', () => {
  for (const settleAfterBatches of [0, 1, 12]) {
    assert.equal(loadConfig(configFile({ sonar: { settleAfterBatches } }), {}).sonar.settleAfterBatches, settleAfterBatches);
  }
  for (const settleAfterBatches of [-1, 2.5, '3', null, true]) {
    assert.throws(
      () => loadConfig(configFile({ sonar: { settleAfterBatches } }), {}),
      /sonar\.settleAfterBatches must be a whole number of 0 or more/,
      JSON.stringify(settleAfterBatches),
    );
  }
});

test('a sonar section with an unusable host or count is refused', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ host: 'file:///etc/passwd' }, /sonar\.host must be an http\(s\) URL/],
    [{ host: 'not a url' }, /sonar\.host must be an http\(s\) URL/],
    [{ batchSize: 0 }, /sonar\.batchSize must be a whole number of 1 or more/],
    [{ analysisTimeoutMinutes: 2.5 }, /sonar\.analysisTimeoutMinutes must be a whole number/],
    [{ maxFixAttempts: -1 }, /sonar\.maxFixAttempts must be a whole number of 0 or more/],
  ];
  for (const [sonar, message] of cases) {
    assert.throws(() => loadConfig(configFile({ sonar }), {}), message, JSON.stringify(sonar));
  }
});

test('the work branch is a plain branch name, other than the main branch', () => {
  assert.equal(loadConfig(configFile({ sonar: { workBranch: 'lamplighter/night-2.0_a' } }), {}).sonar.workBranch, 'lamplighter/night-2.0_a');
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ workBranch: '' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 42 }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'master' }, /sonar\.workBranch must differ from sonar\.branch/],
    [{ branch: 'night-shift' }, /sonar\.workBranch must differ from sonar\.branch/],
    [{ workBranch: '--force' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: '-night' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'night..shift' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'night shift' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'night~1' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'night:main' }, /sonar\.workBranch must be a branch name/],
    [{ workBranch: 'refs/heads/x\n' }, /sonar\.workBranch must be a branch name/],
    [{ branch: '-master' }, /sonar\.branch must be a branch name/],
  ];
  for (const [sonar, message] of cases) {
    assert.throws(() => loadConfig(configFile({ sonar }), {}), message, JSON.stringify(sonar));
  }
});

test('gh is found on PATH unless LAMPLIGHTER_GH_BIN names another', () => {
  assert.equal(loadConfig(configFile({}), {}).ghBin, 'gh');
  assert.equal(loadConfig(configFile({}), { LAMPLIGHTER_GH_BIN: '/opt/gh/bin/gh' }).ghBin, '/opt/gh/bin/gh');
});

test('a relative repo resolves against the config file, to an absolute path', () => {
  const path = configFile({});
  assert.equal(loadConfig(path, {}).repo, join(dirname(dirname(path)), 'ramda'));
});

test('a repo outside the workspace that holds the config folder is refused', () => {
  for (const repo of ['../..', '../../ramda', '/etc', 'target\0']) {
    assert.throws(() => loadConfig(configFile({ repo }), {}), /repo must (stay inside|not contain a NUL byte)/, repo);
  }
});

test('a repo that is not a git repository, or not a path at all, is refused', () => {
  assert.throws(() => loadConfig(configFile({ repo: '../lamplighter' }), {}), /repo must be a directory holding a git repository/);
  assert.throws(() => loadConfig(configFile({ repo: '../missing' }), {}), /repo must be a directory holding a git repository/);
  assert.throws(() => loadConfig(configFile({ repo: 42 }), {}), /repo must be a string/);
});
