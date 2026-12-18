import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_FILE, loadConfig } from './config.ts';
import { DEFAULT_EFFORT, DEFAULT_MODEL } from './crew.ts';
import { execBlocking, sleepBlocking } from './exec.ts';
import { stopTirion } from './lamplighter.ts';
import { createNightLog, type NightLog } from './log.ts';
import { runNight } from './night.ts';
import { loadLedger, summarize } from './state.ts';

const USAGE = `Usage:
  tsx src/cli.ts night [--config ${DEFAULT_CONFIG_FILE}] [--max-files N] [--hours H] [--pace-seconds S]
                       [--model M] [--effort E] [--push] [--no-saboteur] [--state-dir state] [--runs-dir runs]
  tsx src/cli.ts status [--state-dir state]`;

const OPTIONS = {
  config: { type: 'string', default: DEFAULT_CONFIG_FILE },
  'max-files': { type: 'string' },
  hours: { type: 'string' },
  'pace-seconds': { type: 'string', default: '0' },
  model: { type: 'string', default: DEFAULT_MODEL },
  effort: { type: 'string', default: DEFAULT_EFFORT },
  push: { type: 'boolean', default: false },
  saboteur: { type: 'boolean', default: true },
  'state-dir': { type: 'string', default: 'state' },
  'runs-dir': { type: 'string', default: 'runs' },
} as const;

type Values = ReturnType<typeof parse>['values'];

function parse() {
  return parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, allowNegative: true });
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

async function night(values: Values): Promise<void> {
  const config = loadConfig(values.config);
  if (!values.saboteur) {
    config.saboteur = { ...config.saboteur, enabled: false };
  }
  const options = {
    config,
    stateDir: values['state-dir'],
    maxFiles: parseNumber('max-files', values['max-files']),
    hours: parseNumber('hours', values.hours),
    paceSeconds: parseNumber('pace-seconds', values['pace-seconds']),
    model: values.model,
    effort: values.effort,
    push: values.push,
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
}

async function main(): Promise<void> {
  const { values, positionals } = parse();
  const [command] = positionals;
  if (command === 'night') {
    await night(values);
  } else if (command === 'status') {
    status(values['state-dir']);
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
