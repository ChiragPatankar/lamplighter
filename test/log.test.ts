import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNightLog, EVENTS_FILE, formatTimestamp, LOG_FILE } from '../src/log.ts';

const fixedClock = () => new Date('2026-12-19T01:14:07.123Z');

test('formats timestamps in UTC without milliseconds', () => {
  assert.equal(formatTimestamp(fixedClock()), '2026-12-19T01:14:07Z');
});

test('appends timestamped lines to night-shift.log', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'lamplighter-log-'));
  const log = createNightLog(runsDir, fixedClock);

  log.line('lamplighter', 'migrate source/adjust.js -> source/adjust.ts (file 14/370)');
  log.line('inspector', 'source/adjust.ts passed');

  assert.equal(
    readFileSync(join(runsDir, LOG_FILE), 'utf8'),
    '2026-12-19T01:14:07Z [lamplighter] migrate source/adjust.js -> source/adjust.ts (file 14/370)\n' +
      '2026-12-19T01:14:07Z [inspector] source/adjust.ts passed\n',
  );
});

test('appends one JSON object per event to events.jsonl', () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'lamplighter-log-'));
  const log = createNightLog(runsDir, fixedClock);

  log.event('surveyor', 'plan', { fileCount: 370 });
  log.event('crew', 'start');

  const events = readFileSync(join(runsDir, EVENTS_FILE), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(events, [
    { at: '2026-12-19T01:14:07Z', agent: 'surveyor', event: 'plan', fileCount: 370 },
    { at: '2026-12-19T01:14:07Z', agent: 'crew', event: 'start' },
  ]);
});
