import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLedger, learningCurve, loadLedger, markFile, nextFile, saveLedger, summarize } from '../src/state.ts';

const plan = ['source/internal/_curry1.js', 'source/always.js', 'source/adjust.js'];

function newLedger() {
  return createLedger({ targetRepo: '../ramda', files: plan, id: 'test-run', now: new Date('2026-12-19T00:00:00Z') });
}

test('loadLedger returns undefined when there is no ledger', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'lamplighter-state-'));
  assert.equal(loadLedger(stateDir), undefined);
});

test('saveLedger writes atomically and reloads equal', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'lamplighter-state-'));
  const ledger = newLedger();
  markFile(ledger, 'source/always.js', { status: 'lit', attempts: 1, commit: 'abc123' });

  saveLedger(stateDir, ledger);
  saveLedger(stateDir, ledger);

  assert.deepEqual(readdirSync(stateDir), ['ledger.json']);
  assert.equal(existsSync(join(stateDir, 'ledger.json.tmp')), false);
  assert.deepEqual(loadLedger(stateDir), ledger);
});

test('createLedger starts every file pending, in plan order', () => {
  const ledger = newLedger();
  assert.deepEqual(ledger.run, {
    id: 'test-run',
    startedAt: '2026-12-19T00:00:00.000Z',
    targetRepo: '../ramda',
    resumedCount: 0,
  });
  assert.deepEqual(
    ledger.files.map((file) => [file.path, file.status, file.attempts]),
    plan.map((path) => [path, 'pending', 0]),
  );
});

test('nextFile resumes an in_progress file first', () => {
  const ledger = newLedger();
  markFile(ledger, 'source/adjust.js', { status: 'in_progress' });
  assert.equal(nextFile(ledger)?.path, 'source/adjust.js');
});

test('nextFile then picks pending or deferred files in order', () => {
  const ledger = newLedger();
  markFile(ledger, 'source/internal/_curry1.js', { status: 'lit' });
  markFile(ledger, 'source/always.js', { status: 'deferred', reason: 'tests timed out' });
  assert.equal(nextFile(ledger)?.path, 'source/always.js');

  markFile(ledger, 'source/always.js', { status: 'held' });
  assert.equal(nextFile(ledger)?.path, 'source/adjust.js');

  markFile(ledger, 'source/adjust.js', { status: 'lit' });
  assert.equal(nextFile(ledger), undefined);
});

test('markFile rejects unknown paths', () => {
  assert.throws(() => markFile(newLedger(), 'source/missing.js', { status: 'lit' }), /not in ledger/);
});

test('learningCurve gives first-attempt success per hour of the night', () => {
  const ledger = createLedger({
    targetRepo: '../ramda',
    files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js'],
    now: new Date('2026-12-19T00:00:00Z'),
  });
  markFile(ledger, 'a.js', { status: 'lit', attempts: 1, finishedAt: '2026-12-19T00:20:00Z', lessonsUsed: 0 });
  markFile(ledger, 'b.js', { status: 'pending', attempts: 1, finishedAt: '2026-12-19T00:50:00Z', lessonsUsed: 0 });
  markFile(ledger, 'c.js', { status: 'lit', attempts: 2, finishedAt: '2026-12-19T01:10:00Z', lessonsUsed: 1 });
  markFile(ledger, 'd.js', { status: 'lit', attempts: 1, finishedAt: '2026-12-19T01:30:00Z', lessonsUsed: 2 });
  markFile(ledger, 'e.js', { status: 'held', attempts: 2, finishedAt: '2026-12-19T03:05:00Z', lessonsUsed: 3 });
  // Not finished: in progress, or deferred with no finish time.
  markFile(ledger, 'f.js', { status: 'in_progress', attempts: 1, finishedAt: '2026-12-19T03:00:00Z' });
  markFile(ledger, 'g.js', { status: 'deferred', attempts: 0 });

  assert.deepEqual(learningCurve(ledger), [
    { hour: 1, files: 2, firstAttemptLit: 1, rate: 0.5, lessonsUsed: 0 },
    { hour: 2, files: 2, firstAttemptLit: 1, rate: 0.5, lessonsUsed: 3 },
    { hour: 4, files: 1, firstAttemptLit: 0, rate: 0, lessonsUsed: 3 },
  ]);
  assert.deepEqual(learningCurve(newLedger()), []);
});

test('summarize counts files per status', () => {
  const ledger = newLedger();
  markFile(ledger, 'source/internal/_curry1.js', { status: 'lit' });
  markFile(ledger, 'source/always.js', { status: 'held' });
  assert.deepEqual(summarize(ledger), { pending: 1, in_progress: 0, lit: 1, held: 1, deferred: 0 });
});
