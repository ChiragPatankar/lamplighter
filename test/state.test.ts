import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLedger, loadLedger, markFile, nextFile, saveLedger, summarize } from '../src/state.ts';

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

test('summarize counts files per status', () => {
  const ledger = newLedger();
  markFile(ledger, 'source/internal/_curry1.js', { status: 'lit' });
  markFile(ledger, 'source/always.js', { status: 'held' });
  assert.deepEqual(summarize(ledger), { pending: 1, in_progress: 0, lit: 1, held: 1, deferred: 0 });
});
