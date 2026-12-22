import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { DEFAULT_CONFIG_FILE, DEFAULT_TIRION_BIN, loadConfig } from './config.ts';
import { DEFAULT_EFFORT, DEFAULT_MODEL } from './crew.ts';
import { execBlocking, execCommand, sleepBlocking } from './exec.ts';
import { stopTirion } from './lamplighter.ts';
import { agentBriefingWriter } from './briefing.ts';
import { agentLessonWriter, type CrewLessons, DEFAULT_LESSON_MODEL, LessonBook, LESSONS_FILE } from './lessons.ts';
import { createNightLog, type NightLog } from './log.ts';
import { askTirionCostReport, writeMorningLedger } from './morning.ts';
import { runNight } from './night.ts';
import { resolveInside } from './paths.ts';
import { learningCurve, type Ledger, loadLedger, summarize } from './state.ts';
import { describeTraceCheck, runTraceCheck } from './trace-check.ts';
import { defaultTraceFile } from './traces.ts';

const USAGE = `Usage:
  tsx src/cli.ts night [--config ${DEFAULT_CONFIG_FILE}] [--max-files N] [--hours H] [--pace-seconds S]
                       [--model M] [--effort E] [--push] [--no-saboteur] [--no-sonar]
                       [--state-dir state] [--runs-dir runs]
  tsx src/cli.ts status [--state-dir state]
  tsx src/cli.ts ledger [--state-dir state] [--runs-dir runs]
  tsx src/cli.ts trace-check     (sends one tiny traced workflow to a local Future AGI stand-in)`;

const OPTIONS = {
  config: { type: 'string', default: DEFAULT_CONFIG_FILE },
  'max-files': { type: 'string' },
  hours: { type: 'string' },
  'pace-seconds': { type: 'string', default: '0' },
  model: { type: 'string', default: DEFAULT_MODEL },
  effort: { type: 'string', default: DEFAULT_EFFORT },
  push: { type: 'boolean', default: false },
  saboteur: { type: 'boolean', default: true },
  sonar: { type: 'boolean', default: true },
  'state-dir': { type: 'string', default: 'state' },
  'runs-dir': { type: 'string', default: 'runs' },
} as const;

type Values = ReturnType<typeof parse>['values'];

/**
 * Parses the command line. Every option that names a file or directory is resolved to an absolute path inside the
 * working directory, and refused (an error) when it would point anywhere else.
 */
function parse() {
  const { values, positionals } = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, allowNegative: true });
  const base = process.cwd();
  return {
    values: {
      ...values,
      config: resolveInside(base, values.config, '--config'),
      'state-dir': resolveInside(base, values['state-dir'], '--state-dir'),
      'runs-dir': resolveInside(base, values['runs-dir'], '--runs-dir'),
    },
    positionals,
  };
}

function parseNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`--${name} must be a number of 0 or more, got "${value}"`);
  }
  return parsed;
}

/**
 * Best effort: stops the running Tirion, which lives in its own session and would otherwise outlive the night.
 * Everything here blocks the event loop, so the shift takes no further step before the process exits.
 */
