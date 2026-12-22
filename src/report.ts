import { basename, isAbsolute, posix, relative, win32 } from 'node:path';
import type { Briefing } from './briefing.ts';
import { STATUS_LABELS } from './city-data.ts';
import { toTsPath } from './git.ts';
import { pullRequestUrl } from './github.ts';
import type { LearnedLesson } from './lessons.ts';
import { eventNumber as num, eventText as str, type NightMoment, nightMoments, type PowerCut, powerCuts } from './night-moments.ts';
import { mainBranchName, promotionStatus } from './promotion.ts';
import {
  type CurvePoint,
  type FileStatus,
  type Ledger,
  type LedgerFile,
  learningCurve,
  type SonarFinding,
  type SonarStatus,
  type StatusCounts,
  summarize,
} from './state.ts';
import { plural, trimEndWhere } from './text.ts';

/** One line of events.jsonl. */
export interface NightEvent {
  at: string;
  agent: string;
  event: string;
  [key: string]: unknown;
}

/** Everything the Morning Ledger is made from. */
export interface ReportInputs {
  ledger: Ledger;
  events: readonly NightEvent[];
  lessons: readonly LearnedLesson[];
  /** Each ledger path's size in lines; a missing path counts as 0. */
  lines: Readonly<Record<string, number>>;
  /** When the report is written. */
  now: Date;
  /** How the report names the target repo; derived from the ledger's path when absent. */
  repo?: RepoIdentity;
  /** The Night Clerk's dawn briefing of this run, once written. */
  briefing?: Briefing;
  /** Held files' last attempts, by ledger path. */
  patches?: Readonly<Record<string, HeldPatch>>;
  /** What Omega's trace file holds; absent when it was not read. */
  omega?: OmegaTraces;
  /**
   * Tirion's hourly cost report for the target repo's workspace (`tirion savings ... --format csv`), asked for only
   * when the final report is written and some Tirion run recorded no cost; absent otherwise.
   */
  tirionCostCsv?: string;
}

/** A held file's last attempt, kept as a patch file in the runs dir. */
export interface HeldPatch {
  /** The patch's file name, e.g. "source__add.js.patch". */
  file: string;
  /** Where it is from the Morning Ledger's folder, as a link, e.g. "patches/source__add.js.patch". */
  href: string;
  /** Where it is from the target repo, for `git apply`, e.g. "../lamplighter/runs/patches/source__add.js.patch". */
  applyPath: string;
  /** The diff itself. */
  diff: string;
}

/** Omega's trace of the night, from its trace file. */
export interface OmegaTraces {
  /** Whether a trace file was found. */
  recorded: boolean;
  events: number;
  /** Workflow checkpoints among the events. */
  checkpoints: number;
  /** Whether the Future AGI keys were set, so Omega sent its traces there too. */
  futureAgi: boolean;
}

/** The target repo as a public page may name it: never an absolute path. */
export interface RepoIdentity {
  /** e.g. "ramda/ramda" from the origin remote, or the folder's name. */
  name: string;
  /** Where the repo is, relative to Lamplighter, e.g. "../ramda"; the name when no relative path exists. */
  location: string;
  /** "owner/name" when the origin remote is on GitHub, so the page can link to commits. */
  github?: string;
}

export interface ReportFile {
  path: string;
  status: FileStatus;
  attempts: number;
  lines: number;
  sabotage?: LedgerFile['sabotage'];
  lessonsUsed: number;
  /** Milliseconds since the night started; undefined when unknown. */
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  /** The migration commit, once there is one. */
  commit?: string;
  /** What SonarQube said about the lit file; undefined when the Watch never checked it. */
  sonar?: ReportSonar;
  /** "Merged into master" or "Waiting in the pull request: <reason>"; undefined when the file was not pushed. */
  merge?: string;
}

export interface ReportSonar {
  status: SonarStatus;
  /** Findings still open. */
  issues: SonarFinding[];
  /** Findings Tirion fixed tonight. */
  fixed: SonarFinding[];
  fixAttempts: number;
}

/** A migrated file SonarQube still flags after Tirion's fix attempts. */
export interface SonarNote {
  /** The .ts path SonarQube knows. */
  path: string;
  issues: SonarFinding[];
  fixAttempts: number;
}

/** The SonarQube Watch's night, for the tile and its section. */
export interface SonarSummary {
  /** Whether the Watch ran at all. */
  watched: boolean;
  /** Files SonarQube analyzed: clean, fixed or with findings. */
  analyzed: number;
  clean: number;
  fixed: number;
  withIssues: number;
  unanalyzed: number;
  /** Batches pushed for SonarQube to analyze. */
  batches: number;
  /** Findings Tirion fixed tonight, by rule, most first. */
  fixedByRule: { rule: string; count: number }[];
  qualityGate?: { status: string; checkedAt: string };
  /** The quality gate of the night's latest pull request, as the Watch last read it. */
  pullRequestGate?: { number: number; status: string; checkedAt: string };
  notes: SonarNote[];
  /** How far the night's work got: into the main branch, or waiting in the pull request; absent before the Watch merged. */
  promotion?: ReportPromotion;
}

/** Something that keeps the main branch waiting, with the findings when it is a file. */
export interface PromotionBlocker {
  /** e.g. "source/T.ts has 1 SonarQube finding (left for a human)" or "the pull request's quality gate is ERROR". */
  reason: string;
  /** The .ts path of the file that blocks, when it is a file. */
  path?: string;
  findings: SonarFinding[];
}

