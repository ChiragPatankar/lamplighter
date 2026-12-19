import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildReport,
  countLines,
  describeHold,
  districtName,
  formatClock,
  formatDuration,
  formatOffset,
  headline,
  type NightEvent,
  parseEvents,
  parseRemoteName,
  repoIdentity,
  subline,
} from '../src/report.ts';
import type { Ledger } from '../src/state.ts';
import { at, sampleInputs } from './report-fixtures.ts';

test('parseEvents keeps whole events and skips a torn last line', () => {
  const events: NightEvent[] = parseEvents('{"at":"2026-12-19T00:00:00Z","agent":"crew","event":"resume"}\n\nnot json\n{"event":"x"}\n{"at": "2026');
  assert.deepEqual(events, [{ at: '2026-12-19T00:00:00Z', agent: 'crew', event: 'resume' }]);
});

test('parseRemoteName reads owner/name from https and ssh remotes', () => {
  for (const url of [
    'https://github.com/ramda/ramda.git',
    'https://github.com/ramda/ramda',
    'https://github.com/ramda/ramda/',
    'https://user:token@github.com/ramda/ramda.git',
    'git@github.com:ramda/ramda.git',
    'git@github.com:ramda/ramda',
    'ssh://git@github.com/ramda/ramda.git',
    'ssh://git@github.com:22/ramda/ramda.git',
    'git://github.com/ramda/ramda.git\n',
  ]) {
    assert.equal(parseRemoteName(url), 'ramda/ramda', url);
  }
  assert.equal(parseRemoteName('https://gitlab.com/group/sub/my-repo.js.git'), 'sub/my-repo.js');
  for (const url of ['https://github.com/ramda/ramda///', 'https://github.com/ramda/ramda.git/', 'git@github.com:ramda/ramda//', 'https://github.com/ramda/ramda/.git']) {
    assert.equal(parseRemoteName(url), 'ramda/ramda', url);
  }
  assert.equal(parseRemoteName('/'.repeat(100_000)), undefined);
  for (const url of ['', '   ', 'https://github.com/', 'git@github.com:ramda', '/srv/git/ramda.git', '../ramda']) {
    assert.equal(parseRemoteName(url), undefined, url);
  }
});

test('repoIdentity names the repo by its remote, else its folder, and never gives an absolute path', () => {
  assert.deepEqual(repoIdentity('/Users/someone/night shift/ramda', 'git@github.com:ramda/ramda.git', '/Users/someone/night shift/lamplighter'), {
    name: 'ramda/ramda',
    location: '../ramda',
    github: 'ramda/ramda',
  });
  assert.deepEqual(repoIdentity('/Users/someone/night shift/ramda/', undefined), { name: 'ramda', location: 'ramda' });
  assert.deepEqual(repoIdentity('/srv/ramda', 'not a remote', '/srv/ramda'), { name: 'ramda', location: 'ramda' });
  assert.deepEqual(repoIdentity('C:\\work\\ramda', undefined), { name: 'ramda', location: 'ramda' });
  assert.deepEqual(repoIdentity('C:\\work\\ramda\\/\\', undefined), { name: 'ramda', location: 'ramda' });
  assert.equal(repoIdentity('/srv/ramda///', undefined).name, 'ramda');
  assert.equal(repoIdentity('/', undefined).name, 'the repo');
  assert.deepEqual(repoIdentity('../ramda', 'https://github.com/ramda/ramda'), { name: 'ramda/ramda', location: '../ramda', github: 'ramda/ramda' });
  // Only a GitHub remote gives commit links; another host keeps just the name.
  assert.deepEqual(repoIdentity('../ramda', 'git@gitlab.com:ramda/ramda.git'), { name: 'ramda/ramda', location: '../ramda' });
});

test('the report counts the night from the ledger, events and lessons', () => {
  const model = buildReport(sampleInputs());

  assert.equal(model.total, 6);
  assert.deepEqual(model.counts, { pending: 1, in_progress: 1, lit: 2, held: 2, deferred: 0 });
  assert.equal(model.attempted, 5);
  assert.equal(model.survived, 1);
  assert.equal(model.restarts, 1);
  assert.deepEqual(model.night, { start: at('00:00:00.000'), end: at('02:15:00.000'), durationMs: 8_100_000 });
  assert.deepEqual(model.tirion, { runs: 3, migrations: 2, attacks: 1, tokens: 4000, tokensPerRun: 2000 });
  assert.equal(model.lessons.length, 2);
  assert.equal(model.files.find((file) => file.path === 'source/add.js')?.lines, 30);
  assert.equal(model.files.find((file) => file.path === 'source/map.js')?.lines, 0);
  assert.equal(model.files[0].finishedAt, 600_000);
});

