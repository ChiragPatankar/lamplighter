import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execCommand } from './exec.ts';
import { toTsPath } from './git.ts';
import { type LearnedLesson, LessonBook, LESSONS_FILE } from './lessons.ts';
import { EVENTS_FILE, type NightLog } from './log.ts';
import { isGitRepo } from './paths.ts';
import { buildReport, countLines, parseEvents, type RepoIdentity, repoIdentity, type ReportInputs, type ReportModel } from './report.ts';
import { renderHtml } from './render-html.ts';
import { renderMarkdown } from './render-md.ts';
import { type Ledger, loadLedger } from './state.ts';

export const LEDGER_HTML = 'morning-ledger.html';
export const LEDGER_MD = 'morning-ledger.md';

export interface MorningLedgerOptions {
  stateDir: string;
  runsDir: string;
  now?: Date;
  /** Times are shown at this UTC offset, in minutes; defaults to this machine's. */
  utcOffsetMinutes?: number;
}

export interface WrittenLedger {
  html: string;
  md: string;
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

function readEvents(runsDir: string): string {
  const path = join(runsDir, EVENTS_FILE);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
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

/** Everything the report needs, read from the state dir, the runs dir and the target repo. */
export async function loadReportInputs(ledger: Ledger, stateDir: string, runsDir: string, now: Date): Promise<ReportInputs> {
  const lines = Object.fromEntries(ledger.files.map((file) => [file.path, fileLines(ledger.run.targetRepo, file.path)]));
  const repo = await loadRepoIdentity(ledger.run.targetRepo);
  return { ledger, events: parseEvents(readEvents(runsDir)), lessons: await readLessons(stateDir), lines, now, repo };
}

/** Atomic write, so a page being served is never half written. */
function writeAtomic(path: string, contents: string): void {
  writeFileSync(`${path}.tmp`, contents);
  renameSync(`${path}.tmp`, path);
}

/** Writes morning-ledger.html and morning-ledger.md to the runs dir; undefined when there is no ledger yet. */
export async function writeMorningLedger({ stateDir, runsDir, now = new Date(), utcOffsetMinutes }: MorningLedgerOptions): Promise<WrittenLedger | undefined> {
  const ledger = loadLedger(stateDir);
  if (!ledger) {
    return undefined;
  }
  const model = buildReport(await loadReportInputs(ledger, stateDir, runsDir, now));
  const offset = utcOffsetMinutes ?? -now.getTimezoneOffset();
  mkdirSync(runsDir, { recursive: true });
  const html = join(runsDir, LEDGER_HTML);
  const md = join(runsDir, LEDGER_MD);
  writeAtomic(html, renderHtml(model, { utcOffsetMinutes: offset }));
  writeAtomic(md, renderMarkdown(model, { utcOffsetMinutes: offset }));
  return { html, md, model };
}

export interface RefreshOptions {
  stateDir: string;
  runsDir?: string;
  log: NightLog;
  clock: () => Date;
}

/** Rewrites the Morning Ledger. Never throws: a report that cannot be written must not stop the shift. */
export async function refreshMorningLedger({ stateDir, runsDir, log, clock }: RefreshOptions): Promise<void> {
  if (!runsDir) {
    return;
  }
  try {
    await writeMorningLedger({ stateDir, runsDir, now: clock() });
  } catch (error) {
    log.line('nightclerk', `could not write the Morning Ledger: ${error instanceof Error ? error.message : String(error)}`);
  }
}
