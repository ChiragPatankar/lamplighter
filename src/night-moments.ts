/**
 * The night's moments, from the log (events.jsonl) and the ledger, with no model involved: each time the shift was
 * killed and came back (a power cut), what SonarQube found and passed, which files were held. The replay's captions and
 * blackouts, the Gazette and the pull request's morning report all tell the night from these.
 */
import { toTsPath } from './git.ts';
import type { HeldFile, NightEvent } from './report.ts';
import type { Ledger, LedgerFile } from './state.ts';
import { plural } from './text.ts';

/** An event's field as text, or "?" when it has none. */
export function eventText(event: NightEvent, key: string): string {
  const value = event[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '?';
}

/** An event's field as a finite number, or undefined. */
export function eventNumber(event: NightEvent, key: string): number | undefined {
  const value = event[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The shift was killed (or stopped) and came back: the log's `resume`, with what came just before and after it. */
export interface PowerCut {
  /**
   * When the crew stopped: the `interrupted` event when the shift was stopped by a signal, else the last event before
   * the restart (the last sign of life, so the real cut came at or after it).
   */
  at: string;
  /** When the crew was back: the `resume` event. */
  backAt: string;
  /** From `at` to `backAt`, in ms. */
  downMs: number;
  how: 'interrupted' | 'killed';
  signal?: string;
  /** The file the crew picked up mid-way, and the step it picked it up at. */
  resumed?: { path: string; step: string };
  /** Whether a leftover Tirion from before the cut had to be stopped. */
  staleTirion: boolean;
}

export type MomentKind = 'shift' | 'power_cut' | 'sonar' | 'merge' | 'held' | 'break';

/** One moment of the night, in words, for a caption. */
export interface NightMoment {
  at: string;
  kind: MomentKind;
  text: string;
  /** The ledger path it is about, when it is about one file. */
  path?: string;
}

/** What the log records right after a restart, before the crew is back at work. */
const AFTER_RESTART: ReadonlySet<string> = new Set(['tracing', 'clerk', 'stale_tirion_stopped', 'resume_file']);

function byTime(events: readonly NightEvent[]): NightEvent[] {
  return [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function cutAt(sorted: readonly NightEvent[], index: number): PowerCut {
  const resume = sorted[index];
  const before = index > 0 ? sorted[index - 1] : undefined;
  const interrupted = before?.event === 'interrupted';
  const at = before?.at ?? resume.at;
  const cut: PowerCut = {
    at,
    backAt: resume.at,
    downMs: Math.max(0, Date.parse(resume.at) - Date.parse(at)),
    how: interrupted ? 'interrupted' : 'killed',
    staleTirion: false,
  };
  if (interrupted && before) {
    cut.signal = eventText(before, 'signal');
  }
  for (let next = index + 1; next < sorted.length && AFTER_RESTART.has(sorted[next].event); next += 1) {
    const event = sorted[next];
    if (event.event === 'stale_tirion_stopped') {
      cut.staleTirion = true;
    } else if (event.event === 'resume_file' && typeof event.path === 'string') {
      const step = Array.isArray(event.next) && typeof event.next[0] === 'string' ? event.next[0] : 'the start';
      cut.resumed = { path: event.path, step };
    }
  }
  return cut;
}

/** Every restart in the log, at the real time the crew stopped and came back. */
export function powerCuts(events: readonly NightEvent[]): PowerCut[] {
  const sorted = byTime(events);
  const cuts: PowerCut[] = [];
  sorted.forEach((event, index) => {
    if (event.event === 'resume') {
      cuts.push(cutAt(sorted, index));
    }
  });
  return cuts;
}

/** "40 s", "12 min", "2 h 5 min". */
export function downtimeText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** "power cut — the crew was back within 40 s, resuming source/adjust.js at step inspect" */
export function powerCutText(cut: PowerCut): string {
  const stopped = cut.how === 'interrupted' ? `the shift was stopped (${cut.signal ?? 'a signal'})` : 'power cut';
  const back = cut.how === 'interrupted' ? `back ${downtimeText(cut.downMs)} later` : `back within ${downtimeText(cut.downMs)}`;
  const resumed = cut.resumed ? `, resuming ${cut.resumed.path} at step ${cut.resumed.step}` : '';
  const stale = cut.staleTirion ? ', after stopping a leftover Tirion' : '';
  return `${stopped} — the crew was ${back}${resumed}${stale}`;
}

/** "batch 3" or "batches 3–5". */
export function batchesText(numbers: readonly number[]): string {
  const first = numbers[0];
  const last = numbers.at(-1);
  return first === last ? `batch ${first ?? '?'}` : `batches ${first}–${last}`;
}

/** What SonarQube found on the files a batch brought for the first time, and how it ended, from the ledger. */
interface BatchTally {
  files: number;
  found: number;
  fixed: number;
  open: number;
  /** Files in the batch that came back with a fix, for SonarQube to check again. */
  rechecks: number;
}

function batchTally(ledger: Ledger, number: number): BatchTally | undefined {
  const batches = ledger.sonar?.batches ?? [];
  const batch = batches.find((candidate) => candidate.number === number);
  if (!batch) {
    return undefined;
  }
  const firstBatch = new Map<string, number>();
  for (const { number: each, paths } of batches) {
    for (const path of paths) {
      if (!firstBatch.has(path)) {
        firstBatch.set(path, each);
      }
    }
  }
  const byTsPath = new Map<string, LedgerFile>(ledger.files.map((file) => [toTsPath(file.path), file]));
  const tally: BatchTally = { files: batch.paths.length, found: 0, fixed: 0, open: 0, rechecks: 0 };
  for (const path of batch.paths) {
    const sonar = byTsPath.get(path)?.sonar;
    if (firstBatch.get(path) !== number) {
      tally.rechecks += 1;
    } else if (sonar) {
      tally.fixed += sonar.fixed?.length ?? 0;
      tally.open += sonar.status === 'issues' ? sonar.issues.length : 0;
    }
  }
  tally.found = tally.fixed + tally.open;
  return tally;
}

function fixOutcome({ found, fixed, open }: BatchTally): string {
  if (open === 0) {
    if (found === 1) {
      return 'Tirion fixed it';
    }
    return found === 2 ? 'Tirion fixed both' : `Tirion fixed all ${found}`;
  }
  if (fixed === 0) {
    return open === 1 ? 'still open' : 'all still open';
  }
  return `Tirion fixed ${fixed}, ${open} still open`;
}

function analyzedText(event: NightEvent, ledger: Ledger): string {
  const number = eventNumber(event, 'batch');
  const tally = number === undefined ? undefined : batchTally(ledger, number);
  const name = `batch ${eventText(event, 'batch')}`;
  if (!tally) {
    const issues = eventNumber(event, 'issues') ?? 0;
    return `SonarQube analyzed ${name}: ${eventNumber(event, 'clean') ?? 0} clean, ${issues} with findings`;
  }
  if (tally.found > 0) {
    return `SonarQube found ${plural(tally.found, 'issue')} in ${name} — ${fixOutcome(tally)}`;
  }
  if (tally.rechecks > 0 && (eventNumber(event, 'fixed') ?? 0) > 0) {
    return `SonarQube passed Tirion's fixes in ${name}`;
  }
  return `SonarQube analyzed ${name}: ${plural(tally.files, 'file')}, no issues`;
}

function mergedText(event: NightEvent): string {
  const numbers = Array.isArray(event.batches) ? event.batches.filter((value): value is number => typeof value === 'number') : [];
  const files = eventNumber(event, 'files');
  const count = files === undefined ? '' : ` ${plural(files, 'file')}`;
  return `SonarQube passed ${batchesText(numbers)} — merged${count} into ${eventText(event, 'branch')}`;
}

function shiftEndText(event: NightEvent): string {
  const counts = typeof event.counts === 'object' && event.counts !== null ? (event.counts as Record<string, unknown>) : {};
  const lit = typeof counts.lit === 'number' ? counts.lit : undefined;
  const held = typeof counts.held === 'number' ? counts.held : undefined;
  const tally = lit === undefined || held === undefined ? '' : `: ${lit} lit, ${held} held`;
  return `the shift ended (${eventText(event, 'stopReason')})${tally}`;
}

type Describe = (event: NightEvent, ledger: Ledger) => string;

const MOMENTS: Readonly<Record<string, [MomentKind, Describe]>> = {
  plan: ['shift', (event) => `the night began: ${plural(eventNumber(event, 'fileCount') ?? 0, 'file')} planned`],
  batch_analyzed: ['sonar', analyzedText],
  batch_unanalyzed: ['sonar', (event) => `SonarQube did not analyze batch ${eventText(event, 'batch')} in time`],
  batch_merged: ['merge', mergedText],
  merge_rejected: ['sonar', (event) => `git refused to fast-forward ${eventText(event, 'branch')} — it needs a human`],
  break: ['break', (event) => `provider limit on ${eventText(event, 'path')} — the crew took a ${eventText(event, 'minutes')} minute break`],
  shift_end: ['shift', shiftEndText],
};

/** Why a held file was held, short: "typecheck failed", "the Saboteur found a difference". */
export function heldReason(check: string): string {
  if (check.toLowerCase().startsWith('saboteur')) {
    return 'the Saboteur found a difference';
  }
  if (check === 'gave up') {
    return 'Tirion gave up';
  }
  return `${check} failed`;
}

function heldMoments(ledger: Ledger, held: readonly HeldFile[]): NightMoment[] {
  return held.flatMap((file) => {
    const at = ledger.files.find((entry) => entry.path === file.path)?.finishedAt;
    if (!at || Number.isNaN(Date.parse(at))) {
      return [];
    }
    const text = `${file.path} held after ${plural(file.attempts, 'attempt')}: ${heldReason(file.check)}`;
    return [{ at, kind: 'held' as const, text, path: file.path }];
  });
}

/** A stop no restart followed: the crew has not come back (yet). */
function lastStop(sorted: readonly NightEvent[]): NightMoment[] {
  const last = sorted.map((event) => event.event).lastIndexOf('interrupted');
  if (last === -1 || sorted.slice(last + 1).some((event) => event.event === 'resume')) {
    return [];
  }
  const event = sorted[last];
  return [{ at: event.at, kind: 'power_cut', text: `the shift was stopped (${eventText(event, 'signal')}) and has not resumed` }];
}

/** The night's moments, oldest first: restarts, SonarQube's batches and merges, held files, breaks, start and end. */
export function nightMoments(ledger: Ledger, events: readonly NightEvent[], held: readonly HeldFile[]): NightMoment[] {
  const sorted = byTime(events);
  const fromLog = sorted.flatMap((event): NightMoment[] => {
    const moment = MOMENTS[event.event];
    return moment ? [{ at: event.at, kind: moment[0], text: moment[1](event, ledger) }] : [];
  });
  const cuts = powerCuts(sorted).map((cut): NightMoment => ({ at: cut.at, kind: 'power_cut', text: powerCutText(cut) }));
  return [...fromLog, ...cuts, ...lastStop(sorted), ...heldMoments(ledger, held)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
