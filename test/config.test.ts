import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { tempDir } from './helpers.ts';

function configFile(contents: Record<string, unknown>): string {
  const path = join(tempDir('config'), 'lamplighter.config.json');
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
  const config = loadConfig(configFile({ repo: 'target', saboteur: { enabled: false } }), {});
  assert.equal(config.saboteur.enabled, false);
  assert.equal(config.saboteur.command, SABOTEUR_COMMAND);
  assert.equal(config.saboteur.timeoutSeconds, 120);
  assert.ok(config.repo.endsWith('/target'));
});
