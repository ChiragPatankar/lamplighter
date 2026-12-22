import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentReply, errorMessage, stripThinking, withTimeout } from './agent.ts';
import { plural, type ReportCurvePoint, type ReportModel, tirionCostDollars } from './report.ts';

/** The Night Clerk's morning note, written once at the end of a shift that ended normally. */
export interface Briefing {
  /** The run the note is about; a note of another run is never shown. */
  runId: string;
  text: string;
  /** "agent" when an Omega agent wrote it and it passed the numbers check, else "template". */
  source: 'agent' | 'template';
  writtenAt: string;
  /** Why the agent's note was not used, when it was not. */
  rejected?: string;
}

/** One group of held files: the check that stopped them. */
export interface HeldGroup {
  check: string;
  count: number;
  paths: string[];
}

export interface CurveEnd {
  hour: number;
  /** First-attempt success in that hour, in percent. */
  percent: number;
  files: number;
  firstAttemptLit: number;
}

/** How far the night's work got: merged into the main branch, or waiting in the pull request, and why. */
export interface MergeFacts {
  branch: string;
  merged: number;
  waiting: number;
  /** Why the main branch waits; absent when nothing waits. */
  reason?: string;
}

function mergeFacts(model: ReportModel): MergeFacts | undefined {
  const promotion = model.sonar.promotion;
  if (!promotion) {
    return undefined;
  }
  const reason = promotion.rejected ?? promotion.blockers[0]?.reason;
  return { branch: promotion.branch, merged: promotion.merged, waiting: promotion.waiting, ...(reason && promotion.waiting > 0 ? { reason } : {}) };
}

/** Everything the briefing may say, gathered from the report model without any model call. */
export interface BriefingFacts {
  total: number;
  lit: number;
  held: number;
  deferred: number;
  /** Pending or in progress: the files the next shift starts with. */
  waiting: number;
  /** Hours worked, to one decimal. */
  hours: number;
  restarts: number;
  saboteur: { survived: number; broke: number; unchallenged: number };
  sonar: { watched: boolean; found: number; fixed: number; qualityGate?: string; merge?: MergeFacts };
  lessons: number;
  /** Held files by the check that stopped them, most first. */
  heldBy: HeldGroup[];
  /** The learning curve's first and last hour with a rate; undefined with fewer than two. */
  curve?: { first: CurveEnd; last: CurveEnd };
  /** Tirion's own estimate of its cost at API list prices, in whole dollars; undefined when it was not recorded. */
  tirionCost?: TirionCostFacts;
}

export interface TirionCostFacts {
  dollars: number;
  /** Whole hours of Tirion's cost report stand in for the run. */
  approximate: boolean;
  /** The subscription plan that covered it, e.g. "Claude plan". */
  coveredBy?: string;
}

function tirionCostFacts(model: ReportModel): TirionCostFacts | undefined {
  const cost = model.tirionCost;
  const dollars = tirionCostDollars(cost);
  return dollars === undefined ? undefined : { dollars, approximate: cost.approximate, ...(cost.plan ? { coveredBy: cost.plan } : {}) };
}

/** Asks a model for the briefing; returns its raw reply. Injectable so tests never need a model. */
export type BriefingWriter = (input: string, signal: AbortSignal) => Promise<string>;

export const BRIEFING_FILE = 'briefing.json';
export const BRIEFING_TIMEOUT_MS = 90_000;
/** Held groups the facts name, and example paths per group. */
const MAX_GROUPS = 3;
const MAX_GROUP_PATHS = 2;
const MAX_BRIEFING_CHARS = 1200;
const HOUR_MS = 3_600_000;

export const BRIEFING_INSTRUCTIONS = [
  'You are the Night Clerk of a crew of AI agents that migrated a JavaScript codebase to TypeScript overnight, one file at a time.',
  'Write the morning note for the developer who owns the code, read over their first coffee: 3 to 5 plain-English sentences.',
  'Say what got done, what needs them and why (grouped by the check that stopped the files), and what the crew learned.',
  'Use only the facts given. Every number you write must appear in the facts exactly as given; write no other number.',
  'No marketing tone, no exclamation marks, no emojis, no headings, no lists, no markdown. Reply with the note only.',
].join('\n');

