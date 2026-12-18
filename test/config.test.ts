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

test('the Saboteur is on by default, with the mocha command for one test file', () => {
  assert.deepEqual(loadConfig(configFile({}), {}).saboteur, {
    enabled: true,
    command: 'BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs',
  });
});

test('a saboteur section overrides only the settings it names', () => {
  const config = loadConfig(configFile({ repo: 'target', saboteur: { enabled: false } }), {});
  assert.equal(config.saboteur.enabled, false);
  assert.equal(config.saboteur.command, 'BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs');
  assert.ok(config.repo.endsWith('/target'));
});
