import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadBriefing } from '../src/briefing.ts';
import type { LamplighterConfig } from '../src/config.ts';
import { PULL_REQUEST_TITLE } from '../src/github.ts';
import { checkFixSuppressions } from '../src/inspector.ts';
import { createNightLog, EVENTS_FILE } from '../src/log.ts';
import { GAZETTE_HTML, LEDGER_MD } from '../src/morning.ts';
import { runNight } from '../src/night.ts';
import { parseEvents } from '../src/report.ts';
import { type SonarClient, type SonarIssue, type SonarPullRequestAnalysis, SonarUnavailableError } from '../src/sonar.ts';
import { type Ledger, loadLedger, saveLedger, type SonarFinding } from '../src/state.ts';
import { buildFixTask, fixCommitMessage } from '../src/watch.ts';
import {
  commitSubjects,
  type FakeGh,
  type FakeGhOptions,
  fakeGh,
  fakeGhState,
  fakeLessons,
  fakeTirion,
  git,
  GITHUB_REPO,
  gitRepo,
  memoryLog,
  SONAR_FIX_LINE,
  SOURCE_FILES,
  tempDir,
  testConfig,
  withGithubOrigin,
  withOrigin,
  writeFiles,
} from './helpers.ts';

const FINDING: SonarFinding = { rule: 'typescript:S1854', severity: 'MAJOR', line: 2, message: 'Remove this useless assignment to variable "y".' };
const SECOND: SonarFinding = { rule: 'typescript:S4325', severity: 'MINOR', line: 3, message: 'This assertion is unnecessary.' };
/** The work branch testConfig names. */
const WORK = 'night-shift';

interface FakeSonar extends SonarClient {
  /** Every request, e.g. "analysis #1", "issues #1 source/a.ts,source/b.ts", "gate #1", "gate main". */
  calls: string[];
}

interface FakeSonarOptions {
  /** The pull request's analysis SonarQube reports; by default one of whatever origin's work branch is now (an instant analysis). */
  analysis?: (pullRequest: number) => SonarPullRequestAnalysis | undefined;
  /** Findings per .ts path, reported until the file at the analyzed revision holds the fake Tirion's fix line. */
  findings?: Record<string, SonarFinding[]>;
  /** Errors thrown by the first requests, one per request. */
  failures?: Error[];
  /** The pull request's quality gate on each request, the last one repeated; "OK" by default. */
  gates?: string[];
  /** The main branch's quality gate, likewise. */
  mainGates?: string[];
}

/** A SonarQube that analyzes the pull request of the work branch the night pushes to; no network. */
function fakeSonar(repo: string, origin: string, options: FakeSonarOptions = {}): FakeSonar {
  const calls: string[] = [];
  const failures = [...(options.failures ?? [])];
  const gates = [...(options.gates ?? ['OK'])];
  const mainGates = [...(options.mainGates ?? ['OK'])];
  const workHead = () => git(origin, 'rev-parse', WORK);
  const analysis = options.analysis ?? ((pullRequest: number) => ({ key: String(pullRequest), date: '2026-12-19T01:00:00Z', revision: workHead() }));
  const request = (call: string) => {
    calls.push(call);
    const failure = failures.shift();
    if (failure) {
      throw failure;
    }
  };
  const next = (answers: string[]) => (answers.length > 1 ? (answers.shift() as string) : answers[0]);
  return {
    calls,
    async latestAnalyses() {
      request('analyses');
      return [];
    },
    async pullRequestAnalysis(pullRequest) {
      request(`analysis #${pullRequest}`);
      return analysis(pullRequest);
    },
    async openIssues(paths, pullRequest) {
      request(`issues #${pullRequest} ${paths.join(',')}`);
      const revision = workHead();
      return paths.flatMap((path): SonarIssue[] => {
        const fixed = git(repo, 'show', `${revision}:${path}`).includes(SONAR_FIX_LINE);
        return fixed ? [] : (options.findings?.[path] ?? []).map((finding) => ({ ...finding, path }));
      });
    },
    async qualityGate(pullRequest) {
      if (pullRequest === undefined) {
        request('gate main');
        return next(mainGates);
      }
      request(`gate #${pullRequest}`);
      return next(gates);
    },
  };
}

