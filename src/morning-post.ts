/**
 * The pull request is the morning report: when a shift ends normally, the Night Clerk posts one comment on the night's
 * pull request (GitHub emails it to the owner) and adds a "Last night" section to its description. The text comes from
 * the report model alone, and is posted once per shift: the ledger records the post before and after gh is asked.
 */
import { errorMessage } from './agent.ts';
import { gatherFacts, templateBriefing } from './briefing.ts';
import type { Crew } from './crew.ts';
import { originUrl, toTsPath } from './git.ts';
import { commentOnPullRequest, editPullRequestDescription, githubRepoOf, pullRequestDescription, type PullRequestRef } from './github.ts';
import { findingText, formatNumber, type HeldFile, patchCommand, plural, type ReportModel, tirionCostTally, WAITING_PREFIX } from './report.ts';
import { escapeMarkdown, markdownCode } from './render-md.ts';
import { type MorningReportRecord, saveLedger } from './state.ts';
import { clip, heldGroupReason, heldGroups, type HeldGroup, mainBlocker, NOTHING_WENT_WRONG, type Trouble, type TroubleGroup, troubles } from './went-wrong.ts';

/** GitHub takes up to 65,536 characters in a comment; the report stays well under. */
export const COMMENT_MAX_CHARS = 60_000;
/** Items of "what went wrong" shown before the rest is folded away. */
export const SHOWN_TROUBLES = 10;
const LINE_MAX = 400;
const BRIEFING_MAX = 1_500;
/** The "Last night" section of the pull request's description, between these markers so a later night replaces it. */
export const LAST_NIGHT_START = '<!-- lamplighter:last-night -->';
export const LAST_NIGHT_END = '<!-- /lamplighter:last-night -->';

const md = escapeMarkdown;
const code = markdownCode;

const TROUBLE_LABELS: Readonly<Record<TroubleGroup, string>> = {
  waiting: 'Blocked',
  sonar: 'SonarQube',
  held: 'Held',
  power: 'Restarts',
  later: 'Not reached',
  analysis: 'Not analyzed',
};

export interface MorningReportOptions {
  /** Times are shown at this UTC offset, in minutes. */
  utcOffsetMinutes?: number;
  /** The shift the report is about: the run's resumedCount. */
  shift?: number;
  maxChars?: number;
}

/**
 * "215 lit · 20 held · 12 SonarQube fixes · 5.9 hours worked · 5 restarts survived · 235 Tirion runs ·
 * Tirion cost: ~$356 at API list prices, covered by the Claude plan"
 */
export function tallyLine(model: ReportModel): string {
  const facts = gatherFacts(model);
  return [
    `${formatNumber(model.counts.lit)} lit`,
    `${formatNumber(model.counts.held)} held`,
    plural(facts.sonar.fixed, 'SonarQube fix', 'SonarQube fixes'),
    `${facts.hours} hours worked`,
    `${plural(model.restarts, 'restart')} survived`,
    plural(model.tirion.runs, 'Tirion run'),
    tirionCostTally(model.tirionCost),
  ].join(' · ');
}

/** "Merged into master: 24 files · Waiting in this pull request: 8 files"; undefined before the Watch merged. */
export function mergeLine(model: ReportModel): string | undefined {
  const promotion = model.sonar.promotion;
  return promotion
    ? `Merged into ${promotion.branch}: ${plural(promotion.merged, 'file')} · Waiting in this pull request: ${plural(promotion.waiting, 'file')}`
    : undefined;
}

export interface WaitingFile {
  /** The .ts path, as it is in the pull request. */
  path: string;
  reason: string;
  /** Whether SonarQube passed the file itself, so it waits only on the rest. */
  passed: boolean;
}

/** The lit files waiting in the pull request, with why. */
export function waitingFiles(model: ReportModel): WaitingFile[] {
  return model.files.flatMap((file) =>
    file.status === 'lit' && file.merge?.startsWith(WAITING_PREFIX)
      ? [{ path: toTsPath(file.path), reason: file.merge.slice(WAITING_PREFIX.length), passed: file.sonar?.status === 'clean' || file.sonar?.status === 'fixed' }]
      : [],
  );
}

