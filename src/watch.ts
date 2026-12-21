import type { Crew, InspectionResult, LamplightResult, RecordResult } from './crew.ts';
import { type CommandResult, combinedOutput, excerpt } from './exec.ts';
import { commitAll, headMessage, headSha, isAncestor, originUrl, pushToOrigin, resetWorkingTree, toTsPath } from './git.ts';
import { createPullRequest, githubRepoOf, openPullRequests } from './github.ts';
import { inspectFix } from './inspector.ts';
import { parseTirionRun, runTirion, sweepStaleTirion } from './lamplighter.ts';
import { learnFromFailure } from './lessons.ts';
import { refreshMorningLedger } from './morning.ts';
import { batchRange, FIXABLE_BLOCKERS, type MergeBlocker, planMerge, waitsOnText } from './promotion.ts';
import type { SonarClient, SonarIssue, SonarPullRequestAnalysis } from './sonar.ts';
import {
  type LedgerFile,
  saveLedger,
  type SonarBatch,
  type SonarFinding,
  type SonarFixJob,
  type SonarMerge,
  type SonarPullRequest,
  type SonarWatchState,
} from './state.ts';

/** SonarQube is asked about pending batches at most this often. */
export const POLL_INTERVAL_MS = 60_000;
/** After SonarQube was unavailable, the wait doubles up to this. */
export const LONGEST_BACKOFF_MS = 15 * 60_000;
export const FIX_PROMPT = 'Do the SonarQube fix task given on standard input.';
export const FIX_TASK_START = 'Fix SonarQube findings in exactly one file:';

const MINUTE_MS = 60_000;

/** Settling between files pauses new files for at most this long. */
export const SETTLE_MAX_MS = 30 * MINUTE_MS;
/** Settling between files leaves the shift at least this much time, and does not start with less. */
export const SETTLE_RESERVE_MS = 10 * MINUTE_MS;
/** When the shift's hours are up, the end of the night may settle for this long past them (never to light files). */
export const END_GRACE_MS = 15 * MINUTE_MS;

/**
 * How a settle ended: everything merged, blocked by what the crew cannot fix (nothing waits for analysis), at its
 * deadline, with the provider unavailable for fixes, or with no pull request for SonarQube to analyze.
 */
type SettleOutcome = 'merged' | 'blocked' | 'deadline' | 'provider_unavailable' | 'no_pull_request';

/**
 * Whether settling can clear every blocker: fixes to run, fixes to push and analyses to wait for. The pull request's
 * quality gate counts only beside findings the crew is fixing, as they are what fails it.
 */
function crewCanClear(blockers: readonly MergeBlocker[]): boolean {
  const fixable = blockers.filter((blocker) => FIXABLE_BLOCKERS.has(blocker.kind));
  return fixable.length > 0 && blockers.every((blocker) => FIXABLE_BLOCKERS.has(blocker.kind) || blocker.kind === 'gate');
}

export function fixCommitMessage(tsPath: string): string {
  return `lamplighter: fix SonarQube findings in ${tsPath}`;
}

/** e.g. "typescript:S1854 (MAJOR) at line 3: Remove this useless assignment." */
export function describeFinding({ rule, severity, line, message }: SonarFinding): string {
  const where = line === undefined ? 'on the whole file' : `at line ${line}`;
  return `${rule} (${severity}) ${where}: ${message}`;
}

export interface FixTaskInput {
  tsPath: string;
  issues: readonly SonarFinding[];
  typecheck: string;
  test: string;
}

/** The instructions Tirion gets on standard input to fix SonarQube's findings in one migrated file. */
export function buildFixTask({ tsPath, issues, typecheck, test }: FixTaskInput): string {
  return [
    `${FIX_TASK_START} ${tsPath}.`,
    'SonarQube reported these open findings on it:',
    ...issues.map((issue) => `- ${describeFinding(issue)}`),
    '1. Fix every finding at its root. Keep the runtime behaviour identical: do not change what any function returns or throws.',
    '2. Edit no other file.',
    '3. Never suppress a finding: no NOSONAR comment, no @ts-ignore, @ts-expect-error or @ts-nocheck, no eslint-disable.',
    `4. Check your work: \`${typecheck}\` and \`${test}\` must both pass.`,
    '5. Do not commit. End your reply with one line: DONE, or GIVE_UP: <one-line reason>.',
  ].join('\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function sameFinding(a: SonarFinding, b: SonarFinding): boolean {
  return a.rule === b.rule && a.message === b.message;
}

function finding({ rule, severity, line, message }: SonarIssue): SonarFinding {
  return line === undefined ? { rule, severity, message } : { rule, severity, line, message };
}

type Judgement = 'clean' | 'fixed' | 'issues';

type FixOutcome = 'committed' | 'failed' | 'deferred';

export interface WatchOptions {
  sleep: (ms: number) => Promise<void>;
}

/** git's line for a push the remote refused, e.g. "! [rejected] abc -> main (fetch first)"; undefined when it could not reach it. */
function refusal(output: string): string | undefined {
  return output
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.includes('[rejected]') || line.includes('[remote rejected]'));
}