/** A clock that moves on 61 s (or `stepMs`) every time it is read, and a sleep that moves it on by the time slept. */
function fakeTime(stepMs = 61_000): { clock: () => Date; sleep: (ms: number) => Promise<void> } {
  let now = Date.parse('2026-12-19T00:00:00Z');
  return {
    clock: () => {
      now += stepMs;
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
  gh: FakeGh;
}

/** A target repo whose origin is the GitHub repo night/ramda (pushes go to a bare repo), and a fake gh for it. */
function setup(tirionOptions: Parameters<typeof fakeTirion>[1] = {}, ghOptions: FakeGhOptions = {}, files = SOURCE_FILES): Setup {
  const repo = gitRepo(files);
  const origin = withGithubOrigin(repo);
  const work = tempDir('watch');
  return {
    repo,
    origin,
    work,
    stateDir: join(work, 'state'),
    runsDir: join(work, 'runs'),
    tirion: fakeTirion(work, tirionOptions),
    gh: fakeGh(work, origin, ghOptions),
  };
}

function config(s: Setup, sonar: Partial<LamplighterConfig['sonar']> = {}): LamplighterConfig {
  const base = testConfig(s.repo, { tirionBin: s.tirion.bin, ghBin: s.gh.bin });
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

function batchStatuses(ledger: Ledger): Array<[number, string[], string]> {
  return (ledger.sonar?.batches ?? []).map((batch) => [batch.number, batch.paths, batch.status]);
}

function lines(file: string): string[] {
  return readFileSync(file, 'utf8').trim().split('\n');
}

/** Every gh call's arguments. */
function ghCalls(s: Setup): string[][] {
  return existsSync(s.gh.callsFile) ? lines(s.gh.callsFile).map((line) => JSON.parse(line) as string[]) : [];
}

function prCreates(s: Setup): string[][] {
  return ghCalls(s).filter((args) => args[1] === 'create');
}

function mainSubjects(s: Setup): string {
  return git(s.origin, 'log', '--format=%s', 'main');
}

/** Moves origin's `branch` on with a commit the target repo does not have, as someone else pushing would. */
function someoneElsePushes(s: Setup, branch: string): void {
  const other = join(tempDir('other'), 'clone');
  git(s.work, 'clone', '--quiet', s.origin, other);
  git(other, 'config', 'user.email', 'someone@example.com');
  git(other, 'config', 'user.name', 'Someone Else');
  git(other, 'config', 'commit.gpgsign', 'false');
  writeFiles(other, { 'NOTES.md': 'not from the crew\n' });
  git(other, 'add', '-A');
  git(other, 'commit', '--quiet', '-m', 'someone else');
  git(other, 'push', '--quiet', 'origin', `main:refs/heads/${branch}`);
}

test('the Watch pushes to the work branch after every batchSize lit files and at the end of the night, and merges what SonarQube passed', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s, { batchSize: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  const ledger = ledgerOf(s);
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts', 'source/b.ts'], 'merged'],
    [2, ['source/c.ts'], 'merged'],
  ]);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  const [first, second] = ledger.sonar?.batches ?? [];
  assert.deepEqual([first.mergedSha, second.mergedSha], [first.sha, head]);
  assert.ok(first.mergedAt && second.mergedAt);
  // The work goes to the work branch; main moved forward only after SonarQube passed it.
  assert.equal(git(s.origin, 'rev-parse', WORK), head);
  assert.equal(git(s.origin, 'rev-parse', 'main'), head);
  const pushed = log.lines.filter((line) => line.startsWith('[sonar] pushed batch'));
  assert.equal(pushed.length, 2);
  assert.match(pushed[0], /^\[sonar\] pushed batch 1 \(2 files, [0-9a-f]{7}\) to night-shift; SonarQube will analyze it$/);
  assert.ok(log.lines.includes('[sonar] batch 1 analyzed: 2 clean'));
  assert.ok(log.lines.includes(`[sonar] merged batch 1 (2 files) into main at ${first.sha.slice(0, 7)}: SonarQube passed them`));
  assert.ok(log.lines.includes(`[sonar] merged batch 2 (1 file) into main at ${head.slice(0, 7)}: SonarQube passed them`));
  assert.equal(log.events.filter((event) => event.event === 'batch_merged').length, 2);
  assert.ok(log.lines.includes('[sonar] quality gate on pull request #1: OK'));
  assert.ok(log.lines.includes('[sonar] quality gate on main: OK'));
  assert.deepEqual(sonarStatuses(ledger), [
    ['source/a.js', 'clean'],
    ['source/b.js', 'clean'],
    ['source/c.js', 'clean'],
  ]);
  assert.deepEqual(ledger.sonar?.qualityGate?.status, 'OK');
  assert.deepEqual(sonar.calls.filter((call) => call.startsWith('issues')), ['issues #1 source/a.ts,source/b.ts', 'issues #2 source/c.ts']);
  // The main branch's gate is read after each merge and at the end of the night, but logged only when first known.
  assert.equal(sonar.calls.filter((call) => call === 'gate main').length, 3);
  assert.equal(log.lines.filter((line) => line.startsWith('[sonar] quality gate on main')).length, 1);

  // The pull request is opened in origin's repo, into main; merged whole with batch 1, it is not reused for batch 2.
  const creates = prCreates(s);
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0].slice(0, 10), ['pr', 'create', '--repo', GITHUB_REPO, '--base', 'main', '--head', WORK, '--title', PULL_REQUEST_TITLE]);
  assert.ok(log.lines.includes(`[sonar] opened pull request #1 from night-shift into main in ${GITHUB_REPO}; SonarQube analyzes it after every push`));
  assert.ok(log.lines.includes('[sonar] pull request #1 is merged with all of it; the next push opens a new one'));
  assert.ok(log.lines.includes(`[sonar] opened pull request #2 from night-shift into main in ${GITHUB_REPO}; SonarQube analyzes it after every push`));
  assert.equal(ledger.sonar?.pullRequest?.number, 2);
});

test("the main branch's quality gate is logged when first known and when it changes, and always recorded on the ledger", async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { mainGates: ['OK', 'ERROR', 'ERROR'] });

  await runNight({ config: config(s, { batchSize: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.deepEqual(
    log.lines.filter((line) => line.startsWith('[sonar] quality gate on main')),
    ['[sonar] quality gate on main: OK', '[sonar] quality gate on main: ERROR'],
  );
  assert.equal(ledgerOf(s).sonar?.qualityGate?.status, 'ERROR');
});

test('an analysis of a later commit covers the batches it skipped, and one merge covers them all', async () => {
  const s = setup();
  const log = memoryLog();
  const migrated = () => git(s.origin, 'log', '--format=%s', WORK).split('\n').filter((subject) => subject.startsWith('lamplighter:')).length;
  // SonarQube only gets round to the third push.
  const analysis = (pullRequest: number) =>
    migrated() === 3 ? { key: String(pullRequest), date: '2026-12-19T01:00:00Z', revision: git(s.origin, 'rev-parse', WORK) } : undefined;
  const sonar = fakeSonar(s.repo, s.origin, { analysis });

  await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(
    ledger.sonar?.batches.map((batch) => [batch.status, batch.analyzedRevision, batch.mergedSha]),
    [
      ['merged', head, head],
      ['merged', head, head],
      ['merged', head, head],
    ],
  );
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'clean', 'clean']);
  assert.equal(ledger.files[0].sonar?.analyzedRevision, head);
  assert.ok(log.lines.includes(`[sonar] merged batches 1–3 (3 files) into main at ${head.slice(0, 7)}: SonarQube passed them`));
  // The pull request stayed open until then, so it was opened once.
  assert.equal(prCreates(s).length, 1);
});

