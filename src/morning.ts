import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { loadBriefing } from './briefing.ts';
import { type Exec, execCommand } from './exec.ts';
import { toTsPath } from './git.ts';
import { identityEnv } from './lamplighter.ts';
import { type LearnedLesson, LessonBook, LESSONS_FILE } from './lessons.ts';
import { EVENTS_FILE, type NightLog } from './log.ts';
import { PATCHES_DIR, patchPath } from './patches.ts';
import { isGitRepo, localPaths, pathScrubber } from './paths.ts';
import {
  buildReport,
  countLines,
  GAZETTE_FILE,
  type HeldPatch,
  needsTirionCostReport,
  type OmegaTraces,
  parseEvents,
  type RepoIdentity,
  repoIdentity,
  type ReportInputs,
  type ReportModel,
  TIRION_COST_REPORT_ARGS,
} from './report.ts';
import { renderGazette } from './render-gazette.ts';
import { renderHtml } from './render-html.ts';
import { renderMarkdown } from './render-md.ts';
import { type Ledger, loadLedger } from './state.ts';
import { countTraceEvents, futureAgiTracing, traceFile } from './traces.ts';

export const LEDGER_HTML = 'morning-ledger.html';
export const LEDGER_MD = 'morning-ledger.md';
export const GAZETTE_HTML = GAZETTE_FILE;

export interface MorningLedgerOptions {
  stateDir: string;
  runsDir: string;
  now?: Date;
  /** Times are shown at this UTC offset, in minutes; defaults to this machine's. */
  utcOffsetMinutes?: number;
  /** Tirion's hourly cost report, from askTirionCostReport, for the final report; absent in the refresh after a file. */
  tirionCostCsv?: string;
}

export interface WrittenLedger {
  html: string;
  md: string;
  /** The Lamplighter Gazette, written next to the ledger. */
  gazette: string;
  model: ReportModel;
}

/** The file's size in lines: the .ts file once migrated, else the .js; 0 when neither can be read. */
export function fileLines(repo: string, path: string): number {
  for (const candidate of [toTsPath(path), path]) {
    try {
      return countLines(readFileSync(join(repo, candidate), 'utf8'));
    } catch {
      // Not there (yet, or any more): try the other name.
    }
  }
  return 0;
}