function percentOf(point: ReportCurvePoint): CurveEnd {
  return { hour: point.hour, percent: Math.round((point.rate ?? 0) * 100), files: point.files, firstAttemptLit: point.firstAttemptLit };
}

function heldGroups(model: ReportModel): HeldGroup[] {
  const groups = new Map<string, HeldGroup>();
  for (const file of model.held) {
    const group = groups.get(file.check) ?? { check: file.check, count: 0, paths: [] };
    group.count += 1;
    if (group.paths.length < MAX_GROUP_PATHS) {
      group.paths.push(file.path);
    }
    groups.set(file.check, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.check.localeCompare(b.check)).slice(0, MAX_GROUPS);
}

/** The night's facts, from the report model alone: the same model always gives the same facts. */
export function gatherFacts(model: ReportModel): BriefingFacts {
  const { counts, files } = model;
  const rated = model.curve.filter((point) => point.rate !== undefined);
  const [first, last] = [rated.at(0), rated.at(-1)];
  const sabotaged = (verdict: string) => files.filter((file) => file.sabotage === verdict).length;
  const fixed = files.reduce((sum, file) => sum + (file.sonar?.fixed.length ?? 0), 0);
  const open = files.reduce((sum, file) => sum + (file.sonar?.issues.length ?? 0), 0);
  const merge = mergeFacts(model);
  const tirionCost = tirionCostFacts(model);
  return {
    total: model.total,
    lit: counts.lit,
    held: counts.held,
    deferred: counts.deferred,
    waiting: counts.pending + counts.in_progress,
    hours: Math.round(model.night.durationMs / (HOUR_MS / 10)) / 10,
    restarts: model.restarts,
    saboteur: { survived: model.survived, broke: sabotaged('broken'), unchallenged: sabotaged('unchallenged') },
    sonar: {
      watched: model.sonar.watched,
      found: fixed + open,
      fixed,
      ...(model.sonar.qualityGate ? { qualityGate: model.sonar.qualityGate.status } : {}),
      ...(merge ? { merge } : {}),
    },
    lessons: model.lessons.length,
    heldBy: heldGroups(model),
    ...(first && last && first !== last ? { curve: { first: percentOf(first), last: percentOf(last) } } : {}),
    ...(tirionCost ? { tirionCost } : {}),
  };
}

/** "Tirion's cost: about $356 at API list prices (Tirion's own estimate), covered by the Claude plan." */
function tirionCostFact({ tirionCost }: BriefingFacts): string {
  if (!tirionCost) {
    return "Tirion's cost: not recorded for this run.";
  }
  const amount = `${tirionCost.approximate ? 'about ' : ''}$${tirionCost.dollars}`;
  const covered = tirionCost.coveredBy ? `, covered by the ${tirionCost.coveredBy}` : '';
  return `Tirion's cost: ${amount} at API list prices (Tirion's own estimate)${covered}.`;
}

function sonarFact({ sonar }: BriefingFacts): string {
  if (!sonar.watched) {
    return 'SonarQube: the Watch was off tonight.';
  }
  const gate = sonar.qualityGate ? `quality gate ${sonar.qualityGate}` : 'quality gate not read';
  const found = `SonarQube: ${sonar.found} findings on migrated files, ${sonar.fixed} of them fixed overnight by Tirion; ${gate}.`;
  const merge = sonar.merge;
  if (!merge) {
    return found;
  }
  const why = merge.reason ? `, because ${merge.reason}` : '';
  return `${found}\nFiles merged into ${merge.branch} after SonarQube passed them: ${merge.merged}. Files waiting in the pull request: ${merge.waiting}${why}.`;
}

/** The facts as the agent reads them, one per line. */
export function factsText(facts: BriefingFacts): string {
  const curve = facts.curve
    ? `Learning curve: first-attempt success was ${facts.curve.first.percent}% in hour ${facts.curve.first.hour} ` +
      `(${facts.curve.first.firstAttemptLit} of ${facts.curve.first.files} files) and ${facts.curve.last.percent}% in hour ` +
      `${facts.curve.last.hour} (${facts.curve.last.firstAttemptLit} of ${facts.curve.last.files} files).`
    : 'Learning curve: too short to compare hours.';
  const held =
    facts.heldBy.length === 0
      ? ['Held files: none.']
      : ['Held files, by the check that stopped them:', ...facts.heldBy.map((group) => `- ${group.check}: ${group.count} (e.g. ${group.paths.join(', ')})`)];
  return [
    `Files: ${facts.lit} lit, ${facts.held} held for a human, ${facts.deferred} deferred, ${facts.waiting} not reached yet, of ${facts.total} planned.`,
    `Files left for the next night (deferred or not reached): ${facts.deferred + facts.waiting}.`,
    `Hours worked: ${facts.hours} (about ${Math.round(facts.hours)}).`,
    `Restarts survived: ${facts.restarts}.`,
    `Saboteur: ${facts.saboteur.survived} lit files survived its attacks, ${facts.saboteur.broke} broken, ${facts.saboteur.unchallenged} unchallenged.`,
    sonarFact(facts),
    tirionCostFact(facts),
    `Lessons learned: ${facts.lessons}.`,
    ...held,
    curve,
  ].join('\n');
}

/** "2 stopped by test, 1 by saboteur" */
function heldText(groups: readonly HeldGroup[]): string {
  return groups.map((group, index) => `${group.count} ${index === 0 ? 'stopped by ' : 'by '}${group.check}`).join(', ');
}

function sabotageAndSonar(facts: BriefingFacts): string {
  const sabotage = `${plural(facts.saboteur.survived, 'lit file')} survived the Saboteur`;
  if (!facts.sonar.watched) {
    return `${sabotage}; the SonarQube Watch was off.`;
  }
  const gate = facts.sonar.qualityGate ? `, and the quality gate is ${facts.sonar.qualityGate}` : '';
  const merge = facts.sonar.merge;
  const sonar = `${sabotage}, and SonarQube found ${plural(facts.sonar.found, 'finding')} on migrated files, ${facts.sonar.fixed} fixed by Tirion${gate}.`;
  return merge ? `${sonar} ${mergeSentence(merge)}` : sonar;
}

/** "3 files reached master; 2 files wait in the pull request, because source/b.ts has 1 SonarQube finding (left for a human)." */
function mergeSentence(merge: MergeFacts): string {
  const reached = `${plural(merge.merged, 'file')} reached ${merge.branch}`;
  if (merge.waiting === 0) {
    return `${reached} once SonarQube passed them.`;
  }
  const why = merge.reason ? `, because ${merge.reason}` : '';
  return `${reached}; ${plural(merge.waiting, 'file')} ${merge.waiting === 1 ? 'waits' : 'wait'} in the pull request${why}.`;
}

function learned(facts: BriefingFacts): string {
  const lessons = `The crew learned ${plural(facts.lessons, 'lesson')}`;
  if (!facts.curve) {
    return `${lessons}.`;
  }
  const { first, last } = facts.curve;
  return `${lessons}, and first-attempt success went from ${first.percent}% in hour ${first.hour} to ${last.percent}% in hour ${last.hour}.`;
}

/** The briefing written from the facts alone, when the agent's cannot be used. */
export function templateBriefing(facts: BriefingFacts): string {
  const restarts = facts.restarts > 0 ? `, coming back from ${plural(facts.restarts, 'restart')}` : '';
  const done = `The crew lit ${facts.lit} of ${facts.total} files in ${facts.hours} hours${restarts}.`;
  const later = facts.deferred + facts.waiting;
  const waiting = later > 0 ? ` ${plural(later, 'file')} wait for the next night.` : '';
  const needs = facts.held > 0 ? `${plural(facts.held, 'file needs', 'files need')} you: ${heldText(facts.heldBy)}.` : 'Nothing needs you this morning.';
  return [done, `${needs}${waiting}`, sabotageAndSonar(facts), learned(facts)].join(' ');
}

/** Numbers as written, "1,234" and "2.5" included, normalized: "1,234" is "1234", "2.50" is "2.5". */
export function numbersIn(text: string): string[] {
  return [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((match) => String(Number(match[0].replaceAll(',', ''))));
}

const EMOJI = /\p{Extended_Pictographic}/u;

/** Why the agent's briefing cannot be used, or undefined when it can: it may only use numbers the facts hold. */
export function briefingProblem(text: string, facts: BriefingFacts): string | undefined {
  if (text === '') {
    return 'the reply was empty';
  }
  if (text.length > MAX_BRIEFING_CHARS) {
    return `the reply was longer than ${MAX_BRIEFING_CHARS} characters`;
  }
  if (EMOJI.test(text)) {
    return 'the reply had emojis';
  }
  const known = new Set(numbersIn(factsText(facts)));
  const invented = [...new Set(numbersIn(text).filter((number) => !known.has(number)))];
  return invented.length > 0 ? `numbers not in the facts: ${invented.join(', ')}` : undefined;
}

/** The agent's reply as a note: no <think> blocks, one paragraph. */
export function cleanBriefing(reply: string): string {
  return stripThinking(reply).replaceAll(/\s+/g, ' ').trim();
}

/** A briefing writer backed by an Omega agent, e.g. `ollama:qwen3:8b` or `google:gemini-3.5-flash`. */
export function agentBriefingWriter(model: string): BriefingWriter {
  return (input, signal) => agentReply('Night Clerk', BRIEFING_INSTRUCTIONS, model, input, signal);
}

export interface ComposeOptions {
  /** Without a writer, the template is used. */
  writer?: BriefingWriter;
  timeoutMs?: number;
  now: Date;
}

/** Asks the agent for the briefing and checks its numbers; falls back to the template. Never throws. */
export async function composeBriefing(model: ReportModel, { writer, timeoutMs = BRIEFING_TIMEOUT_MS, now }: ComposeOptions): Promise<Briefing> {
  const facts = gatherFacts(model);
  const base = { runId: model.runId, writtenAt: now.toISOString() };
  let rejected = 'no briefing writer';
  if (writer) {
    try {
      const text = cleanBriefing(await withTimeout((signal) => writer(factsText(facts), signal), timeoutMs));
      const problem = briefingProblem(text, facts);
      if (problem === undefined) {
        return { ...base, text, source: 'agent' };
      }
      rejected = problem;
    } catch (error) {
      rejected = errorMessage(error);
    }
  }
  return { ...base, text: templateBriefing(facts), source: 'template', rejected };
}

function briefingPath(stateDir: string): string {
  return join(stateDir, BRIEFING_FILE);
}

/** Atomic write, so a crash leaves the previous briefing or none. */
export function saveBriefing(stateDir: string, briefing: Briefing): void {
  mkdirSync(stateDir, { recursive: true });
  const path = briefingPath(stateDir);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(briefing, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

function isBriefing(value: unknown): value is Briefing {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.runId === 'string' && typeof record.text === 'string' && (record.source === 'agent' || record.source === 'template');
}

/** The stored briefing of this run; undefined when there is none, it is of another run, or it cannot be read. */
export function loadBriefing(stateDir: string, runId: string): Briefing | undefined {
  const path = briefingPath(stateDir);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isBriefing(value) && value.runId === runId ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A new shift makes the last morning's note stale. */
export function deleteBriefing(stateDir: string): void {
  rmSync(briefingPath(stateDir), { force: true });
}
