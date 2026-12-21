import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FileStatus = 'pending' | 'in_progress' | 'lit' | 'held' | 'deferred';

export const FILE_STATUSES: readonly FileStatus[] = ['pending', 'in_progress', 'lit', 'held', 'deferred'];

export interface RunInfo {
  id: string;
  startedAt: string;
  targetRepo: string;
  resumedCount: number;
}

/** What SonarQube says about a migrated file: clean, open findings, findings Tirion fixed, or no analysis in time. */
export type SonarStatus = 'clean' | 'issues' | 'fixed' | 'unanalyzed';

/** One SonarQube finding on a file. */
export interface SonarFinding {
  rule: string;
  severity: string;
  /** Missing for a finding on the whole file. */
  line?: number;
  message: string;
}

/** The SonarQube Watch's record of one file. */
export interface FileSonar {
  status: SonarStatus;
  /** The findings still open at the last analysis. */
  issues: SonarFinding[];
  /** Findings Tirion fixed tonight, as SonarQube reported them before the fix. */
  fixed?: SonarFinding[];
  /** Tirion's fix attempts so far, failed ones included. */
  fixAttempts?: number;
  /** The commit SonarQube analyzed. */
  analyzedRevision?: string;
  checkedAt: string;
}

/**
 * Lit files (and fixes) pushed together to the work branch, waiting for SonarQube's analysis of the pull request;
 * `merged` once the main branch was moved forward to this batch's commit or a later one.
 */
export interface SonarBatch {
  number: number;
  /** The commit pushed. */
  sha: string;
  /** The .ts paths to check once the push is analyzed. */
  paths: string[];
  pushedAt: string;
  status: 'pending' | 'analyzed' | 'unanalyzed' | 'merged';
  analyzedRevision?: string;
  checkedAt?: string;
  /** The pull request whose analysis covered the batch. */
  pullRequest?: number;
  /** That pull request's quality gate, read right after the analysis; undefined when SonarQube could not give it. */
  pullRequestGate?: string;
  /** When the main branch was moved forward over this batch, and to which commit. */
  mergedAt?: string;
  mergedSha?: string;
}

/** The night's pull request from the work branch into the main branch, in origin's GitHub repo. */
export interface SonarPullRequest {
  /** "owner/name" of origin on GitHub. */
  repo: string;
  number: number;
  /** When the Watch opened it, or found it open. */
  openedAt: string;
  /** The quality gate of its newest analysis the Watch read. */
  qualityGate?: { status: string; revision: string; checkedAt: string };
  /** When the main branch reached its head, so GitHub marked it merged: it is never reused. */
  mergedAt?: string;
}

/** A merge decided and saved before its push, so a crash between the push and the next save finishes the same one. */
export interface SonarMerge {
  /** The commit the main branch moves to. */
  sha: string;
  /** The numbers of the batches it covers. */
  batches: number[];
  startedAt: string;
}

/** A fast-forward of the main branch that git refused (someone else moved it): a human has to look. */
export interface SonarMergeRejection {
  sha: string;
  at: string;
  reason: string;
}

/** A commit waiting for the next push: a newly lit file, or a SonarQube fix to re-check. */
export interface SonarQueued {
  /** The ledger path (the .js name). */
  path: string;
  kind: 'lit' | 'fix';
}

/** Findings the Lamplighter hands to Tirion before the next new file. */
export interface SonarFixJob {
  /** The ledger path (the .js name). */
  path: string;
  issues: SonarFinding[];
  /** HEAD when Tirion started, so a restart can tell whether the fix was already committed. */
  startedFromSha?: string;
}

/** The SonarQube Watch's state, saved with the ledger so it survives a restart. */
export interface SonarWatchState {
  batches: SonarBatch[];
  queued: SonarQueued[];
  fixJobs: SonarFixJob[];
  /** The main branch's quality gate. */
  qualityGate?: { status: string; checkedAt: string };
  /** The main branch (the merge target) and the work branch, as the Watch used them. */
  branch?: string;
  workBranch?: string;
  pullRequest?: SonarPullRequest;
  /** A merge under way: saved before the push, cleared once the push's outcome is saved. */
  merging?: SonarMerge;
  /** The last fast-forward of the main branch that was refused; cleared by the next one that goes through. */
  mergeRejected?: SonarMergeRejection;
}

export interface LedgerFile {
  path: string;
  status: FileStatus;
  attempts: number;
  reason?: string;
  /** Why the last attempt failed inspection; the next attempt's task includes it. */
  inspectionFailure?: string;
  /** The Saboteur's verdict on the last attempt that passed inspection. */
  sabotage?: 'survived' | 'broken' | 'unchallenged';
  sabotageReason?: string;
  commit?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  /** How many recalled lessons the last attempt's task carried. */
  lessonsUsed?: number;
  /** The SonarQube Watch's verdict on the lit file. */
  sonar?: FileSonar;
  /** A held file's last attempt, kept as a patch file of this name in the runs dir's patches folder. */
  patch?: string;
}