test('a batch SonarQube does not analyze in time is marked unanalyzed, keeps main waiting, and the night still ends', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { analysis: () => undefined });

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
  assert.ok(log.lines.includes('[sonar] main waits: SonarQube did not analyze batch 1 in time'));
  assert.equal(mainSubjects(s), 'initial');
  assert.equal(sonar.calls.filter((call) => call.startsWith('issues')).length, 0);
  // Polled while waiting, at most once a minute of the (fake) clock, not in a busy loop.
  const polls = sonar.calls.filter((call) => call === 'analysis #1').length;
  assert.ok(polls >= 2 && polls <= 21, `${polls} polls`);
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
  assert.equal(git(s.origin, 'rev-parse', WORK), git(s.repo, 'rev-parse', 'HEAD'));
  assert.equal(git(s.repo, 'status', '--porcelain', '--untracked-files=all'), '');

  // Only batch 1 (a, clean) reached main: c, left for a human, keeps every later batch in the pull request.
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts'], 'merged'],
    [2, ['source/b.ts'], 'analyzed'],
    [3, ['source/b.ts', 'source/c.ts'], 'analyzed'],
  ]);
  assert.equal(git(s.origin, 'rev-parse', 'main'), ledger.sonar?.batches[0].sha);
  assert.ok(log.lines.includes('[sonar] main waits: source/b.ts has 2 SonarQube findings (fix queued)'));
  assert.ok(log.lines.includes('[sonar] main waits: source/b.ts has 2 SonarQube findings (fix committed, not analyzed again yet)'));
  assert.ok(log.lines.includes('[sonar] main waits: source/c.ts has 1 SonarQube finding (left for a human)'));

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
  assert.ok(markdown.includes('**Merged into main: 1 file · Waiting in the pull request: 2 files** · [pull request #2](https://github.com/night/ramda/pull/2)'));
  assert.ok(markdown.includes('To review them, run `git log origin/main..origin/night-shift`'));
  assert.ok(markdown.includes('- source/c.ts has 1 SonarQube finding (left for a human): typescript:S1854 at line 2:'));
});

test('migrations, attacks and SonarQube fixes each record Tirion’s cost, so the Morning Ledger needs no cost report', async () => {
  const s = setup({ costUsdMicros: 2_000_000, savingsCsv: 'bucket_start_at,estimated_usd_micros\n' });
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/b.ts': [FINDING] } });
  const saboteur = { enabled: true, command: 'node', timeoutSeconds: 30 };

  await runNight({
    config: { ...config(s, { batchSize: 1 }), saboteur },
    stateDir: s.stateDir,
    runsDir: s.runsDir,
    log: createNightLog(s.runsDir),
    push: true,
    sonar,
    ...fakeTime(),
  });

  const events = parseEvents(readFileSync(join(s.runsDir, EVENTS_FILE), 'utf8'));
  const runs = events.filter((event) => ['lamplight', 'sabotage', 'fix_attempt'].includes(event.event));
  assert.deepEqual(
    ['lamplight', 'sabotage', 'fix_attempt'].map((kind) => runs.filter((event) => event.event === kind).length),
    [3, 3, 1],
  );
  for (const event of runs) {
    assert.deepEqual([event.costUsdMicros, event.coveredUsdMicros], [2_000_000, 2_000_000], event.event);
  }
  assert.equal(existsSync(s.tirion.savingsCallsFile), false, 'every run had a cost: Tirion was not asked for its report');
  const markdown = readFileSync(join(s.runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes('| **$14** |'), 'seven runs at $2');
  assert.ok(markdown.includes("Tirion's estimate at API list prices · covered by the Claude plan"));
  assert.ok(readFileSync(join(s.runsDir, GAZETTE_HTML), 'utf8').includes('<dt>Tirion (Claude plan)</dt><dd>$14</dd>'));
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

test('a quality gate SonarQube cannot give is logged and keeps main waiting, and nothing else is lost', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);
  sonar.qualityGate = async () => {
    throw new SonarUnavailableError('SonarQube answered HTTP 503');
  };

  await runNight({ config: config(s), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.ok(log.lines.includes('[sonar] could not read the quality gate: SonarQube answered HTTP 503'));
  assert.ok(log.lines.includes('[sonar] could not read the quality gate of pull request #1: SonarQube answered HTTP 503'));
  assert.ok(log.lines.includes("[sonar] main waits: the pull request's quality gate is not known (SonarQube did not give it)"));
  assert.equal(ledgerOf(s).sonar?.qualityGate, undefined);
  assert.deepEqual(sonarStatuses(ledgerOf(s)).map(([, status]) => status), ['clean', 'clean', 'clean']);
  assert.equal(mainSubjects(s), 'initial');
});

/**
 * Night 1 lit a and b, then stopped: batch 1 (a) was analyzed with a finding and a fix job queued, batch 2 (b) was
 * pushed to the work branch but not analyzed yet. Returns the ledger as night 1 left it.
 */
async function stoppedMidWatch(s: Setup): Promise<Ledger> {
  await runNight({ config: config(s), stateDir: s.stateDir, log: memoryLog(), maxFiles: 2, ...fakeTime() });
  git(s.repo, 'push', '--quiet', 'origin', `main:refs/heads/${WORK}`);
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
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts'], 'merged'],
    [2, ['source/b.ts'], 'merged'],
    [3, ['source/a.ts', 'source/c.ts'], 'merged'],
  ]);
  assert.deepEqual(log.lines.filter((line) => line.startsWith('[sonar] pushed batch')).length, 1);
  assert.deepEqual(sonarStatuses(ledger), [
    ['source/a.js', 'fixed'],
    ['source/b.js', 'clean'],
    ['source/c.js', 'clean'],
  ]);
  assert.equal(commitSubjects(s.repo).filter((subject) => subject === fixCommitMessage('source/a.ts')).length, 1);
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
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
  assert.equal(mainSubjects(s), 'initial');
  assert.deepEqual(ghCalls(s), []);
});

