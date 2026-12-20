import type { LearnedLesson } from '../src/lessons.ts';
import { parseEvents, type ReportInputs } from '../src/report.ts';
import type { Ledger } from '../src/state.ts';

export const at = (time: string) => `2026-12-19T${time}Z`;

/** A hand-made night: two lit, two held, one not reached, one in progress. */
export function sampleLedger(): Ledger {
  return {
    run: { id: 'night-1', startedAt: at('00:00:00'), targetRepo: '../ramda', resumedCount: 1 },
    files: [
      {
        path: 'source/internal/_curry1.js',
        status: 'lit',
        attempts: 1,
        sabotage: 'survived',
        startedAt: at('00:05:00'),
        finishedAt: at('00:10:00'),
        durationMs: 300_000,
        lessonsUsed: 0,
        commit: 'abc1234def',
      },
      { path: 'source/internal/_isArray.js', status: 'lit', attempts: 2, sabotage: 'unchallenged', finishedAt: at('01:20:00'), lessonsUsed: 1 },
      {
        path: 'source/add.js',
        status: 'held',
        attempts: 2,
        sabotage: 'broken',
        reason: 'The Saboteur found a behaviour difference: Counterexample: [NaN]',
        sabotageReason: 'Counterexample: [NaN]',
        finishedAt: at('01:40:00'),
      },
      { path: 'source/adjust.js', status: 'held', attempts: 2, reason: 'test failed: expected 2\n  at line 3', finishedAt: at('01:50:00') },
      { path: 'source/zip.js', status: 'pending', attempts: 0 },
      { path: 'source/map.js', status: 'in_progress', attempts: 1, startedAt: at('02:00:00') },
    ],
  };
}

export const PROMOTION_FINDING = { rule: 'typescript:S1854', severity: 'MAJOR', line: 3, message: 'Remove this useless assignment.' };

/**
 * The sample night as the SonarQube Watch left it with a pull request: _curry1 merged into master, _isArray waiting
 * in pull request #7 with a finding left for a human.
 */
export function promotionLedger(): Ledger {
  const ledger = sampleLedger();
  ledger.files[0].sonar = { status: 'clean', issues: [], checkedAt: at('00:40:00') };
  ledger.files[1].sonar = { status: 'issues', issues: [PROMOTION_FINDING], fixAttempts: 1, checkedAt: at('01:30:00') };
  ledger.sonar = {
    batches: [
      {
        number: 1,
        sha: 'abc1234def',
        paths: ['source/internal/_curry1.ts'],
        pushedAt: at('00:20:00'),
        status: 'merged',
        pullRequest: 7,
        pullRequestGate: 'OK',
        mergedAt: at('00:41:00'),
        mergedSha: 'abc1234def',
      },
      { number: 2, sha: 'bcd2345efa', paths: ['source/internal/_isArray.ts'], pushedAt: at('01:21:00'), status: 'analyzed', pullRequest: 7, pullRequestGate: 'OK' },
    ],
    queued: [],
    fixJobs: [],
    qualityGate: { status: 'OK', checkedAt: at('00:42:00') },
    branch: 'master',
    workBranch: 'night-shift',
    pullRequest: { repo: 'ramda/ramda', number: 7, openedAt: at('00:21:00') },
  };
  return ledger;
}

export const SAMPLE_EVENTS = [
  { at: at('00:00:00'), agent: 'surveyor', event: 'plan', fileCount: 6 },
  { at: at('00:01:00'), agent: 'lamplighter', event: 'lamplight', path: 'source/internal/_curry1.js', outcome: 'done', tokens: 1000 },
  { at: at('00:09:00'), agent: 'saboteur', event: 'sabotage', path: 'source/internal/_curry1.js', verdict: 'survived' },
  { at: at('00:30:00'), agent: 'crew', event: 'interrupted', signal: 'SIGTERM' },
  { at: at('00:31:00'), agent: 'crew', event: 'resume', resumedCount: 1, counts: { pending: 4, in_progress: 1, lit: 1, held: 0, deferred: 0 } },
  { at: at('00:31:05'), agent: 'lamplighter', event: 'stale_tirion_stopped', pid: 4242 },
  { at: at('00:31:10'), agent: 'crew', event: 'resume_file', path: 'source/internal/_isArray.js', completed: ['input', 'lamplight'], next: ['inspect'] },
  { at: at('01:00:00'), agent: 'lamplighter', event: 'lamplight', path: 'source/add.js', outcome: 'done', tokens: 3000 },
  { at: at('01:05:00'), agent: 'crew', event: 'break', minutes: 10, path: 'source/add.js' },
  { at: at('01:10:00'), agent: 'saboteur', event: 'sabotage', path: 'source/add.js', verdict: 'skipped' },
  { at: at('02:15:00'), agent: 'nightclerk', event: 'record', path: 'source/adjust.js', status: 'held' },
];

export const SAMPLE_LESSONS: LearnedLesson[] = [
  { id: 'mem_1', text: 'Keep NaN handling identical.', tags: ['nan'], learnedFrom: 'source/add.js', failedCheck: 'saboteur', learnedAt: at('01:41:00') },
  { id: 'mem_2', text: 'Type index arguments as number.', tags: ['index', 'number'], learnedFrom: 'source/adjust.js', failedCheck: 'test', learnedAt: at('03:30:00') },
];

/**
 * Every http(s) URL in a page, apart from the XML namespace names three.js hands to createElementNS: those name a
 * namespace and are never fetched.
 */
export function externalUrls(html: string): string[] {
  return (html.match(/https?:\/\/[^\s"'<>`)\\]+/g) ?? []).filter((url) => !url.startsWith('http://www.w3.org/'));
}

/** The sample night as report inputs, with events.jsonl ending in a line torn by a crash. */
export function sampleInputs(overrides: Partial<ReportInputs> = {}): ReportInputs {
  const eventsText = `${SAMPLE_EVENTS.map((event) => JSON.stringify(event)).join('\n')}\n{"at": "2026-12-19T02:16`;
  return {
    ledger: sampleLedger(),
    events: parseEvents(eventsText),
    lessons: SAMPLE_LESSONS,
    lines: { 'source/internal/_curry1.js': 12, 'source/internal/_isArray.js': 4, 'source/add.js': 30, 'source/adjust.js': 45, 'source/zip.js': 20 },
    now: new Date(at('02:20:00')),
    ...overrides,
  };
}
