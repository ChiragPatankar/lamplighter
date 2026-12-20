import { mkdirSync } from 'node:fs';
import { resolveInside } from './paths.ts';

/** Omega's trace of the night, in the state dir unless OMEGA_TRACE_FILE names another file. */
export const TRACE_FILE = 'omega-trace.json';
export const CHECKPOINT_EVENT = 'workflow.checkpointed';

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

/** The trace file Omega writes to: OMEGA_TRACE_FILE when set, else the state dir's. */
export function traceFile(stateDir: string, env: Readonly<Env> = process.env): string {
  const configured = env.OMEGA_TRACE_FILE;
  return isSet(configured) ? configured : resolveInside(stateDir, TRACE_FILE, 'trace file');
}

/**
 * Points Omega's default trace sink at the state dir's trace file unless OMEGA_TRACE_FILE is already set. Call it
 * before any Omega runtime is created: the runtime picks its sink when it is built.
 */
export function defaultTraceFile(stateDir: string, env: Env = process.env): string {
  mkdirSync(stateDir, { recursive: true });
  const file = traceFile(stateDir, env);
  env.OMEGA_TRACE_FILE = file;
  return file;
}

/** Whether Omega also sends its traces to Future AGI: it does when both keys are set. The keys are never read out. */
export function futureAgiTracing(env: Readonly<Env> = process.env): boolean {
  return isSet(env.FI_API_KEY) && isSet(env.FI_SECRET_KEY);
}

function eventKind(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const kind = (value as Record<string, unknown>).kind;
  return typeof kind === 'string' ? kind : undefined;
}

function parseLine(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed.endsWith(',') ? trimmed.slice(0, -1) : trimmed);
  } catch {
    return undefined;
  }
}

/** The trace file's events, one per line; a line cut short by a write in progress is skipped. */
function traceEvents(text: string): unknown[] {
  try {
    const whole: unknown = JSON.parse(text);
    if (Array.isArray(whole)) {
      return whole;
    }
  } catch {
    // Being written, or cut short by a crash: read it line by line.
  }
  return text.split('\n').map(parseLine);
}

/** How many trace events the file holds, and how many of them are workflow checkpoints. */
export function countTraceEvents(text: string): { events: number; checkpoints: number } {
  const kinds = traceEvents(text)
    .map(eventKind)
    .filter((kind) => kind !== undefined);
  return { events: kinds.length, checkpoints: kinds.filter((kind) => kind === CHECKPOINT_EVENT).length };
}