/** The main branch moves only over what SonarQube passed in the pull request; the rest waits there. */
export interface ReportPromotion {
  /** The main branch, e.g. "master". */
  branch: string;
  /** The branch the crew pushes to, e.g. "night-shift". */
  workBranch: string;
  /** Lit files merged into the main branch. */
  merged: number;
  /** Lit files pushed to the work branch, not merged yet. */
  waiting: number;
  /** Why they wait: each blocking file and its findings, or the gate; empty when nothing waits. */
  blockers: PromotionBlocker[];
  pullRequest?: { number: number; url: string };
  /** What a human runs in the target repo to review what waits. */
  reviewCommand: string;
  /** A fast-forward of the main branch git refused, in words: it needs a human. */
  rejected?: string;
}

export interface District {
  /** The folder, e.g. "source/internal". */
  path: string;
  /** Its name in the city, e.g. "The Workshops". */
  name: string;
  files: ReportFile[];
}

export interface ReportCurvePoint {
  hour: number;
  files: number;
  firstAttemptLit: number;
  /** From 0 to 1; undefined in an hour when only lessons were learned. */
  rate?: number;
  lessonsUsed: number;
  lessonsLearned: number;
}

export interface HeldFile {
  path: string;
  attempts: number;
  /** The check that held it, e.g. "test" or "saboteur". */
  check: string;
  detail: string;
  commit?: string;
  /** Tirion's last attempt, when one was kept; its diff capped for embedding in the page. */
  patch?: HeldPatch;
}

export interface ReportLesson {
  text: string;
  tags: string[];
  learnedFrom?: string;
  failedCheck?: string;
  learnedAt: string;
}

export type IncidentKind = 'shift' | 'restart' | 'resume' | 'interrupted' | 'break' | 'stale_tirion' | 'sonar';

export interface Incident {
  at: string;
  kind: IncidentKind;
  text: string;
}

export interface TirionUsage {
  /** Every Tirion run: migrations plus the Saboteur's attacks. */
  runs: number;
  migrations: number;
  attacks: number;
  /** Tokens the migrations reported. */
  tokens: number;
  /** Tokens per migration that reported any, rounded; 0 without any. */
  tokensPerRun: number;
}

/** Where the night's Tirion cost comes from: its runs' own results, its hourly cost report, or nowhere. */
export type TirionCostSource = 'runs' | 'tirion-hourly' | 'unknown';

/** What Tirion's work cost tonight, as Tirion itself estimated it at API list prices. */
export interface TirionCost {
  source: TirionCostSource;
  /** Millionths of a dollar; absent when unknown. */
  usdMicros?: number;
  /** The part a subscription plan covered, in millionths of a dollar; absent when Tirion did not say. */
  coveredUsdMicros?: number;
  /** True when whole hours of Tirion's report stand in for the run, so a little work around it may be counted. */
  approximate: boolean;
  /** The plan that covered it, e.g. "Claude plan"; absent when nothing was covered or Tirion did not say. */
  plan?: string;
}

export interface ReportModel {
  runId: string;
  /** The repo's public name, e.g. "ramda/ramda". */
  repoName: string;
  /** Where the repo is, relative, e.g. "../ramda"; never absolute. */
  repoLocation: string;
  /** "owner/name" on GitHub, when the origin remote is there. */
  repoGithub?: string;
  generatedAt: string;
  night: { start: string; end: string; durationMs: number };
  total: number;
  counts: StatusCounts;
  /** Files with at least one attempt. */
  attempted: number;
  survived: number;
  restarts: number;
  files: ReportFile[];
  districts: District[];
  curve: ReportCurvePoint[];
  held: HeldFile[];
  lessons: ReportLesson[];
  incidents: Incident[];
  tirion: TirionUsage;
  /** What Tirion's work cost, from its runs' results or its hourly cost report; never from a model. */
  tirionCost: TirionCost;
  sonar: SonarSummary;
  /** The Night Clerk's dawn briefing; absent until a shift has ended normally. */
  briefing?: { text: string; source: Briefing['source'] };
  omega: OmegaTraces;
  /** Each time the shift was killed or stopped and came back, from the log. */
  powerCuts: PowerCut[];
  /** The night's moments, oldest first, for the replay's captions. */
  moments: NightMoment[];
  /** The Night Clerk's model as the night recorded it, e.g. "ollama:qwen3:8b"; absent when not recorded. */
  clerkModel?: string;
}

const HOUR_MS = 3_600_000;
/** The Lamplighter Gazette, written next to the Morning Ledger. */
export const GAZETTE_FILE = 'morning-gazette.html';
/** A patch longer than this is cut short in the page; the patch file has all of it. */
export const PATCH_EMBED_CHARS = 40_000;
export const PATCH_TRUNCATED = '\n... truncated, see the patch file\n';
const MAX_DETAIL_CHARS = 160;

/** The events in events.jsonl; a line that is not an event (e.g. cut short by a crash) is skipped. */
export function parseEvents(text: string): NightEvent[] {
  const events: NightEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    try {
      const value: unknown = JSON.parse(line);
      if (isEvent(value)) {
        events.push(value);
      }
    } catch {
      // A torn last line after a crash: nothing to report from it.
    }
  }
  return events;
}

function isEvent(value: unknown): value is NightEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.at === 'string' && typeof record.event === 'string' && !Number.isNaN(Date.parse(record.at));
}