/** Why a push failed, without git's "To <remote URL>" lines and hints: the URL may hold a local path or a token. */
function pushFailure(result: CommandResult): string {
  const output = combinedOutput(result);
  const said = output
    .split('\n')
    .filter((line) => !line.startsWith('To ') && !line.startsWith('hint:'))
    .join('\n');
  return refusal(output) ?? (excerpt(said, 200) || `git push exited with ${result.exitCode}`);
}

/**
 * The SonarQube Watch: pushes lit files in batches to the work branch, keeps one pull request open from it into the
 * main branch, waits (without idling the crew) for SonarQube's analysis of each push to the pull request, reads
 * SonarQube's findings on exactly those files and hands them to Tirion to fix, and moves the main branch forward (a
 * fast-forward) only over batches SonarQube has passed. Everything it must not lose lives in the ledger, saved
 * atomically, so a restart picks up where it stopped. Never throws.
 */
export class SonarWatch {
  private nextPollAt = 0;
  private backoffMs = POLL_INTERVAL_MS;
  private nextGhAt = 0;
  private ghBackoffMs = POLL_INTERVAL_MS;
  /** origin's "owner/name" on GitHub; null when origin is not on GitHub, undefined until asked. */
  private github: string | null | undefined;
  /** Whether the pull request was found open (or opened) since the last push to the work branch. */
  private pullRequestChecked = false;
  /** Why the main branch waited when last asked, so the reason is logged once per change. */
  private lastWaiting: string | undefined;
  /**
   * After a settle that stopped short, the number of pushed batches the next one waits for, so the crew lights files in
   * between. Kept in memory only: after a restart the crew may settle again at once, which is safe.
   */
  private settleAfterBatch = 0;

  constructor(
    private readonly crew: Crew,
    private readonly client: SonarClient,
    private readonly options: WatchOptions,
  ) {
    const { branch, workBranch } = crew.config.sonar;
    Object.assign(this.state, { branch, workBranch });
  }

  private get state(): SonarWatchState {
    this.crew.ledger.sonar ??= { batches: [], queued: [], fixJobs: [] };
    return this.crew.ledger.sonar;
  }

  private now(): number {
    return this.crew.clock().getTime();
  }

  private save(): void {
    saveLedger(this.crew.stateDir, this.crew.ledger);
  }

  private line(message: string): void {
    this.crew.log.line('sonar', message);
  }

  private pending(): SonarBatch[] {
    return this.state.batches.filter((batch) => batch.status === 'pending');
  }

  /** Pending batches, and unanalyzed ones a later analysis of the pull request may still cover. */
  private awaitingAnalysis(): SonarBatch[] {
    return this.state.batches.filter((batch) => batch.status === 'pending' || batch.status === 'unanalyzed');
  }

  private fileFor(tsPath: string): LedgerFile | undefined {
    return this.crew.ledger.files.find((file) => toTsPath(file.path) === tsPath);
  }

  /** Queues every lit file the Watch has not seen yet, including one lit just before a crash. */
  private collectLit(): void {
    const { queued, batches } = this.state;
    for (const file of this.crew.ledger.files) {
      const tsPath = toTsPath(file.path);
      const known =
        file.sonar !== undefined || queued.some((entry) => entry.path === file.path) || batches.some((batch) => batch.paths.includes(tsPath));
      if (file.status === 'lit' && !known) {
        queued.push({ path: file.path, kind: 'lit' });
      }
    }
  }

  /** After a file: a lit file joins the next batch, which is pushed once it holds `batchSize` newly lit files. */
  async afterFile(result: RecordResult): Promise<void> {
    if (result.status !== 'lit') {
      return;
    }
    await this.safely('queueing a lit file', async () => {
      this.collectLit();
      this.save();
      if (this.state.queued.filter((entry) => entry.kind === 'lit').length >= this.crew.config.sonar.batchSize) {
        await this.pushBatch();
      }
    });
  }

  /**
   * Between files: checks pending batches (at most once a minute), runs queued fix jobs, then merges what passed. When
   * the main branch has fallen `settleAfterBatches` batches behind and the crew can clear every blocker, it settles
   * (see settle) before the next file, for at most 30 minutes and never into the shift's last 10.
   */
  async betweenFiles(remainingMs = Infinity): Promise<void> {
    await this.safely('checking SonarQube', () => this.poll());
    await this.runFixJobs();
    await this.safely('merging', () => this.promote());
    const behind = this.settleNeeded(remainingMs);
    if (behind === 0) {
      return;
    }
    const until = this.now() + Math.min(SETTLE_MAX_MS, remainingMs - SETTLE_RESERVE_MS);
    const why = `${this.crew.config.sonar.branch} is ${plural(behind, 'batch', 'batches')} behind, pausing new files until SonarQube passes the fixes`;
    const outcome = await this.settle(() => until - this.now(), why);
    if (outcome !== 'merged') {
      this.settleAfterBatch = this.state.batches.length + this.crew.config.sonar.settleAfterBatches;
    }
  }

