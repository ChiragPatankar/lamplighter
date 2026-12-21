/**
 * When the main branch may move forward: the merge rule of the SonarQube Watch, as a pure function of the ledger, so
 * the Watch acts on it and the Morning Ledger explains it from the same record.
 */
import { toTsPath } from './git.ts';
import type { LedgerFile, SonarBatch, SonarWatchState } from './state.ts';

/**
 * What kind of thing keeps the main branch waiting: findings with a fix queued, a fix committed but not analyzed again
 * yet, findings left for a human, a batch SonarQube has not analyzed (yet, or in time), the pull request's quality
 * gate, or a fast-forward git refused.
 */
export type BlockerKind = 'fix_queued' | 'fix_unanalyzed' | 'human' | 'pending' | 'unanalyzed' | 'gate' | 'rejected';

/** Something that keeps the main branch waiting, in words, e.g. "source/T.ts has 1 SonarQube finding (fix queued)". */
export interface MergeBlocker {
  /** The .ts path it is about; absent for the quality gate, a batch or a refused fast-forward. */
  path?: string;
  reason: string;
  kind: BlockerKind;
  /** For a file: how many SonarQube findings it has open. */
  findings?: number;
}

/** Blockers the crew clears by itself: it runs the fix, pushes it, or waits for SonarQube's analysis. */
export const FIXABLE_BLOCKERS: ReadonlySet<BlockerKind> = new Set<BlockerKind>(['fix_queued', 'fix_unanalyzed', 'pending']);

export interface MergePlan {
  /** The newest analyzed batch, when the main branch may move to its commit now. */
  mergeable?: SonarBatch;
  /** The batches a merge up to the newest analyzed one would cover; empty when none is analyzed. */
  covers: SonarBatch[];
  /** Why the main branch waits, most telling first; empty when it may move, or nothing waits. */
  blockers: MergeBlocker[];
}

/** Lit files on the main branch, and those waiting in the pull request with the reason, by .ts path. */
export interface PromotionStatus {
  merged: string[];
  waiting: Map<string, string>;
  plan: MergePlan;
}