test('the report names the held files and what stopped them', () => {
  const model = buildReport(sampleInputs());

  assert.deepEqual(model.held, [
    { path: 'source/add.js', attempts: 2, check: 'saboteur', detail: 'Counterexample: [NaN]', commit: undefined },
    { path: 'source/adjust.js', attempts: 2, check: 'test', detail: 'expected 2', commit: undefined },
  ]);
  assert.deepEqual(describeHold({ path: 'x.js', status: 'held', attempts: 2, reason: 'gave up: cannot type it' }), {
    check: 'gave up',
    detail: 'cannot type it',
  });
  assert.deepEqual(describeHold({ path: 'x.js', status: 'held', attempts: 2 }), { check: 'inspection', detail: 'no reason recorded' });
});

test('the night log keeps only the notable incidents, in order', () => {
  const model = buildReport(sampleInputs());

  assert.deepEqual(
    model.incidents.map((incident) => [incident.at, incident.kind, incident.text]),
    [
      [at('00:00:00'), 'shift', 'The night began: the Surveyor planned 6 files'],
      [at('00:30:00'), 'interrupted', 'The shift was interrupted (SIGTERM)'],
      [at('00:31:00'), 'restart', 'Restart #1: the crew came back, with 1 lit and 0 held'],
      [at('00:31:05'), 'stale_tirion', 'Stopped a leftover Tirion from an earlier shift (pid 4242)'],
      [at('00:31:10'), 'resume', 'Picked up source/internal/_isArray.js at step inspect, skipping lamplight'],
      [at('01:05:00'), 'break', 'Provider limit on source/add.js: the crew took a 10 minute break'],
    ],
  );
});

test('the learning curve carries the lessons learned each hour', () => {
  const model = buildReport(sampleInputs());

  assert.deepEqual(model.curve, [
    { hour: 1, files: 1, firstAttemptLit: 1, rate: 1, lessonsUsed: 0, lessonsLearned: 0 },
    { hour: 2, files: 3, firstAttemptLit: 0, rate: 0, lessonsUsed: 1, lessonsLearned: 1 },
    { hour: 4, files: 0, firstAttemptLit: 0, lessonsUsed: 0, lessonsLearned: 1 },
  ]);
});

test('folders become districts in order of their first file', () => {
  const model = buildReport(sampleInputs());

  assert.deepEqual(
    model.districts.map((district) => [district.path, district.name, district.files.length]),
    [
      ['source/internal', 'The Workshops', 2],
      ['source', 'The Old Town', 4],
    ],
  );
  assert.equal(districtName('src/utils', false), 'The Market');
  assert.equal(districtName('src/date-time', false), 'The Date Time Quarter');
  assert.equal(districtName('lib', true), 'The Old Town');
});

test('a ledger with nothing done yet still makes a report', () => {
  const ledger: Ledger = {
    run: { id: 'n', startedAt: at('22:00:00'), targetRepo: 'repo', resumedCount: 0 },
    files: [{ path: 'a.js', status: 'pending', attempts: 0 }],
  };
  const model = buildReport({ ledger, events: [], lessons: [], lines: {}, now: new Date(at('22:00:00')) });

  assert.equal(model.night.durationMs, 0);
  assert.deepEqual([model.curve, model.held, model.incidents], [[], [], []]);
  assert.deepEqual(
    model.districts.map((district) => district.name),
    ['The Old Town'],
  );
  assert.equal(headline(model), 'Overnight, the crew lit 0 of 1 lamp.');
  assert.equal(subline(model), 'A night of under a minute · 0 files attempted · 0 held for a human');
});

test('headline and subline read plainly', () => {
  const model = buildReport(sampleInputs());

  assert.equal(headline(model), 'Overnight, the crew lit 2 of 6 lamps.');
  assert.equal(subline(model), 'A night of 2 h 15 min · 5 files attempted · 2 held for a human');
});

test('durations, clocks and offsets', () => {
  assert.deepEqual(
    [formatDuration(30_000), formatDuration(42 * 60_000), formatDuration(7 * 3_600_000 + 12 * 60_000)],
    ['under a minute', '42 min', '7 h 12 min'],
  );
  assert.equal(formatClock(at('20:12:00'), 330), '01:42');
  assert.equal(formatClock(at('01:42:59'), 0), '01:42');
  assert.deepEqual([formatOffset(0), formatOffset(330), formatOffset(-480)], ['UTC', 'UTC+05:30', 'UTC-08:00']);
  assert.deepEqual([countLines(''), countLines('a\nb\n'), countLines('a\nb')], [0, 2, 2]);
});
