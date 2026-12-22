import { basename } from 'node:path';
import { errorMessage } from './agent.ts';
import { type BriefingWriter, composeBriefing, deleteBriefing, saveBriefing } from './briefing.ts';
import type { LamplighterConfig } from './config.ts';
import { type Crew, DEFAULT_EFFORT, DEFAULT_MODEL, type RecordResult } from './crew.ts';
import { combinedOutput, type Exec, excerpt, execCommand } from './exec.ts';
import { push } from './git.ts';
import { sweepStaleTirion } from './lamplighter.ts';
import type { CrewLessons } from './lessons.ts';
import { type NightLog, withoutLocalPaths } from './log.ts';
import { askTirionCostReport, buildMorningModel, loadRepoIdentity, refreshMorningLedger } from './morning.ts';
import { postMorningReport } from './morning-post.ts';
import { localPaths } from './paths.ts';
import { createSonarClient, type SonarClient } from './sonar.ts';
import { createLedger, type Ledger, type LedgerFile, loadLedger, nextFile, saveLedger, type StatusCounts, summarize } from './state.ts';
import { surveyRepo } from './surveyor.ts';
import { futureAgiTracing } from './traces.ts';
import { SonarWatch } from './watch.ts';
import { deleteCheckpoint, loadCheckpoint, resumeFile, runFile } from './workflow.ts';