/** A file's size in lines, as an editor counts them. */
export function countLines(text: string): number {
  if (text === '') {
    return 0;
  }
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

const DISTRICT_NAMES: Record<string, string> = {
  internal: 'The Workshops',
  lib: 'The Library',
  utils: 'The Market',
  util: 'The Market',
  helpers: 'The Market',
  components: 'The Arcade',
  test: 'The Proving Grounds',
  tests: 'The Proving Grounds',
  core: 'The Citadel',
  api: 'The Harbour',
};

function titleCase(word: string): string {
  return word
    .split(/[-_.\s]+/)
    .filter((part) => part !== '')
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

/** The shallowest folder is the Old Town; a known folder name gets its own name, any other a Quarter. */
export function districtName(folder: string, isOldTown: boolean): string {
  if (isOldTown) {
    return 'The Old Town';
  }
  const base = posix.basename(folder);
  return DISTRICT_NAMES[base] ?? `The ${titleCase(base) || 'Outer'} Quarter`;
}

function depth(folder: string): number {
  return folder === '.' ? 0 : folder.split('/').length;
}

/** Files grouped by folder, folders in order of their first file, files in the Surveyor's order. */
export function groupDistricts(files: readonly ReportFile[]): District[] {
  const byFolder = new Map<string, ReportFile[]>();
  for (const file of files) {
    const folder = posix.dirname(file.path);
    const group = byFolder.get(folder) ?? [];
    group.push(file);
    byFolder.set(folder, group);
  }
  const folders = [...byFolder.keys()];
  const shallowest = Math.min(...folders.map(depth));
  const oldTown = folders.find((folder) => depth(folder) === shallowest);
  return folders.map((folder) => ({
    path: folder,
    name: districtName(folder, folder === oldTown),
    files: byFolder.get(folder) ?? [],
  }));
}

function msSince(start: number, iso: string | undefined): number | undefined {
  if (!iso) {
    return undefined;
  }
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : Math.max(0, at - start);
}

function reportFile(file: LedgerFile, start: number, lines: Readonly<Record<string, number>>, merge: ReadonlyMap<string, string>): ReportFile {
  const mergeText = merge.get(toTsPath(file.path));
  return {
    path: file.path,
    status: file.status,
    attempts: file.attempts,
    lines: lines[file.path] ?? 0,
    sabotage: file.sabotage,
    lessonsUsed: file.lessonsUsed ?? 0,
    startedAt: msSince(start, file.startedAt),
    finishedAt: msSince(start, file.finishedAt),
    durationMs: file.durationMs,
    commit: file.commit,
    ...(file.sonar ? { sonar: reportSonar(file.sonar) } : {}),
    ...(file.status === 'lit' && mergeText ? { merge: mergeText } : {}),
  };
}

/** How a lit file's merge text starts when it waits in the pull request; the reason follows. */
export const WAITING_PREFIX = 'Waiting in the pull request: ';

/** Each pushed file's place in words, by .ts path: "Merged into master" or "Waiting in the pull request: <reason>". */
export function mergeTexts(ledger: Ledger): Map<string, string> {
  const texts = new Map<string, string>();
  if (!ledger.sonar?.branch) {
    return texts;
  }
  const status = promotionStatus(ledger.sonar, ledger.files);
  for (const path of status.merged) {
    texts.set(path, `Merged into ${ledger.sonar.branch}`);
  }
  for (const [path, reason] of status.waiting) {
    texts.set(path, `${WAITING_PREFIX}${reason}`);
  }
  return texts;
}

function issuesOf(ledger: Ledger, tsPath: string | undefined): SonarFinding[] {
  return tsPath === undefined ? [] : (ledger.files.find((file) => toTsPath(file.path) === tsPath)?.sonar?.issues ?? []);
}

/** Merged and waiting files, why they wait, and where to look; undefined for a ledger the Watch never merged from. */
export function reportPromotion(ledger: Ledger): ReportPromotion | undefined {
  const state = ledger.sonar;
  if (!state?.branch || !state.workBranch) {
    return undefined;
  }
  const { merged, waiting, plan } = promotionStatus(state, ledger.files);
  const reasons = plan.blockers.length > 0 ? plan.blockers : [...new Set(waiting.values())].map((reason) => ({ reason, path: undefined }));
  const branch = mainBranchName(state);
  const pullRequest = state.pullRequest;
  const rejected = state.mergeRejected;
  return {
    branch,
    workBranch: state.workBranch,
    merged: merged.length,
    waiting: waiting.size,
    blockers: waiting.size === 0 ? [] : reasons.map(({ reason, path }) => ({ reason, ...(path === undefined ? {} : { path }), findings: issuesOf(ledger, path) })),
    ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequestUrl(pullRequest.repo, pullRequest.number) } } : {}),
    reviewCommand: `git log origin/${branch}..origin/${state.workBranch}`,
    ...(rejected ? { rejected: `git refused to fast-forward ${branch} to ${rejected.sha.slice(0, 7)}: ${firstLine(rejected.reason)}` } : {}),
  };
}

function reportSonar(sonar: NonNullable<LedgerFile['sonar']>): ReportSonar {
  return { status: sonar.status, issues: sonar.issues, fixed: sonar.fixed ?? [], fixAttempts: sonar.fixAttempts ?? 0 };
}

/** Counts by SonarQube status, the findings fixed by rule, the quality gate and the files left for a human. */
export function sonarSummary(ledger: Ledger): SonarSummary {
  const checked = ledger.files.filter((file) => file.sonar !== undefined);
  const count = (status: SonarStatus) => checked.filter((file) => file.sonar?.status === status).length;
  const rules = new Map<string, number>();
  for (const finding of checked.flatMap((file) => file.sonar?.fixed ?? [])) {
    rules.set(finding.rule, (rules.get(finding.rule) ?? 0) + 1);
  }
  const [clean, fixed, withIssues] = [count('clean'), count('fixed'), count('issues')];
  const promotion = reportPromotion(ledger);
  return {
    watched: ledger.sonar !== undefined || checked.length > 0,
    analyzed: clean + fixed + withIssues,
    clean,
    fixed,
    withIssues,
    unanalyzed: count('unanalyzed'),
    batches: ledger.sonar?.batches.length ?? 0,
    fixedByRule: [...rules].map(([rule, total]) => ({ rule, count: total })).sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule)),
    ...(ledger.sonar?.qualityGate ? { qualityGate: ledger.sonar.qualityGate } : {}),
    ...pullRequestGate(ledger),
    notes: checked
      .filter((file) => file.sonar?.status === 'issues')
      .map((file) => ({ path: toTsPath(file.path), issues: file.sonar?.issues ?? [], fixAttempts: file.sonar?.fixAttempts ?? 0 })),
    ...(promotion ? { promotion } : {}),
  };
}