// --- The merge rule: main moves forward, as a fast-forward, only over what SonarQube passed ---

test('a batch with findings keeps main waiting until its fix is analyzed clean, then one merge covers both batches', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/b.ts': [FINDING] } });

  await runNight({ config: config(s, { batchSize: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts', 'source/b.ts'], 'merged'],
    [2, ['source/b.ts', 'source/c.ts'], 'merged'],
  ]);
  assert.deepEqual(ledger.sonar?.batches.map((batch) => batch.mergedSha), [head, head]);
  assert.equal(git(s.origin, 'rev-parse', 'main'), head);
  const sonarLines = log.lines.filter((line) => line.startsWith('[sonar] main waits') || line.startsWith('[sonar] merged'));
  assert.deepEqual(sonarLines, [
    '[sonar] main waits: source/b.ts has 1 SonarQube finding (fix queued)',
    '[sonar] main waits: source/b.ts has 1 SonarQube finding (fix committed, not analyzed again yet)',
    `[sonar] merged batches 1–2 (3 files) into main at ${head.slice(0, 7)}: SonarQube passed them`,
  ]);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'fixed', 'clean']);
});

test('a file left for a human keeps every later batch in the pull request, and the Morning Ledger and briefing say so', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

  await runNight({
    config: config(s, { batchSize: 1, maxFixAttempts: 0 }),
    stateDir: s.stateDir,
    runsDir: s.runsDir,
    log,
    push: true,
    sonar,
    ...fakeTime(),
  });

  const ledger = ledgerOf(s);
  assert.deepEqual(ledger.sonar?.batches.map((batch) => batch.status), ['analyzed', 'analyzed', 'analyzed']);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['issues', 'clean', 'clean']);
  assert.equal(mainSubjects(s), 'initial');
  assert.equal(git(s.origin, 'rev-parse', WORK), git(s.repo, 'rev-parse', 'HEAD'));
  const reason = 'source/a.ts has 1 SonarQube finding (left for a human)';
  assert.equal(log.lines.filter((line) => line === `[sonar] main waits: ${reason}`).length, 1);
  assert.equal(log.lines.some((line) => line.startsWith('[sonar] merged')), false);
  assert.equal(prCreates(s).length, 1);

  const markdown = readFileSync(join(s.runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes('**Merged into main: 0 files · Waiting in the pull request: 3 files** · [pull request #1](https://github.com/night/ramda/pull/1)'));
  assert.ok(markdown.includes('Waiting in [pull request #1](https://github.com/night/ramda/pull/1): 3 files are on night-shift, not on main.'));
  assert.ok(markdown.includes('To review them, run `git log origin/main..origin/night-shift`'));
  assert.ok(markdown.includes(`- ${reason}: typescript:S1854 at line 2: Remove this useless assignment to variable "y".`));

  const briefing = loadBriefing(s.stateDir, ledger.run.id);
  assert.ok(briefing);
  assert.ok(briefing.text.includes(`0 files reached main; 3 files wait in the pull request, because ${reason}.`), briefing.text);
});

test("a pull request quality gate of ERROR keeps main waiting, and says so once", async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { gates: ['ERROR'] });

  await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'clean', 'clean']);
  assert.deepEqual(ledger.sonar?.batches.map((batch) => [batch.status, batch.pullRequestGate]), [
    ['analyzed', 'ERROR'],
    ['analyzed', 'ERROR'],
    ['analyzed', 'ERROR'],
  ]);
  assert.equal(mainSubjects(s), 'initial');
  assert.equal(log.lines.filter((line) => line === "[sonar] main waits: the pull request's quality gate is ERROR").length, 1);
  assert.ok(log.lines.includes('[sonar] quality gate on pull request #1: ERROR'));
});

test('a fast-forward git refuses (someone else moved main) is logged once, not retried, and left for a human', async () => {
  const s = setup();
  someoneElsePushes(s, 'main');
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s), stateDir: s.stateDir, runsDir: s.runsDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  const ledger = ledgerOf(s);
  const [batch] = ledger.sonar?.batches ?? [];
  assert.equal(batch.status, 'analyzed');
  assert.equal(ledger.sonar?.mergeRejected?.sha, batch.sha);
  assert.equal(ledger.sonar?.merging, undefined);
  assert.equal(mainSubjects(s), 'someone else\ninitial');
  const short = batch.sha.slice(0, 7);
  const refusals = log.lines.filter((line) => line.startsWith(`[sonar] git refused to fast-forward main to ${short}`));
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /it needs a human, and is not tried again: .*\[rejected\]/);
  assert.equal(log.events.filter((event) => event.event === 'merge_rejected').length, 1);
  assert.ok(log.lines.includes(`[sonar] main waits: git refused to fast-forward main to ${short} (main has commits the pull request lacks); it needs a human`));

  const markdown = readFileSync(join(s.runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes(`git refused to fast-forward main to ${short}`));
  assert.ok(markdown.includes('Someone else moved main: it needs a human.'));
});

