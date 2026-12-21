/**
 * What went wrong overnight, most important first, from the report model alone: what keeps the main branch waiting,
 * SonarQube findings left for a human, held files grouped by the check that stopped them, stops and power cuts and how
 * fast the crew came back, files left for the next night, and files SonarQube did not analyze. The Gazette and the pull
 * request's morning report both tell it from this one list, so they never disagree.
 */
import { heldReason, powerCutCause, powerCutDetail, powerCutLabel } from './night-moments.ts';
import { findingText, formatClock, formatNumber, type HeldFile, plural, type PromotionBlocker, type ReportModel, sonarNoteText } from './report.ts';

export type TroubleGroup = 'waiting' | 'sonar' | 'held' | 'power' | 'later' | 'analysis';

export interface Trouble {
  group: TroubleGroup;
  /** One line of plain text: the caller escapes it for HTML or Markdown. */
  text: string;
  /** A label of its own, when the group's is not enough: "7 held", "Stopped" or "Power cut". */
  label?: string;
}

/** The groups in order of importance, with their headings. */
export const TROUBLE_GROUPS: readonly (readonly [TroubleGroup, string])[] = [
  ['waiting', 'Keeping the main branch waiting'],
  ['sonar', 'SonarQube findings left for a human'],
  ['held', 'Held for a human'],
  ['power', 'Power cuts and stops'],
  ['later', 'Left for the next night'],
  ['analysis', 'Not analyzed by SonarQube'],
];

export const NOTHING_WENT_WRONG = 'Nothing went wrong: every lamp the crew reached is lit, SonarQube left nothing for a human, and nothing waits.';

/** Files named in a held group's line before "and N more". */
export const NAMES_PER_GROUP = 5;
/** Restarts listed one by one before "and N more". */
export const MAX_RESTARTS = 5;

export interface TroubleOptions {
  /** Times are shown at this UTC offset, in minutes. */
  utcOffsetMinutes?: number;
  /** Files named per held group. */
  names?: number;
  /** Where the rest of a cut list is, e.g. "the Morning Ledger": "and 4 more, in the Morning Ledger". */
  where?: string;
}

/** ", in the Morning Ledger", or nothing when there is no place to name. */
function inWhere(where: string | undefined): string {
  return where === undefined ? '' : `, in ${where}`;
}

/** "a, b, c and 4 more" (", in <where>" when given): the first `max` names. */
export function namesText(names: readonly string[], max: number, where?: string): string {
  const more = names.length - max;
  const shown = names.slice(0, Math.max(0, max)).join(', ');
  return more <= 0 ? shown : `${shown} and ${formatNumber(more)} more${inWhere(where)}`;
}

/** Held files that one check stopped. */
export interface HeldGroup {
  check: string;
  files: HeldFile[];
}

/** Held files grouped by the check that stopped them: the biggest group first. */
export function heldGroups(model: ReportModel): HeldGroup[] {
  const groups = new Map<string, HeldFile[]>();
  for (const file of model.held) {
    groups.set(file.check, [...(groups.get(file.check) ?? []), file]);
  }
  return [...groups]
    .map(([check, files]) => ({ check, files }))
    .sort((a, b) => b.files.length - a.files.length || a.check.localeCompare(b.check));
}

/**
 * "tests failed (3 failing in test/invoker.js)": the detail shared by the group, or its most common one; just the
 * check's reason when the group has no files.
 */
export function heldGroupReason(group: HeldGroup): string {
  if (group.files.length === 0) {
    return heldReason(group.check);
  }
  const counts = new Map<string, number>();
  for (const file of group.files) {
    counts.set(file.detail, (counts.get(file.detail) ?? 0) + 1);
  }
  const [detail, count] = [...counts].reduce<[string, number]>((best, entry) => (entry[1] > best[1] ? entry : best), ['', 0]);
  const shared = count === group.files.length ? detail : `e.g. ${detail}`;
  return `${heldReason(group.check)} (${shared})`;
}

/** The blocker that matters most: the first file with findings, else the first reason. */
export function mainBlocker(blockers: readonly PromotionBlocker[]): PromotionBlocker | undefined {
  return blockers.find((blocker) => blocker.path !== undefined && blocker.findings.length > 0) ?? blockers[0];
}

