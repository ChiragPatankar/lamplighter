import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { InspectionResult } from '../src/crew.ts';
import {
  attackPaths,
  buildSaboteurTask,
  failureExcerpt,
  runVerdict,
  SABOTEUR_TEST_DIR,
  sabotage,
  SNAPSHOT_FILE,
} from '../src/saboteur.ts';
import { markFile } from '../src/state.ts';
import { git, gitRepo, SOURCE_FILES, tempDir, testConfig, testCrew, writeFiles } from './helpers.ts';

const PASSED: InspectionResult = { passed: true };
const MIGRATED = `${SOURCE_FILES['source/a.js']}export type Lit = true;\n`;
const OLD_COPY = 'source/__lamplighter_old__a.js';
const TEST_FILE = 'test/__saboteur__/a.test.js';

/** A test the crew runs with `node`: it passes only when the old copy holds HEAD's source/a.js. */
const HONEST_TEST = `process.exit(require('node:fs').readFileSync('${OLD_COPY}', 'utf8') === ${JSON.stringify(SOURCE_FILES['source/a.js'])} ? 0 : 3);`;
const FAILING_TEST = "console.log('Property failed after 2 tests');\nconsole.log('  Counterexample: [NaN]');\nprocess.exit(1);";

/** A stand-in Saboteur whose behaviour is the given script body; `writeTest` and `finish` are in scope. */
function saboteurBin(dir: string, body: string): string {
  const bin = join(dir, 'saboteur.mjs');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const task = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(join(dir, 'calls.log'))}, 'called\\n');
const writeTest = (source) => {
  mkdirSync('${SABOTEUR_TEST_DIR}', { recursive: true });
  writeFileSync('${TEST_FILE}', source);
};
const finish = (text) => {
  process.stdout.write(JSON.stringify({ outcome: { status: 'completed' }, final_text: text }));
  process.exit(0);
};
${body}
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** source/a.js migrated to source/a.ts (passed by the Inspector), and a crew whose Tirion runs `body`. */
function attackSetup(body: string, saboteur = { enabled: true, command: 'node', timeoutSeconds: 30 }) {
  const repo = gitRepo();
  git(repo, 'mv', 'source/a.js', 'source/a.ts');
  writeFiles(repo, { 'source/a.ts': MIGRATED });
  const work = tempDir('saboteur');
  const crew = testCrew(testConfig(repo, { tirionBin: saboteurBin(work, body), saboteur }));
  markFile(crew.ledger, 'source/a.js', { status: 'in_progress', attempts: 1 });
  const called = () => existsSync(join(work, 'calls.log'));
  return { repo, crew, called };
}

/** Nothing of the attack is left behind: only the rename differs from HEAD. */
function assertCleanedUp(repo: string, stateDir: string): void {
  assert.equal(existsSync(join(repo, OLD_COPY)), false);
  assert.equal(existsSync(join(repo, SABOTEUR_TEST_DIR)), false);
  assert.equal(existsSync(join(stateDir, SNAPSHOT_FILE)), false);
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), 'RM source/a.js -> source/a.ts');
  assert.equal(readFileSync(join(repo, 'source/a.ts'), 'utf8'), MIGRATED);
}

test('the attack paths sit next to the migrated file and in test/__saboteur__', () => {
  assert.deepEqual(attackPaths('source/internal/_arity.js'), {
    path: 'source/internal/_arity.js',
    tsPath: 'source/internal/_arity.ts',
    oldCopy: 'source/internal/__lamplighter_old___arity.js',
    testFile: 'test/__saboteur__/_arity.test.js',
  });
});