test('a push the work branch rejects is logged with the reason, and the batch stays queued', async () => {
  const s = setup();
  someoneElsePushes(s, WORK);
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s, { batchSize: 1 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  const ledger = ledgerOf(s);
  assert.deepEqual(ledger.sonar?.batches, []);
  assert.deepEqual(ledger.sonar?.queued.map((entry) => entry.path), ['source/a.js', 'source/b.js', 'source/c.js']);
  const failed = log.lines.filter((line) => line.startsWith('[sonar] push to night-shift failed, the batch stays queued for the next push: '));
  assert.ok(failed.length >= 3, `${failed.length} failed pushes`);
  assert.match(failed[0], /\[rejected\]/);
  assert.equal(mainSubjects(s), 'initial');
  assert.equal(git(s.origin, 'log', '--format=%s', WORK), 'someone else\ninitial');
  assert.deepEqual(ghCalls(s), []);
});

test('gh failing is logged and tried again later with a growing wait, and the night still merges', async () => {
  const s = setup({}, { failures: 2 });
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  await runNight({ config: config(s), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const reason = 'gh pr list failed: error connecting to api.github.com';
  assert.ok(log.lines.includes(`[sonar] gh could not find or open the pull request (${reason}); trying again in 1 min`));
  assert.ok(log.lines.includes(`[sonar] gh could not find or open the pull request (${reason}); trying again in 2 min`));
  assert.equal(prCreates(s).length, 1);
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
});

test('gh missing is logged, never fatal: the work stays on the work branch', async () => {
  const s = setup();
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);
  const missing = { ...config(s, { analysisTimeoutMinutes: 20 }), ghBin: join(s.work, 'no-such-gh') };

  const summary = await runNight({ config: missing, stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 3);
  assert.ok(log.lines.some((line) => line.startsWith('[sonar] gh could not find or open the pull request (gh pr list failed: ')));
  assert.deepEqual(ledgerOf(s).sonar?.batches.map((batch) => batch.status), ['unanalyzed']);
  assert.equal(git(s.origin, 'rev-parse', WORK), git(s.repo, 'rev-parse', 'HEAD'));
  assert.equal(mainSubjects(s), 'initial');
});

test('an origin that is not on GitHub turns merging off, says why, and keeps the work on the work branch', async () => {
  const repo = gitRepo();
  const origin = withOrigin(repo);
  const work = tempDir('watch');
  const s: Setup = { repo, origin, work, stateDir: join(work, 'state'), runsDir: join(work, 'runs'), tirion: fakeTirion(work), gh: fakeGh(work, origin) };
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);

  const summary = await runNight({ config: config(s), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.stopReason, 'all files done');
  assert.ok(
    log.lines.includes('[sonar] no pull request and no merging into main tonight: origin is not a remote URL (a local path?); the work stays on night-shift'),
  );
  assert.ok(log.lines.includes('[sonar] leaving 1 batch unanalyzed: SonarQube analyzes the work branch only in a pull request'));
  assert.deepEqual(ghCalls(s), []);
  assert.equal(sonar.calls.some((call) => call.startsWith('analysis')), false);
  assert.equal(git(origin, 'rev-parse', WORK), git(repo, 'rev-parse', 'HEAD'));
  assert.equal(mainSubjects(s), 'initial');
});

test("after a restart an open pull request is reused, and an analysis covering unanalyzed batches lets them merge", async () => {
  const s = setup();
  const night1 = memoryLog();
  const settings = config(s, { batchSize: 1, analysisTimeoutMinutes: 1 });
  // Night 1: SonarQube never gets round to the pull request.
  await runNight({ config: settings, stateDir: s.stateDir, log: night1, push: true, sonar: fakeSonar(s.repo, s.origin, { analysis: () => undefined }), ...fakeTime() });

  const stopped = ledgerOf(s);
  assert.deepEqual(stopped.sonar?.batches.map((batch) => batch.status), ['unanalyzed', 'unanalyzed', 'unanalyzed']);
  assert.ok(night1.lines.includes('[sonar] main waits: SonarQube did not analyze batch 1 in time'));
  assert.equal(mainSubjects(s), 'initial');
  const creates = prCreates(s);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].slice(0, 8), ['pr', 'create', '--repo', GITHUB_REPO, '--base', 'main', '--head', WORK]);
  // As after an earlier night, or a ledger written before the Watch kept the number: gh has to find it.
  delete stopped.sonar?.pullRequest;
  saveLedger(s.stateDir, stopped);

  // Night 2: nothing left to migrate, and SonarQube has analyzed the pull request's head by now.
  const night2 = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin);
  await runNight({ config: settings, stateDir: s.stateDir, log: night2, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.equal(prCreates(s).length, 1);
  assert.ok(night2.lines.includes(`[sonar] found the open pull request #1 from night-shift into main in ${GITHUB_REPO}; SonarQube analyzes it after every push`));
  assert.deepEqual(sonar.calls.filter((call) => call.startsWith('issues')), ['issues #1 source/a.ts', 'issues #1 source/b.ts', 'issues #1 source/c.ts']);
  assert.deepEqual(ledger.sonar?.batches.map((batch) => batch.status), ['merged', 'merged', 'merged']);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'clean', 'clean']);
  assert.equal(git(s.origin, 'rev-parse', 'main'), head);
  assert.ok(night2.lines.includes(`[sonar] merged batches 1–3 (3 files) into main at ${head.slice(0, 7)}: SonarQube passed them`));
});

