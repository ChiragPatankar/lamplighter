import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LamplighterConfig } from '../src/config.ts';
import { checkFixSuppressions } from '../src/inspector.ts';
import { LEDGER_MD } from '../src/morning.ts';
import { runNight } from '../src/night.ts';
import { type SonarAnalysis, type SonarClient, type SonarIssue, SonarUnavailableError } from '../src/sonar.ts';
import { type Ledger, loadLedger, saveLedger, type SonarFinding } from '../src/state.ts';
import { buildFixTask, fixCommitMessage } from '../src/watch.ts';
import { commitSubjects, fakeLessons, fakeTirion, git, gitRepo, memoryLog, SONAR_FIX_LINE, tempDir, testConfig, withOrigin } from './helpers.ts';

const FINDING: SonarFinding = { rule: 'typescript:S1854', severity: 'MAJOR', line: 2, message: 'Remove this useless assignment to variable "y".' };
const SECOND: SonarFinding = { rule: 'typescript:S4325', severity: 'MINOR', line: 3, message: 'This assertion is unnecessary.' };

interface FakeSonar extends SonarClient {
  /** Every request, e.g. "analyses", "issues source/a.ts,source/b.ts", "gate". */
  calls: string[];
}

interface FakeSonarOptions {
  /** The analyses SonarQube reports; by default one of whatever origin's main is now (an instant analysis). */
  analyses?: () => SonarAnalysis[];
  /** Findings per .ts path, reported until the file at the analyzed revision holds the fake Tirion's fix line. */
  findings?: Record<string, SonarFinding[]>;
  /** Errors thrown by the first requests, one per request. */
  failures?: Error[];
  /** The quality gate SonarQube reports on each request, the last one repeated; "OK" by default. */
  gates?: string[];
}

/** A SonarQube that analyzes the origin the night pushes to; no network. */
function fakeSonar(repo: string, origin: string, options: FakeSonarOptions = {}): FakeSonar {
  const calls: string[] = [];
  const failures = [...(options.failures ?? [])];
  const gates = [...(options.gates ?? ['OK'])];
  const originHead = () => git(origin, 'rev-parse', 'main');
  const analyses = options.analyses ?? (() => [{ key: 'A', date: '2026-12-19T01:00:00Z', revision: originHead() }]);
  const request = (call: string) => {
    calls.push(call);
    const failure = failures.shift();
    if (failure) {
      throw failure;
    }
  };
  return {
    calls,
    async latestAnalyses() {
      request('analyses');
      return analyses();
    },
    async openIssues(paths) {
      request(`issues ${paths.join(',')}`);
      const revision = originHead();
      return paths.flatMap((path): SonarIssue[] => {
        const fixed = git(repo, 'show', `${revision}:${path}`).includes(SONAR_FIX_LINE);
        return fixed ? [] : (options.findings?.[path] ?? []).map((finding) => ({ ...finding, path }));
      });
    },
    async qualityGate() {
      request('gate');
      return gates.length > 1 ? (gates.shift() as string) : gates[0];
    },
  };
}

/** A clock that moves on 61 s every time it is read, and a sleep that moves it on by the time slept. */
function fakeTime(): { clock: () => Date; sleep: (ms: number) => Promise<void> } {
  let now = Date.parse('2026-12-19T00:00:00Z');
  return {
    clock: () => {
      now += 61_000;
      return new Date(now);
    },
    sleep: async (ms) => {
      now += ms;
    },
  };
}

interface Setup {
  repo: string;
  origin: string;
  work: string;
  stateDir: string;
  runsDir: string;
  tirion: ReturnType<typeof fakeTirion>;
}

function setup(tirionOptions: Parameters<typeof fakeTirion>[1] = {}): Setup {
  const repo = gitRepo();
  const origin = withOrigin(repo);
  const work = tempDir('watch');
  return { repo, origin, work, stateDir: join(work, 'state'), runsDir: join(work, 'runs'), tirion: fakeTirion(work, tirionOptions) };
}

function config(s: Setup, sonar: Partial<LamplighterConfig['sonar']> = {}): LamplighterConfig {
  const base = testConfig(s.repo, { tirionBin: s.tirion.bin });
  return { ...base, sonar: { ...base.sonar, analysisTimeoutMinutes: 600, ...sonar } };
}

function ledgerOf(s: Setup): Ledger {
  const ledger = loadLedger(s.stateDir);
  assert.ok(ledger);
  return ledger;
}

function sonarStatuses(ledger: Ledger): Array<[string, string | undefined]> {
  return ledger.files.map((file) => [file.path, file.sonar?.status]);
}

function lines(file: string): string[] {
  return readFileSync(file, 'utf8').trim().split('\n');
}

