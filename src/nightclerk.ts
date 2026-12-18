import { tool, type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import type { Crew, InspectionResult, LamplightResult, RecordResult } from './crew.ts';
import { commitAll, headMessage, headSha, resetWorkingTree, toTsPath } from './git.ts';
import { type LedgerFile, markFile, saveLedger } from './state.ts';

export function commitMessage(path: string): string {
  return `lamplighter: migrate ${path} -> ${toTsPath(path)}`;
}

function failureReason(lamplight: LamplightResult, inspection: InspectionResult): string {
  if (inspection.failedCheck === 'lamplight') {
    return `${lamplight.outcome.replaceAll('_', ' ')}: ${inspection.reason ?? 'no reason given'}`;
  }
  return `${inspection.failedCheck ?? 'inspection'} failed: ${inspection.reason ?? 'no reason given'}`;
}

function elapsedMs(file: LedgerFile, now: Date): number | undefined {
  return file.startedAt ? now.getTime() - Date.parse(file.startedAt) : undefined;
}

function formatSeconds(ms: number | undefined): string {
  return ms === undefined ? '?' : `${Math.round(ms / 1000)}s`;
}

async function recordLit(crew: Crew, file: LedgerFile, now: Date): Promise<RecordResult> {
  const { exec, config } = crew;
  const message = commitMessage(file.path);
  // A crash after the commit but before the ledger was saved re-runs this step: do not commit twice.
  if ((await headMessage(exec, config.repo)) !== message) {
    await commitAll(exec, config.repo, config.include, message);
  }
  const commit = await headSha(exec, config.repo);
  const durationMs = elapsedMs(file, now);
  markFile(crew.ledger, file.path, {
    status: 'lit',
    commit,
    finishedAt: now.toISOString(),
    durationMs,
    reason: undefined,
    inspectionFailure: undefined,
  });
  crew.log.line('nightclerk', `lit ${file.path} -> ${toTsPath(file.path)} (${commit.slice(0, 7)}, ${formatSeconds(durationMs)})`);
  return { path: file.path, status: 'lit', commit };
}

function recordDeferred(crew: Crew, file: LedgerFile, reason: string): RecordResult {
  // The provider being unavailable is not the file's fault, so the attempt does not count.
  markFile(crew.ledger, file.path, { status: 'deferred', attempts: Math.max(0, file.attempts - 1), reason });
  crew.log.line('nightclerk', `deferred ${file.path}: ${reason}`);
  return { path: file.path, status: 'deferred', reason };
}

function recordFailure(crew: Crew, file: LedgerFile, reason: string, now: Date): RecordResult {
  const status = file.attempts >= crew.config.maxAttempts ? 'held' : 'pending';
  markFile(crew.ledger, file.path, {
    status,
    reason,
    inspectionFailure: reason,
    finishedAt: now.toISOString(),
    durationMs: elapsedMs(file, now),
  });
  const next = status === 'held' ? `held after ${file.attempts} attempts` : 'will retry';
  crew.log.line('nightclerk', `${file.path} not lit (${next}): ${reason.split('\n')[0]}`);
  return { path: file.path, status, reason };
}

/** Commits a file that passed inspection or puts the tree back, then records the outcome in the ledger. */
export async function record(
  crew: Crew,
  path: string,
  lamplight: LamplightResult,
  inspection: InspectionResult,
): Promise<RecordResult> {
  const file = markFile(crew.ledger, path, {});
  if (file.status !== 'in_progress') {
    // Already recorded before a crash: nothing left to do.
    return { path, status: file.status, reason: file.reason };
  }
  const now = crew.clock();
  let result: RecordResult;
  if (inspection.passed) {
    result = await recordLit(crew, file, now);
  } else {
    await resetWorkingTree(crew.exec, crew.config.repo, crew.config.include);
    result =
      lamplight.outcome === 'provider_unavailable'
        ? recordDeferred(crew, file, failureReason(lamplight, inspection))
        : recordFailure(crew, file, failureReason(lamplight, inspection), now);
  }
  saveLedger(crew.stateDir, crew.ledger);
  crew.log.event('nightclerk', 'record', { ...result });
  return result;
}

export function createRecordTool(crew: Crew): ToolDefinition {
  return tool({
    name: 'record',
    description: 'Commits a lit file or resets a failed attempt, and records the outcome in the ledger.',
    inputSchema: { path: 'string', lamplight: { type: 'object' }, inspection: { type: 'object' } },
    execute: async ({ path, lamplight, inspection }: { path: string; lamplight: JsonObject; inspection: JsonObject }) =>
      record(crew, path, lamplight as unknown as LamplightResult, inspection as unknown as InspectionResult),
  }) as ToolDefinition;
}
