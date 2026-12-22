import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { tool, type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import type { Crew, InspectionResult, SabotageResult } from './crew.ts';
import { combinedOutput, excerpt, runShell } from './exec.ts';
import { changedPaths, checkoutFromHead, showHead, toTsPath, trackedAtHead } from './git.ts';
import { parseTirionRun, pickCost, runTirion, sweepStaleTirion, type TirionRun, tirionRunCost } from './lamplighter.ts';

/** Random inputs per property. */
export const SABOTEUR_RUNS = 200;
export const OLD_COPY_PREFIX = '__lamplighter_old__';
/** Where the generated tests go; never committed. */
export const SABOTEUR_TEST_DIR = 'test/__saboteur__';
export const SABOTEUR_PROMPT = 'Do the Saboteur task given on standard input.';
/** The migrated file as inspected, kept while an attack is in flight so a resumed attack starts from it. */
export const SNAPSHOT_FILE = 'saboteur-snapshot.json';

/** The files of one attack, relative to the target repo. */
export interface AttackPaths {
  /** The original .js path (deleted by the migration). */
  path: string;
  tsPath: string;
  /** HEAD's .js, next to the new file so its relative imports still resolve. */
  oldCopy: string;
  testFile: string;
}

export function attackPaths(path: string): AttackPaths {
  const name = basename(path, '.js');
  return {
    path,
    tsPath: toTsPath(path),
    oldCopy: posix.join(posix.dirname(path), `${OLD_COPY_PREFIX}${name}.js`),
    testFile: `${SABOTEUR_TEST_DIR}/${name}.test.js`,
  };
}

/** The instructions Tirion gets on standard input to attack one migrated file. */
export function buildSaboteurTask({ path, tsPath, oldCopy, testFile }: AttackPaths, command: string): string {
  return [
    `You are the Saboteur on a code-migration crew. ${path} was just migrated to ${tsPath}. The old implementation is at ${oldCopy}. Your job is to prove they behave differently.`,
    `Write ONE mocha test file at ${testFile} in the same CommonJS style as Ramda's own tests. Load both implementations with require() using their .js paths (\`../../${oldCopy}\` and \`../../${path}\`; the toolchain maps the second to the .ts file). A module may export the function as \`module.exports\` or as \`.default\`, so use \`m.default || m\`.`,
    `Use fast-check (already a dev dependency) to generate inputs that suit this function's signature, including edge cases (empty values, null/undefined, NaN, negative numbers, unusual objects, curried partial application if the function is curried), and assert with \`fc.assert(fc.property(...), { numRuns: ${SABOTEUR_RUNS} })\` that both return deep-equal results (or both throw).`,
    `Run it with: ${command} ${testFile}`,
    `Do NOT modify ${tsPath}, ${oldCopy} or any other existing file. Do not commit.`,
    'End with one line: SURVIVED (all properties held), or BROKEN: <the counterexample, one line>.',
  ].join('\n');
}

type Verdict = Omit<SabotageResult, 'durationMs'>;

function unchallenged(reason: string): Verdict {
  return { verdict: 'unchallenged', reason };
}

/** The fast-check counterexample line of a failed run, or the first lines of its output. */
export function failureExcerpt(output: string): string {
  const counterexample = output
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('Counterexample:'));
  return excerpt(counterexample ?? output, 300) || 'the property test failed';
}

/** What Tirion's run alone settles: a provider problem, or an attack that never happened. Its verdict line is not trusted. */
export function runVerdict(run: TirionRun): Verdict | undefined {
  const { outcome, reason } = parseTirionRun(run, 0);
  if (outcome === 'provider_unavailable') {
    return { verdict: 'provider_unavailable', reason };
  }
  if (outcome === 'gave_up') {
    return unchallenged(`the Saboteur gave up: ${reason}`);
  }
  return outcome === 'error' ? unchallenged(reason ?? 'Tirion failed') : undefined;
}

/** Runs the Saboteur's test itself, against a fresh old copy in case the Saboteur edited it. */
async function runAttackTest(crew: Crew, paths: AttackPaths, oldSource: string): Promise<Verdict> {
  const { repo, saboteur } = crew.config;
  if (!existsSync(join(repo, paths.testFile))) {
    return unchallenged('the Saboteur wrote no test file');
  }
  writeFileSync(join(repo, paths.oldCopy), oldSource);
  const result = await runShell(crew.exec, `${saboteur.command} '${paths.testFile}'`, repo, {
    timeoutMs: saboteur.timeoutSeconds * 1000,
  });
  if (result.timedOut) {
    return unchallenged('saboteur test timed out');
  }
  if (result.exitCode === 0) {
    return { verdict: 'survived' };
  }
  return { verdict: 'broken', reason: failureExcerpt(combinedOutput(result)) };
}

async function attackOnce(crew: Crew, paths: AttackPaths): Promise<Verdict> {
  const { repo, saboteur } = crew.config;
  const oldSource = await showHead(crew.exec, repo, paths.path);
  writeFileSync(join(repo, paths.oldCopy), oldSource);
  crew.log.line('saboteur', `attacking ${paths.tsPath}`);
  const task = buildSaboteurTask(paths, saboteur.command);
  const run = await runTirion(crew, { task, prompt: SABOTEUR_PROMPT, agentId: 'saboteur' });
  const verdict = runVerdict(run) ?? (await runAttackTest(crew, paths, oldSource));
  return { ...verdict, ...tirionRunCost(run) };
}

/** Removes the old copy and the generated tests, whatever happened. */
export function cleanUp(repo: string, paths: AttackPaths): void {
  rmSync(join(repo, paths.oldCopy), { force: true });
  rmSync(join(repo, SABOTEUR_TEST_DIR), { force: true, recursive: true });
}