  /**
   * The number of batches the main branch is behind when the crew should settle now, else 0: settling is on, that many
   * pushed batches are not merged, SonarQube has analyzed one of them in the open pull request, every blocker is one
   * the crew can clear, and more than the shift's last 10 minutes remain.
   */
  private settleNeeded(remainingMs: number): number {
    const { settleAfterBatches } = this.crew.config.sonar;
    const { batches, pullRequest, merging } = this.state;
    const unmerged = batches.filter((batch) => batch.status !== 'merged');
    const due = settleAfterBatches > 0 && unmerged.length >= settleAfterBatches && batches.length >= this.settleAfterBatch;
    const analyzing = typeof this.github === 'string' && pullRequest !== undefined && !pullRequest.mergedAt && merging === undefined;
    if (!due || !analyzing || remainingMs <= SETTLE_RESERVE_MS || !unmerged.some((batch) => batch.status === 'analyzed')) {
      return 0;
    }
    return crewCanClear(planMerge(this.state, this.crew.ledger.files).blockers) ? unmerged.length : 0;
  }

  /**
   * At the end of the night: pushes what is left, then settles until nothing is pending or the shift's time is up;
   * when its hours are already up, for up to 15 minutes past them. Records the quality gate last.
   */
  async endOfNight(remainingMs: () => number): Promise<void> {
    await this.safely('pushing the last batch', async () => {
      this.collectLit();
      await this.pushBatch();
    });
    const pending = this.pending().length;
    if (this.github === null && pending > 0) {
      this.line(`leaving ${plural(pending, 'batch', 'batches')} unanalyzed: SonarQube analyzes the work branch only in a pull request`);
    } else if (pending > 0 || this.state.fixJobs.length > 0) {
      await this.settleAtEnd(remainingMs);
    }
    // A batch SonarQube did not analyze in time may be covered by now.
    await this.safely('checking SonarQube', () => this.poll());
    await this.safely('merging', () => this.promote());
    await this.recordQualityGate();
  }

  private async settleAtEnd(remainingMs: () => number): Promise<void> {
    let deadline = remainingMs;
    if (remainingMs() <= 0) {
      const until = this.now() + END_GRACE_MS;
      deadline = () => until - this.now();
      this.line(`time is up: settling for up to ${END_GRACE_MS / MINUTE_MS} min so SonarQube can pass the last batch`);
    }
    const outcome = await this.settle(deadline, 'the shift is over; waiting for SonarQube to pass the last batch');
    const pending = this.pending().length;
    if (outcome === 'deadline' && pending > 0) {
      this.line(`time is up: leaving ${plural(pending, 'batch', 'batches')} for SonarQube to analyze before the next shift`);
    }
  }

  /**
   * Settling: no new file starts while the crew runs its fix jobs, pushes the fixes at once (a batch may hold only
   * fixes: it is HEAD, with every lit file before it), waits for SonarQube's next analysis and merges what it passed,
   * again and again. It stops when nothing waits for analysis (the main branch merged, or waits on something the crew
   * cannot fix), when the provider is unavailable, or at the deadline. Its state is the ledger's: batches, queued fixes
   * and fix jobs, so a restart mid-settle carries on from them. Logged once at the start and once at the end.
   */
  private async settle(deadlineMs: () => number, why: string): Promise<SettleOutcome> {
    const startedAt = this.crew.clock().toISOString();
    const behind = this.state.batches.filter((batch) => batch.status !== 'merged').map((batch) => batch.number);
    const mergedBefore = new Set(this.state.batches.filter((batch) => batch.status === 'merged').map((batch) => batch.number));
    this.line(`settling: ${why}`);
    this.crew.log.event('sonar', 'settle_started', { batches: behind, reason: why });
    const outcome = await this.settleLoop(deadlineMs);
    this.settleEnded(outcome, mergedBefore, startedAt);
    return outcome;
  }

  private async settleLoop(deadlineMs: () => number): Promise<SettleOutcome> {
    for (;;) {
      const canFix = await this.runFixJobs();
      await this.safely('pushing the fixes', () => this.pushBatch());
      if (!canFix) {
        return 'provider_unavailable';
      }
      const pending = this.pending().length;
      if (pending === 0) {
        return this.state.batches.every((batch) => batch.status === 'merged') ? 'merged' : 'blocked';
      }
      if (this.github === null) {
        this.line(`leaving ${plural(pending, 'batch', 'batches')} unanalyzed: SonarQube analyzes the work branch only in a pull request`);
        return 'no_pull_request';
      }
      const left = deadlineMs();
      if (left <= 0) {
        return 'deadline';
      }
      const wait = this.nextPollAt - this.now();
      if (wait > 0) {
        await this.options.sleep(Math.min(wait, left));
      }
      await this.safely('checking SonarQube', () => this.poll());
      await this.safely('merging', () => this.promote());
    }
  }