function readEvents(runsDir: string | undefined): string {
  if (!runsDir) {
    return '';
  }
  const path = join(runsDir, EVENTS_FILE);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** The patch's path from the target repo, with forward slashes; from the runs dir when no relative path exists. */
function applyPath(targetRepo: string, file: string, name: string): string {
  const fromRepo = relative(targetRepo, file);
  return fromRepo === '' || isAbsolute(fromRepo) ? `${PATCHES_DIR}/${name}` : fromRepo.split(sep).join('/');
}

/** One kept attempt; undefined when its file is gone, or its name would reach outside the patches folder. */
function readPatch(targetRepo: string, runsDir: string, name: string): HeldPatch | undefined {
  let file: string;
  try {
    file = patchPath(runsDir, name);
  } catch {
    return undefined;
  }
  const diff = readIfThere(file);
  if (diff === undefined) {
    return undefined;
  }
  const href = `${PATCHES_DIR}/${encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29')}`;
  return { file: name, href, applyPath: applyPath(targetRepo, file, name), diff };
}

/** The kept last attempts of the held files, read from the runs dir. */
export function readPatches(ledger: Ledger, runsDir: string | undefined): Record<string, HeldPatch> {
  const patches: Record<string, HeldPatch> = {};
  for (const { path, status, patch: name } of ledger.files) {
    const patch = runsDir && status === 'held' && name ? readPatch(ledger.run.targetRepo, runsDir, name) : undefined;
    if (patch) {
      patches[path] = patch;
    }
  }
  return patches;
}

/** What Omega's trace file holds, and whether Future AGI tracing is on now (the night's own record wins). */
function readOmegaTraces(stateDir: string): OmegaTraces {
  const text = readIfThere(traceFile(stateDir));
  const futureAgi = futureAgiTracing();
  return text === undefined ? { recorded: false, events: 0, checkpoints: 0, futureAgi } : { recorded: true, ...countTraceEvents(text), futureAgi };
}

async function readLessons(stateDir: string): Promise<LearnedLesson[]> {
  const path = join(stateDir, LESSONS_FILE);
  return existsSync(path) ? new LessonBook(path).list() : [];
}

/**
 * The repo's origin remote URL; undefined when there is none or git cannot say. The repo comes from the ledger on
 * disk, so git only runs there when it really is a git repository.
 */
async function originUrl(repo: string): Promise<string | undefined> {
  if (!isGitRepo(repo)) {
    return undefined;
  }
  try {
    const result = await execCommand('git', ['remote', 'get-url', 'origin'], repo, { timeoutMs: 10_000 });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** How the report names the target repo: "owner/name" from its origin remote, else its folder's name. */
export async function loadRepoIdentity(targetRepo: string, cwd = process.cwd()): Promise<RepoIdentity> {
  return repoIdentity(targetRepo, await originUrl(targetRepo), cwd);
}

export const TIRION_COST_REPORT_TIMEOUT_MS = 60_000;

/** What `tirion savings` gets: the user identity and where its data and programs are, never an API key. */
export function costReportEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env = identityEnv(source);
  for (const key of ['HOME', 'PATH', 'TMPDIR']) {
    const value = source[key];
    if (value) {
      env[key] = value;
    }
  }
  return env;
}

export interface CostReportOptions {
  exec: Exec;
  /** The configured Tirion binary. */
  tirionBin: string;
  /** The target repo's folder: Tirion reports on the workspace it runs in. */
  repo: string;
  runsDir: string | undefined;
  log?: NightLog;
}

/**
 * Tirion's hourly cost report of the target repo's workspace, as CSV; asked for only when some Tirion run of the night
 * recorded no cost. Undefined when it is not needed or Tirion cannot give it. Never throws: the report is written anyway.
 */
export async function askTirionCostReport({ exec, tirionBin, repo, runsDir, log }: CostReportOptions): Promise<string | undefined> {
  if (!needsTirionCostReport(parseEvents(readEvents(runsDir)))) {
    return undefined;
  }
  let why: string;
  try {
    const result = await exec(tirionBin, TIRION_COST_REPORT_ARGS, repo, { timeoutMs: TIRION_COST_REPORT_TIMEOUT_MS, env: costReportEnv() });
    if (result.exitCode === 0) {
      return result.stdout;
    }
    // Only the exit code: the night log is published, and Tirion's output may name local paths.
    why = result.timedOut ? 'it timed out' : `exit ${result.exitCode}`;
  } catch {
    why = 'it could not be run';
  }
  log?.line('nightclerk', `could not read Tirion's cost report (${why}); the report says the cost was not recorded`);
  return undefined;
}

/** Everything the report needs, read from the state dir, the runs dir and the target repo. */
export async function loadReportInputs(
  ledger: Ledger,
  stateDir: string,
  runsDir: string | undefined,
  now: Date,
  tirionCostCsv?: string,
): Promise<ReportInputs> {
  const lines = Object.fromEntries(ledger.files.map((file) => [file.path, fileLines(ledger.run.targetRepo, file.path)]));
  const repo = await loadRepoIdentity(ledger.run.targetRepo);
  const briefing = loadBriefing(stateDir, ledger.run.id);
  return {
    ledger,
    events: parseEvents(readEvents(runsDir)),
    lessons: await readLessons(stateDir),
    lines,
    now,
    repo,
    ...(briefing ? { briefing } : {}),
    patches: readPatches(ledger, runsDir),
    omega: readOmegaTraces(stateDir),
    ...(tirionCostCsv === undefined ? {} : { tirionCostCsv }),
  };
}

/**
 * The Morning Ledger's model as it stands; undefined when there is no ledger yet. The pages are published, so every
 * local path the ledger, the lessons or the events kept (a held file's stack trace, say) is scrubbed here, at render
 * time: older ledgers are covered too, and the files on disk stay as they were.
 */
export async function buildMorningModel(
  stateDir: string,
  runsDir: string | undefined,
  now: Date,
  tirionCostCsv?: string,
): Promise<ReportModel | undefined> {
  const ledger = loadLedger(stateDir);
  if (!ledger) {
    return undefined;
  }
  const model = buildReport(await loadReportInputs(ledger, stateDir, runsDir, now, tirionCostCsv));
  const places = localPaths({ repo: ledger.run.targetRepo, repoName: model.repoName, stateDir, runsDir });
  return pathScrubber(places).value(model);
}

/** Atomic write, so a page being served is never half written. */
function writeAtomic(path: string, contents: string): void {
  writeFileSync(`${path}.tmp`, contents);
  renameSync(`${path}.tmp`, path);
}

/** Writes morning-ledger.html, morning-ledger.md and the Gazette to the runs dir; undefined when there is no ledger yet. */
export async function writeMorningLedger({
  stateDir,
  runsDir,
  now = new Date(),
  utcOffsetMinutes,
  tirionCostCsv,
}: MorningLedgerOptions): Promise<WrittenLedger | undefined> {
  const model = await buildMorningModel(stateDir, runsDir, now, tirionCostCsv);
  if (!model) {
    return undefined;
  }
  const offset = utcOffsetMinutes ?? -now.getTimezoneOffset();
  mkdirSync(runsDir, { recursive: true });
  const html = join(runsDir, LEDGER_HTML);
  const md = join(runsDir, LEDGER_MD);
  const gazette = join(runsDir, GAZETTE_HTML);
  writeAtomic(html, renderHtml(model, { utcOffsetMinutes: offset }));
  writeAtomic(md, renderMarkdown(model, { utcOffsetMinutes: offset }));
  writeAtomic(gazette, renderGazette(model, { utcOffsetMinutes: offset }));
  return { html, md, gazette, model };
}

export interface RefreshOptions {
  stateDir: string;
  runsDir?: string;
  log: NightLog;
  clock: () => Date;
  /** Tirion's hourly cost report, for the final report of a shift. */
  tirionCostCsv?: string;
}

/** Rewrites the Morning Ledger. Never throws: a report that cannot be written must not stop the shift. */
export async function refreshMorningLedger({ stateDir, runsDir, log, clock, tirionCostCsv }: RefreshOptions): Promise<void> {
  if (!runsDir) {
    return;
  }
  try {
    await writeMorningLedger({ stateDir, runsDir, now: clock(), tirionCostCsv });
  } catch (error) {
    log.line('nightclerk', `could not write the Morning Ledger: ${error instanceof Error ? error.message : String(error)}`);
  }
}