interface Snapshot {
  path: string;
  migrated: string;
}

function snapshotPath(stateDir: string): string {
  return join(stateDir, SNAPSHOT_FILE);
}

function loadSnapshot(stateDir: string, path: string): string | undefined {
  const file = snapshotPath(stateDir);
  if (!existsSync(file)) {
    return undefined;
  }
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  return snapshot.path === path ? snapshot.migrated : undefined;
}

function saveSnapshot(stateDir: string, snapshot: Snapshot): void {
  mkdirSync(stateDir, { recursive: true });
  const file = snapshotPath(stateDir);
  writeFileSync(`${file}.tmp`, JSON.stringify(snapshot));
  renameSync(`${file}.tmp`, file);
}

/** Forgets an attack cut short by a crash; a file that starts over is migrated afresh. */
export function discardSnapshot(stateDir: string): void {
  rmSync(snapshotPath(stateDir), { force: true });
}

/** The migrated file as the Inspector passed it, restored first when a crash cut an earlier attack short. */
function migratedSource(crew: Crew, paths: AttackPaths): string {
  const tsFile = join(crew.config.repo, paths.tsPath);
  const saved = loadSnapshot(crew.stateDir, paths.path);
  if (saved !== undefined) {
    writeFileSync(tsFile, saved);
    return saved;
  }
  const migrated = readFileSync(tsFile, 'utf8');
  saveSnapshot(crew.stateDir, { path: paths.path, migrated });
  return migrated;
}

/** Puts back anything the Saboteur or its test changed besides its own files, and names what it put back. */
async function restoreTouched(crew: Crew, paths: AttackPaths, migrated: string): Promise<string[]> {
  const { exec, config } = crew;
  const touched: string[] = [];
  const tsFile = join(config.repo, paths.tsPath);
  if (!existsSync(tsFile) || readFileSync(tsFile, 'utf8') !== migrated) {
    writeFileSync(tsFile, migrated);
    touched.push(paths.tsPath);
  }
  const others = (await changedPaths(exec, config.repo)).filter((path) => path !== paths.path && path !== paths.tsPath);
  const tracked = await trackedAtHead(exec, config.repo, others);
  await checkoutFromHead(exec, config.repo, tracked);
  for (const other of others.filter((path) => !tracked.includes(path))) {
    rmSync(join(config.repo, other), { force: true, recursive: true });
  }
  return [...touched, ...others];
}

function touchedVerdict(paths: AttackPaths, touched: readonly string[]): Verdict | undefined {
  if (touched.includes(paths.tsPath)) {
    return unchallenged('saboteur touched the migrated file');
  }
  return touched.length > 0 ? unchallenged(`saboteur touched other files: ${touched.join(', ')}`) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One attack on a migrated file. Safe to run twice: it stops a leftover Saboteur, clears leftovers,
 * and starts from the file as inspected. Only the crew's own run of the test decides the verdict.
 */
export async function attack(crew: Crew, path: string): Promise<SabotageResult> {
  const startedAt = Date.now();
  const paths = attackPaths(path);
  const { repo } = crew.config;
  await sweepStaleTirion(crew);
  cleanUp(repo, paths);
  const migrated = migratedSource(crew, paths);
  let verdict: Verdict;
  try {
    verdict = await attackOnce(crew, paths);
  } catch (error) {
    verdict = unchallenged(`the attack failed: ${errorMessage(error)}`);
  } finally {
    cleanUp(repo, paths);
  }
  const touched = await restoreTouched(crew, paths, migrated);
  discardSnapshot(crew.stateDir);
  // What Tirion's run cost stays with the attack, whatever the verdict became.
  return { ...(touchedVerdict(paths, touched) ?? verdict), ...pickCost(verdict), durationMs: Date.now() - startedAt };
}

function describe(tsPath: string, result: SabotageResult): string {
  const reason = result.reason?.split('\n')[0] ?? '';
  switch (result.verdict) {
    case 'survived':
      return `${tsPath} survived ${SABOTEUR_RUNS} random inputs`;
    case 'broken':
      return `broke ${tsPath}: ${reason}`;
    case 'provider_unavailable':
      return `${tsPath}: provider unavailable (${reason})`;
    default:
      return `${tsPath} unchallenged: ${reason}`;
  }
}

/** Attacks a file that passed inspection; anything else is skipped. Errors become an "unchallenged" verdict. */
export async function sabotage(crew: Crew, path: string, inspection: InspectionResult): Promise<SabotageResult> {
  if (!inspection.passed) {
    return { verdict: 'skipped', durationMs: 0 };
  }
  if (!crew.config.saboteur.enabled) {
    return { verdict: 'skipped', reason: 'the Saboteur is off', durationMs: 0 };
  }
  const startedAt = Date.now();
  let result: SabotageResult;
  try {
    result = await attack(crew, path);
  } catch (error) {
    result = { verdict: 'unchallenged', reason: errorMessage(error), durationMs: Date.now() - startedAt };
  }
  crew.log.line('saboteur', describe(toTsPath(path), result));
  crew.log.event('saboteur', 'sabotage', { path, ...result });
  return result;
}

export function createSabotageTool(crew: Crew): ToolDefinition {
  return tool({
    name: 'sabotage',
    description: 'Tries to prove a migrated file behaves differently from the old one, with property-based tests.',
    inputSchema: { path: 'string', inspection: { type: 'object' } },
    execute: async ({ path, inspection }: { path: string; inspection: JsonObject }) =>
      sabotage(crew, path, inspection as unknown as InspectionResult),
  }) as ToolDefinition;
}
