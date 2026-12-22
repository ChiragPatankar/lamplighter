import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { createNightLog, EVENTS_FILE, LOG_FILE } from '../src/log.ts';
import { LEDGER_HTML, LEDGER_MD } from '../src/morning.ts';
import { nextBreakMinutes, runNight } from '../src/night.ts';
import { type Ledger, loadLedger } from '../src/state.ts';
import { CHECKPOINT_FILE, describeResume } from '../src/workflow.ts';
import { commitSubjects, fakeLessons, fakeTirion, git, gitRepo, memoryLog, tempDir, testConfig, withOrigin } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI = join(ROOT, 'src/cli.ts');
/** The tsx loader, by URL: the CLI runs outside this checkout, where a bare `tsx` would not resolve. */
const TSX = import.meta.resolve('tsx');
const LIT_ALL = [
  'lamplighter: migrate source/c.js -> source/c.ts',
  'lamplighter: migrate source/b.js -> source/b.ts',
  'lamplighter: migrate source/a.js -> source/a.ts',
  'initial',
];

function calls(callsFile: string): string[] {
  return readFileSync(callsFile, 'utf8').trim().split('\n');
}

test('a night lights every file, one commit each', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work);
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  const log = memoryLog();

  const summary = await runNight({ config: testConfig(repo, { tirionBin: tirion.bin }), stateDir, runsDir, log });

  assert.equal(summary.stopReason, 'all files done');
  assert.equal(summary.processed, 3);
  assert.equal(summary.counts.lit, 3);
  assert.deepEqual(commitSubjects(repo), LIT_ALL);
  assert.deepEqual(calls(tirion.callsFile), ['source/a.js', 'source/b.js', 'source/c.js']);
  assert.equal(existsSync(join(stateDir, CHECKPOINT_FILE)), false);
  assert.ok(loadLedger(stateDir)?.files.every((file) => file.status === 'lit' && file.commit && file.attempts === 1));
  assert.ok(log.lines.includes('[crew] shift started: 3 planned, 0 lit, 0 held, starting at file 1'));
  assert.ok(log.lines.includes('[crew] file 2/3 · 2 lit · 0 held'));
  assert.ok(log.lines.at(-3)?.startsWith('[crew] shift ended (all files done): 3 files this shift'));
  // The fake Tirion has no cost report: the final report says the cost was not recorded, and the shift carries on.
  assert.equal(log.lines.at(-2), "[nightclerk] could not read Tirion's cost report (exit 1); the report says the cost was not recorded");
  // No briefing writer was given: the note is written from the night's numbers, after the shift ends.
  assert.equal(log.lines.at(-1), "[nightclerk] wrote the dawn briefing from the night's numbers (no briefing writer)");
  assertMorningLedger(runsDir, loadLedger(stateDir));
});

test('runs that recorded no cost: Tirion’s hourly cost report is asked for once, in the target repo, at the end of the shift', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().replace('.000Z', 'Z');
  const tirion = fakeTirion(work, { savingsCsv: `bucket_start_at,event_count,estimated_usd_micros\n2020-01-01T00:00:00Z,9,99000000\n${hour},3,3500000\n` });
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');

  await runNight({ config: testConfig(repo, { tirionBin: tirion.bin }), stateDir, runsDir, log: createNightLog(runsDir) });

  // Not in the refresh after each of the three files: once, for the final report.
  const asked = readFileSync(tirion.savingsCallsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; cwd: string; env: string[] });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].args, ['savings', '--scope', 'workspace', '--by', 'time', '--time-bucket', 'hourly', '--format', 'csv']);
  assert.equal(realpathSync(asked[0].cwd), realpathSync(repo));
  assert.equal(asked[0].env.some((name) => /KEY|TOKEN|SECRET/.test(name)), false);
  const markdown = readFileSync(join(runsDir, LEDGER_MD), 'utf8');
  assert.ok(markdown.includes('| **~$4** |'));
  assert.ok(markdown.includes('from its hourly cost report'));
});