test('the Watch pushes after every batchSize lit files and at the end of the night, not after each file', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s, { batchSize: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  const ledger = ledgerOf(s);
  assert.deepEqual(
    ledger.sonar?.batches.map((batch) => [batch.number, batch.paths, batch.status]),
    [
      [1, ['source/a.ts', 'source/b.ts'], 'analyzed'],
      [2, ['source/c.ts'], 'analyzed'],
    ],
  );
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
  const pushed = log.lines.filter((line) => line.startsWith('[sonar] pushed batch'));
  assert.equal(pushed.length, 2);
  assert.match(pushed[0], /^\[sonar\] pushed batch 1 \(2 files, [0-9a-f]{7}\); SonarQube will analyze it$/);
  assert.ok(log.lines.includes('[sonar] batch 1 analyzed: 2 clean'));
  assert.ok(log.lines.includes('[sonar] quality gate on main: OK'));
  assert.deepEqual(sonarStatuses(ledger), [
    ['source/a.js', 'clean'],
    ['source/b.js', 'clean'],
    ['source/c.js', 'clean'],
  ]);
  assert.deepEqual(ledger.sonar?.qualityGate?.status, 'OK');
  assert.deepEqual(sonar.calls.filter((call) => call.startsWith('issues')), ['issues source/a.ts,source/b.ts', 'issues source/c.ts']);
  // Read after each batch and at the end of the night, but logged only when first known.
  assert.equal(sonar.calls.filter((call) => call === 'gate').length, 3);
  assert.equal(log.lines.filter((line) => line.startsWith('[sonar] quality gate')).length, 1);
});

test('the quality gate is logged when first known and when it changes, and always recorded on the ledger', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { gates: ['OK', 'ERROR', 'ERROR'] });

  await runNight({ config: config(s, { batchSize: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.deepEqual(
    log.lines.filter((line) => line.startsWith('[sonar] quality gate')),
    ['[sonar] quality gate on main: OK', '[sonar] quality gate on main: ERROR'],
  );
  assert.equal(ledgerOf(s).sonar?.qualityGate?.status, 'ERROR');
});

test('an analysis of a later commit covers the batches it skipped', async () => {
  const s = setup();
  const log = memoryLog();
  const migrated = () => git(s.origin, 'log', '--format=%s', 'main').split('\n').filter((subject) => subject.startsWith('lamplighter:')).length;
  // SonarQube only gets round to the third push.
  const analyses = () => (migrated() === 3 ? [{ key: 'A3', date: '2026-12-19T01:00:00Z', revision: git(s.origin, 'rev-parse', 'main') }] : []);
  const sonar = fakeSonar(s.repo, s.origin, { analyses });

  await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(
    ledger.sonar?.batches.map((batch) => [batch.status, batch.analyzedRevision]),
    [
      ['analyzed', head],
      ['analyzed', head],
      ['analyzed', head],
    ],
  );
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'clean', 'clean']);
  assert.equal(ledger.files[0].sonar?.analyzedRevision, head);
});

test('a batch SonarQube does not analyze in time is marked unanalyzed, and the night still ends', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { analyses: () => [] });

  const summary = await runNight({
    config: config(s, { batchSize: 8, analysisTimeoutMinutes: 20 }),
    stateDir: s.stateDir,
    log,
    push: true,
    sonar,
    ...fakeTime(),
  });

  assert.equal(summary.stopReason, 'all files done');
  const ledger = ledgerOf(s);
  assert.deepEqual(ledger.sonar?.batches.map((batch) => batch.status), ['unanalyzed']);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['unanalyzed', 'unanalyzed', 'unanalyzed']);
  assert.ok(log.lines.includes('[sonar] batch 1 was not analyzed within 20 min; 3 files marked unanalyzed'));
  assert.equal(sonar.calls.filter((call) => call.startsWith('issues')).length, 0);
  // Polled while waiting, at most once a minute of the (fake) clock, not in a busy loop.
  const polls = sonar.calls.filter((call) => call === 'analyses').length;
  assert.ok(polls >= 2 && polls <= 20, `${polls} polls`);
});

