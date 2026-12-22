import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  LocalSandbox,
  tool,
  type ToolDefinition,
} from '@future-agi/omega-core';
import type { Crew, LamplightResult } from './crew.ts';
import { combinedOutput, type Exec, excerpt } from './exec.ts';
import { resetWorkingTree, toTsPath } from './git.ts';
import { recallLessons } from './lessons.ts';
import { markFile, saveLedger } from './state.ts';
import { isWhitespace, trimEndWhere, trimStartWhere } from './text.ts';

export interface TaskInput {
  path: string;
  typecheck: string;
  test: string;
  /** Why the previous attempt failed the inspection, if there was one. */
  retryReason?: string;
  /** Lessons the crew learned earlier tonight that look relevant to this file. */
  lessons?: readonly string[];
}

export const LESSONS_HEADING = 'Lessons the crew learned earlier tonight (apply them if relevant):';

/** The instructions Tirion gets on standard input for one file. */
export function buildTask({ path, typecheck, test, retryReason, lessons = [] }: TaskInput): string {
  const tsPath = toTsPath(path);
  const lines = [
    `Migrate exactly one file from JavaScript to TypeScript: ${path}.`,
    `1. Run \`git mv ${path} ${tsPath}\`.`,
    '2. Add accurate TypeScript types. Keep the runtime behaviour identical: do not change logic, keep the comments and JSDoc, keep import specifiers ending in .js (the toolchain resolves them to .ts).',
    '3. Edit no other file. Do not convert any other file. Imported JavaScript helpers may be untyped; that is fine.',
    '4. Never use @ts-ignore, @ts-expect-error or @ts-nocheck. Avoid `any` where a real type is reasonable.',
    `5. Check your work: \`${typecheck}\` and \`${test}\` must both pass.`,
    '6. Do not commit. End your reply with one line: DONE, or GIVE_UP: <one-line reason>.',
  ];
  if (retryReason) {
    lines.push(`A previous attempt failed the inspection with: ${retryReason}. Fix that.`);
  }
  if (lessons.length > 0) {
    lines.push(LESSONS_HEADING, ...lessons.map((lesson) => `- ${lesson}`));
  }
  return lines.join('\n');
}

export const TIRION_PROMPT = 'Do the migration task given on standard input.';

/** Tags Tirion's command line with the run, so a Tirion orphaned by a killed night can be found: `[lamplighter:<runId>]`. */
export function tirionMarker(runId: string): string {
  return `[lamplighter:${runId}]`;
}

export interface TirionArgsOptions {
  runId: string;
  timeoutSeconds: number;
  model: string;
  effort: string;
  /** The one-line prompt; the task itself comes on standard input. */
  prompt?: string;
}

export function tirionArgs(options: TirionArgsOptions): string[] {
  return [
    '--prompt',
    `${tirionMarker(options.runId)} ${options.prompt ?? TIRION_PROMPT}`,
    '--format',
    'result-json',
    '--timeout',
    String(options.timeoutSeconds),
    '--build-base-model',
    options.model,
    '--reasoning-effort',
    options.effort,
  ];
}

/** Tirion's documented exit code for "provider unreachable after retrying". */
export const EXIT_PROVIDER_UNAVAILABLE = 75;

const PROVIDER_TROUBLE =
  /rate[ _-]?limit|usage limit|quota|overloaded|provider (?:is )?unavailable|too many requests|\b429\b|credit balance|claude plan is unavailable|no provider is configured/i;

/**
 * The user identity Tirion needs to sign in with a Claude plan (its credentials live in the macOS keychain).
 * Only these are passed: the sandbox keeps `inheritEnv: false` so API keys and tokens never reach Tirion.
 */
export const IDENTITY_ENV_KEYS = ['USER', 'LOGNAME', 'SHELL'] as const;

export function identityEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of IDENTITY_ENV_KEYS) {
    const value = source[key];
    if (value) {
      env[key] = value;
    }
  }
  return env;
}

export interface TirionRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

interface TirionReport {
  outcome?: { status?: string };
  final_text?: string;
  usage?: Record<string, unknown>;
}

function parseReport(stdout: string): TirionReport | undefined {
  const candidates = [stdout.trim(), ...stdout.trim().split('\n').reverse()];
  for (const candidate of candidates) {
    if (candidate.startsWith('{')) {
      try {
        return JSON.parse(candidate) as TirionReport;
      } catch {
        // not this one; try the next candidate
      }
    }
  }
  return undefined;
}

function countTokens(usage: Record<string, unknown> | undefined): number | undefined {
  if (!usage) {
    return undefined;
  }
  const session = usage.session as Record<string, unknown> | undefined;
  if (session && typeof session.input_tokens === 'number' && typeof session.output_tokens === 'number') {
    return session.input_tokens + session.output_tokens;
  }
  if (typeof usage.total_tokens === 'number') {
    return usage.total_tokens;
  }
  const parts = [usage.input_tokens, usage.output_tokens].filter((value): value is number => typeof value === 'number');
  return parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : undefined;
}

