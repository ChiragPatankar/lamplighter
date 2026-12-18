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
}

export interface Ledger {
  run: RunInfo;
  files: LedgerFile[];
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

export function summarize(ledger: Ledger): StatusCounts {
  const counts = Object.fromEntries(FILE_STATUSES.map((status) => [status, 0])) as StatusCounts;
  for (const file of ledger.files) {
    counts[file.status] += 1;
  }
  return counts;
}