test('buildSaboteurTask gives Tirion the property-based attack', () => {
  const command = 'BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs';
  assert.equal(
    buildSaboteurTask(attackPaths('source/internal/_arity.js'), command),
    [
      'You are the Saboteur on a code-migration crew. source/internal/_arity.js was just migrated to source/internal/_arity.ts. The old implementation is at source/internal/__lamplighter_old___arity.js. Your job is to prove they behave differently.',
      "Write ONE mocha test file at test/__saboteur__/_arity.test.js in the same CommonJS style as Ramda's own tests. Load both implementations with require() using their .js paths (`../../source/internal/__lamplighter_old___arity.js` and `../../source/internal/_arity.js`; the toolchain maps the second to the .ts file). A module may export the function as `module.exports` or as `.default`, so use `m.default || m`.",
      "Use fast-check (already a dev dependency) to generate inputs that suit this function's signature, including edge cases (empty values, null/undefined, NaN, negative numbers, unusual objects, curried partial application if the function is curried), and assert with `fc.assert(fc.property(...), { numRuns: 200 })` that both return deep-equal results (or both throw).",
      'Run it with: BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs test/__saboteur__/_arity.test.js',
      'Do NOT modify source/internal/_arity.ts, source/internal/__lamplighter_old___arity.js or any other existing file. Do not commit.',
      'End with one line: SURVIVED (all properties held), or BROKEN: <the counterexample, one line>.',
    ].join('\n'),
  );
});

test('failureExcerpt keeps the fast-check counterexample, or the first lines without one', () => {
  const mocha = '  1 failing\n  1) _arity\n     Error: Property failed after 4 tests\n     Counterexample: [-1,"a"]\n     Shrunk 2 time(s)\n';
  assert.equal(failureExcerpt(mocha), 'Counterexample: [-1,"a"]');
  assert.equal(failureExcerpt('\nError: Cannot find module\n'), 'Error: Cannot find module');
  assert.equal(failureExcerpt(''), 'the property test failed');
});

test("runVerdict settles provider trouble and failed runs, never the Saboteur's verdict line", () => {
  const report = (text: string) => JSON.stringify({ outcome: { status: 'completed' }, final_text: text });
  assert.equal(runVerdict({ exitCode: 0, stdout: report('BROKEN: [1]'), stderr: '' }), undefined);
  assert.equal(runVerdict({ exitCode: 0, stdout: report('SURVIVED'), stderr: '' }), undefined);
  assert.deepEqual(runVerdict({ exitCode: 75, stdout: '', stderr: '' }), {
    verdict: 'provider_unavailable',
    reason: 'provider unreachable (exit 75)',
  });
  assert.deepEqual(runVerdict({ exitCode: 143, stdout: '', stderr: '', timedOut: true }), {
    verdict: 'unchallenged',
    reason: 'Tirion timed out',
  });
});

test('a file whose properties hold survives, and the attack leaves nothing behind', async () => {
  // The Saboteur claims BROKEN, but the crew runs the test itself.
  const { repo, crew } = attackSetup(`writeTest(${JSON.stringify(HONEST_TEST)}); finish('BROKEN: trust me');`);

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.equal(result.verdict, 'survived');
  assert.equal(typeof result.durationMs, 'number');
  assert.deepEqual(crew.log.lines, ['[saboteur] attacking source/a.ts', '[saboteur] source/a.ts survived 200 random inputs']);
  assertCleanedUp(repo, crew.stateDir);
});

test('a failing property breaks the file with the counterexample, whatever the Saboteur says', async () => {
  const { repo, crew } = attackSetup(`writeTest(${JSON.stringify(FAILING_TEST)}); finish('SURVIVED');`);

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.deepEqual([result.verdict, result.reason], ['broken', 'Counterexample: [NaN]']);
  assert.equal(crew.log.lines.at(-1), '[saboteur] broke source/a.ts: Counterexample: [NaN]');
  assertCleanedUp(repo, crew.stateDir);
});

test('the test runs against the real old copy even if the Saboteur edited it', async () => {
  const { crew } = attackSetup(
    `writeFileSync('${OLD_COPY}', 'module.exports = () => 0;'); writeTest(${JSON.stringify(HONEST_TEST)}); finish('SURVIVED');`,
  );
  assert.equal((await sabotage(crew, 'source/a.js', PASSED)).verdict, 'survived');
});

test('touching the migrated file is undone and leaves the file unchallenged', async () => {
  const { repo, crew } = attackSetup(
    `appendFileSync('source/a.ts', '// sabotaged\\n'); writeTest(${JSON.stringify(FAILING_TEST)}); finish('BROKEN: [NaN]');`,
  );

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.deepEqual([result.verdict, result.reason], ['unchallenged', 'saboteur touched the migrated file']);
  assert.equal(crew.log.lines.at(-1), '[saboteur] source/a.ts unchallenged: saboteur touched the migrated file');
  assertCleanedUp(repo, crew.stateDir);
});