test('a restart after a crash mid-merge reaches the same state, pushing nothing SonarQube has not passed', async () => {
  const s = setup();
  const settings = config(s, { batchSize: 2 });
  await runNight({ config: settings, stateDir: s.stateDir, log: memoryLog(), push: true, sonar: fakeSonar(s.repo, s.origin), ...fakeTime() });
  const finished = ledgerOf(s);
  const merged = (ledger: Ledger) => ledger.sonar?.batches.map((batch) => [batch.number, batch.status, batch.mergedSha]);
  const [first, last] = finished.sonar?.batches ?? [];
  const creates = prCreates(s).length;

  /** The ledger as a crash left it: batch 2's merge decided and saved, its outcome not. */
  const crash = () => {
    const crashed = ledgerOf(s);
    const [, batch] = crashed.sonar?.batches ?? [];
    crashed.sonar = { ...(crashed.sonar ?? { batches: [], queued: [], fixJobs: [] }), merging: { sha: batch.sha, batches: [2], startedAt: batch.checkedAt ?? '' } };
    batch.status = 'analyzed';
    delete batch.mergedAt;
    delete batch.mergedSha;
    delete crashed.sonar.pullRequest?.mergedAt;
    saveLedger(s.stateDir, crashed);
  };
  const restart = async () => {
    const log = memoryLog();
    const sonar = fakeSonar(s.repo, s.origin);
    await runNight({ config: settings, stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });
    const ledger = ledgerOf(s);
    assert.deepEqual(merged(ledger), merged(finished));
    assert.equal(ledger.sonar?.merging, undefined);
    assert.ok(ledger.sonar?.pullRequest?.mergedAt);
    assert.equal(git(s.origin, 'rev-parse', 'main'), last.sha);
    assert.ok(log.lines.includes(`[sonar] merged batch 2 (1 file) into main at ${last.sha.slice(0, 7)}: SonarQube passed them`));
    assert.equal(log.lines.some((line) => line.startsWith('[sonar] pushed batch')), false);
    assert.equal(sonar.calls.some((call) => call.startsWith('issues')), false);
    assert.equal(prCreates(s).length, creates);
  };

  // The crash came after main was pushed: pushing the same commit again changes nothing.
  crash();
  await restart();
  // The crash came before the push: the merge SonarQube passed goes ahead, and only that one.
  crash();
  git(s.origin, 'update-ref', 'refs/heads/main', first.sha);
  await restart();
});

// --- The pull request is the morning report ---

test("a shift that ends normally posts the morning report on the night's pull request once, and a restart does not post it again", async () => {
  const s = setup();
  const settings = config(s, { batchSize: 2 });
  const log = memoryLog();

  await runNight({ config: settings, stateDir: s.stateDir, runsDir: s.runsDir, log, push: true, sonar: fakeSonar(s.repo, s.origin), ...fakeTime() });

  const ledger = ledgerOf(s);
  const latest = ledger.sonar?.pullRequest?.number;
  const state = fakeGhState(s.gh);
  // The night's latest pull request, though it is merged by now.
  assert.deepEqual(state.comments.map((comment) => comment.number), [latest]);
  const [comment] = state.comments;
  assert.ok(comment.body.startsWith('## \u{1F3EE} Good morning from the night shift on `night/ramda`'));
  assert.ok(comment.body.includes('**Merged into main: 3 files · Waiting in this pull request: 0 files**'));
  assert.ok(comment.body.includes(`> ${loadBriefing(s.stateDir, ledger.run.id)?.text.slice(0, 40)}`));
  assert.equal(comment.body.includes(s.work), false);
  assert.ok(state.pullRequests.find((pr) => pr.number === latest)?.body.includes('### Last night'));
  assert.deepEqual([ledger.morningReport?.state, ledger.morningReport?.shift], ['posted', 0]);
  // Posted last, after the briefing and the Morning Ledger.
  assert.equal(log.lines.at(-1), `[nightclerk] posted the morning report on pull request #${latest} in ${GITHUB_REPO}, with "Last night" in its description`);
  assert.ok(existsSync(join(s.runsDir, GAZETTE_HTML)));

  const again = memoryLog();
  await runNight({ config: settings, stateDir: s.stateDir, runsDir: s.runsDir, log: again, push: true, sonar: fakeSonar(s.repo, s.origin), ...fakeTime() });
  assert.equal(fakeGhState(s.gh).comments.length, 1);
  assert.ok(again.lines.some((line) => line.endsWith('; not posting it again')));
});

test('gh refusing the morning report is logged and never fatal: the briefing and the Morning Ledger are still written', async () => {
  const s = setup({}, { refuseWrites: true });
  const log = memoryLog();

  const summary = await runNight({ config: config(s), stateDir: s.stateDir, runsDir: s.runsDir, log, push: true, sonar: fakeSonar(s.repo, s.origin), ...fakeTime() });

  assert.equal(summary.stopReason, 'all files done');
  assert.ok(log.lines.some((line) => line.includes('could not finish the morning report on pull request #1 in night/ramda, carrying on: gh pr comment failed')));
  assert.equal(ledgerOf(s).morningReport?.state, 'failed');
  assert.ok(loadBriefing(s.stateDir, ledgerOf(s).run.id));
  assert.ok(existsSync(join(s.runsDir, LEDGER_MD)));
  assert.equal(fakeGhState(s.gh).comments.length, 0);
});

// --- Settling: the main branch catches up during the night ---

const SETTLING = '[sonar] settling: main is 2 batches behind, pausing new files until SonarQube passes the fixes';

function settleEvents(log: ReturnType<typeof memoryLog>, event: 'settle_started' | 'settle_ended'): Record<string, unknown>[] {
  return log.details.filter((detail) => detail.event === event).map((detail) => detail.data);
}

/** The index of the first log line that starts with `start`, or -1. */
function lineIndex(log: ReturnType<typeof memoryLog>, start: string): number {
  return log.lines.findIndex((line) => line.startsWith(start));
}

/** Five small files, none importing another. */
const FIVE_FILES: Record<string, string> = Object.fromEntries(
  ['a', 'b', 'c', 'd', 'e'].map((name) => [`source/${name}.js`, `export default function ${name}(x) {\n  return x;\n}\n`]),
);