/** The first `max` lines, and "and N more" when there are more. */
function upTo(lines: readonly string[], max: number): string[] {
  return lines.length > max ? [...lines.slice(0, max), `- and ${formatNumber(lines.length - max)} more`] : [...lines];
}

function troubleLine(trouble: Trouble): string {
  return `- **${md(trouble.label ?? TROUBLE_LABELS[trouble.group])}:** ${md(clip(trouble.text, LINE_MAX))}`;
}

function wentWrong(model: ReportModel, offset: number, detailed: number): string[] {
  const all = troubles(model, { utcOffsetMinutes: offset }).map(troubleLine);
  if (all.length === 0) {
    return [md(NOTHING_WENT_WRONG)];
  }
  const rest = all.slice(SHOWN_TROUBLES);
  const folded = rest.length === 0 ? [] : ['', `<details><summary>${formatNumber(rest.length)} more</summary>`, '', ...upTo(rest, detailed), '', '</details>'];
  return [...all.slice(0, SHOWN_TROUBLES), ...folded];
}

function todo(text: string): string {
  return `- [ ] ${text}`;
}

/** Fix what keeps the main branch waiting: each blocking file's findings, else the first reason, and the refused merge. */
function blockerTodos(model: ReportModel): string[] {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return [];
  }
  const items: string[] = [];
  const files = promotion.blockers.filter((blocker) => blocker.path !== undefined && blocker.findings.length > 0);
  const unblocks = files.length > 1 ? `with the other ${plural(files.length - 1, 'blocking file')}, unblocks` : 'unblocks';
  const gain = `${unblocks} ${plural(promotion.waiting, 'file')}`;
  for (const blocker of files) {
    const findings = blocker.findings.length === 1 ? 'the blocking finding' : `the ${formatNumber(blocker.findings.length)} blocking findings`;
    const what = md(clip(blocker.findings.map(findingText).join('; '), LINE_MAX));
    items.push(todo(`Fix ${findings} in ${code(blocker.path ?? '')} (${what}): ${gain}`));
  }
  const main = mainBlocker(promotion.blockers);
  if (files.length === 0 && main && promotion.waiting > 0) {
    items.push(todo(`Clear what keeps ${md(promotion.branch)} waiting: ${md(clip(main.reason, LINE_MAX))}: ${gain}`));
  }
  if (promotion.rejected) {
    items.push(todo(`Move ${md(promotion.branch)} by hand: ${md(clip(promotion.rejected, LINE_MAX))}`));
  }
  return items;
}

/** "../lamplighter/runs/patches/": the folder of a patch's path. */
function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/** Review one held group, with one patch to try and where the others are. */
function heldTodo(model: ReportModel, group: HeldGroup): string {
  const count = group.files.length;
  const review = count === 1 ? `Review ${code(group.files[0].path)}, held because` : `Review the ${formatNumber(count)} files held because`;
  const reason = md(clip(heldGroupReason(group), LINE_MAX));
  const patched = group.files.filter((file): file is HeldFile & Required<Pick<HeldFile, 'patch'>> => file.patch !== undefined);
  const example = patched[0];
  if (!example) {
    return todo(`${review} ${reason}; Tirion's attempts were not kept, so the Morning Ledger has each reason`);
  }
  const how = `${code(patchCommand(example.patch))} in ${code(model.repoLocation)} picks up ${code(example.path)}`;
  if (count === 1) {
    return todo(`${review} ${reason}; ${how}`);
  }
  const all = patched.length === count ? `all ${formatNumber(count)}` : `${formatNumber(patched.length)} of ${formatNumber(count)}`;
  return todo(`${review} ${reason}; ${how}, and patches for ${all} are in ${code(folderOf(example.patch.applyPath))}`);
}

