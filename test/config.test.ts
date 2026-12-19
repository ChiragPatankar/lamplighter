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
  batchSize: 8,
  analysisTimeoutMinutes: 20,
  maxFixAttempts: 1,
};

test('the SonarQube Watch watches the Ramda fork on SonarQube Cloud by default, and in the shipped config', () => {
  assert.deepEqual(loadConfig(configFile({}), {}).sonar, SONAR_DEFAULTS);
  assert.deepEqual(loadConfig('lamplighter.config.json', {}).sonar, SONAR_DEFAULTS);
});

test('a sonar section overrides only the settings it names', () => {
  const config = loadConfig(configFile({ sonar: { batchSize: 3, maxFixAttempts: 0 } }), {});
  assert.deepEqual(config.sonar, { ...SONAR_DEFAULTS, batchSize: 3, maxFixAttempts: 0 });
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