  /** "settled: merged batches 3–7 (40 files) into master", or why it stopped short and what the main branch waits on. */
  private settleEnded(outcome: SettleOutcome, mergedBefore: ReadonlySet<number>, startedAt: string): void {
    const branch = this.crew.config.sonar.branch;
    const minutes = Math.round((this.now() - Date.parse(startedAt)) / MINUTE_MS);
    const merged = this.state.batches.filter((batch) => batch.status === 'merged' && !mergedBefore.has(batch.number));
    const files = new Set(merged.flatMap((batch) => batch.paths)).size;
    const { blockers } = planMerge(this.state, this.crew.ledger.files);
    const blocker = blockers.find((candidate) => !FIXABLE_BLOCKERS.has(candidate.kind)) ?? blockers[0];
    const waits = blocker ? waitsOnText(blocker) : undefined;
    if (merged.length > 0) {
      const still = waits === undefined ? '' : `; ${branch} still waits ${waits}`;
      this.line(`settled: merged ${batchRange(merged)} (${plural(files, 'file')}) into ${branch}${still}`);
    } else {
      const provider = outcome === 'provider_unavailable' ? ' (the provider is unavailable)' : '';
      this.line(`stopped settling after ${plural(minutes, 'min', 'min')}${provider}: ${branch} waits ${waits ?? 'for SonarQube'}`);
    }
    this.crew.log.event('sonar', 'settle_ended', {
      batches: merged.map((batch) => batch.number),
      files,
      outcome,
      minutes,
      startedAt,
      branch,
      ...(blocker ? { waitingOn: blocker.reason } : {}),
    });
  }