/** One unticked item per thing a human can do, most valuable first; at most `max` held groups, then "and N more". */
function todoList(model: ReportModel, max: number): string[] {
  const promotion = model.sonar.promotion;
  const pullRequest = promotion?.pullRequest ? `pull request #${promotion.pullRequest.number}` : 'the pull request';
  const merge = promotion && promotion.waiting > 0 ? [todo(`Merge or close ${md(pullRequest)} once SonarQube passes it`)] : [];
  const held = upTo(
    heldGroups(model).map((group) => heldTodo(model, group)),
    max,
  );
  const items = [...blockerTodos(model), ...held, ...merge];
  return items.length === 0 ? ['Nothing to do this morning: nothing is held and nothing waits.'] : items;
}

/** The waiting files' names, compact, folded away. */
function waitingNames(model: ReportModel, max: number): string[] {
  const files = waitingFiles(model).map((file) => code(file.path));
  if (files.length === 0) {
    return [];
  }
  const more = files.length - max;
  const names = more > 0 ? [...files.slice(0, max), `and ${formatNumber(more)} more`] : files;
  const noun = files.length === 1 ? 'file' : 'files';
  return ['', `<details><summary>The ${formatNumber(files.length)} ${noun} waiting in this pull request</summary>`, '', names.join(', '), '', '</details>'];
}

function briefingQuote(model: ReportModel): string {
  const text = model.briefing?.text ?? templateBriefing(gatherFacts(model));
  return `> ${md(clip(text, BRIEFING_MAX))}`;
}

function compose(model: ReportModel, options: MorningReportOptions, detailed: number, waiting: number): string {
  const offset = options.utcOffsetMinutes ?? 0;
  const merge = mergeLine(model);
  const shift = options.shift === undefined ? '' : `, shift ${options.shift}`;
  return [
    `## \u{1F3EE} Good morning from the night shift on ${code(model.repoName)}`,
    '',
    `<sub>Lamplighter's morning report for run ${code(model.runId)}${md(shift)}: every number comes from the ledger and the night log.</sub>`,
    '',
    briefingQuote(model),
    '',
    `**Tally:** ${md(tallyLine(model))}`,
    ...(merge ? ['', `**${md(merge)}**`] : []),
    '',
    '### What went wrong',
    '',
    ...wentWrong(model, offset, detailed),
    '',
    '### Your to-do list',
    '',
    ...todoList(model, waiting),
    ...waitingNames(model, waiting),
    '',
    '<sub>The whole night is in the Morning Ledger and the Lamplighter Gazette, in Lamplighter\'s runs folder.</sub>',
    '',
  ].join('\n');
}

/** The comment, in GitHub Markdown, under `maxChars`: long lists are cut down with "and N more" until it fits. */
export function morningComment(model: ReportModel, options: MorningReportOptions = {}): string {
  const max = options.maxChars ?? COMMENT_MAX_CHARS;
  for (const [detailed, waiting] of [
    [200, 100],
    [50, 40],
    [10, 10],
    [0, 0],
  ]) {
    const text = compose(model, options, detailed, waiting);
    if (text.length <= max) {
      return text;
    }
  }
  return clip(compose(model, options, 0, 0), max);
}

/** The "Last night" section for the pull request's description: the same tally lines as the comment. */
export function lastNightSection(model: ReportModel, options: MorningReportOptions = {}): string {
  const merge = mergeLine(model);
  const shift = options.shift === undefined ? '' : `, shift ${options.shift}`;
  return [
    LAST_NIGHT_START,
    '### Last night',
    '',
    `**Tally:** ${md(tallyLine(model))}`,
    ...(merge ? ['', `**${md(merge)}**`] : []),
    '',
    `_From run ${code(model.runId)}${md(shift)}; the full morning report is in the comments._`,
    LAST_NIGHT_END,
  ].join('\n');
}

/** The description with its "Last night" section replaced, or added at the end. */
export function bodyWithLastNight(existing: string, section: string): string {
  const start = existing.indexOf(LAST_NIGHT_START);
  const end = start === -1 ? -1 : existing.indexOf(LAST_NIGHT_END, start);
  if (start !== -1 && end !== -1) {
    return `${existing.slice(0, start)}${section}${existing.slice(end + LAST_NIGHT_END.length)}`;
  }
  const base = existing.trimEnd();
  return base === '' ? section : `${base}\n\n${section}`;
}