/** Both Morning Ledger files exist and their headline counts match the ledger. */
function assertMorningLedger(runsDir: string, ledger: Ledger | undefined): { html: string; markdown: string } {
  assert.ok(ledger);
  const lit = ledger.files.filter((file) => file.status === 'lit').length;
  const headline = `Overnight, the crew lit ${lit} of ${ledger.files.length} lamps.`;
  const html = readFileSync(join(runsDir, LEDGER_HTML), 'utf8');
  const markdown = readFileSync(join(runsDir, LEDGER_MD), 'utf8');
  assert.ok(html.includes(`<h1>${headline}</h1>`));
  assert.equal(html.split('<g class="bldg st-lit"').length - 1, lit);
  assert.ok(markdown.startsWith(`# ${headline}\n`));
  return { html, markdown };
}

test('a file that keeps failing inspection is retried with the reason, then held', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work);
  const config = testConfig(repo, { tirionBin: tirion.bin, test: 'test ! -f source/b.ts || (echo "b is broken"; exit 1)' });

  const summary = await runNight({ config, stateDir: join(work, 'state'), log: memoryLog() });

  assert.deepEqual(summary.counts, { pending: 0, in_progress: 0, lit: 2, held: 1, deferred: 0 });
  assert.deepEqual(calls(tirion.callsFile), ['source/a.js', 'source/b.js', 'source/b.js retry', 'source/c.js']);
  const held = loadLedger(join(work, 'state'))?.files.find((file) => file.path === 'source/b.js');
  assert.deepEqual([held?.status, held?.attempts, held?.reason], ['held', 2, 'test failed: b is broken']);
});

test('a file that fails once teaches a lesson that the next files are given', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work);
  const stateDir = join(work, 'state');
  const failedOnce = join(work, 'b-failed-once');
  const test = `test ! -f source/b.ts || test -f '${failedOnce}' || (touch '${failedOnce}'; echo "b returns the wrong type"; exit 1)`;
  const lesson = 'An export default function that calls an imported function must return its result with the same type.';
  const lessons = fakeLessons(stateDir, `<think>b failed its tests</think>\n{"lesson": "${lesson}", "tags": ["exports"]}`);
  const log = memoryLog();

  const summary = await runNight({ config: testConfig(repo, { tirionBin: tirion.bin, test }), stateDir, log, lessons });

  assert.equal(summary.counts.lit, 3);
  assert.deepEqual(lessons.requests, [{ path: 'source/b.js', failedCheck: 'test', failure: 'test failed: b returns the wrong type' }]);
  const tasks = readFileSync(tirion.tasksFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string);
  const taught = `Lessons the crew learned earlier tonight (apply them if relevant):\n- ${lesson}`;
  assert.deepEqual(
    tasks.map((task) => task.includes(taught)),
    [false, false, true, true], // a, b, b's retry, c
  );
  assert.ok(log.lines.includes(`[nightclerk] learned: ${lesson}`));
  assert.ok(log.lines.includes('[lamplighter] recalled 1 lesson for source/c.js'));
  assert.deepEqual(
    loadLedger(stateDir)?.files.map((file) => [file.path, file.lessonsUsed]),
    [['source/a.js', 0], ['source/b.js', 1], ['source/c.js', 1]],
  );
  assert.equal(log.events.filter((event) => event.event === 'recall').length, 4);
});

/** No old copy or generated test left anywhere in the repo, on disk or in its history. */
function assertNoSaboteurLeftovers(repo: string): void {
  const entries = readdirSync(repo, { recursive: true, encoding: 'utf8' }).filter((entry) => !entry.startsWith('.git'));
  assert.deepEqual(entries.filter((entry) => entry.includes('__lamplighter_old__') || entry.includes('__saboteur__')), []);
  assert.doesNotMatch(git(repo, 'log', '--all', '--name-only', '--format='), /__lamplighter_old__|__saboteur__/);
}