async function stopRunningTirion(stateDir: string, log: NightLog): Promise<void> {
  const ledger = loadLedger(stateDir);
  if (!ledger) {
    return;
  }
  try {
    for (const pid of await stopTirion(execBlocking, ledger.run.id, { sleep: sleepBlocking })) {
      log.line('lamplighter', `stopped the running Tirion (pid ${pid})`);
    }
  } catch (error) {
    log.line('lamplighter', `could not stop the running Tirion: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The Night Clerk's model, from LAMPLIGHTER_MODEL. */
function clerkModel(): string {
  return process.env.LAMPLIGHTER_MODEL || DEFAULT_LESSON_MODEL;
}

/** Lessons kept in Omega memory under the state directory, written by the model in LAMPLIGHTER_MODEL. */
function crewLessons(stateDir: string): CrewLessons {
  return {
    book: new LessonBook(join(stateDir, LESSONS_FILE)),
    writer: agentLessonWriter(clerkModel()),
  };
}

async function night(values: Values): Promise<void> {
  // Before any Omega runtime exists (the .env is already loaded): each runtime picks its trace sink when it is built.
  defaultTraceFile(values['state-dir']);
  const config = loadConfig(values.config);
  if (!values.saboteur) {
    config.saboteur = { ...config.saboteur, enabled: false };
  }
  if (!values.sonar) {
    config.sonar = { ...config.sonar, enabled: false };
  }
  const options = {
    config,
    stateDir: values['state-dir'],
    runsDir: values['runs-dir'],
    maxFiles: parseNumber('max-files', values['max-files']),
    hours: parseNumber('hours', values.hours),
    paceSeconds: parseNumber('pace-seconds', values['pace-seconds']),
    model: values.model,
    effort: values.effort,
    push: values.push,
    lessons: crewLessons(values['state-dir']),
    briefing: { writer: agentBriefingWriter(clerkModel()), model: clerkModel() },
  };
  const log = createNightLog(values['runs-dir']);
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      // The ledger and checkpoint are written atomically after every step, so they are already safe.
      log.line('crew', 'shift interrupted');
      log.event('crew', 'interrupted', { signal });
      void stopRunningTirion(options.stateDir, log).finally(() => process.exit(code));
    });
  }
  await runNight({ ...options, log });
}

function status(stateDir: string): void {
  const ledger = loadLedger(stateDir);
  if (!ledger) {
    console.log('No ledger yet: run `tsx src/cli.ts night` first.');
    return;
  }
  console.log(`Run ${ledger.run.id} on ${ledger.run.targetRepo} (resumed ${ledger.run.resumedCount} times)`);
  console.log(`${ledger.files.length} planned`);
  for (const [name, count] of Object.entries(summarize(ledger))) {
    console.log(`  ${name.padEnd(12)}${count}`);
  }
  for (const file of ledger.files.filter((candidate) => candidate.status === 'held')) {
    console.log(`  held ${file.path}: ${file.reason?.split('\n')[0] ?? ''}`);
  }
  printLearningCurve(ledger);
}

function printLearningCurve(ledger: Ledger): void {
  const curve = learningCurve(ledger);
  if (curve.length === 0) {
    return;
  }
  console.log('Learning curve (first-attempt success per hour of the night):');
  for (const point of curve) {
    const rate = `${Math.round(point.rate * 100)}%`.padStart(4);
    console.log(`  hour ${String(point.hour).padEnd(3)}${rate}  ${point.firstAttemptLit}/${point.files} first try  ${point.lessonsUsed} lessons used`);
  }
}

/** The configured Tirion binary; the default one when the config cannot be read (the ledger needs no config). */
function configuredTirionBin(configPath: string): string {
  try {
    return loadConfig(configPath).tirionBin;
  } catch {
    return process.env.LAMPLIGHTER_TIRION_BIN ?? DEFAULT_TIRION_BIN;
  }
}

async function ledger(stateDir: string, runsDir: string, configPath: string): Promise<void> {
  const stored = loadLedger(stateDir);
  const tirionCostCsv = stored
    ? await askTirionCostReport({ exec: execCommand, tirionBin: configuredTirionBin(configPath), repo: stored.run.targetRepo, runsDir })
    : undefined;
  const written = await writeMorningLedger({ stateDir, runsDir, tirionCostCsv });
  if (!written) {
    console.log('No ledger yet: run `tsx src/cli.ts night` first.');
    return;
  }
  const { counts } = written.model;
  const [html, md, gazette] = [written.html, written.md, written.gazette].map((path) => relative(process.cwd(), path));
  console.log(`Wrote ${html}, ${md} and ${gazette}: ${counts.lit} of ${written.model.total} lit, ${counts.held} held`);
}

async function main(): Promise<void> {
  const { values, positionals } = parse();
  const [command] = positionals;
  if (command === 'trace-check') {
    // Stand-in keys and a local receiver only: the .env's keys are not read, and nothing goes to Future AGI.
    console.log(describeTraceCheck(await runTraceCheck()));
    return;
  }
  loadEnv({ quiet: true });
  if (command === 'night') {
    await night(values);
  } else if (command === 'status') {
    status(values['state-dir']);
  } else if (command === 'ledger') {
    await ledger(values['state-dir'], values['runs-dir'], values.config);
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
