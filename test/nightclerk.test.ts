import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { InspectionResult, LamplightResult, SabotageResult } from '../src/crew.ts';
import { commitMessage, record } from '../src/nightclerk.ts';
import { loadLedger, markFile } from '../src/state.ts';
import { commitSubjects, git, gitRepo, testConfig, testCrew, writeFiles } from './helpers.ts';

const DONE: LamplightResult = { outcome: 'done', durationMs: 1 };
const PASSED: InspectionResult = { passed: true };
const TYPE_ERROR: InspectionResult = { passed: false, failedCheck: 'typecheck', reason: 'TS2322' };
const BROKEN: SabotageResult = { verdict: 'broken', reason: 'Counterexample: [NaN]', durationMs: 1 };
const BROKEN_REASON = 'The Saboteur found a behaviour difference: Counterexample: [NaN]';

function migratedCrew() {
  const repo = gitRepo();
  git(repo, 'mv', 'source/a.js', 'source/a.ts');
  const crew = testCrew(testConfig(repo));
  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', attempts: 1, startedAt: new Date().toISOString() });
  return { repo, crew };
}

test('commits a passed file and marks it lit', async () => {
  const { repo, crew } = migratedCrew();
  const result = await record(crew, 'source/a.js', DONE, PASSED);

  assert.equal(commitMessage('source/a.js'), 'lamplighter: migrate source/a.js -> source/a.ts');
  assert.deepEqual(commitSubjects(repo), ['lamplighter: migrate source/a.js -> source/a.ts', 'initial']);
  assert.deepEqual(result, { path: 'source/a.js', status: 'lit', commit: git(repo, 'rev-parse', 'HEAD') });
  const saved = loadLedger(crew.stateDir)?.files[0];
  assert.equal(saved?.status, 'lit');
  assert.equal(saved?.commit, result.commit);
  assert.equal(typeof saved?.durationMs, 'number');
});

test('does not commit twice when re-run after a crash between commit and ledger save', async () => {
  const { repo, crew } = migratedCrew();
  await record(crew, 'source/a.js', DONE, PASSED);
  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', commit: undefined });

  const again = await record(crew, 'source/a.js', DONE, PASSED);

  assert.equal(commitSubjects(repo).length, 2);
  assert.equal(again.status, 'lit');
  assert.equal(again.commit, git(repo, 'rev-parse', 'HEAD'));
});

test('a failed inspection resets the tree and retries, then holds the file', async () => {
  const { repo, crew } = migratedCrew();
  writeFiles(repo, { 'source/stray.ts': '' });

  const first = await record(crew, 'source/a.js', DONE, TYPE_ERROR);
  assert.deepEqual(first, { path: 'source/a.js', status: 'pending', reason: 'typecheck failed: TS2322' });
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(existsSync(join(repo, 'source/stray.ts')), false);
  assert.equal(crew.ledger.files[0].inspectionFailure, 'typecheck failed: TS2322');

  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', attempts: 2 });
  const second = await record(crew, 'source/a.js', DONE, TYPE_ERROR);
  assert.equal(second.status, 'held');
  assert.equal(loadLedger(crew.stateDir)?.files[0].status, 'held');
  assert.deepEqual(commitSubjects(repo), ['initial']);
});

test("records the Saboteur's verdict on a lit file", async () => {
  const { crew } = migratedCrew();
  const unchallenged: SabotageResult = { verdict: 'unchallenged', reason: 'the Saboteur wrote no test file', durationMs: 1 };

  const result = await record(crew, 'source/a.js', DONE, PASSED, unchallenged);

  assert.equal(result.status, 'lit');
  const saved = loadLedger(crew.stateDir)?.files[0];
  assert.deepEqual([saved?.sabotage, saved?.sabotageReason], ['unchallenged', 'the Saboteur wrote no test file']);
});

test('a file the Saboteur broke is reset and retried with the counterexample, then held', async () => {
  const { repo, crew } = migratedCrew();

  const first = await record(crew, 'source/a.js', DONE, PASSED, BROKEN);
  assert.deepEqual(first, { path: 'source/a.js', status: 'pending', reason: BROKEN_REASON });
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(
    [crew.ledger.files[0].inspectionFailure, crew.ledger.files[0].sabotage, crew.ledger.files[0].sabotageReason],
    [BROKEN_REASON, 'broken', 'Counterexample: [NaN]'],
  );

  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', attempts: 2 });
  const second = await record(crew, 'source/a.js', DONE, PASSED, BROKEN);
  assert.deepEqual(second, { path: 'source/a.js', status: 'held', reason: BROKEN_REASON });
  assert.deepEqual(commitSubjects(repo), ['initial']);
});

test('an unavailable provider during the attack defers the file without counting the attempt', async () => {
  const { repo, crew } = migratedCrew();
  const sabotage: SabotageResult = { verdict: 'provider_unavailable', reason: 'provider unreachable (exit 75)', durationMs: 1 };

  const result = await record(crew, 'source/a.js', DONE, PASSED, sabotage);

  assert.deepEqual(result, { path: 'source/a.js', status: 'deferred', reason: 'saboteur: provider unavailable: provider unreachable (exit 75)' });
  assert.equal(crew.ledger.files[0].attempts, 0);
  assert.equal(crew.ledger.files[0].sabotage, undefined);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('an unavailable provider defers the file without counting the attempt', async () => {
  const { repo, crew } = migratedCrew();
  const lamplight: LamplightResult = { outcome: 'provider_unavailable', reason: 'rate limit', durationMs: 1 };
  const result = await record(crew, 'source/a.js', lamplight, { passed: false, failedCheck: 'lamplight', reason: 'rate limit' });

  assert.equal(result.status, 'deferred');
  assert.equal(crew.ledger.files[0].attempts, 0);
  assert.equal(crew.ledger.files[0].inspectionFailure, undefined);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
