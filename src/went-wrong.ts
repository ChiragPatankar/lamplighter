/**
 * What went wrong overnight, most important first, from the report model alone: held files by the check that stopped
 * them, SonarQube findings left for a human, work waiting in the pull request and why, power cuts and how fast the crew
 * came back, files SonarQube did not analyze, and files left for the next night. The Gazette and the pull request's
 * morning report both tell it from this one list, so they never disagree.
 */
import { heldReason, powerCutText } from './night-moments.ts';
import { findingText, formatClock, plural, type ReportModel, sonarNoteText } from './report.ts';

export type TroubleGroup = 'held' | 'sonar' | 'waiting' | 'power' | 'analysis' | 'later';

export interface Trouble {
  group: TroubleGroup;
  /** One line of plain text: the caller escapes it for HTML or Markdown. */
  text: string;
  /** For a held file: the check that stopped it. */
  check?: string;
  /** The file it is about, when it is about one. */
  path?: string;
}

/** The groups in order of importance, with their headings. */
export const TROUBLE_GROUPS: readonly (readonly [TroubleGroup, string])[] = [
  ['held', 'Held for a human'],
  ['sonar', 'SonarQube findings left for a human'],
  ['waiting', 'Waiting in the pull request'],
  ['power', 'Power cuts'],
  ['analysis', 'Not analyzed by SonarQube'],
  ['later', 'Left for the next night'],
];

export const NOTHING_WENT_WRONG = 'Nothing went wrong: every lamp the crew reached is lit, SonarQube left nothing for a human, and nothing waits.';

/** Held files, grouped by the check that stopped them: the biggest group first. */
function held(model: ReportModel): Trouble[] {
  const counts = new Map<string, number>();
  for (const file of model.held) {
    counts.set(file.check, (counts.get(file.check) ?? 0) + 1);
  }
  const order = (check: string) => counts.get(check) ?? 0;
  return [...model.held]
    .sort((a, b) => order(b.check) - order(a.check) || a.check.localeCompare(b.check))
    .map((file) => ({
      group: 'held' as const,
      check: file.check,
      path: file.path,
      text: `${file.path}: ${heldReason(file.check)} after ${plural(file.attempts, 'attempt')} (${file.detail})`,
    }));
}

function sonarLeft(model: ReportModel): Trouble[] {
  return model.sonar.notes.map((note) => ({
    group: 'sonar' as const,
    path: note.path,
    text: `${note.path}: ${sonarNoteText(note)}: ${note.issues.map(findingText).join('; ')}`,
  }));
}

function waiting(model: ReportModel): Trouble[] {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return [];
  }
  const items: Trouble[] = [];
  if (promotion.waiting > 0) {
    const where = promotion.pullRequest ? `pull request #${promotion.pullRequest.number}` : 'the pull request';
    const verb = promotion.waiting === 1 ? 'waits' : 'wait';
    const reasons = promotion.blockers.map((blocker) => blocker.reason);
    const shown = reasons.length > 3 ? [...reasons.slice(0, 3), `and ${reasons.length - 3} more`] : reasons;
    const why = shown.length === 0 ? '' : `, because ${shown.join('; ')}`;
    items.push({ group: 'waiting', text: `${plural(promotion.waiting, 'file')} ${verb} in ${where}, not yet in ${promotion.branch}${why}` });
  }
  if (promotion.rejected) {
    items.push({ group: 'waiting', text: `${promotion.rejected}: someone else moved ${promotion.branch}, and it needs a human` });
  }
  return items;
}

function power(model: ReportModel, utcOffsetMinutes: number): Trouble[] {
  return model.powerCuts.map((cut) => ({ group: 'power' as const, text: `${formatClock(cut.at, utcOffsetMinutes)}: ${powerCutText(cut)}` }));
}

function analysis(model: ReportModel): Trouble[] {
  const count = model.sonar.unanalyzed;
  return count === 0 ? [] : [{ group: 'analysis', text: `${plural(count, 'file')} ${count === 1 ? 'was' : 'were'} not analyzed by SonarQube in time` }];
}

function later(model: ReportModel): Trouble[] {
  const { deferred, pending, in_progress: inProgress } = model.counts;
  const left = deferred + pending + inProgress;
  if (left === 0) {
    return [];
  }
  return [{ group: 'later', text: `${plural(left, 'file')} left for the next night (${deferred} deferred, ${pending + inProgress} not reached)` }];
}

/** Everything that went wrong, most important first; empty when nothing did. */
export function troubles(model: ReportModel, utcOffsetMinutes = 0): Trouble[] {
  return [...held(model), ...sonarLeft(model), ...waiting(model), ...power(model, utcOffsetMinutes), ...analysis(model), ...later(model)];
}

/** A line cut short at `max` characters. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