export interface NightOptions {
  config: LamplighterConfig;
  stateDir: string;
  /** Where the Morning Ledger is written after every file and at the end of the shift. */
  runsDir?: string;
  log: NightLog;
  /** Stop starting new files after this many were processed this shift. */
  maxFiles?: number;
  /** Stop starting new files after this many hours. */
  hours?: number;
  /** Wait between files, in seconds. */
  paceSeconds?: number;
  model?: string;
  effort?: string;
  /**
   * Push the target repo: in batches to the work branch for the SonarQube Watch when it is on (the main branch moves
   * only once SonarQube passes them), else after every lit file with a plain `git push` (ungated).
   */
  push?: boolean;
  /** How the SonarQube Watch asks SonarQube; defaults to SonarQube's Web API with SONAR_TOKEN when set. */
  sonar?: SonarClient;
  /** Where the crew keeps and finds its lessons; without them it does not learn. */
  lessons?: CrewLessons;
  /**
   * Who writes the dawn briefing; without a writer, it is written from the night's numbers alone. `model` names the
   * Night Clerk's model in the log (e.g. "ollama:qwen3:8b"), so the Gazette's receipt can tell a local one.
   */
  briefing?: { writer: BriefingWriter; timeoutMs?: number; model?: string };
  exec?: Exec;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export type StopReason = 'all files done' | 'max files reached' | 'hours up';

export interface NightSummary {
  processed: number;
  stopReason: StopReason;
  counts: StatusCounts;
}

export const FIRST_BREAK_MINUTES = 10;
export const LONGEST_BREAK_MINUTES = 60;

/** Each break after another provider limit is twice as long, up to an hour. */
export function nextBreakMinutes(minutes: number): number {
  return Math.min(LONGEST_BREAK_MINUTES, minutes * 2);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type LedgerSetup = Required<Pick<NightOptions, 'config' | 'stateDir' | 'log' | 'clock'>> & { repoName: string };

/** Loads the ledger, or plans the night with the Surveyor when there is none. */
function prepareLedger({ config, stateDir, log, clock, repoName }: LedgerSetup): Ledger {
  const existing = loadLedger(stateDir);
  if (existing) {
    existing.run.resumedCount += 1;
    saveLedger(stateDir, existing);
    log.line('crew', `resuming run ${existing.run.id} (resume #${existing.run.resumedCount})`);
    log.event('crew', 'resume', { runId: existing.run.id, resumedCount: existing.run.resumedCount, counts: summarize(existing) });
    return existing;
  }
  const survey = surveyRepo(config.repo, { include: config.include, exclude: config.exclude });
  const ledger = createLedger({ targetRepo: config.repo, files: survey.files.map((file) => file.path), now: clock() });
  saveLedger(stateDir, ledger);
  log.line('surveyor', `planned ${survey.files.length} files in ${repoName}`);
  log.event('surveyor', 'plan', { runId: ledger.run.id, fileCount: survey.files.length, cycleBreaks: survey.cycleBreaks });
  return ledger;
}

function position(ledger: Ledger, file: LedgerFile): number {
  return ledger.files.indexOf(file) + 1;
}

export function formatProgress(ledger: Ledger, file: LedgerFile): string {
  const counts = summarize(ledger);
  return `file ${position(ledger, file)}/${ledger.files.length} · ${counts.lit} lit · ${counts.held} held`;
}

function formatHeader(ledger: Ledger): string {
  const counts = summarize(ledger);
  const next = nextFile(ledger);
  const fresh = ledger.files.every((file) => file.status === 'pending' && file.attempts === 0);
  const where = next ? `${fresh ? 'starting' : 'resuming'} at file ${position(ledger, next)}` : 'nothing left to light';
  return `shift started: ${ledger.files.length} planned, ${counts.lit} lit, ${counts.held} held, ${where}`;
}

function formatFooter(summary: NightSummary, total: number): string {
  const { counts } = summary;
  return (
    `shift ended (${summary.stopReason}): ${summary.processed} files this shift; ` +
    `${total} planned, ${counts.lit} lit, ${counts.held} held, ${counts.deferred} deferred, ${counts.pending} pending`
  );
}

/** A file left in progress by a crash resumes from its checkpoint, or reruns from the start without one. */
async function processFile(crew: Crew, file: LedgerFile): Promise<RecordResult> {
  if (file.status !== 'in_progress') {
    deleteCheckpoint(crew.stateDir);
    return runFile(crew, file.path);
  }
  const saved = loadCheckpoint(crew.stateDir);
  if (saved?.path === file.path && saved.checkpoint.phase !== 'finished') {
    return resumeFile(crew, saved);
  }
  crew.log.line('crew', `rerunning ${file.path} from the start (no usable checkpoint)`);
  return runFile(crew, file.path);
}

async function pushTarget(crew: Crew): Promise<void> {
  const result = await push(crew.exec, crew.config.repo);
  if (result.exitCode === 0) {
    crew.log.line('crew', 'pushed the target repo');
  } else {
    crew.log.line('crew', `push failed, continuing: ${excerpt(combinedOutput(result), 200)}`);
  }
}

function shiftLimit(maxFiles: number | undefined, processed: number, remainingMs: number): StopReason | undefined {
  if (maxFiles !== undefined && processed >= maxFiles) {
    return 'max files reached';
  }
  return remainingMs <= 0 ? 'hours up' : undefined;
}

/** The SonarQube Watch, when it is on: it needs pushes, since SonarQube analyzes what reaches GitHub. */
function createWatch(crew: Crew, options: NightOptions, sleep: (ms: number) => Promise<void>): SonarWatch | undefined {
  const { sonar } = crew.config;
  if (!sonar.enabled) {
    return undefined;
  }
  if (!options.push) {
    crew.log.line('sonar', 'SonarQube Watch is off: it needs --push');
    return undefined;
  }
  const client = options.sonar ?? createSonarClient({ ...sonar, token: process.env.SONAR_TOKEN });
  crew.log.line(
    'sonar',
    `watching ${sonar.projectKey}: pushing every ${sonar.batchSize} lit files to ${sonar.workBranch}; ${sonar.branch} moves only once SonarQube passes them`,
  );
  return new SonarWatch(crew, client, { sleep });
}

/** Pushes a lit file when asked to (in batches when the Watch is on), then keeps the pace before the next file. */
async function afterFile(
  crew: Crew,
  result: RecordResult,
  options: NightOptions,
  sleep: (ms: number) => Promise<void>,
  watch: SonarWatch | undefined,
): Promise<void> {
  if (watch) {
    await watch.afterFile(result);
  } else if (result.status === 'lit' && options.push) {
    await pushTarget(crew);
  }
  const paceSeconds = options.paceSeconds ?? 0;
  if (paceSeconds > 0 && nextFile(crew.ledger)) {
    await sleep(paceSeconds * 1000);
  }
}

/** Records where Omega's traces go, without the keys or any absolute path. */
function logTracing(log: NightLog): void {
  const file = process.env.OMEGA_TRACE_FILE;
  const futureAgi = futureAgiTracing();
  const where = file ? `written to ${basename(file)}` : 'kept in memory only';
  log.line('crew', `Omega traces ${where}; Future AGI tracing ${futureAgi ? 'on' : 'off'}`);
  log.event('crew', 'tracing', { file: file !== undefined && file !== '', futureAgi });
}

/** The Night Clerk's model, named in the log: a model name, never a key. */
function logClerk(log: NightLog, model: string | undefined): void {
  if (model) {
    log.event('nightclerk', 'clerk', { model });
  }
}

/** Tirion's model, named in the log, so the reports can name the subscription plan that covered Tirion's cost. */
function logTirion(log: NightLog, model: string): void {
  log.event('lamplighter', 'tirion', { model });
}

/** The morning report on the night's pull request, from the night as the Morning Ledger has it. Never throws. */
async function postMorning(crew: Crew, processed: number, tirionCostCsv: string | undefined): Promise<void> {
  try {
    const model = await buildMorningModel(crew.stateDir, crew.runsDir, crew.clock(), tirionCostCsv);
    await postMorningReport(crew, model, { processed });
  } catch (error) {
    crew.log.line('nightclerk', `could not post the morning report, carrying on: ${errorMessage(error)}`);
  }
}

/** The Night Clerk's morning note, from the night as the Morning Ledger has it. Never throws. */
async function writeDawnBriefing(crew: Crew, options: NightOptions, tirionCostCsv: string | undefined): Promise<void> {
  try {
    const model = await buildMorningModel(crew.stateDir, crew.runsDir, crew.clock(), tirionCostCsv);
    if (!model) {
      return;
    }
    const briefing = await composeBriefing(model, { ...options.briefing, now: crew.clock() });
    saveBriefing(crew.stateDir, briefing);
    const how = briefing.source === 'agent' ? '' : ` from the night's numbers (${briefing.rejected ?? 'no reason given'})`;
    crew.log.line('nightclerk', `wrote the dawn briefing${how}`);
    crew.log.event('nightclerk', 'briefing', { source: briefing.source, rejected: briefing.rejected });
  } catch (error) {
    crew.log.line('nightclerk', `could not write the dawn briefing: ${errorMessage(error)}`);
  }
}

/** Runs the crew over the ledger until every file is done or a shift limit is reached. */
export async function runNight(options: NightOptions): Promise<NightSummary> {
  const clock = options.clock ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const { config, stateDir } = options;
  const identity = await loadRepoIdentity(config.repo);
  const places = localPaths({ repo: config.repo, repoName: identity.name, stateDir, runsDir: options.runsDir });
  const log = withoutLocalPaths(options.log, places);
  const ledger = prepareLedger({ config, stateDir, log, clock, repoName: identity.name });
  // The last shift's morning note does not describe this one.
  deleteBriefing(stateDir);
  const crew: Crew = {
    config,
    ledger,
    stateDir,
    runsDir: options.runsDir,
    log,
    exec: options.exec ?? execCommand,
    model: options.model ?? DEFAULT_MODEL,
    effort: options.effort ?? DEFAULT_EFFORT,
    clock,
    lessons: options.lessons,
  };
  const deadline = options.hours === undefined ? Infinity : clock().getTime() + options.hours * HOUR_MS;
  const remainingMs = () => deadline - clock().getTime();
  log.line('crew', formatHeader(ledger));
  logTracing(log);
  logClerk(log, options.briefing?.model);
  logTirion(log, crew.model);
  await sweepStaleTirion(crew);
  const watch = createWatch(crew, options, sleep);

  let processed = 0;
  let breakMinutes = FIRST_BREAK_MINUTES;
  let stopReason: StopReason = 'all files done';
  for (let file = nextFile(ledger); file; file = nextFile(ledger)) {
    const limit = shiftLimit(options.maxFiles, processed, remainingMs());
    if (limit) {
      stopReason = limit;
      break;
    }
    // A file cut short by a crash keeps its work in the tree, which a fix job would reset: it goes first.
    if (watch && file.status !== 'in_progress') {
      await watch.betweenFiles(remainingMs());
    }
    const result = await processFile(crew, file);
    if (result.status === 'deferred') {
      log.line('crew', `provider limit reached, taking a ${breakMinutes} minute break`);
      log.event('crew', 'break', { minutes: breakMinutes, path: file.path });
      await sleep(Math.max(0, Math.min(breakMinutes * MINUTE_MS, remainingMs())));
      breakMinutes = nextBreakMinutes(breakMinutes);
      continue;
    }
    processed += 1;
    breakMinutes = FIRST_BREAK_MINUTES;
    log.line('crew', formatProgress(ledger, file));
    await afterFile(crew, result, options, sleep, watch);
  }
  await watch?.endOfNight(remainingMs);

  const summary: NightSummary = { processed, stopReason, counts: summarize(ledger) };
  log.line('crew', formatFooter(summary, ledger.files.length));
  log.event('crew', 'shift_end', { ...summary });
  // Asked once, for the final report only: the briefing, the Morning Ledger and the pull request share its figure.
  const tirionCostCsv = await askTirionCostReport({
    exec: crew.exec,
    tirionBin: config.tirionBin,
    repo: config.repo,
    runsDir: crew.runsDir,
    log,
  });
  await writeDawnBriefing(crew, options, tirionCostCsv);
  await refreshMorningLedger({ ...crew, tirionCostCsv });
  // Last, so a slow or failing gh never holds up the briefing or the Morning Ledger.
  if (watch) {
    await postMorning(crew, processed, tirionCostCsv);
  }
  return summary;
}
