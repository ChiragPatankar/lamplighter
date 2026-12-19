import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult, Exec } from '../src/exec.ts';
import { buildTask, identityEnv, parseTirionRun, sweepStaleTirion, TIRION_PROMPT, tirionArgs } from '../src/lamplighter.ts';
import { createLedger } from '../src/state.ts';
import { testConfig, testCrew } from './helpers.ts';

const task = { path: 'source/adjust.js', typecheck: 'npm run typecheck', test: 'npm test' };

function report(finalText: string, usage: Record<string, unknown> = { input_tokens: 1200, output_tokens: 300 }): string {
  return JSON.stringify({ outcome: { status: 'completed' }, final_text: finalText, usage });
}

test('buildTask gives Tirion the one-file migration task', () => {
  assert.equal(
    buildTask(task),
    [
      'Migrate exactly one file from JavaScript to TypeScript: source/adjust.js.',
      '1. Run `git mv source/adjust.js source/adjust.ts`.',
      '2. Add accurate TypeScript types. Keep the runtime behaviour identical: do not change logic, keep the comments and JSDoc, keep import specifiers ending in .js (the toolchain resolves them to .ts).',
      '3. Edit no other file. Do not convert any other file. Imported JavaScript helpers may be untyped; that is fine.',
      '4. Never use @ts-ignore, @ts-expect-error or @ts-nocheck. Avoid `any` where a real type is reasonable.',
      '5. Check your work: `npm run typecheck` and `npm test` must both pass.',
      '6. Do not commit. End your reply with one line: DONE, or GIVE_UP: <one-line reason>.',
    ].join('\n'),
  );
});

test('buildTask includes the previous inspection failure on a retry', () => {
  const text = buildTask({ ...task, retryReason: 'typecheck failed: TS2322' });
  assert.ok(text.endsWith('\nA previous attempt failed the inspection with: typecheck failed: TS2322. Fix that.'));
});

test('buildTask lists the lessons the crew learned earlier, and nothing without any', () => {
  const text = buildTask({ ...task, lessons: ['Keep the default export.', 'Give curried functions overloads.'] });
  assert.ok(
    text.endsWith(
      '\nLessons the crew learned earlier tonight (apply them if relevant):\n- Keep the default export.\n- Give curried functions overloads.',
    ),
  );
  assert.equal(buildTask({ ...task, lessons: [] }), buildTask(task));
});

test('tirionArgs runs a headless result-json prompt with the chosen model', () => {
  assert.deepEqual(tirionArgs({ runId: 'night-1', timeoutSeconds: 900, model: 'claude-sonnet-5-5', effort: 'medium' }), [
    '--prompt',
    `[lamplighter:night-1] ${TIRION_PROMPT}`,
    '--format',
    'result-json',
    '--timeout',
    '900',
    '--build-base-model',
    'claude-sonnet-5-5',
    '--reasoning-effort',
    'medium',
  ]);
});

/** A fake exec for the sweep: each pgrep answers with the next pid list (none once they run out). */
function sweepExec(pgrepAnswers: string[][]): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args].join(' '));
    if (file === 'pgrep') {
      const pids = pgrepAnswers.shift() ?? [];
      return { exitCode: pids.length > 0 ? 0 : 1, stdout: pids.map((pid) => `${pid}\n`).join(''), stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' } satisfies CommandResult;
  };
  return { exec, calls };
}

function sweepCrew(exec: Exec) {
  const config = testConfig('/repo');
  const ledger = createLedger({ targetRepo: '/repo', files: [], id: 'night-2026-12-18T01:02:03.456Z' });
  return testCrew(config, { exec, ledger });
}

const PGREP = 'pgrep -f \\[lamplighter:night-2026-12-18T01:02:03\\.456Z\\]';
const noWait = { sleep: async () => {} };

test('the sweep finds nothing to stop and logs nothing', async () => {
  const { exec, calls } = sweepExec([]);
  const crew = sweepCrew(exec);
  await sweepStaleTirion(crew, noWait);
  assert.deepEqual(calls, [PGREP]);
  assert.deepEqual(crew.log.lines, []);
});