/**
 * The morning report posted on the night's pull request: saved before gh is asked (`posting`) and after (`posted` or
 * `failed`), so a restart never posts the same shift's report twice.
 */
export interface MorningReportRecord {
  runId: string;
  /** The shift it reports: the run's resumedCount while that shift ran. */
  shift: number;
  pullRequest: { repo: string; number: number };
  state: 'posting' | 'posted' | 'failed';
  startedAt: string;
  finishedAt?: string;
  /** Whether the comment went up, and whether the description was updated. */
  commented?: boolean;
  described?: boolean;
  /** Why gh failed, when it did. */
  reason?: string;
}

export interface Ledger {
  run: RunInfo;
  files: LedgerFile[];
  /** Present once the SonarQube Watch has run. */
  sonar?: SonarWatchState;
  /** The last morning report posted on a pull request. */
  morningReport?: MorningReportRecord;
}

export type FileUpdate = Partial<Omit<LedgerFile, 'path'>>;

export type StatusCounts = Record<FileStatus, number>;

export interface CreateLedgerOptions {
  targetRepo: string;
  files: readonly string[];
  id?: string;
  now?: Date;
}

export const LEDGER_FILE = 'ledger.json';

function ledgerPath(stateDir: string): string {
  return join(stateDir, LEDGER_FILE);
}

export function loadLedger(stateDir: string): Ledger | undefined {
  const path = ledgerPath(stateDir);
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as Ledger;
}

/** Atomic write: a crash mid-write leaves the previous ledger intact. */
export function saveLedger(stateDir: string, ledger: Ledger): void {
  mkdirSync(stateDir, { recursive: true });
  const path = ledgerPath(stateDir);
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(tmpPath, path);
}

export function createLedger({ targetRepo, files, id, now = new Date() }: CreateLedgerOptions): Ledger {
  const startedAt = now.toISOString();
  return {
    run: { id: id ?? `night-${startedAt}`, startedAt, targetRepo, resumedCount: 0 },
    files: files.map((path) => ({ path, status: 'pending', attempts: 0 })),
  };
}

/**
 * The next file to work on. An in_progress file means the last run was
 * killed mid-file, so it is resumed before any pending or deferred file.
 */
export function nextFile(ledger: Ledger): LedgerFile | undefined {
  return (
    ledger.files.find((file) => file.status === 'in_progress') ??
    ledger.files.find((file) => file.status === 'pending' || file.status === 'deferred')
  );
}

export function markFile(ledger: Ledger, path: string, update: FileUpdate): LedgerFile {
  const file = ledger.files.find((candidate) => candidate.path === path);
  if (!file) {
    throw new Error(`File not in ledger: ${path}`);
  }
  Object.assign(file, update);
  return file;
}

/** One hour of the night on the learning curve. */
export interface CurvePoint {
  /** 1 for the first hour after the run started. */
  hour: number;
  /** Files whose last attempt finished in this hour. */
  files: number;
  /** Of those, the files lit on their first attempt. */
  firstAttemptLit: number;
  /** firstAttemptLit / files, from 0 to 1. */
  rate: number;
  /** Recalled lessons the files' last attempts carried. */
  lessonsUsed: number;
}

const HOUR_MS = 3_600_000;
const FINISHED: readonly FileStatus[] = ['lit', 'held', 'pending'];

/**
 * First-attempt success per hour of the night, by when each file's last attempt finished. Hours with no
 * finished file are left out.
 */
export function learningCurve(ledger: Ledger): CurvePoint[] {
  const start = Date.parse(ledger.run.startedAt);
  const hours = new Map<number, CurvePoint>();
  for (const file of ledger.files) {
    if (!file.finishedAt || !FINISHED.includes(file.status)) {
      continue;
    }
    const hour = Math.max(0, Math.floor((Date.parse(file.finishedAt) - start) / HOUR_MS)) + 1;
    const point = hours.get(hour) ?? { hour, files: 0, firstAttemptLit: 0, rate: 0, lessonsUsed: 0 };
    point.files += 1;
    point.firstAttemptLit += file.status === 'lit' && file.attempts === 1 ? 1 : 0;
    point.lessonsUsed += file.lessonsUsed ?? 0;
    point.rate = point.firstAttemptLit / point.files;
    hours.set(hour, point);
  }
  return [...hours.values()].sort((a, b) => a.hour - b.hour);
}

export function summarize(ledger: Ledger): StatusCounts {
  const counts = Object.fromEntries(FILE_STATUSES.map((status) => [status, 0])) as StatusCounts;
  for (const file of ledger.files) {
    counts[file.status] += 1;
  }
  return counts;
}
