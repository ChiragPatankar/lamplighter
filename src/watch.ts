import type { Crew, InspectionResult, LamplightResult, RecordResult } from './crew.ts';
import { combinedOutput, excerpt } from './exec.ts';
import { commitAll, headMessage, headSha, isAncestor, push, resetWorkingTree, toTsPath } from './git.ts';
import { inspectFix } from './inspector.ts';
import { parseTirionRun, runTirion, sweepStaleTirion } from './lamplighter.ts';
import { learnFromFailure } from './lessons.ts';
import { refreshMorningLedger } from './morning.ts';
import type { SonarClient, SonarIssue } from './sonar.ts';
import { type LedgerFile, saveLedger, type SonarBatch, type SonarFinding, type SonarFixJob, type SonarWatchState } from './state.ts';

/** SonarQube is asked about pending batches at most this often. */
export const POLL_INTERVAL_MS = 60_000;
/** After SonarQube was unavailable, the wait doubles up to this. */
export const LONGEST_BACKOFF_MS = 15 * 60_000;
export const FIX_PROMPT = 'Do the SonarQube fix task given on standard input.';
export const FIX_TASK_START = 'Fix SonarQube findings in exactly one file:';

const MINUTE_MS = 60_000;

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

/**
 * The SonarQube Watch: pushes lit files in batches, waits (without idling the crew) for SonarQube's analysis of
 * each push, reads SonarQube's findings on exactly those files and hands them to Tirion to fix. Everything it must
 * not lose lives in the ledger, saved atomically, so a restart picks up where it stopped. Never throws.
 */
export class SonarWatch {
  private nextPollAt = 0;
  private backoffMs = POLL_INTERVAL_MS;

  constructor(
    private readonly crew: Crew,
    private readonly client: SonarClient,
    private readonly options: WatchOptions,
  ) {}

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

  /** Between files: checks pending batches (at most once a minute), then runs queued fix jobs. */
  async betweenFiles(): Promise<void> {
    await this.safely('checking SonarQube', () => this.poll());
    await this.runFixJobs();
  }

  /**
   * At the end of the night: pushes what is left, then waits for SonarQube's analyses, fixing and re-pushing as
   * findings come in, until nothing is pending or the shift's time is up. Records the quality gate last.
   */
  async endOfNight(remainingMs: () => number): Promise<void> {
    await this.safely('pushing the last batch', async () => {
      this.collectLit();
      await this.pushBatch();
    });
    let canFix = true;
    for (;;) {
      if (canFix) {
        canFix = await this.runFixJobs();
      }
      await this.safely('pushing the fixes', () => this.pushBatch());
      const pending = this.pending().length;
      if (pending === 0) {
        break;
      }
      const left = remainingMs();
      if (left <= 0) {
        this.line(`time is up: leaving ${plural(pending, 'batch', 'batches')} for SonarQube to analyze before the next shift`);
        break;
      }
      const wait = this.nextPollAt - this.now();
      if (wait > 0) {
        await this.options.sleep(Math.min(wait, left));
      }
      await this.safely('checking SonarQube', () => this.poll());
    }
    await this.recordQualityGate();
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
    const sha = await headSha(exec, config.repo);
    const result = await push(exec, config.repo);
    if (result.exitCode !== 0) {
      this.line(`push failed, will try again with the next batch: ${excerpt(combinedOutput(result), 200)}`);
      return;
    }
    const paths = [...new Set(queued.map((entry) => toTsPath(entry.path)))];
    const batch: SonarBatch = { number: batches.length + 1, sha, paths, pushedAt: this.crew.clock().toISOString(), status: 'pending' };
    batches.push(batch);
    this.state.queued = [];
    this.save();
    this.nextPollAt = Math.max(this.nextPollAt, this.now() + POLL_INTERVAL_MS);
    this.line(`pushed batch ${batch.number} (${plural(paths.length, 'file')}, ${sha.slice(0, 7)}); SonarQube will analyze it`);
    this.crew.log.event('sonar', 'batch_pushed', { batch: batch.number, sha, paths });
  }

  private unavailable(error: unknown): void {
    this.nextPollAt = this.now() + this.backoffMs;
    this.line(`SonarQube unavailable (${errorMessage(error)}); asking again in ${Math.round(this.backoffMs / MINUTE_MS)} min`);
    this.crew.log.event('sonar', 'sonar_unavailable', { reason: errorMessage(error) });
    this.backoffMs = Math.min(LONGEST_BACKOFF_MS, this.backoffMs * 2);
  }

  /** The newest analysis's revision; undefined when there is none yet or SonarQube cannot be asked. */
  private async newestRevision(): Promise<string | undefined> {
    try {
      const [newest] = await this.client.latestAnalyses();
      this.nextPollAt = this.now() + POLL_INTERVAL_MS;
      this.backoffMs = POLL_INTERVAL_MS;
      return newest?.revision;
    } catch (error) {
      this.unavailable(error);
      return undefined;
    }
  }

  /** SonarQube may skip pushes, so an analysis of a later commit covers the batch too. */
  private async covers(batch: SonarBatch, revision: string): Promise<boolean> {
    return revision === batch.sha || isAncestor(this.crew.exec, this.crew.config.repo, batch.sha, revision);
  }

  private async poll(): Promise<void> {
    const pending = this.pending();
    if (pending.length === 0 || this.now() < this.nextPollAt) {
      return;
    }
    let revision = await this.newestRevision();
    for (const batch of pending) {
      let checked = false;
      if (revision !== undefined && (await this.covers(batch, revision))) {
        checked = await this.checkBatch(batch, revision);
        // SonarQube went away mid-poll: only the time limits apply to the rest.
        revision = checked ? revision : undefined;
      }
      if (!checked && this.timedOut(batch)) {
        this.markUnanalyzed(batch);
      }
    }
  }

  private timedOut(batch: SonarBatch): boolean {
    return this.now() - Date.parse(batch.pushedAt) > this.crew.config.sonar.analysisTimeoutMinutes * MINUTE_MS;
  }

  private markUnanalyzed(batch: SonarBatch): void {
    const checkedAt = this.crew.clock().toISOString();
    for (const tsPath of batch.paths) {
      const file = this.fileFor(tsPath);
      if (file) {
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

  /** Reads SonarQube's findings on the batch's files and judges each; false when SonarQube cannot be asked. */
  private async checkBatch(batch: SonarBatch, revision: string): Promise<boolean> {
    let issues: SonarIssue[];
    try {
      issues = await this.client.openIssues(batch.paths);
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
    batch.checkedAt = this.crew.clock().toISOString();
    this.save();
    this.line(`batch ${batch.number} analyzed: ${this.describeTally(tally)}`);
    this.crew.log.event('sonar', 'batch_analyzed', { batch: batch.number, revision, ...tally });
    await this.recordQualityGate();
    await refreshMorningLedger(this.crew);
    return true;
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
    this.crew.log.line('nightclerk', `committed the SonarQube fix for ${tsPath} (${commit.slice(0, 7)}); it goes out with the next batch`);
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