test('the Saboteur attacks every inspected file: survivors are lit, a broken file is retried then held', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work, { breaks: ['source/b.js'] });
  const stateDir = join(work, 'state');
  const log = memoryLog();
  const config = testConfig(repo, { tirionBin: tirion.bin, saboteur: { enabled: true, command: 'node', timeoutSeconds: 30 } });

  const summary = await runNight({ config, stateDir, log });

  assert.deepEqual(summary.counts, { pending: 0, in_progress: 0, lit: 2, held: 1, deferred: 0 });
  assert.deepEqual(calls(tirion.callsFile), ['source/a.js', 'source/b.js', 'source/b.js retry', 'source/c.js']);
  assert.deepEqual(calls(tirion.sabotageCallsFile), ['source/a.js', 'source/b.js', 'source/b.js', 'source/c.js']);
  assert.deepEqual(commitSubjects(repo), [LIT_ALL[0], LIT_ALL[2], LIT_ALL[3]]);
  const ledger = loadLedger(stateDir);
  assert.deepEqual(ledger?.files.map((file) => [file.path, file.status, file.attempts, file.sabotage]), [
    ['source/a.js', 'lit', 1, 'survived'],
    ['source/b.js', 'held', 2, 'broken'],
    ['source/c.js', 'lit', 1, 'survived'],
  ]);
  assert.equal(ledger?.files[1].reason, 'The Saboteur found a behaviour difference: Counterexample: [-1]');
  assert.ok(log.lines.includes('[saboteur] attacking source/a.ts'));
  assert.ok(log.lines.includes('[saboteur] source/a.ts survived 200 random inputs'));
  assert.ok(log.lines.includes('[saboteur] broke source/b.ts: Counterexample: [-1]'));
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), '');
  assertNoSaboteurLeftovers(repo);
});

test("the published log and events never name the temp workspace's absolute paths", async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work);
  const stateDir = join(work, 'state');
  const runsDir = join(work, 'runs');
  // A failing test that prints where it runs, as a stack trace would; b is held with that output as its reason.
  const test = 'test ! -f source/b.ts || (echo "b broke in $(pwd)/source/b.ts"; exit 1)';
  const lessons = fakeLessons(stateDir, `{"lesson": "Check ${repo}/source before you export.", "tags": ["paths"]}`);

  await runNight({ config: testConfig(repo, { tirionBin: tirion.bin, test }), stateDir, runsDir, log: createNightLog(runsDir), lessons });

  const published = `${readFileSync(join(runsDir, LOG_FILE), 'utf8')}\n${readFileSync(join(runsDir, EVENTS_FILE), 'utf8')}`;
  assert.match(published, new RegExp(`\\[surveyor\\] planned 3 files in ${basename(repo)}\\n`));
  assert.match(published, new RegExp(`b broke in ${basename(repo)}/source/b\\.ts`));
  for (const local of [repo, work, tmpdir(), realpathSync(repo), realpathSync(tmpdir()), homedir()]) {
    assert.equal(published.includes(local), false, `the log names ${local}`);
  }
  // The ledger keeps the reason as it was: only what is published is rewritten.
  assert.ok(loadLedger(stateDir)?.files[1].reason?.includes('source/b.ts'));
});