test('the treadmill: every batch brings a finding, and settling lets main catch up during the night', async () => {
  const s = setup({}, {}, FIVE_FILES);
  const log = memoryLog();
  const findings = Object.fromEntries(['b', 'c', 'd', 'e'].map((name) => [`source/${name}.ts`, [FINDING]]));
  const sonar = fakeSonar(s.repo, s.origin, { findings });

  const summary = await runNight({ config: config(s, { batchSize: 1, settleAfterBatches: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  assert.equal(summary.counts.lit, 5);
  const ledger = ledgerOf(s);
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts'], 'merged'],
    [2, ['source/b.ts'], 'merged'],
    [3, ['source/b.ts', 'source/c.ts'], 'merged'],
    // Settling pushed c's fix on its own, right away, instead of waiting for the next lit file.
    [4, ['source/c.ts'], 'merged'],
    [5, ['source/d.ts'], 'merged'],
    [6, ['source/d.ts', 'source/e.ts'], 'merged'],
    [7, ['source/e.ts'], 'merged'],
  ]);
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['clean', 'fixed', 'fixed', 'fixed', 'fixed']);
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
  // Between files once; e is the last file, so the end of the night settles the rest.
  assert.equal(log.lines.filter((line) => line === SETTLING).length, 1);
  assert.ok(log.lines.includes('[sonar] settling: the shift is over; waiting for SonarQube to pass the last batch'));
  assert.ok(log.lines.includes('[sonar] settled: merged batches 2–4 (2 files) into main'));
  assert.ok(log.lines.includes('[sonar] settled: merged batches 5–7 (2 files) into main'));
  // Main caught up before d was started, not at the end of the night.
  assert.ok(lineIndex(log, '[sonar] settled: merged batches 2–4') < lineIndex(log, '[crew] file 4/5'));
  assert.deepEqual(
    settleEvents(log, 'settle_ended').map(({ batches, files, outcome }) => [batches, files, outcome]),
    [
      [[2, 3, 4], 2, 'merged'],
      [[5, 6, 7], 2, 'merged'],
    ],
  );
  assert.deepEqual(settleEvents(log, 'settle_started').map(({ batches }) => batches), [[2, 3], [5, 6]]);
});

/**
 * A crash mid-settle: an earlier night lit a and b; batch 1 (a) and batch 2 (b) went to the open pull request #1 and
 * were analyzed, a with a finding; Tirion's fix of a was committed and queued, and the crash came before its push.
 * Returns the ledger as the crash left it, and the fix's commit.
 */
async function crashedMidSettle(s: Setup): Promise<{ ledger: Ledger; fix: string }> {
  await runNight({ config: config(s), stateDir: s.stateDir, log: memoryLog(), maxFiles: 2, ...fakeTime() });
  const ledger = ledgerOf(s);
  const [a, b] = ledger.files;
  const head = b.commit ?? '';
  git(s.repo, 'push', '--quiet', 'origin', `${head}:refs/heads/${WORK}`);
  execFileSync(process.execPath, [s.gh.bin, 'pr', 'create', '--repo', GITHUB_REPO, '--base', 'main', '--head', WORK, '--title', PULL_REQUEST_TITLE, '--body', '']);
  appendFileSync(join(s.repo, 'source/a.ts'), `${SONAR_FIX_LINE}\n`);
  git(s.repo, 'commit', '--quiet', '-am', fixCommitMessage('source/a.ts'));
  const checkedAt = '2026-12-19T00:30:00Z';
  a.sonar = { status: 'issues', issues: [FINDING], fixAttempts: 1, analyzedRevision: head, checkedAt };
  b.sonar = { status: 'clean', issues: [], analyzedRevision: head, checkedAt };
  const analyzed = { status: 'analyzed' as const, analyzedRevision: head, pullRequest: 1, pullRequestGate: 'OK', checkedAt };
  ledger.sonar = {
    batches: [
      { number: 1, sha: a.commit ?? '', paths: ['source/a.ts'], pushedAt: '2026-12-19T00:10:00Z', ...analyzed },
      { number: 2, sha: head, paths: ['source/b.ts'], pushedAt: '2026-12-19T00:20:00Z', ...analyzed },
    ],
    queued: [{ path: 'source/a.js', kind: 'fix' }],
    fixJobs: [],
    branch: 'main',
    workBranch: WORK,
    pullRequest: { repo: GITHUB_REPO, number: 1, openedAt: '2026-12-19T00:10:30Z' },
  };
  saveLedger(s.stateDir, ledger);
  return { ledger, fix: git(s.repo, 'rev-parse', 'HEAD') };
}

test('a crash mid-settle resumes safely: the queued fix is pushed once, right away, and main merges only what SonarQube passed', async () => {
  const s = setup();
  const { fix } = await crashedMidSettle(s);
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

  await runNight({ config: config(s, { settleAfterBatches: 2 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const ledger = ledgerOf(s);
  assert.deepEqual(batchStatuses(ledger), [
    [1, ['source/a.ts'], 'merged'],
    [2, ['source/b.ts'], 'merged'],
    [3, ['source/a.ts'], 'merged'],
    [4, ['source/c.ts'], 'merged'],
  ]);
  // The fix-only batch is the fix's commit, pushed before c was started; no fix was made again.
  assert.equal(ledger.sonar?.batches[2].sha, fix);
  assert.ok(lineIndex(log, SETTLING) >= 0);
  assert.ok(lineIndex(log, `[sonar] pushed batch 3 (1 file, ${fix.slice(0, 7)})`) > lineIndex(log, SETTLING));
  assert.ok(lineIndex(log, '[sonar] settled: merged batches 1–3 (2 files) into main') < lineIndex(log, '[crew] file 3/3'));
  assert.deepEqual(lines(s.tirion.callsFile), ['source/a.js', 'source/b.js', 'source/c.js']);
  assert.equal(existsSync(s.tirion.fixTasksFile), false);
  assert.equal(commitSubjects(s.repo).filter((subject) => subject === fixCommitMessage('source/a.ts')).length, 1);
  // Every merged batch was analyzed first, and main is a fast-forward to the night's head.
  assert.ok(ledger.sonar?.batches.every((batch) => batch.analyzedRevision !== undefined));
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
  assert.deepEqual(sonarStatuses(ledger).map(([, status]) => status), ['fixed', 'clean', 'clean']);
  assert.deepEqual(settleEvents(log, 'settle_ended')[0], {
    ...settleEvents(log, 'settle_ended')[0],
    batches: [1, 2, 3],
    files: 2,
    outcome: 'merged',
    branch: 'main',
  });
});

test('settling needs settleAfterBatches unmerged batches and blockers the crew can clear, and never starts in the last 10 minutes', async () => {
  type Case = { name: string; sonar?: Partial<LamplighterConfig['sonar']>; tweak?: (ledger: Ledger) => void; hours?: number; settles: boolean };
  const cases: Case[] = [
    { name: 'two batches behind, a fix to push', hours: 1, settles: true },
    { name: 'settling off', sonar: { settleAfterBatches: 0 }, settles: false },
    { name: 'not enough batches behind', sonar: { settleAfterBatches: 3 }, settles: false },
    {
      name: 'a file left for a human',
      tweak: (ledger) => {
        ledger.sonar?.queued.splice(0);
      },
      settles: false,
    },
    {
      name: 'a refused fast-forward',
      tweak: (ledger) => {
        const sha = ledger.sonar?.batches[1].sha ?? '';
        Object.assign(ledger.sonar ?? {}, { mergeRejected: { sha, at: '2026-12-19T00:31:00Z', reason: '! [rejected] main (fetch first)' } });
      },
      settles: false,
    },
    { name: 'less than 10 minutes left', hours: 9 / 60, settles: false },
  ];
  for (const { name, sonar: settings = {}, tweak, hours, settles } of cases) {
    const s = setup();
    const { ledger } = await crashedMidSettle(s);
    tweak?.(ledger);
    saveLedger(s.stateDir, ledger);
    const log = memoryLog();
    const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

    await runNight({
      config: config(s, { settleAfterBatches: 2, ...settings }),
      stateDir: s.stateDir,
      log,
      push: true,
      sonar,
      hours,
      ...fakeTime(1000),
    });

    // Either way the night goes on to light c; settling, when it happens, comes first.
    const lit = lineIndex(log, '[crew] file 3/3');
    assert.ok(lit >= 0, name);
    const settling = log.lines.filter((line) => line.startsWith('[sonar] settling: main is'));
    assert.deepEqual(settling, settles ? [SETTLING] : [], name);
    assert.equal(settles && lineIndex(log, SETTLING) < lit, settles, name);
  }
});

test('settling stops at its deadline, says what main waits on, and the crew goes back to lighting files', async () => {
  const s = setup();
  const { ledger } = await crashedMidSettle(s);
  const frozen = ledger.sonar?.batches[1].sha ?? '';
  const log = memoryLog();
  // SonarQube never gets round to another analysis: its newest stays the one of batch 2.
  const sonar = fakeSonar(s.repo, s.origin, { analysis: (pullRequest) => ({ key: String(pullRequest), date: '2026-12-19T01:00:00Z', revision: frozen }) });

  await runNight({ config: config(s, { settleAfterBatches: 2, analysisTimeoutMinutes: 60 }), stateDir: s.stateDir, log, push: true, sonar, ...fakeTime() });

  const stopped = lineIndex(log, '[sonar] stopped settling after');
  assert.match(
    log.lines[stopped],
    /^\[sonar\] stopped settling after 3[01] min: main waits on source\/a\.ts \(1 SonarQube finding, fix committed, not analyzed again yet\)$/,
  );
  assert.ok(stopped < lineIndex(log, '[crew] file 3/3'));
  const [ended] = settleEvents(log, 'settle_ended');
  assert.equal(ended.outcome, 'deadline');
  assert.ok(Number(ended.minutes) >= 30 && Number(ended.minutes) <= 31, String(ended.minutes));
  assert.deepEqual(ended.batches, []);
  assert.equal(log.lines.filter((line) => line === SETTLING).length, 1);
  // Nothing SonarQube did not pass reached main: a's fix was never analyzed, so its finding still counts.
  assert.equal(mainSubjects(s), 'initial');
  assert.equal(ledgerOf(s).files[0].sonar?.status, 'issues');
  assert.ok(lines(s.tirion.callsFile).includes('source/c.js'));
});

test('when the hours are up, the end of the night settles for up to 15 minutes more, and lights no new file', async () => {
  const s = setup();
  await crashedMidSettle(s);
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { findings: { 'source/a.ts': [FINDING] } });

  const summary = await runNight({ config: config(s, { settleAfterBatches: 2 }), stateDir: s.stateDir, log, push: true, sonar, hours: 0, ...fakeTime() });

  assert.equal(summary.stopReason, 'hours up');
  assert.equal(summary.processed, 0);
  assert.deepEqual(lines(s.tirion.callsFile), ['source/a.js', 'source/b.js']);
  assert.ok(log.lines.includes('[sonar] time is up: settling for up to 15 min so SonarQube can pass the last batch'));
  assert.ok(log.lines.includes('[sonar] settled: merged batches 1–3 (2 files) into main'));
  assert.equal(git(s.origin, 'rev-parse', 'main'), git(s.repo, 'rev-parse', 'HEAD'));
  assert.equal(log.lines.some((line) => line.startsWith('[sonar] time is up: leaving')), false);
});

test('when the grace period runs out too, the last batch is left for SonarQube to analyze before the next shift', async () => {
  const s = setup();
  await crashedMidSettle(s);
  const log = memoryLog();
  const sonar = fakeSonar(s.repo, s.origin, { analysis: () => undefined });

  await runNight({ config: config(s, { settleAfterBatches: 2 }), stateDir: s.stateDir, log, push: true, sonar, hours: 0, ...fakeTime() });

  assert.ok(log.lines.includes('[sonar] time is up: settling for up to 15 min so SonarQube can pass the last batch'));
  assert.ok(log.lines.includes('[sonar] time is up: leaving 1 batch for SonarQube to analyze before the next shift'));
  const [ended] = settleEvents(log, 'settle_ended');
  assert.equal(ended.outcome, 'deadline');
  // 15 minutes, give or take the fake clock's 61 s steps.
  assert.ok(Number(ended.minutes) >= 15 && Number(ended.minutes) <= 17, String(ended.minutes));
  assert.equal(mainSubjects(s), 'initial');
  assert.deepEqual(batchStatuses(ledgerOf(s)).at(-1), [3, ['source/a.ts'], 'pending']);
});