  /** Runs `work`, logging instead of throwing: the Watch must never stop the shift. */
  private async safely(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.line(`error while ${what}, carrying on: ${errorMessage(error)}`);
    }
  }

  private async pushBatch(): Promise<void> {
    const { queued, batches } = this.state;
    if (queued.length === 0) {
      return;
    }
    const { exec, config } = this.crew;
    const { workBranch } = config.sonar;
    const sha = await headSha(exec, config.repo);
    // Never forced: a work branch with commits this one lacks rejects the push.
    const result = await pushToOrigin(exec, config.repo, `HEAD:refs/heads/${workBranch}`);
    if (result.exitCode !== 0) {
      const reason = pushFailure(result);
      this.line(`push to ${workBranch} failed, the batch stays queued for the next push: ${reason}`);
      this.crew.log.event('sonar', 'push_failed', { branch: workBranch, reason });
      return;
    }
    const paths = [...new Set(queued.map((entry) => toTsPath(entry.path)))];
    const batch: SonarBatch = { number: batches.length + 1, sha, paths, pushedAt: this.crew.clock().toISOString(), status: 'pending' };
    batches.push(batch);
    this.state.queued = [];
    this.save();
    this.nextPollAt = Math.max(this.nextPollAt, this.now() + POLL_INTERVAL_MS);
    this.line(`pushed batch ${batch.number} (${plural(paths.length, 'file')}, ${sha.slice(0, 7)}) to ${workBranch}; SonarQube will analyze it`);
    this.crew.log.event('sonar', 'batch_pushed', { batch: batch.number, sha, paths, branch: workBranch });
    this.pullRequestChecked = false;
    await this.ensurePullRequest();
  }

  /** origin's GitHub repo; logs once why there is none, as nothing can then be analyzed or merged. */
  private async githubRepo(): Promise<string | undefined> {
    if (this.github === undefined) {
      const remote = githubRepoOf(await originUrl(this.crew.exec, this.crew.config.repo));
      this.github = 'repo' in remote ? remote.repo : null;
      if ('refused' in remote) {
        const { branch, workBranch } = this.crew.config.sonar;
        this.line(`no pull request and no merging into ${branch} tonight: ${remote.refused}; the work stays on ${workBranch}`);
        this.crew.log.event('sonar', 'merging_off', { reason: remote.refused });
      }
    }
    return this.github ?? undefined;
  }

  /**
   * Makes sure the work branch has an open pull request in origin's repo: the stored one while it is open, else an open
   * one gh finds, else a new one. gh failing or missing is logged and tried again later, with a growing wait.
   */
  private async ensurePullRequest(): Promise<void> {
    if (this.pullRequestChecked || this.state.batches.length === 0 || this.now() < this.nextGhAt) {
      return;
    }
    const repo = await this.githubRepo();
    if (!repo) {
      return;
    }
    const { exec, config } = this.crew;
    const { branch, workBranch } = config.sonar;
    const target = { repo, base: branch, head: workBranch };
    try {
      const open = await openPullRequests(exec, config.ghBin, config.repo, target);
      const stored = this.state.pullRequest;
      if (stored?.repo === repo && !stored.mergedAt && open.includes(stored.number)) {
        this.ghAnswered();
        return;
      }
      // A merged or closed pull request is never reused, even while GitHub still lists it as open.
      const reusable = open.filter((number) => !(stored?.mergedAt && stored.repo === repo && stored.number === number));
      const found = reusable.length > 0 ? Math.max(...reusable) : undefined;
      const number = found ?? (await createPullRequest(exec, config.ghBin, config.repo, target));
      this.ghAnswered();
      this.state.pullRequest = { repo, number, openedAt: this.crew.clock().toISOString() };
      this.save();
      const how = found === undefined ? 'opened' : 'found the open';
      this.line(`${how} pull request #${number} from ${workBranch} into ${branch} in ${repo}; SonarQube analyzes it after every push`);
      this.crew.log.event('sonar', 'pull_request', { number, repo, opened: found === undefined });
    } catch (error) {
      this.nextGhAt = this.now() + this.ghBackoffMs;
      this.line(`gh could not find or open the pull request (${errorMessage(error)}); trying again in ${Math.round(this.ghBackoffMs / MINUTE_MS)} min`);
      this.crew.log.event('sonar', 'gh_unavailable', { reason: errorMessage(error) });
      this.ghBackoffMs = Math.min(LONGEST_BACKOFF_MS, this.ghBackoffMs * 2);
    }
  }

  private ghAnswered(): void {
    this.pullRequestChecked = true;
    this.ghBackoffMs = POLL_INTERVAL_MS;
  }

  private unavailable(error: unknown): void {
    this.nextPollAt = this.now() + this.backoffMs;
    this.line(`SonarQube unavailable (${errorMessage(error)}); asking again in ${Math.round(this.backoffMs / MINUTE_MS)} min`);
    this.crew.log.event('sonar', 'sonar_unavailable', { reason: errorMessage(error) });
    this.backoffMs = Math.min(LONGEST_BACKOFF_MS, this.backoffMs * 2);
  }

  /** The pull request's newest analysis; undefined when there is none yet or SonarQube cannot be asked. */
  private async analysisOf(pullRequest: number): Promise<SonarPullRequestAnalysis | undefined> {
    try {
      const analysis = await this.client.pullRequestAnalysis(pullRequest);
      this.nextPollAt = this.now() + POLL_INTERVAL_MS;
      this.backoffMs = POLL_INTERVAL_MS;
      return analysis;
    } catch (error) {
      this.unavailable(error);
      return undefined;
    }
  }

  /** SonarQube may skip pushes, so an analysis of a later commit covers the batch too. */
  private async covers(batch: SonarBatch, revision: string): Promise<boolean> {
    return revision === batch.sha || isAncestor(this.crew.exec, this.crew.config.repo, batch.sha, revision);
  }

  /**
   * Asks SonarQube for the pull request's newest analysis and checks every batch it covers, pending or unanalyzed;
   * the quality gate is read once, right after, for all of them. Pending batches past the time limit are unanalyzed.
   */
  private async poll(): Promise<void> {
    const waiting = this.awaitingAnalysis();
    if (waiting.length === 0 || this.now() < this.nextPollAt) {
      return;
    }
    await this.ensurePullRequest();
    const stored = this.state.pullRequest;
    const pullRequest = stored?.mergedAt ? undefined : stored;
    const analysis = pullRequest ? await this.analysisOf(pullRequest.number) : undefined;
    if (!pullRequest) {
      this.nextPollAt = this.now() + POLL_INTERVAL_MS;
    }
    let revision = analysis?.revision;
    let gate: { status?: string } | undefined;
    let checked = 0;
    for (const batch of waiting) {
      let done = false;
      if (pullRequest && analysis && revision !== undefined && (await this.covers(batch, revision))) {
        gate ??= { status: await this.pullRequestGate(pullRequest, analysis) };
        done = await this.checkBatch(batch, revision, pullRequest.number, gate.status);
        // SonarQube went away mid-poll: only the time limits apply to the rest.
        revision = done ? revision : undefined;
        checked += done ? 1 : 0;
      }
      if (!done && batch.status === 'pending' && this.timedOut(batch)) {
        this.markUnanalyzed(batch);
      }
    }
    if (checked > 0) {
      await this.promote();
      await refreshMorningLedger(this.crew);
    }
  }

  /**
   * The pull request's quality gate, read right after its analysis, or as SonarQube listed it with the analysis when
   * it cannot be read; recorded on the ledger, and logged when first known or changed.
   */
  private async pullRequestGate(pullRequest: SonarPullRequest, analysis: SonarPullRequestAnalysis): Promise<string | undefined> {
    let status: string | undefined;
    try {
      status = await this.client.qualityGate(pullRequest.number);
    } catch (error) {
      this.line(`could not read the quality gate of pull request #${pullRequest.number}: ${errorMessage(error)}`);
      status = analysis.qualityGate;
    }
    if (status === undefined) {
      return undefined;
    }
    const previous = pullRequest.qualityGate?.status;
    pullRequest.qualityGate = { status, revision: analysis.revision, checkedAt: this.crew.clock().toISOString() };
    this.save();
    if (status !== previous) {
      this.line(`quality gate on pull request #${pullRequest.number}: ${status}`);
      this.crew.log.event('sonar', 'pull_request_gate', { pullRequest: pullRequest.number, status, ...(previous === undefined ? {} : { previous }) });
    }
    return status;
  }

  private timedOut(batch: SonarBatch): boolean {
    return this.now() - Date.parse(batch.pushedAt) > this.crew.config.sonar.analysisTimeoutMinutes * MINUTE_MS;
  }

  private markUnanalyzed(batch: SonarBatch): void {
    const checkedAt = this.crew.clock().toISOString();
    for (const tsPath of batch.paths) {
      const file = this.fileFor(tsPath);
      // A fix SonarQube did not check keeps the file's known findings: they still keep the main branch waiting.
      if (file && file.sonar?.status !== 'issues') {
        file.sonar = { ...file.sonar, status: 'unanalyzed', issues: file.sonar?.issues ?? [], checkedAt };
      }
    }
    batch.status = 'unanalyzed';
    batch.checkedAt = checkedAt;
    this.save();
    const minutes = this.crew.config.sonar.analysisTimeoutMinutes;
    this.line(`batch ${batch.number} was not analyzed within ${minutes} min; ${plural(batch.paths.length, 'file')} marked unanalyzed`);
    this.crew.log.event('sonar', 'batch_unanalyzed', { batch: batch.number, paths: batch.paths });
  }

  /** Reads SonarQube's findings on the batch's files in the pull request and judges each; false when SonarQube cannot be asked. */
  private async checkBatch(batch: SonarBatch, revision: string, pullRequest: number, gate: string | undefined): Promise<boolean> {
    let issues: SonarIssue[];
    try {
      issues = await this.client.openIssues(batch.paths, pullRequest);
    } catch (error) {
      this.unavailable(error);
      return false;
    }
    const tally = { clean: 0, fixed: 0, issues: 0, findings: 0 };
    for (const tsPath of batch.paths) {
      const file = this.fileFor(tsPath);
      if (!file) {
        continue;
      }
      const found = issues.filter((issue) => issue.path === tsPath).map(finding);
      tally[await this.judge(file, found, revision)] += 1;
      tally.findings += found.length;
    }
    batch.status = 'analyzed';
    batch.analyzedRevision = revision;
    batch.pullRequest = pullRequest;
    batch.checkedAt = this.crew.clock().toISOString();
    if (gate === undefined) {
      delete batch.pullRequestGate;
    } else {
      batch.pullRequestGate = gate;
    }
    this.save();
    this.line(`batch ${batch.number} analyzed: ${this.describeTally(tally)}`);
    this.crew.log.event('sonar', 'batch_analyzed', { batch: batch.number, revision, pullRequest, ...tally });
    return true;
  }

  /**
   * Moves the main branch forward when the merge rule allows it (see planMerge), finishing first a merge a crash cut
   * short; otherwise logs what keeps it waiting, once per change of reason.
   */
  private async promote(): Promise<void> {
    if (this.state.batches.length === 0 || !(await this.githubRepo())) {
      return;
    }
    if (!this.state.merging) {
      const plan = planMerge(this.state, this.crew.ledger.files);
      if (!plan.mergeable) {
        this.waits(plan.blockers[0]?.reason);
        return;
      }
      const startedAt = this.crew.clock().toISOString();
      this.state.merging = { sha: plan.mergeable.sha, batches: plan.covers.map((batch) => batch.number), startedAt };
      this.save();
    }
    await this.merge(this.state.merging);
  }

  private waits(reason: string | undefined): void {
    if (reason !== undefined && reason !== this.lastWaiting) {
      this.line(`${this.crew.config.sonar.branch} waits: ${reason}`);
    }
    this.lastWaiting = reason;
  }

  /** Pushes the merge's commit to the main branch as a fast-forward only; pushing a commit it already has changes nothing. */
  private async merge(merge: SonarMerge): Promise<void> {
    const { exec, config } = this.crew;
    const { branch } = config.sonar;
    const short = merge.sha.slice(0, 7);
    const result = await pushToOrigin(exec, config.repo, `${merge.sha}:refs/heads/${branch}`);
    const refused = result.exitCode === 0 ? undefined : refusal(combinedOutput(result));
    if (result.exitCode !== 0 && refused === undefined) {
      // Could not reach origin: the merge stays under way and is pushed again next time.
      this.line(`could not push ${short} to ${branch}, trying again later: ${pushFailure(result)}`);
      return;
    }
    const state = this.state;
    delete state.merging;
    const at = this.crew.clock().toISOString();
    if (refused !== undefined) {
      state.mergeRejected = { sha: merge.sha, at, reason: refused };
      this.save();
      this.line(`git refused to fast-forward ${branch} to ${short}, so nothing was merged; it needs a human, and is not tried again: ${refused}`);
      this.crew.log.event('sonar', 'merge_rejected', { sha: merge.sha, branch, reason: refused });
      await refreshMorningLedger(this.crew);
      return;
    }
    const covers = state.batches.filter((batch) => merge.batches.includes(batch.number));
    for (const batch of covers) {
      Object.assign(batch, { status: 'merged', mergedAt: at, mergedSha: merge.sha });
    }
    delete state.mergeRejected;
    // The work branch's head is the newest batch: once the main branch holds it, GitHub marks the pull request merged.
    const pullRequest = state.pullRequest;
    const whole = pullRequest !== undefined && !pullRequest.mergedAt && state.batches.at(-1)?.sha === merge.sha;
    if (whole) {
      pullRequest.mergedAt = at;
    }
    this.save();
    this.lastWaiting = undefined;
    const paths = [...new Set(covers.flatMap((batch) => batch.paths))];
    this.line(`merged ${batchRange(covers)} (${plural(paths.length, 'file')}) into ${branch} at ${short}: SonarQube passed them`);
    this.crew.log.event('sonar', 'batch_merged', { batches: covers.map((batch) => batch.number), sha: merge.sha, branch, files: paths.length, paths });
    if (whole) {
      this.line(`pull request #${pullRequest.number} is merged with all of it; the next push opens a new one`);
    }
    await this.recordQualityGate();
    await refreshMorningLedger(this.crew);
  }

  private describeTally(tally: { clean: number; fixed: number; issues: number; findings: number }): string {
    const parts = [`${tally.clean} clean`];
    if (tally.fixed > 0) {
      parts.push(`${tally.fixed} fixed`);
    }
    if (tally.issues > 0) {
      parts.push(`${tally.issues} with ${plural(tally.findings, 'finding')}`);
    }
    return parts.join(', ');
  }

  /** Records SonarQube's verdict on one file and queues a fix job for its findings while attempts remain. */
  private async judge(file: LedgerFile, found: SonarFinding[], revision: string): Promise<Judgement> {
    const previous = file.sonar;
    const attempts = previous?.fixAttempts ?? 0;
    const rechecked = attempts > 0 && (previous?.issues.length ?? 0) > 0;
    const resolved = rechecked ? (previous?.issues ?? []).filter((old) => !found.some((now) => sameFinding(old, now))) : [];
    const fixed = [...(previous?.fixed ?? []), ...resolved];
    const tsPath = toTsPath(file.path);
    const checkedAt = this.crew.clock().toISOString();
    const common = { analyzedRevision: revision, checkedAt, ...(attempts > 0 ? { fixAttempts: attempts } : {}), ...(fixed.length > 0 ? { fixed } : {}) };
    if (found.length === 0) {
      file.sonar = { ...common, status: rechecked ? 'fixed' : 'clean', issues: [] };
      if (rechecked) {
        this.line(`${tsPath} is clean now`);
      }
      return rechecked ? 'fixed' : 'clean';
    }
    file.sonar = { ...common, status: 'issues', issues: found };
    if (rechecked) {
      await this.learn(tsPath, found, 'the fix was committed, but SonarQube still reports these findings');
    }
    this.queueFixOrLeave(file, found, attempts);
    return 'issues';
  }

  private queueFixOrLeave(file: LedgerFile, issues: SonarFinding[], attempts: number): void {
    const others = this.state.fixJobs.filter((job) => job.path !== file.path);
    if (attempts < this.crew.config.sonar.maxFixAttempts) {
      this.state.fixJobs = [...others, { path: file.path, issues }];
      return;
    }
    this.state.fixJobs = others;
    this.line(`${toTsPath(file.path)} keeps ${plural(issues.length, 'SonarQube finding')} after ${plural(attempts, 'fix attempt')}; left for a human`);
  }

  /** Records the quality gate on the ledger every time, and logs it only when it is first known or has changed. */
  private async recordQualityGate(): Promise<void> {
    let status: string;
    try {
      status = await this.client.qualityGate();
    } catch (error) {
      this.line(`could not read the quality gate: ${errorMessage(error)}`);
      return;
    }
    const previous = this.state.qualityGate?.status;
    this.state.qualityGate = { status, checkedAt: this.crew.clock().toISOString() };
    this.save();
    if (status === previous) {
      return;
    }
    this.line(`quality gate on ${this.crew.config.sonar.branch}: ${status}`);
    this.crew.log.event('sonar', 'quality_gate', { status, ...(previous === undefined ? {} : { previous }) });
  }

  /** Runs every queued fix job; false when the provider was unavailable, which leaves the job queued. */
  private async runFixJobs(): Promise<boolean> {
    for (let job = this.state.fixJobs[0]; job; job = this.state.fixJobs[0]) {
      if ((await this.runFixJob(job)) === 'deferred') {
        return false;
      }
    }
    return true;
  }

  private async runFixJob(job: SonarFixJob): Promise<FixOutcome> {
    const tsPath = toTsPath(job.path);
    try {
      if (await this.alreadyCommitted(job, tsPath)) {
        return this.fixCommitted(job, tsPath);
      }
      return await this.attemptFix(job, tsPath);
    } catch (error) {
      return this.fixFailed(job, tsPath, `error: ${errorMessage(error)}`);
    }
  }

  /** A crash after the fix's commit but before the ledger was saved: the commit is HEAD, made after the job started. */
  private async alreadyCommitted(job: SonarFixJob, tsPath: string): Promise<boolean> {
    if (!job.startedFromSha) {
      return false;
    }
    const { exec, config } = this.crew;
    const head = await headSha(exec, config.repo);
    return head !== job.startedFromSha && (await headMessage(exec, config.repo)) === fixCommitMessage(tsPath);
  }

  private async attemptFix(job: SonarFixJob, tsPath: string): Promise<FixOutcome> {
    const { crew } = this;
    const { exec, config } = crew;
    await sweepStaleTirion(crew);
    await resetWorkingTree(exec, config.repo, config.include);
    job.startedFromSha = await headSha(exec, config.repo);
    this.save();
    this.line(`Tirion fixing ${plural(job.issues.length, 'SonarQube finding')} in ${tsPath}`);
    const startedAt = Date.now();
    const task = buildFixTask({ tsPath, issues: job.issues, typecheck: config.typecheck, test: config.test });
    const run = await runTirion(crew, { task, prompt: FIX_PROMPT, agentId: 'lamplighter' });
    const result = parseTirionRun(run, Date.now() - startedAt);
    crew.log.event('sonar', 'fix_attempt', { path: job.path, ...result });
    if (result.outcome === 'provider_unavailable') {
      await resetWorkingTree(exec, config.repo, config.include);
      this.line(`the provider is unavailable; the fix of ${tsPath} waits (${result.reason ?? 'no reason given'})`);
      return 'deferred';
    }
    const inspection = await this.inspect(tsPath, result);
    if (!inspection.passed) {
      await resetWorkingTree(exec, config.repo, config.include);
      return this.fixFailed(job, tsPath, `${inspection.failedCheck ?? 'inspection'} failed: ${inspection.reason ?? 'no reason given'}`);
    }
    await commitAll(exec, config.repo, config.include, fixCommitMessage(tsPath));
    return this.fixCommitted(job, tsPath);
  }

  private async inspect(tsPath: string, result: LamplightResult): Promise<InspectionResult> {
    let inspection: InspectionResult;
    try {
      inspection = await inspectFix(this.crew, tsPath, result);
    } catch (error) {
      inspection = { passed: false, failedCheck: 'files', reason: errorMessage(error) };
    }
    const verdict = inspection.passed ? 'passed' : `failed ${inspection.failedCheck}: ${inspection.reason?.split('\n')[0]}`;
    this.crew.log.line('inspector', `${tsPath}: SonarQube fix ${verdict}`);
    this.crew.log.event('inspector', 'inspect_fix', { path: tsPath, ...inspection });
    return inspection;
  }

  /** Counts the attempt on the file and drops the job; returns the attempts made so far. */
  private countAttempt(job: SonarFixJob): number {
    this.state.fixJobs = this.state.fixJobs.filter((candidate) => candidate !== job);
    const file = this.crew.ledger.files.find((candidate) => candidate.path === job.path);
    if (!file?.sonar) {
      return 1;
    }
    file.sonar.fixAttempts = (file.sonar.fixAttempts ?? 0) + 1;
    return file.sonar.fixAttempts;
  }

  private async fixCommitted(job: SonarFixJob, tsPath: string): Promise<FixOutcome> {
    this.countAttempt(job);
    this.state.queued.push({ path: job.path, kind: 'fix' });
    this.save();
    const commit = await headSha(this.crew.exec, this.crew.config.repo);
    this.crew.log.line('nightclerk', `committed the SonarQube fix for ${tsPath} (${commit.slice(0, 7)}); it goes out with the next push`);
    this.crew.log.event('sonar', 'fix_committed', { path: job.path, commit });
    return 'committed';
  }

  private async fixFailed(job: SonarFixJob, tsPath: string, reason: string): Promise<FixOutcome> {
    const attempts = this.countAttempt(job);
    const retry = attempts < this.crew.config.sonar.maxFixAttempts;
    if (retry) {
      this.state.fixJobs.push({ path: job.path, issues: job.issues });
    }
    this.save();
    this.line(`the fix of ${tsPath} was not committed (${retry ? 'will retry' : 'left for a human'}): ${reason.split('\n')[0]}`);
    this.crew.log.event('sonar', 'fix_failed', { path: job.path, reason, attempts });
    await this.learn(tsPath, job.issues, `Tirion's fix was rejected: ${reason}`);
    return 'failed';
  }

  /** The Night Clerk's lesson from findings Tirion could not fix, so later files avoid them. */
  private async learn(tsPath: string, issues: readonly SonarFinding[], outcome: string): Promise<void> {
    const failure = [
      'SonarQube flags these findings in the migrated TypeScript file, and they could not be fixed:',
      ...issues.map((issue) => `- ${describeFinding(issue)}`),
      outcome,
    ].join('\n');
    await learnFromFailure(this.crew, { path: tsPath, failedCheck: 'sonarqube', failure });
  }
}