test('touching other files is undone and leaves the file unchallenged', async () => {
  const { repo, crew } = attackSetup(
    `appendFileSync('source/b.js', '// sabotaged\\n'); writeFileSync('notes.md', 'x'); writeTest(${JSON.stringify(HONEST_TEST)}); finish('SURVIVED');`,
  );

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.deepEqual([result.verdict, result.reason], ['unchallenged', 'saboteur touched other files: source/b.js, notes.md']);
  assertCleanedUp(repo, crew.stateDir);
});

test('no test file, a give-up or a failed run leave the file unchallenged', async () => {
  const cases: Array<[string, string]> = [
    ["finish('SURVIVED');", 'the Saboteur wrote no test file'],
    ["writeTest('process.exit(1)'); finish('GIVE_UP: no sensible inputs');", 'the Saboteur gave up: no sensible inputs'],
    ["process.stderr.write('panic'); process.exit(1);", 'Tirion ended with no result (exit 1): panic'],
  ];
  for (const [body, reason] of cases) {
    const { repo, crew } = attackSetup(body);
    const result = await sabotage(crew, 'source/a.js', PASSED);
    assert.deepEqual([result.verdict, result.reason], ['unchallenged', reason], body);
    assertCleanedUp(repo, crew.stateDir);
  }
});

test('a Saboteur test that never finishes is killed and leaves the file unchallenged', async () => {
  const { repo, crew } = attackSetup("writeTest('setInterval(() => {}, 1000);'); finish('SURVIVED');", {
    enabled: true,
    command: 'node',
    timeoutSeconds: 0.5,
  });

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.deepEqual([result.verdict, result.reason], ['unchallenged', 'saboteur test timed out']);
  assertCleanedUp(repo, crew.stateDir);
});

test('an unavailable provider is reported as such', async () => {
  const { repo, crew } = attackSetup('process.exit(75);');
  const result = await sabotage(crew, 'source/a.js', PASSED);
  assert.deepEqual([result.verdict, result.reason], ['provider_unavailable', 'provider unreachable (exit 75)']);
  assertCleanedUp(repo, crew.stateDir);
});

test('a failed inspection or a Saboteur that is off skips the attack without running Tirion', async () => {
  const failed = attackSetup("finish('SURVIVED');");
  const inspection: InspectionResult = { passed: false, failedCheck: 'test', reason: 'red' };
  assert.deepEqual(await sabotage(failed.crew, 'source/a.js', inspection), { verdict: 'skipped', durationMs: 0 });

  const off = attackSetup("finish('SURVIVED');", { enabled: false, command: 'node', timeoutSeconds: 30 });
  assert.deepEqual(await sabotage(off.crew, 'source/a.js', PASSED), {
    verdict: 'skipped',
    reason: 'the Saboteur is off',
    durationMs: 0,
  });

  assert.equal(failed.called() || off.called(), false);
  assert.deepEqual([...failed.crew.log.lines, ...off.crew.log.lines], []);
});

test('re-running an attack cut short by a crash starts from the inspected file and clears the leftovers', async () => {
  const { repo, crew } = attackSetup("finish('SURVIVED');");
  // What a killed shift leaves: the snapshot, a half-sabotaged file, the old copy and a stale test.
  writeFileSync(join(crew.stateDir, SNAPSHOT_FILE), JSON.stringify({ path: 'source/a.js', migrated: MIGRATED }));
  appendFileSync(join(repo, 'source/a.ts'), '// sabotaged before the crash\n');
  writeFiles(repo, { [OLD_COPY]: 'stale', [TEST_FILE]: 'process.exit(0);' });

  const result = await sabotage(crew, 'source/a.js', PASSED);

  assert.deepEqual([result.verdict, result.reason], ['unchallenged', 'the Saboteur wrote no test file']);
  assertCleanedUp(repo, crew.stateDir);
});