function pullRequestGate(ledger: Ledger): Pick<SonarSummary, 'pullRequestGate'> {
  const pullRequest = ledger.sonar?.pullRequest;
  const gate = pullRequest?.qualityGate;
  return pullRequest && gate ? { pullRequestGate: { number: pullRequest.number, status: gate.status, checkedAt: gate.checkedAt } } : {};
}

function firstLine(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '') ?? '';
  const trimmed = line.trim();
  return trimmed.length > MAX_DETAIL_CHARS ? `${trimmed.slice(0, MAX_DETAIL_CHARS - 1)}…` : trimmed;
}

const CHECK_PREFIX = /^([a-z]+) failed: ([\s\S]*)$/;

/** Which check held the file, and what it said, short. */
export function describeHold(file: LedgerFile): { check: string; detail: string } {
  const reason = file.reason ?? '';
  if (file.sabotage === 'broken' && reason.startsWith('The Saboteur')) {
    return { check: 'saboteur', detail: firstLine(file.sabotageReason ?? reason) };
  }
  const failed = CHECK_PREFIX.exec(reason);
  if (failed) {
    return { check: failed[1], detail: firstLine(failed[2]) };
  }
  const colon = reason.indexOf(': ');
  if (colon > 0 && colon < 40) {
    return { check: reason.slice(0, colon), detail: firstLine(reason.slice(colon + 2)) };
  }
  return { check: 'inspection', detail: firstLine(reason) || 'no reason recorded' };
}

/** A patch as the page embeds it: at most PATCH_EMBED_CHARS, then a note. */
export function capPatch(diff: string): string {
  return diff.length > PATCH_EMBED_CHARS ? `${diff.slice(0, PATCH_EMBED_CHARS)}${PATCH_TRUNCATED}` : diff;
}

function heldFiles(ledger: Ledger, patches: Readonly<Record<string, HeldPatch>>): HeldFile[] {
  return ledger.files
    .filter((file) => file.status === 'held')
    .map((file) => {
      const patch = patches[file.path];
      return {
        path: file.path,
        attempts: file.attempts,
        ...describeHold(file),
        commit: file.commit,
        ...(patch ? { patch: { ...patch, diff: capPatch(patch.diff) } } : {}),
      };
    });
}

function hourOf(start: number, iso: string): number {
  return Math.max(0, Math.floor((Date.parse(iso) - start) / HOUR_MS)) + 1;
}

/** The learning curve with the lessons learned in each hour; an hour with lessons but no finished file has no rate. */
export function curveWithLessons(curve: readonly CurvePoint[], lessons: readonly LearnedLesson[], start: number): ReportCurvePoint[] {
  const hours = new Map<number, ReportCurvePoint>();
  for (const point of curve) {
    hours.set(point.hour, { ...point, lessonsLearned: 0 });
  }
  for (const lesson of lessons) {
    if (Number.isNaN(Date.parse(lesson.learnedAt))) {
      continue;
    }
    const hour = hourOf(start, lesson.learnedAt);
    const point = hours.get(hour) ?? { hour, files: 0, firstAttemptLit: 0, lessonsUsed: 0, lessonsLearned: 0 };
    point.lessonsLearned += 1;
    hours.set(hour, point);
  }
  return [...hours.values()].sort((a, b) => a.hour - b.hour);
}

export { plural };

function resumedCounts(event: NightEvent): string {
  const counts = event.counts;
  if (typeof counts !== 'object' || counts === null) {
    return '';
  }
  const { lit, held } = counts as Partial<StatusCounts>;
  return typeof lit === 'number' && typeof held === 'number' ? `, with ${lit} lit and ${held} held` : '';
}

function resumedFileText(event: NightEvent): string {
  const next = Array.isArray(event.next) && typeof event.next[0] === 'string' ? event.next[0] : 'the start';
  const completed = Array.isArray(event.completed) ? event.completed : [];
  const skipped = completed.filter((step): step is string => typeof step === 'string' && step !== 'input');
  const skipping = skipped.length > 0 ? `, skipping ${skipped.join(', ')}` : '';
  return `Picked up ${str(event, 'path')} at step ${next}${skipping}`;
}

type Describe = (event: NightEvent) => string;

const INCIDENTS: Record<string, [IncidentKind, Describe]> = {
  plan: ['shift', (event) => `The night began: the Surveyor planned ${plural(num(event, 'fileCount') ?? 0, 'file')}`],
  resume: ['restart', (event) => `Restart #${str(event, 'resumedCount')}: the crew came back${resumedCounts(event)}`],
  resume_file: ['resume', resumedFileText],
  interrupted: ['interrupted', (event) => `The shift was interrupted (${str(event, 'signal')})`],
  break: ['break', (event) => `Provider limit on ${str(event, 'path')}: the crew took a ${str(event, 'minutes')} minute break`],
  stale_tirion_stopped: ['stale_tirion', (event) => `Stopped a leftover Tirion from an earlier shift (pid ${str(event, 'pid')})`],
  shift_end: ['shift', (event) => `The shift ended (${str(event, 'stopReason')})`],
  batch_analyzed: [
    'sonar',
    (event) =>
      `SonarQube analyzed batch ${str(event, 'batch')}: ${num(event, 'clean') ?? 0} clean, ${num(event, 'fixed') ?? 0} fixed, ${num(event, 'issues') ?? 0} with findings`,
  ],
  batch_unanalyzed: ['sonar', (event) => `SonarQube did not analyze batch ${str(event, 'batch')} in time`],
  batch_merged: [
    'sonar',
    (event) => `SonarQube passed ${plural(num(event, 'files') ?? 0, 'file')}: merged into ${str(event, 'branch')} at ${str(event, 'sha').slice(0, 7)}`,
  ],
  merge_rejected: ['sonar', (event) => `git refused to fast-forward ${str(event, 'branch')} to ${str(event, 'sha').slice(0, 7)}: it needs a human`],
};