test('the sweep stops a leftover Tirion with SIGTERM', async () => {
  const { exec, calls } = sweepExec([['15688', '15690'], ['15690'], []]);
  const crew = sweepCrew(exec);
  await sweepStaleTirion(crew, noWait);
  assert.deepEqual(calls, [PGREP, 'kill -TERM 15688 15690', PGREP, PGREP]);
  assert.deepEqual(crew.log.lines, [
    '[lamplighter] stopped a leftover Tirion from an earlier shift (pid 15688)',
    '[lamplighter] stopped a leftover Tirion from an earlier shift (pid 15690)',
  ]);
});

test('the sweep sends SIGKILL to a Tirion still running after the grace period', async () => {
  const { exec, calls } = sweepExec([['15688', '15690'], ['15688', '777'], ['15688']]);
  const crew = sweepCrew(exec);
  const slept: number[] = [];
  await sweepStaleTirion(crew, { graceMs: 200, pollMs: 100, sleep: async (ms) => void slept.push(ms) });
  assert.deepEqual(slept, [100, 100]);
  assert.deepEqual(calls, [PGREP, 'kill -TERM 15688 15690', PGREP, PGREP, 'kill -KILL 15688']);
  assert.equal(crew.log.lines.length, 2);
});

test('a failing pgrep is logged and does not stop the shift', async () => {
  const crew = sweepCrew(async () => ({ exitCode: 127, stdout: '', stderr: 'spawn pgrep ENOENT' }));
  await sweepStaleTirion(crew, noWait);
  assert.deepEqual(crew.log.lines, ['[lamplighter] could not look for a leftover Tirion: pgrep failed (exit 127): spawn pgrep ENOENT']);
});

test('parses a finished migration', () => {
  const result = parseTirionRun({ exitCode: 0, stdout: report('All checks pass.\nDONE'), stderr: '' }, 4200);
  assert.deepEqual(result, { outcome: 'done', tokens: 1500, durationMs: 4200 });
});

test('prefers total_tokens and finds the report after other output', () => {
  const stdout = `session sess_123\n${report('DONE', { total_tokens: 99 })}\n`;
  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout, stderr: '' }, 1), { outcome: 'done', tokens: 99, durationMs: 1 });
});

test('reads session token usage from the result-json', () => {
  const usage = {
    session: { input_tokens: 17006, output_tokens: 9, cached_input_tokens: 16000 },
    turn: { input_tokens: 500, output_tokens: 3, cached_input_tokens: 0 },
  };
  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout: report('DONE', usage), stderr: '' }, 1), {
    outcome: 'done',
    tokens: 17015,
    durationMs: 1,
  });
});

test('accepts DONE with markdown, punctuation or any case', () => {
  for (const line of ['**DONE**', 'DONE.', 'Done', '`done`!', '_Done_.']) {
    const result = parseTirionRun({ exitCode: 0, stdout: report(`All checks pass.\n${line}`), stderr: '' }, 1);
    assert.equal(result.outcome, 'done', line);
  }
});

test('accepts GIVE_UP with markdown, punctuation or any case', () => {
  const cases: Array<[string, string]> = [
    ['**GIVE_UP**: curry types need a helper file.', 'curry types need a helper file'],
    ['give_up: needs a helper', 'needs a helper'],
    ['`GIVE_UP`', 'no reason given'],
    ['Give up: too tangled', 'too tangled'],
    ['GIVEUP:x', 'x'],
    ['GIVE_UP__**:   spaced\t  out reason  ', 'spaced\t  out reason'],
    ['GIVE_UP: \u00a0', 'no reason given'],
    ['GIVE_UP:', 'no reason given'],
    [' *GIVE_UP: keeps inner *marks* and ends~?!', 'keeps inner *marks* and ends'],
  ];
  for (const [line, reason] of cases) {
    const result = parseTirionRun({ exitCode: 0, stdout: report(`Tried.\n${line}`), stderr: '' }, 1);
    assert.equal(result.outcome, 'gave_up', line);
    assert.equal(result.reason, reason, line);
  }
});

