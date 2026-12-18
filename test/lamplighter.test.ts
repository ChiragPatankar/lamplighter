import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTask, parseTirionRun, TIRION_PROMPT, tirionArgs } from '../src/lamplighter.ts';

const task = { path: 'source/adjust.js', typecheck: 'npm run typecheck', test: 'npm test' };

function report(finalText: string, usage: Record<string, number> = { input_tokens: 1200, output_tokens: 300 }): string {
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

test('tirionArgs runs a headless result-json prompt with the chosen model', () => {
  assert.deepEqual(tirionArgs({ timeoutSeconds: 900, model: 'claude-sonnet-5-5', effort: 'medium' }), [
    '--prompt',
    TIRION_PROMPT,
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

test('parses a finished migration', () => {
  const result = parseTirionRun({ exitCode: 0, stdout: report('All checks pass.\nDONE'), stderr: '' }, 4200);
  assert.deepEqual(result, { outcome: 'done', tokens: 1500, durationMs: 4200 });
});

test('prefers total_tokens and finds the report after other output', () => {
  const stdout = `session sess_123\n${report('DONE', { total_tokens: 99 })}\n`;
  assert.deepEqual(parseTirionRun({ exitCode: 0, stdout, stderr: '' }, 1), { outcome: 'done', tokens: 99, durationMs: 1 });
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

test('anything else is an error with a reason', () => {
  const noVerdict = parseTirionRun({ exitCode: 0, stdout: report('I changed the file.'), stderr: '' }, 10);
  assert.equal(noVerdict.outcome, 'error');
  assert.match(noVerdict.reason ?? '', /completed \(exit 0\)/);

  const crashed = parseTirionRun({ exitCode: 1, stdout: 'not json', stderr: 'panic: out of memory' }, 10);
  assert.deepEqual(crashed, { outcome: 'error', reason: 'Tirion ended with no result (exit 1): panic: out of memory', durationMs: 10 });

  const timedOut = parseTirionRun({ exitCode: 143, stdout: '', stderr: '', timedOut: true }, 10);
  assert.deepEqual(timedOut, { outcome: 'error', reason: 'Tirion timed out', durationMs: 10 });
});