/** The night's notable moments, oldest first. */
export function incidents(events: readonly NightEvent[]): Incident[] {
  const found: Incident[] = [];
  for (const event of events) {
    const incident = INCIDENTS[event.event];
    if (incident) {
      found.push({ at: event.at, kind: incident[0], text: incident[1](event) });
    }
  }
  return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function tirionUsage(events: readonly NightEvent[]): TirionUsage {
  const migrations = events.filter((event) => event.event === 'lamplight');
  const attacks = events.filter((event) => event.event === 'sabotage' && event.verdict !== 'skipped').length;
  const reported = migrations.map((event) => num(event, 'tokens')).filter((tokens): tokens is number => tokens !== undefined);
  const tokens = reported.reduce((sum, value) => sum + value, 0);
  return {
    runs: migrations.length + attacks,
    migrations: migrations.length,
    attacks,
    tokens,
    tokensPerRun: reported.length > 0 ? Math.round(tokens / reported.length) : 0,
  };
}

/** The events of a Tirion run: a migration, a SonarQube fix, or an attack (a skipped attack ran no Tirion). */
function isTirionRun(event: NightEvent): boolean {
  return event.event === 'lamplight' || event.event === 'fix_attempt' || (event.event === 'sabotage' && event.verdict !== 'skipped');
}

/** The sum of the runs' recorded costs; undefined when any Tirion run recorded none, or no run is in the events. */
function recordedCost(events: readonly NightEvent[]): Pick<TirionCost, 'usdMicros' | 'coveredUsdMicros'> | undefined {
  const runs = events.filter(isTirionRun);
  const costs = runs.map((event) => num(event, 'costUsdMicros'));
  // Without a single run in the events, $0 would be a claim the events cannot back.
  if (costs.length === 0 || costs.some((cost) => cost === undefined)) {
    return undefined;
  }
  const covered = runs.map((event) => num(event, 'coveredUsdMicros')).filter((value): value is number => value !== undefined);
  return {
    usdMicros: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
    ...(covered.length > 0 ? { coveredUsdMicros: covered.reduce((sum, value) => sum + value, 0) } : {}),
  };
}

/** Whether the report needs Tirion's hourly cost report: some Tirion run of the night recorded no cost. */
export function needsTirionCostReport(events: readonly NightEvent[]): boolean {
  return recordedCost(events) === undefined;
}

/** The arguments that ask Tirion for its hourly cost report of the workspace it runs in. */
export const TIRION_COST_REPORT_ARGS = ['savings', '--scope', 'workspace', '--by', 'time', '--time-bucket', 'hourly', '--format', 'csv'] as const;

function csvCells(line: string): string[] {
  return trimEndWhere(line, (char) => char === '\r').split(',');
}

interface CostColumns {
  at: number;
  usd: number;
}

/** One row of the report: whether its hour is in the run, and its estimate (0 unpriced); undefined when unreadable. */
function readBucket(cells: readonly string[], columns: CostColumns, firstHour: number, end: number): { inRun: boolean; micros: number } | undefined {
  const bucket = Date.parse(cells[columns.at] ?? '');
  if (Number.isNaN(bucket)) {
    return undefined;
  }
  if (bucket < firstHour || bucket > end) {
    return { inRun: false, micros: 0 };
  }
  const value = (cells[columns.usd] ?? '').trim();
  const micros = value === '' || value === '-' ? 0 : Number(value);
  return Number.isFinite(micros) ? { inRun: true, micros } : undefined;
}

/**
 * Sums `estimated_usd_micros` of Tirion's hourly cost report (columns found by their header names) over the buckets
 * from the hour the run started up to its end. Undefined when the report cannot be read or has no bucket in the run.
 */
export function sumHourlyCost(csv: string, start: number, end: number): number | undefined {
  const [header, ...rows] = csv.split('\n').filter((line) => line.trim() !== '');
  const names = header === undefined ? [] : csvCells(header).map((name) => name.trim());
  const columns: CostColumns = { at: names.indexOf('bucket_start_at'), usd: names.indexOf('estimated_usd_micros') };
  if (columns.at === -1 || columns.usd === -1) {
    return undefined;
  }
  const firstHour = Math.floor(start / HOUR_MS) * HOUR_MS;
  let total = 0;
  let inRun = 0;
  for (const row of rows) {
    const bucket = readBucket(csvCells(row), columns, firstHour, end);
    if (bucket === undefined) {
      return undefined;
    }
    inRun += bucket.inRun ? 1 : 0;
    total += bucket.micros;
  }
  return inRun > 0 ? total : undefined;
}

/** The subscription plan, named after the vendor of Tirion's model as the night recorded it. */
export function planName(model: string | undefined): string {
  const name = model?.toLowerCase() ?? '';
  if (name.includes('claude')) {
    return 'Claude plan';
  }
  return name.includes('gpt') ? 'ChatGPT plan' : 'subscription plan';
}

/** Tirion's model, as the night's last `tirion` event recorded it. */
function tirionModelOf(events: readonly NightEvent[]): string | undefined {
  const model = events.filter((event) => event.event === 'tirion' && typeof event.model === 'string').at(-1)?.model;
  return typeof model === 'string' && model !== '' ? model : undefined;
}

/**
 * What Tirion's work cost: the runs' recorded costs when every run has one; else Tirion's hourly cost report over the
 * run's hours (approximate); else unknown. Never throws.
 */
export function tirionCost(events: readonly NightEvent[], costCsv: string | undefined, span: { start: number; end: number }): TirionCost {
  const recorded = recordedCost(events);
  if (recorded) {
    const covered = (recorded.coveredUsdMicros ?? 0) > 0;
    return { source: 'runs', ...recorded, approximate: false, ...(covered ? { plan: planName(tirionModelOf(events)) } : {}) };
  }
  const hourly = costCsv === undefined ? undefined : sumHourlyCost(costCsv, span.start, span.end);
  return hourly === undefined ? { source: 'unknown', approximate: false } : { source: 'tirion-hourly', usdMicros: hourly, approximate: true };
}

/** A git remote's host and "owner/name"; undefined when the URL has neither. */
export function parseRemote(url: string): { host: string; name: string } | undefined {
  const trimmed = trimEndWhere(url.trim(), (char) => char === '/').replace(/\.git$/, '');
  if (trimmed === '') {
    return undefined;
  }
  // scp-style "git@host:owner/name" has no scheme; everything else is a URL with a path.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);
  let host: string;
  let path: string;
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      ({ hostname: host, pathname: path } = new URL(trimmed));
    } catch {
      return undefined;
    }
  }
  const parts = path.split('/').filter((part) => part !== '');
  if (parts.length < 2) {
    return undefined;
  }
  const name = parts.slice(-2).join('/');
  return /^[\w.-]+\/[\w.-]+$/.test(name) ? { host: host.toLowerCase(), name } : undefined;
}