test('only a whole verdict line counts, once markdown, spaces and punctuation are stripped', () => {
  const stopped = (finalText: string) => JSON.stringify({ outcome: { status: 'stopped' }, final_text: finalText });
  for (const line of [' \t**DONE**?!;: ', '~~done~~', 'DONE\u00a0.']) {
    assert.equal(parseTirionRun({ exitCode: 0, stdout: stopped(line), stderr: '' }, 1).outcome, 'done', line);
  }
  for (const line of ['DONE-', 'NOT DONE', 'GIVE_UP now', '~~GIVE_UP~~: struck out', 'GIVE UP: a\u2028b']) {
    const outcome = parseTirionRun({ exitCode: 0, stdout: stopped(line), stderr: '' }, 1).outcome;
    assert.ok(outcome !== 'done' && outcome !== 'gave_up', `${line}: ${outcome}`);
  }
  // A long run of spaces before a line separator is rejected in linear time.
  assert.equal(parseTirionRun({ exitCode: 0, stdout: stopped(`GIVE_UP:${' '.repeat(100_000)}x\u2028y`), stderr: '' }, 1).outcome, 'error');
});

test('a completed run without a verdict line counts as done for the Inspector to judge', () => {
  const result = parseTirionRun({ exitCode: 0, stdout: report('I changed the file.'), stderr: '' }, 10);
  assert.deepEqual(result, { outcome: 'done', tokens: 1500, durationMs: 10 });
});

test('parses a give-up with its reason', () => {
  const result = parseTirionRun({ exitCode: 0, stdout: report('Tried twice.\nGIVE_UP: curry types need a helper file'), stderr: '' }, 10);
  assert.equal(result.outcome, 'gave_up');
  assert.equal(result.reason, 'curry types need a helper file');
});

test('exit code 75 means the provider is unavailable', () => {
  const result = parseTirionRun({ exitCode: 75, stdout: '', stderr: 'connection lost' }, 10);
  assert.equal(result.outcome, 'provider_unavailable');
});

test('rate and usage limits mean the provider is unavailable, not that the file failed', () => {
  const inStderr = parseTirionRun({ exitCode: 1, stdout: '', stderr: 'error: 429 Too Many Requests' }, 10);
  const inFinalText = parseTirionRun({ exitCode: 1, stdout: report('You have reached your usage limit.'), stderr: '' }, 10);
  assert.equal(inStderr.outcome, 'provider_unavailable');
  assert.equal(inFinalText.outcome, 'provider_unavailable');
});

test('a missing Claude plan or provider means the provider is unavailable', () => {
  const noPlan = parseTirionRun({ exitCode: 1, stdout: '', stderr: 'error: This Claude plan is unavailable' }, 10);
  const noProvider = parseTirionRun({ exitCode: 2, stdout: report('No provider is configured.'), stderr: '' }, 10);
  assert.equal(noPlan.outcome, 'provider_unavailable');
  assert.equal(noProvider.outcome, 'provider_unavailable');
});

test('identityEnv passes only the set user identity variables', () => {
  const env = identityEnv({ USER: 'chirag', LOGNAME: 'chirag', SHELL: '', ANTHROPIC_API_KEY: 'secret', PATH: '/bin' });
  assert.deepEqual(env, { USER: 'chirag', LOGNAME: 'chirag' });
});

test('anything else is an error with a reason', () => {
  const failed = parseTirionRun({ exitCode: 1, stdout: report('I changed the file.'), stderr: '' }, 10);
  assert.equal(failed.outcome, 'error');
  assert.match(failed.reason ?? '', /completed \(exit 1\)/);

  const unfinished = parseTirionRun(
    { exitCode: 0, stdout: JSON.stringify({ outcome: { status: 'max_turns' }, final_text: 'Still going.' }), stderr: '' },
    10,
  );
  assert.equal(unfinished.outcome, 'error');
  assert.match(unfinished.reason ?? '', /max_turns \(exit 0\)/);

  const crashed = parseTirionRun({ exitCode: 1, stdout: 'not json', stderr: 'panic: out of memory' }, 10);
  assert.deepEqual(crashed, { outcome: 'error', reason: 'Tirion ended with no result (exit 1): panic: out of memory', durationMs: 10 });

  const timedOut = parseTirionRun({ exitCode: 143, stdout: '', stderr: '', timedOut: true }, 10);
  assert.deepEqual(timedOut, { outcome: 'error', reason: 'Tirion timed out', durationMs: 10 });
});