function plural(count: number, one: string): string {
  return `${count} ${count === 1 ? one : `${one}s`}`;
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** The main branch's name, as the Watch recorded it. */
export function mainBranchName(state: SonarWatchState): string {
  return state.branch ?? 'the main branch';
}

function waitsForAnalysis(batch: SonarBatch): boolean {
  return batch.status === 'pending' || batch.status === 'unanalyzed';
}

function batchBlocker(batch: SonarBatch): MergeBlocker | undefined {
  if (batch.status === 'pending') {
    return { kind: 'pending', reason: `SonarQube has not analyzed batch ${batch.number} yet` };
  }
  return batch.status === 'unanalyzed' ? { kind: 'unanalyzed', reason: `SonarQube did not analyze batch ${batch.number} in time` } : undefined;
}

function batchReason(batch: SonarBatch): string | undefined {
  return batchBlocker(batch)?.reason;
}

/** How a file with findings stands: a fix queued, a fix committed and not analyzed again yet, or none left. */
function fileBlockerKind(file: LedgerFile, state: SonarWatchState): BlockerKind {
  if (state.fixJobs.some((job) => job.path === file.path)) {
    return 'fix_queued';
  }
  const tsPath = toTsPath(file.path);
  const fixOnItsWay =
    state.queued.some((entry) => entry.path === file.path && entry.kind === 'fix') ||
    state.batches.some((batch) => waitsForAnalysis(batch) && batch.paths.includes(tsPath));
  return fixOnItsWay ? 'fix_unanalyzed' : 'human';
}

const FILE_BLOCKER_WORDS: Readonly<Record<string, string>> = {
  fix_queued: 'fix queued',
  fix_unanalyzed: 'fix committed, not analyzed again yet',
  human: 'left for a human',
};

/** A lit file with open findings, as a blocker of the main branch; undefined when it has none. */
export function fileMergeBlocker(file: LedgerFile, state: SonarWatchState): MergeBlocker | undefined {
  if (file.sonar?.status !== 'issues') {
    return undefined;
  }
  const path = toTsPath(file.path);
  const findings = file.sonar.issues.length;
  const kind = fileBlockerKind(file, state);
  return { path, kind, findings, reason: `${path} has ${plural(findings, 'SonarQube finding')} (${FILE_BLOCKER_WORDS[kind]})` };
}

/** Why a lit file keeps the main branch waiting: findings with a fix queued, a fix not re-analyzed yet, or none left. */
export function fileBlocker(file: LedgerFile, state: SonarWatchState): string | undefined {
  return fileMergeBlocker(file, state)?.reason;
}

/**
 * The blocker in a few words after "waits": "on source/T.ts (1 SonarQube finding, left for a human)" for a file,
 * "because the pull request's quality gate is ERROR" otherwise.
 */
export function waitsOnText(blocker: MergeBlocker): string {
  if (blocker.path === undefined) {
    return `because ${blocker.reason}`;
  }
  return `on ${blocker.path} (${plural(blocker.findings ?? 0, 'SonarQube finding')}, ${FILE_BLOCKER_WORDS[blocker.kind]})`;
}

/**
 * The merge rule: the newest analyzed batch may go to the main branch only when the pull request's quality gate read
 * right after its analysis is OK, no file in it or an earlier batch has findings (with a fix queued, a fix not
 * analyzed again yet, or left for a human), no earlier batch waits for an analysis, and git has not already refused
 * the fast-forward to its commit.
 */
export function planMerge(state: SonarWatchState, files: readonly LedgerFile[]): MergePlan {
  const unmerged = state.batches.filter((batch) => batch.status !== 'merged');
  if (unmerged.length === 0) {
    return { covers: [], blockers: [] };
  }
  let last = unmerged.length - 1;
  while (last >= 0 && unmerged[last].status !== 'analyzed') {
    last -= 1;
  }
  const candidate = last === -1 ? undefined : unmerged[last];
  const covers = last === -1 ? [] : unmerged.slice(0, last + 1);
  const upTo = candidate ? state.batches.slice(0, state.batches.indexOf(candidate) + 1) : state.batches;
  const byTsPath = new Map(files.map((file) => [toTsPath(file.path), file]));
  const blockers: MergeBlocker[] = [];
  const seen = new Set<string>();
  for (const path of upTo.flatMap((batch) => batch.paths)) {
    const file = byTsPath.get(path);
    const blocker = file && !seen.has(path) ? fileMergeBlocker(file, state) : undefined;
    seen.add(path);
    if (blocker) {
      blockers.push(blocker);
    }
  }
  for (const batch of candidate ? covers : unmerged.slice(0, 1)) {
    const blocker = batchBlocker(batch);
    if (blocker) {
      blockers.push(blocker);
    }
  }
  if (candidate && candidate.pullRequestGate !== 'OK') {
    blockers.push({ kind: 'gate', reason: `the pull request's quality gate is ${candidate.pullRequestGate ?? 'not known (SonarQube did not give it)'}` });
  }
  if (candidate && state.mergeRejected?.sha === candidate.sha) {
    const branch = mainBranchName(state);
    const reason = `git refused to fast-forward ${branch} to ${shortSha(candidate.sha)} (${branch} has commits the pull request lacks); it needs a human`;
    blockers.push({ kind: 'rejected', reason });
  }
  return { ...(candidate && blockers.length === 0 ? { mergeable: candidate } : {}), covers, blockers };
}

/** Which lit files reached the main branch, and why each of the others waits in the pull request. */
export function promotionStatus(state: SonarWatchState, files: readonly LedgerFile[]): PromotionStatus {
  const plan = planMerge(state, files);
  const merged = [...new Set(state.batches.filter((batch) => batch.status === 'merged').flatMap((batch) => batch.paths))];
  const byTsPath = new Map(files.map((file) => [toTsPath(file.path), file]));
  const general = plan.blockers[0]?.reason ?? `SonarQube passed it; it goes into ${mainBranchName(state)} next`;
  const waiting = new Map<string, string>();
  for (const batch of state.batches.filter((candidate) => candidate.status !== 'merged')) {
    for (const path of batch.paths.filter((candidate) => !merged.includes(candidate))) {
      const file = byTsPath.get(path);
      waiting.set(path, (file && fileBlocker(file, state)) ?? batchReason(batch) ?? general);
    }
  }
  return { merged, waiting, plan };
}

/** "batch 3" or "batches 3–5". */
export function batchRange(batches: readonly SonarBatch[]): string {
  const first = batches[0]?.number;
  const last = batches.at(-1)?.number;
  return first === last ? `batch ${first}` : `batches ${first}–${last}`;
}