function waiting(model: ReportModel): Trouble[] {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return [];
  }
  const items: Trouble[] = [];
  const main = mainBlocker(promotion.blockers);
  const where = promotion.pullRequest ? `pull request #${promotion.pullRequest.number}` : 'the pull request';
  const files = `${formatNumber(promotion.waiting)} ${promotion.waiting === 1 ? 'file waits' : 'files wait'}`;
  if (promotion.waiting > 0 && main) {
    const what = main.path !== undefined && main.findings.length > 0 ? `${main.path}: ${main.findings.map(findingText).join('; ')}` : main.reason;
    const others = promotion.blockers.filter((blocker) => blocker !== main).map((blocker) => blocker.reason);
    const also = others.length === 0 ? '' : ` (also: ${namesText(others, 3)})`;
    items.push({ group: 'waiting', text: `${promotion.branch} waits on ${what} — ${files} behind it in ${where}${also}` });
  } else if (promotion.waiting > 0) {
    items.push({ group: 'waiting', text: `${files} in ${where}, not yet in ${promotion.branch}` });
  }
  if (promotion.rejected) {
    items.push({ group: 'waiting', text: `${promotion.rejected}: someone else moved ${promotion.branch}, and it needs a human` });
  }
  return items;
}

/** Findings left for a human, apart from those the merge blocker already names. */
function sonarLeft(model: ReportModel): Trouble[] {
  const named = new Set(model.sonar.promotion && model.sonar.promotion.waiting > 0 ? [mainBlocker(model.sonar.promotion.blockers)?.path] : []);
  return model.sonar.notes
    .filter((note) => !named.has(note.path))
    .map((note) => ({
      group: 'sonar' as const,
      text: `${note.path}: ${sonarNoteText(note)}: ${note.issues.map(findingText).join('; ')}`,
    }));
}

function held(model: ReportModel, names: number, where: string | undefined): Trouble[] {
  return heldGroups(model).map((group) => ({
    group: 'held' as const,
    label: `${formatNumber(group.files.length)} held`,
    text: `${heldGroupReason(group)}: ${namesText(
      group.files.map((file) => file.path),
      names,
      where,
    )}`,
  }));
}

function power(model: ReportModel, utcOffsetMinutes: number, where: string | undefined): Trouble[] {
  const items: Trouble[] = model.powerCuts.slice(0, MAX_RESTARTS).map((cut) => ({
    group: 'power' as const,
    label: powerCutLabel(cut),
    text: `${formatClock(cut.at, utcOffsetMinutes)} (${powerCutCause(cut)}): ${powerCutDetail(cut)}`,
  }));
  const more = model.powerCuts.length - MAX_RESTARTS;
  if (more > 0) {
    items.push({ group: 'power', text: `${plural(more, 'more restart')}${inWhere(where)}` });
  }
  return items;
}

function later(model: ReportModel): Trouble[] {
  const { deferred, pending, in_progress: inProgress } = model.counts;
  const left = deferred + pending + inProgress;
  if (left === 0) {
    return [];
  }
  return [{ group: 'later', text: `${plural(left, 'file')} left for the next night (${deferred} deferred, ${pending + inProgress} not reached)` }];
}

function analysis(model: ReportModel): Trouble[] {
  const count = model.sonar.unanalyzed;
  return count === 0 ? [] : [{ group: 'analysis', text: `${plural(count, 'file')} ${count === 1 ? 'was' : 'were'} not analyzed by SonarQube in time` }];
}

/** Everything that went wrong, most important first; empty when nothing did. */
export function troubles(model: ReportModel, options: TroubleOptions = {}): Trouble[] {
  const { utcOffsetMinutes = 0, names = NAMES_PER_GROUP, where } = options;
  return [
    ...waiting(model),
    ...sonarLeft(model),
    ...held(model, names, where),
    ...power(model, utcOffsetMinutes, where),
    ...later(model),
    ...analysis(model),
  ];
}

/** A line cut short at `max` characters. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