/** "owner/name" from a git remote URL (https, ssh or scp-style, with or without .git); undefined when none fits. */
export function parseRemoteName(url: string): string | undefined {
  return parseRemote(url)?.name;
}

function folderName(path: string): string {
  const trimmed = trimEndWhere(path, (char) => char === '/' || char === '\\');
  return (win32.isAbsolute(trimmed) && !isAbsolute(trimmed) ? win32.basename(trimmed) : basename(trimmed)) || 'the repo';
}

/**
 * How the page names the target repo: its origin remote as "owner/name", else its folder's name; and where it is,
 * relative to `cwd`. An absolute path is never returned, as the page is meant to be shared.
 */
export function repoIdentity(targetRepo: string, remoteUrl: string | undefined, cwd?: string): RepoIdentity {
  const remote = remoteUrl ? parseRemote(remoteUrl) : undefined;
  const name = remote?.name ?? folderName(targetRepo);
  const github = remote?.host === 'github.com' ? { github: remote.name } : {};
  const absolute = isAbsolute(targetRepo) || win32.isAbsolute(targetRepo);
  if (!absolute) {
    return { name, location: targetRepo, ...github };
  }
  const fromCwd = cwd === undefined ? '' : relative(cwd, targetRepo);
  const usable = fromCwd !== '' && !isAbsolute(fromCwd) && !win32.isAbsolute(fromCwd);
  return { name, location: usable ? fromCwd : name, ...github };
}

/** The night runs from the ledger's start, or an earlier event, to the latest event or finished file. */
function nightSpan(ledger: Ledger, events: readonly NightEvent[]): { start: number; end: number } {
  const times = [
    ...events.map((event) => Date.parse(event.at)),
    ...ledger.files.map((file) => (file.finishedAt ? Date.parse(file.finishedAt) : Number.NaN)),
  ].filter((time) => !Number.isNaN(time));
  const started = Date.parse(ledger.run.startedAt);
  const start = Math.min(Number.isNaN(started) ? Infinity : started, ...times);
  const safeStart = Number.isFinite(start) ? start : 0;
  return { start: safeStart, end: Math.max(safeStart, ...times) };
}

const NO_TRACES: OmegaTraces = { recorded: false, events: 0, checkpoints: 0, futureAgi: false };

/** Whether Future AGI tracing was on, as the night recorded it; else as the inputs say. */
function omegaTraces(events: readonly NightEvent[], omega: OmegaTraces | undefined): OmegaTraces {
  const traced = events.filter((event) => event.event === 'tracing' && typeof event.futureAgi === 'boolean').at(-1);
  const base = omega ?? NO_TRACES;
  return traced ? { ...base, futureAgi: traced.futureAgi === true } : base;
}

/** The Morning Ledger's content, from the ledger, the events and the lessons. */
export function buildReport({ ledger, events, lessons, lines, now, repo, briefing, patches = {}, omega, tirionCostCsv }: ReportInputs): ReportModel {
  const { start, end } = nightSpan(ledger, events);
  const merge = mergeTexts(ledger);
  const files = ledger.files.map((file) => reportFile(file, start, lines, merge));
  const identity = repo ?? repoIdentity(ledger.run.targetRepo, undefined);
  const held = heldFiles(ledger, patches);
  const clerkModel = clerkModelOf(events);
  return {
    runId: ledger.run.id,
    repoName: identity.name,
    repoLocation: identity.location,
    ...(identity.github ? { repoGithub: identity.github } : {}),
    generatedAt: now.toISOString(),
    night: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), durationMs: end - start },
    total: ledger.files.length,
    counts: summarize(ledger),
    attempted: ledger.files.filter((file) => file.attempts > 0).length,
    survived: ledger.files.filter((file) => file.status === 'lit' && file.sabotage === 'survived').length,
    restarts: ledger.run.resumedCount,
    files,
    districts: groupDistricts(files),
    curve: curveWithLessons(learningCurve(ledger), lessons, start),
    held,
    lessons: lessons.map(({ text, tags, learnedFrom, failedCheck, learnedAt }) => ({ text, tags, learnedFrom, failedCheck, learnedAt })),
    incidents: incidents(events),
    tirion: tirionUsage(events),
    tirionCost: tirionCost(events, tirionCostCsv, { start, end }),
    sonar: sonarSummary(ledger),
    ...(briefing?.runId === ledger.run.id ? { briefing: { text: briefing.text, source: briefing.source } } : {}),
    omega: omegaTraces(events, omega),
    powerCuts: powerCuts(events),
    moments: nightMoments(ledger, events, held),
    ...(clerkModel ? { clerkModel } : {}),
  };
}