/** What one Tirion run cost, as Tirion estimated it at API list prices; absent fields were not reported. */
export interface RunCost {
  /** Tirion's estimate at API list prices, in millionths of a dollar. */
  costUsdMicros?: number;
  /** The part of it a subscription plan covered, in millionths of a dollar. */
  coveredUsdMicros?: number;
}

function finiteNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The cost fields of `usage.turn`, or of `usage.session` when the turn has none; every field is optional. */
function readCost(usage: Record<string, unknown> | undefined): RunCost {
  for (const scope of ['turn', 'session']) {
    const record = usage?.[scope];
    if (typeof record !== 'object' || record === null) {
      continue;
    }
    const fields = record as Record<string, unknown>;
    const cost = finiteNumber(fields, 'estimated_usd_micros');
    if (cost !== undefined) {
      const covered = finiteNumber(fields, 'subscription_covered_usd_micros');
      return { costUsdMicros: cost, ...(covered === undefined ? {} : { coveredUsdMicros: covered }) };
    }
  }
  return {};
}

/** What a Tirion run cost, from its result-json; empty when Tirion reported no cost. */
export function tirionRunCost(run: Pick<TirionRun, 'stdout'>): RunCost {
  return readCost(parseReport(run.stdout)?.usage);
}

/** Only the cost fields of a result, for carrying them over to another. */
export function pickCost({ costUsdMicros, coveredUsdMicros }: RunCost): RunCost {
  return { ...(costUsdMicros === undefined ? {} : { costUsdMicros }), ...(coveredUsdMicros === undefined ? {} : { coveredUsdMicros }) };
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return lines.at(-1)?.trim() ?? '';
}

/** Strips markdown emphasis, backticks and trailing punctuation: "**DONE**", "`Done.`" become "DONE", "Done". */
function normalizeVerdict(line: string): string {
  const leading = trimStartWhere(line, (char) => '*_`~'.includes(char) || isWhitespace(char));
  return trimEndWhere(leading, (char) => '*_`~.!?,;:'.includes(char) || isWhitespace(char));
}

type Verdict = Omit<LamplightResult, 'durationMs' | 'tokens' | 'costUsdMicros' | 'coveredUsdMicros'>;