test('the crew takes a break when the provider is unavailable, then carries on', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const tirion = fakeTirion(work, { providerDownOnce: true });
  const sleeps: number[] = [];
  const log = memoryLog();

  const summary = await runNight({
    config: testConfig(repo, { tirionBin: tirion.bin }),
    stateDir: join(work, 'state'),
    log,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(summary.counts.lit, 3);
  assert.deepEqual(sleeps, [10 * 60_000]);
  assert.ok(log.lines.includes('[crew] provider limit reached, taking a 10 minute break'));
  assert.equal(loadLedger(join(work, 'state'))?.files[0].attempts, 1);
});

test('the shift stops at --max-files and --hours', async () => {
  const repo = gitRepo();
  const work = tempDir('night');
  const config = testConfig(repo, { tirionBin: fakeTirion(work).bin });
  const stateDir = join(work, 'state');

  const first = await runNight({ config, stateDir, log: memoryLog(), maxFiles: 1 });
  assert.deepEqual([first.stopReason, first.processed, first.counts.lit], ['max files reached', 1, 1]);

  const second = await runNight({ config, stateDir, log: memoryLog(), hours: 0 });
  assert.deepEqual([second.stopReason, second.processed], ['hours up', 0]);
  assert.equal(loadLedger(stateDir)?.run.resumedCount, 1);
});

test('breaks double up to an hour', () => {
  assert.deepEqual([10, 20, 40, 60].map(nextBreakMinutes), [20, 40, 60, 60]);
});

test('describeResume names the step and the steps it skips', () => {
  const checkpoint = (completedNodeIds: string[], nextNodeIds: string[]) =>
    ({ completedNodeIds, nextNodeIds }) as unknown as AgentWorkflowCheckpoint;
  assert.equal(describeResume(checkpoint(['input'], ['lamplight'])), 'at step lamplight');
  assert.equal(
    describeResume(checkpoint(['input', 'lamplight'], ['inspect'])),
    'at step inspect (skipping lamplight: already done)',
  );
  assert.equal(
    describeResume(checkpoint(['input', 'lamplight', 'inspect'], ['sabotage'])),
    'at step sabotage (skipping lamplight, inspect: already done)',
  );
});

// --- Pulling the plug: the night runs in a child process that is killed with SIGKILL. ---

interface PlugSetup {
  repo: string;
  work: string;
  configPath: string;
}

function plugSetup(overrides: Record<string, unknown> = {}): PlugSetup {
  const repo = gitRepo();
  const work = tempDir('plug');
  const configPath = join(work, 'lamplighter.config.json');
  // The Saboteur attacks every file; its fake tests are plain Node scripts.
  const saboteur = { enabled: true, command: 'node' };
  // Both temp folders share a parent, the workspace the CLI confines the repo to, as with ../ramda.
  const config = { repo: relative(work, repo), include: ['source'], exclude: [], typecheck: 'true', test: 'true', saboteur, ...overrides };
  writeFileSync(configPath, JSON.stringify(config));
  return { repo, work, configPath };
}

/** Runs the night CLI in `work`, so its config, state and runs paths are inside its working directory. */
function startNight({ work, configPath }: PlugSetup, tirionBin: string, extraArgs: string[] = []): ChildProcess {
  const args = ['--import', TSX, CLI, 'night', '--config', basename(configPath), ...extraArgs];
  args.push('--state-dir', 'state', '--runs-dir', 'runs');
  return spawn(process.execPath, args, {
    cwd: work,
    env: { ...process.env, LAMPLIGHTER_TIRION_BIN: tirionBin },
    stdio: 'ignore',
    // Its own process group, so the plug can be pulled on the whole group, as closing a terminal does.
    detached: true,
  });
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

async function waitFor(condition: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the night to reach the plug point');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killIfRunning(pid: number): void {
  if (isRunning(pid)) {
    process.kill(pid, 'SIGKILL');
  }
}

/** Kills the night's process group with SIGKILL, and the hung helper it left behind when given its pid file. */
async function pullThePlug(child: ChildProcess, pidFile?: string): Promise<void> {
  const exit = exited(child);
  process.kill(-(child.pid as number), 'SIGKILL');
  await exit;
  if (pidFile) {
    killIfRunning(Number(readFileSync(pidFile, 'utf8')));
  }
}

function heartbeats(file: string): number {
  return existsSync(file) ? readFileSync(file, 'utf8').length : 0;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function nightLog(work: string): string {
  return readFileSync(join(work, 'runs', LOG_FILE), 'utf8');
}

test('pulling the plug while Tirion works on file 2 stops the leftover Tirion and resumes without redoing file 1', async () => {
  const setup = plugSetup();
  const tirion = fakeTirion(setup.work, { hangOn: 'source/b.js' });

  const night = startNight(setup, tirion.bin);
  await waitFor(() => existsSync(tirion.pidFile));
  await pullThePlug(night);
  const stalePid = Number(readFileSync(tirion.pidFile, 'utf8'));
  try {
    // Tirion runs in its own session: it outlives the night and keeps working on the repo.
    const beforeRestart = heartbeats(tirion.heartbeatFile);
    await waitFor(() => heartbeats(tirion.heartbeatFile) > beforeRestart);
    assert.equal(isRunning(stalePid), true);
    assert.deepEqual(commitSubjects(setup.repo), [LIT_ALL[2], LIT_ALL[3]]);

    assert.equal(await exited(startNight(setup, tirion.bin)), 0);

    assert.equal(isRunning(stalePid), false);
    const afterRestart = heartbeats(tirion.heartbeatFile);
    await pause(300);
    assert.equal(heartbeats(tirion.heartbeatFile), afterRestart, 'the leftover Tirion is still writing');
  } finally {
    killIfRunning(stalePid);
  }
  assert.match(nightLog(setup.work), new RegExp(`\\[lamplighter\\] stopped a leftover Tirion from an earlier shift \\(pid ${stalePid}\\)\\n`));

  assert.deepEqual(calls(tirion.callsFile), ['source/a.js', 'source/b.js', 'source/b.js', 'source/c.js']);
  assert.deepEqual(commitSubjects(setup.repo), LIT_ALL);
  const ledger = loadLedger(join(setup.work, 'state'));
  assert.deepEqual(ledger?.files.map((file) => [file.status, file.attempts]), [['lit', 1], ['lit', 1], ['lit', 1]]);
  assert.match(nightLog(setup.work), /\[crew\] resumed source\/b\.js at step lamplight\n/);
  assert.match(nightLog(setup.work), /\[crew\] shift started: 3 planned, 1 lit, 0 held, resuming at file 2\n/);
  assert.deepEqual(calls(tirion.sabotageCallsFile), ['source/a.js', 'source/b.js', 'source/c.js']);
  assertNoSaboteurLeftovers(setup.repo);

  const { markdown } = assertMorningLedger(join(setup.work, 'runs'), ledger);
  assert.match(markdown, /Restart \\#1: the crew came back, with 1 lit and 0 held/);
  assert.match(markdown, new RegExp(`Stopped a leftover Tirion from an earlier shift \\(pid ${stalePid}\\)`));
  assert.match(markdown, /Picked up source\/b\.js at step lamplight/);
  assert.match(markdown, /\| \*\*Count\*\* \| \*\*3\*\* \| \*\*0\*\* \| \*\*3\*\* \| \*\*0\*\* \| \*\*1\*\* \| \*\*\d+\*\* \|/);
});

test('pulling the plug during inspection resumes at inspect without running Tirion again', async () => {
  const work = tempDir('plug-hook');
  const marker = join(work, 'test-hung');
  const pidFile = join(work, 'test-hang.pid');
  const hangingTest = join(work, 'hanging-test.sh');
  writeFileSync(
    hangingTest,
    `if [ -f source/b.ts ] && [ ! -f '${marker}' ]; then touch '${marker}'; echo $$ > '${pidFile}'; exec sleep 60; fi\n`,
  );
  const setup = plugSetup({ test: `sh '${hangingTest}'` });
  const tirion = fakeTirion(setup.work);

  const night = startNight(setup, tirion.bin);
  await waitFor(() => existsSync(pidFile));
  await pullThePlug(night, pidFile);

  assert.equal(await exited(startNight(setup, tirion.bin)), 0);

  assert.deepEqual(calls(tirion.callsFile), ['source/a.js', 'source/b.js', 'source/c.js']);
  assert.deepEqual(commitSubjects(setup.repo), LIT_ALL);
  assert.match(nightLog(setup.work), /\[crew\] resumed source\/b\.js at step inspect \(skipping lamplight: already done\)\n/);
  assertNoSaboteurLeftovers(setup.repo);
});

test('--no-saboteur lights files without attacking them', async () => {
  const setup = plugSetup();
  const tirion = fakeTirion(setup.work, { breaks: ['source/a.js', 'source/b.js', 'source/c.js'] });

  assert.equal(await exited(startNight(setup, tirion.bin, ['--no-saboteur'])), 0);

  assert.deepEqual(commitSubjects(setup.repo), LIT_ALL);
  assert.equal(existsSync(tirion.sabotageCallsFile), false);
  assert.doesNotMatch(nightLog(setup.work), /\[saboteur\]/);
});

test('--push --no-sonar pushes after every lit file, as before the SonarQube Watch, and never asks SonarQube', async () => {
  const setup = plugSetup();
  const origin = withOrigin(setup.repo);
  const tirion = fakeTirion(setup.work);

  assert.equal(await exited(startNight(setup, tirion.bin, ['--push', '--no-sonar', '--no-saboteur'])), 0);

  assert.deepEqual(commitSubjects(setup.repo), LIT_ALL);
  assert.equal(git(origin, 'rev-parse', 'main'), git(setup.repo, 'rev-parse', 'HEAD'));
  assert.equal(nightLog(setup.work).split('[crew] pushed the target repo\n').length - 1, 3);
  assert.doesNotMatch(nightLog(setup.work), /\[sonar\]/);
});