/** The Night Clerk's model, as the night's last `clerk` event recorded it. */
function clerkModelOf(events: readonly NightEvent[]): string | undefined {
  const model = events.filter((event) => event.event === 'clerk' && typeof event.model === 'string').at(-1)?.model;
  return typeof model === 'string' && model !== '' ? model : undefined;
}

// --- Formatting shared by both renderers ---

/** e.g. "7 h 12 min", "42 min" or "under a minute". */
export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) {
    return 'under a minute';
  }
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
}

/** "Saboteur: survived · 42s" style seconds: "42s", "3 min 5s". */
export function formatSeconds(ms: number | undefined): string {
  if (ms === undefined) {
    return 'unknown';
  }
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)} min ${seconds % 60}s`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The wall-clock time, e.g. "01:42", at a UTC offset in minutes. */
export function formatClock(at: string | number, utcOffsetMinutes: number): string {
  const shifted = new Date((typeof at === 'number' ? at : Date.parse(at)) + utcOffsetMinutes * 60_000);
  return `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

/** e.g. "UTC", "UTC+05:30", "UTC-08:00". */
export function formatOffset(utcOffsetMinutes: number): string {
  if (utcOffsetMinutes === 0) {
    return 'UTC';
  }
  const sign = utcOffsetMinutes > 0 ? '+' : '-';
  const minutes = Math.abs(utcOffsetMinutes);
  return `UTC${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

/** "Overnight, the crew lit 214 of 369 lamps." */
export function headline(model: ReportModel): string {
  return `Overnight, the crew lit ${formatNumber(model.counts.lit)} of ${formatNumber(model.total)} ${model.total === 1 ? 'lamp' : 'lamps'}.`;
}

/** "A night of 7 h 12 min · 230 files attempted · 9 held for a human" */
export function subline(model: ReportModel): string {
  return [
    `A night of ${formatDuration(model.night.durationMs)}`,
    `${plural(model.attempted, 'file')} attempted`,
    `${formatNumber(model.counts.held)} held for a human`,
  ].join(' · ');
}

export interface StatTile {
  label: string;
  value: string;
  note: string;
}

export function statTiles(model: ReportModel): StatTile[] {
  const { counts, tirion } = model;
  const percent = model.total === 0 ? 0 : Math.round((counts.lit / model.total) * 100);
  const tokens = tirion.tokens > 0 ? ` · ${formatNumber(tirion.tokensPerRun)} tokens each` : '';
  return [
    { label: 'Lit', value: formatNumber(counts.lit), note: `${percent}% of the city` },
    { label: 'Held for you', value: formatNumber(counts.held), note: counts.held === 0 ? 'nothing needs a human' : 'need a human' },
    { label: 'Survived the Saboteur', value: formatNumber(model.survived), note: 'property tests, old vs new' },
    { label: 'Lessons learned', value: formatNumber(model.lessons.length), note: 'kept in Omega memory' },
    { label: 'Restarts survived', value: formatNumber(model.restarts), note: 'resumed from checkpoints' },
    { label: 'Tirion runs', value: formatNumber(tirion.runs), note: `${tirion.migrations} migrations · ${tirion.attacks} attacks${tokens}` },
    tirionCostTile(model.tirionCost),
    sonarTile(model.sonar),
  ];
}

const MICROS_PER_DOLLAR = 1_000_000;
const LIST_PRICES = 'at API list prices';

/** Whole dollars, as the reports state them; undefined when the cost is unknown. */
export function tirionCostDollars(cost: TirionCost): number | undefined {
  return cost.usdMicros === undefined ? undefined : Math.round(cost.usdMicros / MICROS_PER_DOLLAR);
}

function dollarsText(micros: number, approximate: boolean): string {
  const dollars = Math.round(micros / MICROS_PER_DOLLAR);
  if (dollars === 0 && micros > 0) {
    return 'under $1';
  }
  return `${approximate ? '~' : ''}$${formatNumber(dollars)}`;
}

/** The cost in whole dollars: "~$356" when approximate, "$12", "under $1", or "not recorded". */
export function tirionCostAmount(cost: TirionCost): string {
  return cost.usdMicros === undefined ? 'not recorded' : dollarsText(cost.usdMicros, cost.approximate);
}

/** The receipt's label: "Tirion (Claude plan)" when a subscription plan covered it, else "Tirion". */
export function tirionCostLabel(cost: TirionCost): string {
  return cost.plan ? `Tirion (${cost.plan})` : 'Tirion';
}

/** How much of it the plan covered: "it" when all of it, else "$40 of it"; undefined when no plan covered any. */
function coveredPart(cost: TirionCost): string | undefined {
  if (!cost.plan || cost.usdMicros === undefined) {
    return undefined;
  }
  const covered = cost.coveredUsdMicros ?? 0;
  return covered >= cost.usdMicros ? 'it' : `${dollarsText(covered, cost.approximate)} of it`;
}

/** e.g. "covered by the Claude plan" or "$40 of it covered by the Claude plan"; undefined when nothing was covered. */
function coveredText(cost: TirionCost): string | undefined {
  const part = coveredPart(cost);
  if (part === undefined) {
    return undefined;
  }
  return part === 'it' ? `covered by the ${cost.plan}` : `${part} covered by the ${cost.plan}`;
}

/** The line under the Gazette's receipt, in the paper's voice. */
export function tirionCostNote(cost: TirionCost): string {
  if (cost.usdMicros === undefined) {
    return 'Tirion did not record its cost for this run.';
  }
  const from = cost.source === 'tirion-hourly' ? ', from its hourly cost report for the night’s hours' : '';
  const part = coveredPart(cost);
  const covered = part === undefined ? '' : `; the ${cost.plan} covered ${part}`;
  return `Tirion's own estimate ${LIST_PRICES}${from}${covered}.`;
}

