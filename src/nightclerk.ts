import { tool, type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import type { Crew, InspectionResult, LamplightResult, RecordResult, SabotageResult } from './crew.ts';
import { commitAll, headMessage, headSha, resetWorkingTree, toTsPath } from './git.ts';
import { learnFromFailure } from './lessons.ts';
import { refreshMorningLedger } from './morning.ts';
import { saveLastAttempt } from './patches.ts';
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

interface Failure {
  /** Not the file's fault (the provider was unavailable), so the attempt does not count. */
  deferred: boolean;
  reason: string;
  /** The check that failed: an inspection check or "saboteur". */
  check: string;
}

/** Why the file cannot be lit this attempt, or undefined when it can. */
function failureOf(lamplight: LamplightResult, inspection: InspectionResult, sabotage?: SabotageResult): Failure | undefined {
  if (!inspection.passed) {
    return {
      deferred: lamplight.outcome === 'provider_unavailable',
      reason: failureReason(lamplight, inspection),
      check: inspection.failedCheck ?? 'inspection',
    };
  }
  if (sabotage?.verdict === 'broken') {
    return {
      deferred: false,
      reason: `The Saboteur found a behaviour difference: ${sabotage.reason ?? 'no counterexample given'}`,
      check: 'saboteur',
    };
  }
  if (sabotage?.verdict === 'provider_unavailable') {
    return { deferred: true, reason: `saboteur: provider unavailable: ${sabotage.reason ?? 'no reason given'}`, check: 'saboteur' };
  }
  return undefined;
}

/**
 * Whether the failure says something about migrating code. A crash, timeout or workflow error of the
 * Lamplighter does not; Tirion giving up with a reason does.
 */
function teaches(failure: Failure, lamplight: LamplightResult): boolean {
  return !failure.deferred && (failure.check !== 'lamplight' || lamplight.outcome === 'gave_up');
}

/** The ledger's record of the Saboteur's verdict; a skipped attack leaves none. */
function sabotageFields(sabotage?: SabotageResult): Pick<LedgerFile, 'sabotage' | 'sabotageReason'> {
  const verdict = sabotage?.verdict;
  if (verdict === 'survived' || verdict === 'broken' || verdict === 'unchallenged') {
    return { sabotage: verdict, sabotageReason: sabotage?.reason };
  }
  return { sabotage: undefined, sabotageReason: undefined };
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
    patch: undefined,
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

/** Whether this failed attempt was the file's last: it will be held. */
function isLastAttempt(crew: Crew, file: LedgerFile): boolean {
  return file.attempts >= crew.config.maxAttempts;
}

function recordFailure(crew: Crew, file: LedgerFile, reason: string, now: Date, patch: string | undefined): RecordResult {
  const status = isLastAttempt(crew, file) ? 'held' : 'pending';
  markFile(crew.ledger, file.path, {
    status,
    reason,
    patch,
    inspectionFailure: reason,
    finishedAt: now.toISOString(),
    durationMs: elapsedMs(file, now),
  });
  const next = status === 'held' ? `held after ${file.attempts} attempts` : 'will retry';
  crew.log.line('nightclerk', `${file.path} not lit (${next}): ${reason.split('\n')[0]}`);
  return { path: file.path, status, reason };
}

/**
 * Commits a file that passed inspection and survived the Saboteur (or went unchallenged), or puts the tree
 * back, then records the outcome in the ledger.
 */
export async function record(
  crew: Crew,
  path: string,
  lamplight: LamplightResult,
  inspection: InspectionResult,
  sabotage?: SabotageResult,
): Promise<RecordResult> {
  const file = markFile(crew.ledger, path, {});
  if (file.status !== 'in_progress') {
    // Already recorded before a crash: nothing left to do.
    return { path, status: file.status, reason: file.reason };
  }
  const now = crew.clock();
  markFile(crew.ledger, path, sabotageFields(sabotage));
  const failure = failureOf(lamplight, inspection, sabotage);
  let result: RecordResult;
  if (failure) {
    // The last attempt's work is kept for a human before the reset throws it away.
    const patch = !failure.deferred && isLastAttempt(crew, file) ? await saveLastAttempt(crew, path) : undefined;
    await resetWorkingTree(crew.exec, crew.config.repo, crew.config.include);
    result = failure.deferred ? recordDeferred(crew, file, failure.reason) : recordFailure(crew, file, failure.reason, now, patch);
  } else {
    result = await recordLit(crew, file, now);
  }
  saveLedger(crew.stateDir, crew.ledger);
  crew.log.event('nightclerk', 'record', { ...result });
  // After the ledger is saved, so a slow or failing lesson writer cannot cost the record.
  if (failure && teaches(failure, lamplight)) {
    await learnFromFailure(crew, { path, failedCheck: failure.check, failure: failure.reason });
  }
  // Last, so the page shows the lesson too. Cheap: a rewrite of two files.
  await refreshMorningLedger(crew);
  return result;
}

type RecordInput = {
  path: string;
  lamplight: JsonObject;
  inspection: JsonObject;
  sabotage: JsonObject;
};

export function createRecordTool(crew: Crew): ToolDefinition {
  return tool({
    name: 'record',
    description: 'Commits a lit file or resets a failed attempt, and records the outcome in the ledger.',
    inputSchema: { path: 'string', lamplight: { type: 'object' }, inspection: { type: 'object' }, sabotage: { type: 'object' } },
    execute: async ({ path, lamplight, inspection, sabotage }: RecordInput) =>
      record(
        crew,
        path,
        lamplight as unknown as LamplightResult,
        inspection as unknown as InspectionResult,
        sabotage as unknown as SabotageResult,
      ),
  }) as ToolDefinition;
}