test('findings go back to Tirion: a fixed file is re-checked clean, a suppressed fix is rejected and left for a human', async () => {
  const s = setup({ suppressesFindings: ['source/c.ts'] });
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/b.ts': [FINDING, SECOND], 'source/c.ts': [FINDING] } });
  const lesson = 'SonarQube flags assignments that are never read; return the expression directly instead.';
  const lessons = fakeLessons(s.stateDir, `{"lesson": "${lesson}", "tags": ["sonarqube"]}`);

  const summary = await runNight({
    config: config(s, { batchSize: 1 }),
    stateDir: s.stateDir,
    runsDir: s.runsDir,
    log,
    push: true,
    sonar,
    lessons,
    ...fakeTime(),
  });

  assert.equal(summary.counts.lit, 3);
  const ledger = ledgerOf(s);
  assert.deepEqual(sonarStatuses(ledger), [
    ['source/a.js', 'clean'],
    ['source/b.js', 'fixed'],
    ['source/c.js', 'issues'],
  ]);
  const [, b, c] = ledger.files;
  assert.deepEqual(b.sonar?.fixed, [FINDING, SECOND]);
  assert.deepEqual(b.sonar?.issues, []);
  assert.deepEqual([c.sonar?.issues, c.sonar?.fixAttempts], [[FINDING], 1]);
  assert.deepEqual(ledger.sonar?.fixJobs, []);

  // The fix of b was committed and pushed; c's suppressed fix was not.
  const subjects = commitSubjects(s.repo);
  assert.ok(subjects.includes(fixCommitMessage('source/b.ts')));
  assert.equal(subjects.includes(fixCommitMessage('source/c.ts')), false);
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
  assert.equal(git(s.repo, 'status', '--porcelain', '--untracked-files=all'), '');

  // Tirion got SonarQube's exact findings.
  const tasks = lines(s.tirion.fixTasksFile).map((line) => JSON.parse(line) as string);
  assert.equal(tasks.length, 2);
  assert.ok(tasks[0].startsWith('Fix SonarQube findings in exactly one file: source/b.ts.'));
  assert.ok(tasks[0].includes(`- typescript:S1854 (MAJOR) at line 2: ${FINDING.message}`));
  assert.ok(tasks[0].includes(`- typescript:S4325 (MINOR) at line 3: ${SECOND.message}`));

  assert.ok(log.lines.includes('[sonar] batch 2 analyzed: 0 clean, 1 with 2 findings'));
  assert.ok(log.lines.includes('[sonar] Tirion fixing 2 SonarQube findings in source/b.ts'));
  assert.ok(log.lines.includes('[sonar] source/b.ts is clean now'));
  assert.ok(log.lines.includes('[inspector] source/c.ts: SonarQube fix failed suppressions: uses NOSONAR'));
  assert.ok(log.lines.includes('[sonar] the fix of source/c.ts was not committed (left for a human): suppressions failed: uses NOSONAR'));

  // The failed fix taught a lesson, written from SonarQube's finding.
  assert.equal(lessons.requests.length, 1);
  assert.equal(lessons.requests[0].path, 'source/c.ts');
  assert.equal(lessons.requests[0].failedCheck, 'sonarqube');
  assert.ok(lessons.requests[0].failure.includes(`typescript:S1854 (MAJOR) at line 2: ${FINDING.message}`));
  assert.ok(log.lines.includes(`[nightclerk] learned: ${lesson}`));

  const markdown = readFileSync(join(s.runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes('SonarQube notes'));
  assert.ok(markdown.includes('- `source/c.ts`: 1 finding left after 1 fix attempt: typescript:S1854 at line 2'));
  assert.ok(markdown.includes('Quality gate on the target repo: **OK**'));
  assert.ok(markdown.includes('| `typescript:S1854` | 1 |'));
  assert.match(markdown, /\| \*\*2\/3\*\* \|/);
});

test('the fix task names every finding, and a NOSONAR fix fails the Inspector', () => {
  const task = buildFixTask({ tsPath: 'source/adjust.ts', issues: [FINDING, { ...SECOND, line: undefined }], typecheck: 'tsc', test: 'mocha' });
  assert.ok(task.includes(`typescript:S1854 (MAJOR) at line 2: ${FINDING.message}`));
  assert.ok(task.includes(`typescript:S4325 (MINOR) on the whole file: ${SECOND.message}`));
  assert.ok(task.includes('no NOSONAR comment'));
  assert.ok(task.includes('`tsc` and `mocha` must both pass'));

  assert.deepEqual(checkFixSuppressions('const y = 1; // NOSONAR\n'), { passed: false, failedCheck: 'suppressions', reason: 'uses NOSONAR' });
  assert.deepEqual(checkFixSuppressions('const y = 1; // nosonar\n')?.failedCheck, 'suppressions');
  assert.deepEqual(checkFixSuppressions('// @ts-ignore\nconst y = 1;\n')?.reason, 'uses @ts-ignore');
  assert.equal(checkFixSuppressions('const y = 1;\n'), undefined);
});

test('SonarQube being unavailable is logged and the shift carries on', async () => {
  const s = setup();
  const log = memoryLog();
  const failures = [new SonarUnavailableError('SonarQube answered HTTP 500'), new SonarUnavailableError('could not reach SonarQube: fetch failed')];
  const sonar = fakeSonar(s.repo, s.origin, { failures });

  const summary = await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  assert.ok(log.lines.includes('[sonar] SonarQube unavailable (SonarQube answered HTTP 500); asking again in 1 min'));
  assert.ok(log.lines.includes('[sonar] SonarQube unavailable (could not reach SonarQube: fetch failed); asking again in 2 min'));
  assert.deepEqual(sonarStatuses(ledgerOf(s)).map(([, status]) => status), ['clean', 'clean', 'clean']);
});

test('a quality gate SonarQube cannot give is logged, and nothing else is lost', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);
  sonar.qualityGate = async () => {
    throw new SonarUnavailableError('SonarQube answered HTTP 503');
  };

  await runNight({ config: config(s), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.ok(log.lines.includes('[sonar] could not read the quality gate: SonarQube answered HTTP 503'));
  assert.equal(ledgerOf(s).sonar?.qualityGate, undefined);
  assert.deepEqual(sonarStatuses(ledgerOf(s)).map(([, status]) => status), ['clean', 'clean', 'clean']);
});

/**
 * Night 1 lit a and b, then stopped: batch 1 (a) was analyzed with a finding and a fix job queued, batch 2 (b) was
 * pushed but not analyzed yet. Returns the ledger as night 1 left it.
 */
async function stoppedMidWatch(s: Setup): Promise<Ledger> {
  await runNight({ config: config(s), stateDir: s.stateDir, log: memoryLog(), maxFiles: 2, ...fakeTime() });
  git(s.repo, 'push', '--quiet', 'origin', 'main');
  const ledger = ledgerOf(s);
  const [a, b] = ledger.files;
  a.sonar = { status: 'issues', issues: [FINDING], checkedAt: '2026-12-19T00:30:00Z' };
  ledger.sonar = {
    batches: [
      { number: 1, sha: a.commit ?? '', paths: ['source/a.ts'], pushedAt: '2026-12-19T00:10:00Z', status: 'analyzed' },
      { number: 2, sha: b.commit ?? '', paths: ['source/b.ts'], pushedAt: '2026-12-19T00:20:00Z', status: 'pending' },
    ],
    queued: [],
    fixJobs: [{ path: 'source/a.js', issues: [FINDING] }],
  };
  saveLedger(s.stateDir, ledger);
  return ledger;
}

test('after a restart the Watch resumes its pending batch and queued fix without re-pushing or re-migrating', async () => {
  const s = setup();
  await stoppedMidWatch(s);
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

  await runNight({ config: config(s), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.deepEqual(lines(s.tirion.callsFile), ['source/a.js', 'source/b.js', 'source/c.js']);
  assert.equal(lines(s.tirion.fixTasksFile).length, 1);
  const ledger = ledgerOf(s);
  assert.deepEqual(
    ledger.sonar?.batches.map((batch) => [batch.number, batch.paths, batch.status]),
    [
      [1, ['source/a.ts'], 'analyzed'],
      [2, ['source/b.ts'], 'analyzed'],
      [3, ['source/a.ts', 'source/c.ts'], 'analyzed'],
    ],
  );
  assert.deepEqual(log.lines.filter((line) => line.startsWith('[sonar] pushed batch')).length, 1);
  assert.deepEqual(sonarStatuses(ledger), [
    ['source/a.js', 'fixed'],
    ['source/b.js', 'clean'],
    ['source/c.js', 'clean'],
  ]);
  assert.equal(commitSubjects(s.repo).filter((subject) => subject === fixCommitMessage('source/a.ts')).length, 1);
});

test('a fix committed just before a crash is not made again', async () => {
  const s = setup();
  const ledger = await stoppedMidWatch(s);
  // The crash came after Tirion's fix was committed, before the ledger knew.
  const startedFromSha = git(s.repo, 'rev-parse', 'HEAD');
  appendFileSync(join(s.repo, 'source/a.ts'), `${SONAR_FIX_LINE}\n`);
  git(s.repo, 'commit', '--quiet', '-am', fixCommitMessage('source/a.ts'));
  ledger.sonar?.fixJobs.splice(0, 1, { path: 'source/a.js', issues: [FINDING], startedFromSha });
  saveLedger(s.stateDir, ledger);
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

  await runNight({ config: config(s), stateDir: s.stateDir, log: memoryLog(), push: true, sonar, ...fakeTime() });

  assert.throws(() => readFileSync(s.tirion.fixTasksFile, 'utf8'), /ENOENT/);
  assert.equal(commitSubjects(s.repo).filter((subject) => subject === fixCommitMessage('source/a.ts')).length, 1);
  assert.deepEqual(ledgerOf(s).files[0].sonar?.status, 'fixed');
});

test('without --push the Watch is off: it says so once and never asks SonarQube', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  assert.deepEqual(sonar.calls, []);
  assert.deepEqual(log.lines.filter((line) => line.startsWith('[sonar]')), ['[sonar] SonarQube Watch is off: it needs --push']);
  assert.equal(ledgerOf(s).sonar, undefined);
  assert.equal(git(s.origin, 'log', '--format=%s', 'main'), 'initial');
});