/** The pull request's tally: "Tirion cost: ~$356 at API list prices, covered by the Claude plan". */
export function tirionCostTally(cost: TirionCost): string {
  if (cost.usdMicros === undefined) {
    return 'Tirion cost: not recorded';
  }
  const covered = coveredText(cost);
  return `Tirion cost: ${tirionCostAmount(cost)} ${LIST_PRICES}${covered === undefined ? '' : `, ${covered}`}`;
}

function tirionCostTile(cost: TirionCost): StatTile {
  const label = 'Tirion cost';
  if (cost.usdMicros === undefined) {
    return { label, value: '–', note: 'not recorded: Tirion did not record its cost' };
  }
  const parts = [`Tirion's estimate ${LIST_PRICES}`, cost.source === 'tirion-hourly' ? 'from its hourly cost report' : undefined, coveredText(cost)];
  return { label, value: tirionCostAmount(cost), note: parts.filter((part) => part !== undefined).join(' · ') };
}

function sonarTile(sonar: SonarSummary): StatTile {
  const label = 'SonarQube clean';
  if (!sonar.watched) {
    return { label, value: '–', note: 'the Watch was off tonight' };
  }
  const gate = sonar.qualityGate ? `quality gate ${sonar.qualityGate.status}` : 'quality gate not read';
  return {
    label,
    value: `${formatNumber(sonar.clean + sonar.fixed)}/${formatNumber(sonar.analyzed)}`,
    note: `${formatNumber(sonar.fixed)} fixed overnight · ${gate}`,
  };
}

/** e.g. "typescript:S1854 at line 3: Remove this useless assignment." */
export function findingText({ rule, line, message }: SonarFinding): string {
  return `${rule} ${line === undefined ? 'on the file' : `at line ${line}`}: ${message}`;
}

/** "2 findings left after 1 fix attempt" */
export function sonarNoteText(note: SonarNote): string {
  return `${plural(note.issues.length, 'finding')} left after ${plural(note.fixAttempts, 'fix attempt')}`;
}

/** "5 of 6 analyzed files are clean (2 fixed overnight by Tirion) · 1 with findings · 0 not analyzed in time" */
export function sonarSentence(sonar: SonarSummary): string {
  return [
    `${formatNumber(sonar.clean + sonar.fixed)} of ${plural(sonar.analyzed, 'analyzed file')} clean (${formatNumber(sonar.fixed)} fixed overnight by Tirion)`,
    `${formatNumber(sonar.withIssues)} with findings`,
    `${formatNumber(sonar.unanalyzed)} not analyzed in time`,
    `${plural(sonar.batches, 'batch', 'batches')} pushed`,
  ].join(' · ');
}

/** "Merged into master: 24 files · Waiting in the pull request: 8 files" */
export function promotionSentence(promotion: Pick<ReportPromotion, 'branch' | 'merged' | 'waiting'>): string {
  return `Merged into ${promotion.branch}: ${plural(promotion.merged, 'file')} · Waiting in the pull request: ${plural(promotion.waiting, 'file')}`;
}

/** One blocker in words, with its findings: "source/T.ts has 1 SonarQube finding (left for a human): rule at line 3: …" */
export function blockerText(blocker: PromotionBlocker): string {
  return blocker.findings.length === 0 ? blocker.reason : `${blocker.reason}: ${blocker.findings.map(findingText).join('; ')}`;
}

/** The briefing's first sentence, short enough for the city's overlay card. */
export function briefingTeaser(text: string, maxChars = 160): string {
  const end = text.indexOf('. ');
  const sentence = end === -1 ? text : text.slice(0, end + 1);
  return sentence.length > maxChars ? `${sentence.slice(0, maxChars - 1)}…` : sentence;
}

/** Who wrote the briefing, in words. */
export function briefingSourceText(source: Briefing['source']): string {
  return source === 'agent' ? 'Written by the Night Clerk, an Omega agent, from the night’s numbers' : 'Written from the night’s numbers';
}

/** How to pick up a held file's last attempt, run in the target repo. */
export function patchCommand(patch: Pick<HeldPatch, 'applyPath'>): string {
  return `git apply ${patch.applyPath}`;
}

/** "Omega recorded 87 trace events, 21 of them workflow checkpoints. Future AGI tracing: off." */
export function omegaSentence(omega: OmegaTraces): string {
  const futureAgi = `Future AGI tracing: ${omega.futureAgi ? 'on (keys set)' : 'off (no keys)'}.`;
  if (!omega.recorded) {
    return `No Omega trace file was found for this run. ${futureAgi}`;
  }
  return `Omega recorded ${plural(omega.events, 'trace event')}, ${formatNumber(omega.checkpoints)} of them workflow checkpoints. ${futureAgi}`;
}

/** "Saboteur: survived" in words, or nothing for a file never attacked. */
export function sabotageText(verdict: LedgerFile['sabotage']): string {
  return verdict ? `Saboteur: ${verdict}` : 'Saboteur: not attacked';
}

export const STATUS_WORDS: Readonly<Record<FileStatus, string>> = STATUS_LABELS;

/** A file's status in plain words; a file waiting for another attempt says so. */
export function fileStatusText(file: Pick<ReportFile, 'status' | 'attempts'>): string {
  return file.status === 'pending' && file.attempts > 0 ? 'waiting for a retry' : STATUS_WORDS[file.status];
}

/** How long a file took, e.g. "3 min 5s", or "no time recorded". */
export function fileDurationText(file: Pick<ReportFile, 'durationMs'>): string {
  return file.durationMs === undefined ? 'no time recorded' : formatSeconds(file.durationMs);
}