export interface PostOptions {
  /** Files the shift processed: a restart that did nothing new does not post again. */
  processed: number;
  utcOffsetMinutes?: number;
}

async function attempt(work: () => Promise<void>, failures: string[]): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    failures.push(errorMessage(error));
    return false;
  }
}

/** Why this shift's report must not be posted, or undefined when it may. */
function alreadyPosted(crew: Crew, processed: number): string | undefined {
  const { run, morningReport: done } = crew.ledger;
  if (done?.runId !== run.id || (done.shift !== run.resumedCount && processed > 0)) {
    return undefined;
  }
  const how = done.state === 'posted' ? 'is already on' : `was tried (${done.state}) on`;
  return `the morning report after shift ${done.shift} ${how} pull request #${done.pullRequest.number}; not posting it again`;
}

/** origin's GitHub repo, when it is the pull request's: never anyone else's, never upstream. */
async function sameRepo(crew: Crew, target: PullRequestRef): Promise<string | undefined> {
  const origin = githubRepoOf(await originUrl(crew.exec, crew.config.repo));
  if (!('repo' in origin)) {
    return origin.refused;
  }
  return origin.repo === target.repo ? undefined : `origin is ${origin.repo}, not ${target.repo}`;
}

/**
 * Posts the morning report on the night's latest pull request, once per shift, and puts "Last night" in its
 * description. gh failing is logged, recorded and never thrown: it must not cost the briefing or the Morning Ledger.
 */
export async function postMorningReport(crew: Crew, model: ReportModel | undefined, { processed, utcOffsetMinutes }: PostOptions): Promise<void> {
  const { ledger, log } = crew;
  const pullRequest = ledger.sonar?.pullRequest;
  if (!model || !pullRequest) {
    return;
  }
  try {
    const posted = alreadyPosted(crew, processed);
    if (posted) {
      log.line('nightclerk', posted);
      return;
    }
    const target: PullRequestRef = { repo: pullRequest.repo, number: pullRequest.number };
    const refused = await sameRepo(crew, target);
    if (refused) {
      log.line('nightclerk', `not posting the morning report on pull request #${target.number}: ${refused}`);
      return;
    }
    const shift = ledger.run.resumedCount;
    const offset = utcOffsetMinutes ?? -crew.clock().getTimezoneOffset();
    const record: MorningReportRecord = { runId: ledger.run.id, shift, pullRequest: target, state: 'posting', startedAt: crew.clock().toISOString() };
    ledger.morningReport = record;
    saveLedger(crew.stateDir, ledger);

    const { exec, config } = crew;
    const failures: string[] = [];
    const commented = await attempt(() => commentOnPullRequest(exec, config.ghBin, config.repo, target, morningComment(model, { utcOffsetMinutes: offset, shift })), failures);
    const described = await attempt(async () => {
      const body = await pullRequestDescription(exec, config.ghBin, config.repo, target);
      await editPullRequestDescription(exec, config.ghBin, config.repo, target, bodyWithLastNight(body, lastNightSection(model, { shift })));
    }, failures);
    Object.assign(record, { state: commented ? 'posted' : 'failed', finishedAt: crew.clock().toISOString(), commented, described });
    if (failures.length > 0) {
      record.reason = failures.join('; ');
    }
    saveLedger(crew.stateDir, ledger);

    const where = `pull request #${target.number} in ${target.repo}`;
    if (commented) {
      log.line('nightclerk', `posted the morning report on ${where}${described ? ', with "Last night" in its description' : ''}`);
    }
    for (const failure of failures) {
      log.line('nightclerk', `could not finish the morning report on ${where}, carrying on: ${failure}`);
    }
    log.event('nightclerk', 'morning_report', { pullRequest: target.number, repo: target.repo, commented, described, ...(record.reason ? { reason: record.reason } : {}) });
  } catch (error) {
    log.line('nightclerk', `could not post the morning report, carrying on: ${errorMessage(error)}`);
  }
}