function verdictOf(run: TirionRun, report: TirionReport | undefined): Verdict {
  const finalText = report?.final_text ?? '';
  const verdict = normalizeVerdict(lastLine(finalText));
  if (run.exitCode === EXIT_PROVIDER_UNAVAILABLE) {
    return { outcome: 'provider_unavailable', reason: 'provider unreachable (exit 75)' };
  }
  if (run.exitCode === 0 && verdict.toUpperCase() === 'DONE') {
    return { outcome: 'done' };
  }
  // The reason starts at its first non-space character, so the spaces before it are matched only one way.
  const giveUp = /^GIVE[_ ]?UP[*_`]*(?::\s*(\S.*)?)?$/i.exec(verdict);
  if (giveUp) {
    return { outcome: 'gave_up', reason: giveUp[1]?.trim() || 'no reason given' };
  }
  const trouble = `${run.stderr}\n${finalText}`.match(PROVIDER_TROUBLE);
  if (trouble) {
    return { outcome: 'provider_unavailable', reason: `provider trouble: ${trouble[0]}` };
  }
  // Finished cleanly without a verdict line: the Inspector checks the work either way.
  if (run.exitCode === 0 && report?.outcome?.status === 'completed') {
    return { outcome: 'done' };
  }
  if (run.timedOut) {
    return { outcome: 'error', reason: 'Tirion timed out' };
  }
  const status = report?.outcome?.status ?? 'no result';
  const detail = excerpt(run.stderr || finalText, 300);
  return { outcome: 'error', reason: `Tirion ended with ${status} (exit ${run.exitCode})${detail ? `: ${detail}` : ''}` };
}

/** Turns Tirion's result-json output into the Lamplighter's report. */
export function parseTirionRun(run: TirionRun, durationMs: number): LamplightResult {
  const report = parseReport(run.stdout);
  const tokens = countTokens(report?.usage);
  return { ...verdictOf(run, report), ...(tokens === undefined ? {} : { tokens }), ...readCost(report?.usage), durationMs };
}

/** Grace beyond Tirion's own --timeout before the runner kills it. */
const KILL_GRACE_MS = 60_000;

export interface StopOptions {
  /** How long a stopped Tirion gets to exit after SIGTERM before it is sent SIGKILL. */
  graceMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const STOP_GRACE_MS = 5_000;
const STOP_POLL_MS = 100;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function escapeRegex(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/** Pids of running processes whose command line carries the run's marker (pgrep exits 1 when there are none). */
async function findTirion(exec: Exec, runId: string): Promise<number[]> {
  const result = await exec('pgrep', ['-f', escapeRegex(tirionMarker(runId))], '/');
  if (result.exitCode === 1) {
    return [];
  }
  if (result.exitCode !== 0) {
    throw new Error(`pgrep failed (exit ${result.exitCode}): ${excerpt(combinedOutput(result), 200)}`);
  }
  return result.stdout
    .split(/\s+/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

/** Stops every Tirion of this run: SIGTERM, up to `graceMs` to exit, then SIGKILL. Returns the pids it found. */
export async function stopTirion(exec: Exec, runId: string, options: StopOptions = {}): Promise<number[]> {
  const { graceMs = STOP_GRACE_MS, pollMs = STOP_POLL_MS, sleep = defaultSleep } = options;
  const pids = await findTirion(exec, runId);
  if (pids.length === 0) {
    return [];
  }
  await exec('kill', ['-TERM', ...pids.map(String)], '/');
  let survivors = pids;
  for (let waited = 0; waited < graceMs && survivors.length > 0; waited += pollMs) {
    await sleep(pollMs);
    const running = await findTirion(exec, runId);
    survivors = survivors.filter((pid) => running.includes(pid));
  }
  if (survivors.length > 0) {
    await exec('kill', ['-KILL', ...survivors.map(String)], '/');
  }
  return pids;
}

/**
 * Stops a Tirion an earlier shift of this run left behind: killing the night does not reach Tirion,
 * which runs in its own session, and two writers on one working tree are unsafe.
 */
export async function sweepStaleTirion(crew: Crew, options: StopOptions = {}): Promise<void> {
  let stopped: number[];
  try {
    stopped = await stopTirion(crew.exec, crew.ledger.run.id, options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    crew.log.line('lamplighter', `could not look for a leftover Tirion: ${reason}`);
    return;
  }
  for (const pid of stopped) {
    crew.log.line('lamplighter', `stopped a leftover Tirion from an earlier shift (pid ${pid})`);
    crew.log.event('lamplighter', 'stale_tirion_stopped', { pid });
  }
}

export interface TirionTask {
  /** The full instructions, given on standard input. */
  task: string;
  prompt: string;
  /** The crew member running Tirion, e.g. "lamplighter" or "saboteur". */
  agentId: string;
}

/**
 * Runs Tirion headless in the target repo, tagged with the run's marker. Only the user identity reaches it:
 * the sandbox keeps `inheritEnv: false`. Call sweepStaleTirion first, so two Tirions never share the tree.
 */
export async function runTirion(crew: Crew, { task, prompt, agentId }: TirionTask): Promise<TirionRun> {
  const { config } = crew;
  const profile = createShellSubagentProfile({
    id: 'tirion',
    name: 'Tirion',
    command: config.tirionBin,
    args: tirionArgs({ runId: crew.ledger.run.id, timeoutSeconds: config.timeoutSeconds, model: crew.model, effort: crew.effort, prompt }),
    timeoutMs: config.timeoutSeconds * 1000 + KILL_GRACE_MS,
    env: identityEnv(),
  });
  const sandbox = new LocalSandbox({ mode: 'local', root: config.repo, inheritEnv: false });
  return new CommandSubagentRunner().run({ task, profile, sandbox, parent: { agentId } });
}

/** One attempt at one file: stop any leftover Tirion, reset the tree (so a re-run after a crash starts clean), then run Tirion. */
export async function lamplight(crew: Crew, path: string): Promise<LamplightResult> {
  const { config, log } = crew;
  const startedAt = Date.now();
  // Before the reset, so the reset cannot race a live writer.
  await sweepStaleTirion(crew);
  await resetWorkingTree(crew.exec, config.repo, config.include);

  const file = crew.ledger.files.find((candidate) => candidate.path === path);
  const lessons = await recallLessons(crew, path);
  if (crew.lessons) {
    markFile(crew.ledger, path, { lessonsUsed: lessons.length });
    saveLedger(crew.stateDir, crew.ledger);
  }
  const task = buildTask({
    path,
    typecheck: config.typecheck,
    test: config.test,
    retryReason: file?.inspectionFailure,
    lessons: lessons.map((lesson) => lesson.text),
  });
  log.line('lamplighter', `lighting ${path} (attempt ${file?.attempts ?? 1})`);

  const run = await runTirion(crew, { task, prompt: TIRION_PROMPT, agentId: 'lamplighter' });

  const result = parseTirionRun(run, Date.now() - startedAt);
  log.line('lamplighter', `${path}: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}`);
  log.event('lamplighter', 'lamplight', { path, ...result });
  return result;
}

/** Errors become an "error" outcome so the workflow always reaches the Night Clerk. */
async function safely(crew: Crew, path: string): Promise<LamplightResult> {
  const startedAt = Date.now();
  try {
    return await lamplight(crew, path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    crew.log.line('lamplighter', `${path}: error (${reason})`);
    return { outcome: 'error', reason, durationMs: Date.now() - startedAt };
  }
}

export function createLamplightTool(crew: Crew): ToolDefinition {
  return tool({
    name: 'lamplight',
    description: 'Migrates one JavaScript file to TypeScript by running Tirion headless.',
    inputSchema: { path: 'string' },
    execute: async ({ path }: { path: string }) => safely(crew, path),
  }) as ToolDefinition;
}
